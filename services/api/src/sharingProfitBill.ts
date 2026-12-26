import type {AppConfig} from '@cisme/config';
import type pg from 'pg';
import {openSharingPayload} from './sharingOfficerCrypto.js';
import {parseWechatBillCsv} from './tradeBillReconciliation.js';
import type {WechatPayV3Client} from './wechatPayV3.js';

type Entry={transaction:string;merchantOrder:string;providerOrder:string;detail:string;receiver:string;cents:number};
function invalid():never{throw new Error('SHARING_BILL_FORMAT');}
function cents(value:string){
 if(!/^\d{1,12}(?:\.\d{1,2})?$/.test(value))invalid();
 const [yuan,fen='']=value.split('.');
 return BigInt(yuan!)*100n+BigInt(fen.padEnd(2,'0'));
}

/** WeChat 4012289690, official 分账账单 sample. Verify summary as well as
 * individual payouts. Merchant unfreezes are not officer receipts. */
export function parseProfitBill(bytes:Uint8Array,date:string,merchantId:string){
 const rows=parseWechatBillCsv(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 const header=rows.shift();
 if(!header||new Set(header).size!==header.length)invalid();
 const required=['分账时间','分账方','微信订单号','微信分账/回退单号','分账明细单号','商户分账/回退单号','分账接收方','金额','业务类型','处理状态'];
 if(!required.every(k=>header.includes(k)))invalid();
 const summary=rows.findIndex(r=>r[0]==='总条数');
 if(summary<0||summary!==rows.length-2)invalid();
 const totals=rows[summary]!,values=rows[summary+1]!;
 const count=values[0]??'';
 if(!/^\d+(?:\.0+)?$/.test(count)||Number(count)!==summary||!totals.includes('分账成功出资金'))invalid();
 const entries=new Map<string,Entry>();
 let total=0n;
 for(const row of rows.slice(0,summary)){
  if(row.length!==header.length)invalid();
  const field=(key:string)=>row[header.indexOf(key)]!;
  if(!field('分账时间').startsWith(date+' ')||field('分账方')!==merchantId)invalid();
  if(field('业务类型')!=='分出'){
   if(!['解冻','逾期解冻'].includes(field('业务类型')))invalid();
   continue;
  }
  if(field('处理状态')!=='成功')invalid();
  const amount=cents(field('金额'));
  if(amount<1n||amount>9900000000n)invalid();
  const entry={transaction:field('微信订单号'),merchantOrder:field('商户分账/回退单号'),
    providerOrder:field('微信分账/回退单号'),detail:field('分账明细单号'),receiver:field('分账接收方'),cents:Number(amount)};
  if(entries.has(entry.merchantOrder)||Object.values(entry).some(v=>!v))invalid();
  entries.set(entry.merchantOrder,entry);total+=amount;
 }
 if(total!==cents(values[totals.indexOf('分账成功出资金')]??''))invalid();
 return entries;
}

export class SharingProfitBills{
 constructor(private pool:pg.Pool,private config:AppConfig,private merchantId:string,
  private channel:Pick<WechatPayV3Client,'downloadProfitSharingBill'>){}
 async runOne(asOf=new Date()){
  // Include dispatch days even if a crash left no receipt. Catch late receipts
  // after an earlier check. A missing statement is not proof of zero spending.
  const job=(await this.pool.query(`WITH dates AS (
    SELECT (($2::timestamptz AT TIME ZONE 'Asia/Shanghai')-interval '10 hours 15 minutes')::date AS today
   ), due AS (
    SELECT d.day::date AS day,max(COALESCE(last_event.at,w.started_at)) AS latest
    FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
    LEFT JOIN LATERAL (SELECT max(occurred_at) AS at FROM sharing_profit_event e
      WHERE e.order_id=w.order_id AND e.event IN ('PAID','CLOSED','REVIEW')) last_event ON true
    CROSS JOIN dates
    CROSS JOIN LATERAL generate_series(
      greatest((w.started_at AT TIME ZONE 'Asia/Shanghai')::date,dates.today-88)::timestamp,
      least(dates.today-1,(COALESCE(w.paid_at,last_event.at,$2::timestamptz) AT TIME ZONE 'Asia/Shanghai')::date)::timestamp,
      interval '1 day') AS d(day)
    WHERE p.merchant_id=$1 AND w.submissions>0 GROUP BY 1
   ) INSERT INTO sharing_profit_bill(bill_date,lease,next_at,attempts)
   SELECT due.day,gen_random_uuid(),clock_timestamp()+interval '10 minutes',1 FROM due CROSS JOIN dates
   LEFT JOIN sharing_profit_bill b ON b.bill_date=due.day
   WHERE due.day<dates.today AND due.day>=dates.today-88 AND
    (b.bill_date IS NULL OR b.next_at<=clock_timestamp() AND
      (b.lease IS NOT NULL OR b.attempts<6 AND b.state<>'matched' OR due.latest>b.checked_at))
   ORDER BY b.next_at NULLS FIRST,due.day LIMIT 1
   ON CONFLICT(bill_date) DO UPDATE SET lease=EXCLUDED.lease,next_at=EXCLUDED.next_at,attempts=sharing_profit_bill.attempts+1
     WHERE sharing_profit_bill.next_at<=clock_timestamp()
   RETURNING bill_date::text AS day,lease`,[this.merchantId,asOf])).rows[0];
  if(!job)return false;
  try{
   const bill=await this.channel.downloadProfitSharingBill(job.day);
   const entries=parseProfitBill(bill.bytes,job.day,this.merchantId),count=entries.size;
   const locals=(await this.pool.query(`SELECT w.id,w.out_order_no,w.provider_order_id,w.detail_id,w.receiver_sealed,w.net_cents,
      p.provider_transaction_id,EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=w.order_id
       AND e.source_fact_id=w.id AND e.amount_cents=w.gross_cents AND e.kind='settlement' AND e.referrer_member_id=w.member_id) AS posted
     FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
     WHERE p.merchant_id=$1 AND w.state='paid' AND (w.paid_at AT TIME ZONE 'Asia/Shanghai')::date=$2`,
    [this.merchantId,job.day])).rows;
   let mismatches=0;
   for(const row of locals){
    const entry=entries.get(row.out_order_no);
    if(!entry||entry.cents!==Number(row.net_cents)||entry.detail!==row.detail_id||!row.posted||
       entry.transaction!==row.provider_transaction_id||entry.providerOrder!==row.provider_order_id||
       entry.receiver!==openSharingPayload(this.config,row.receiver_sealed,'profit:'+row.id).openid)mismatches++;
    entries.delete(row.out_order_no);
   }
   mismatches+=entries.size;
   await this.pool.query(`UPDATE sharing_profit_bill SET lease=NULL,state=$3,local_count=$4,provider_count=$5,
    mismatches=$6,source_sha256=$7,checked_at=clock_timestamp(),next_at=clock_timestamp()+interval '4 hours'
    WHERE bill_date=$1 AND lease=$2`,[job.day,job.lease,mismatches?'mismatch':'matched',locals.length,count,mismatches,bill.sourceSha256]);
   if(mismatches)console.error('CISME_SHARING_BILL_MISMATCH',job.day,mismatches);
  }catch{
   await this.pool.query(`UPDATE sharing_profit_bill SET state='unavailable',lease=NULL,checked_at=clock_timestamp(),
    next_at=clock_timestamp()+interval '4 hours' WHERE bill_date=$1 AND lease=$2`,[job.day,job.lease]);
   throw new Error('SHARING_BILL_UNAVAILABLE');
  }
  return true;
 }
}
