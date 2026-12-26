import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {transaction} from './db.js';
import {officerBillNumber} from './wechatOfficerTransferProtocol.js';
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

type Channel='profit_sharing'|'merchant_transfer';
async function claimBill(pool:pg.Pool,merchantId:string,asOf:Date,channel:Channel){
  // Include dispatch days even if a crash left no receipt. The operation
  // account also covers days with no local completion, so orphan debits surface.
  return (await pool.query(`WITH dates AS (
    SELECT (($2::timestamptz AT TIME ZONE 'Asia/Shanghai')-interval '10 hours 15 minutes')::date AS today
   ), activity AS (
    SELECT (w.started_at AT TIME ZONE 'Asia/Shanghai')::date AS start_day,
       (COALESCE(w.transfer_finished_at,w.paid_at,last_event.at,$2::timestamptz) AT TIME ZONE 'Asia/Shanghai')::date AS end_day,
       COALESCE(last_event.at,w.started_at) AS latest
    FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
    LEFT JOIN LATERAL (SELECT max(occurred_at) AS at FROM sharing_profit_event e
      WHERE e.order_id=w.order_id AND w.state IN ('paid','closed','review')) last_event ON true
    WHERE p.merchant_id=$1 AND w.submissions>0 AND w.channel=$3 AND w.started_at IS NOT NULL
   ), due AS (
    SELECT d.day::date AS day,max(a.latest) AS latest
    FROM dates CROSS JOIN LATERAL generate_series((dates.today-88)::timestamp,
      (dates.today-1)::timestamp,interval '1 day') AS d(day)
    LEFT JOIN activity a ON d.day::date BETWEEN a.start_day AND a.end_day
    WHERE a.start_day IS NOT NULL OR ($3='merchant_transfer' AND d.day::date>=(SELECT min(start_day) FROM activity))
    GROUP BY 1
   ) INSERT INTO sharing_profit_bill(channel,bill_date,lease,next_at,attempts)
   SELECT $3,due.day,gen_random_uuid(),clock_timestamp()+interval '10 minutes',1 FROM due
   LEFT JOIN sharing_profit_bill b ON b.channel=$3 AND b.bill_date=due.day
   WHERE b.bill_date IS NULL OR b.next_at<=clock_timestamp() AND
      (b.lease IS NOT NULL OR b.attempts<6 AND b.state<>'matched' AND due.latest IS NOT NULL OR due.latest>b.checked_at)
   ORDER BY b.next_at NULLS FIRST,due.day LIMIT 1
   ON CONFLICT(channel,bill_date) DO UPDATE SET lease=EXCLUDED.lease,next_at=EXCLUDED.next_at,attempts=sharing_profit_bill.attempts+1
     WHERE sharing_profit_bill.next_at<=clock_timestamp()
   RETURNING bill_date::text AS day,lease,transfer_movements,source_sha256`,[merchantId,asOf,channel])).rows[0];
}

export class SharingProfitBills{
 constructor(private pool:pg.Pool,private config:AppConfig,private merchantId:string,
  private channel:Pick<WechatPayV3Client,'downloadProfitSharingBill'>){}
 async runOne(asOf=new Date()){
  const job=await claimBill(this.pool,this.merchantId,asOf,'profit_sharing');
  if(!job)return false;
  try{
   const bill=await this.channel.downloadProfitSharingBill(job.day);
   const entries=parseProfitBill(bill.bytes,job.day,this.merchantId),count=entries.size;
   const locals=(await this.pool.query(`SELECT w.id,w.out_order_no,w.provider_order_id,w.detail_id,w.receiver_sealed,w.net_cents,
      p.provider_transaction_id,EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=w.order_id
       AND e.source_fact_id=w.id AND e.amount_cents=w.gross_cents AND e.kind='settlement' AND e.referrer_member_id=w.member_id) AS posted
     FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
     WHERE p.merchant_id=$1 AND w.channel='profit_sharing' AND w.state='paid' AND (w.paid_at AT TIME ZONE 'Asia/Shanghai')::date=$2`,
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
    WHERE channel='profit_sharing' AND bill_date=$1 AND lease=$2`,[job.day,job.lease,mismatches?'mismatch':'matched',locals.length,count,mismatches,bill.sourceSha256]);
   if(mismatches)console.error('CISME_SHARING_BILL_MISMATCH',job.day,mismatches);
  }catch{
   await this.pool.query(`UPDATE sharing_profit_bill SET state='unavailable',lease=NULL,checked_at=clock_timestamp(),
    next_at=clock_timestamp()+interval '4 hours' WHERE channel='profit_sharing' AND bill_date=$1 AND lease=$2`,[job.day,job.lease]);
   throw new Error('SHARING_BILL_UNAVAILABLE');
  }
  return true;
 }
}

// Keep only the joined identity digest and signed cents. A debit is positive,
// a return to the operations account is negative. Never persist the account's
// other activity, raw identifiers, balances, memo fields or the statements.
type Movement={key:string;cents:number};
type Statement={day:string;transfer_movements:Movement[]};
type LocalTransfer={out_order_no:string;provider_order_id:string|null;net_cents:string;
 start_day:string;end_day:string|null;state:string;transfer_state:string|null;posted:boolean;settled:boolean};
function movementKey(merchant:string,outBill:string,provider:string){
 return createHash('sha256').update(JSON.stringify([merchant,outBill,provider])).digest('hex');
}

/** Ordinary merchant 4013071249 and 4012715211. Check totals for the entire
 * OPERATION account, then retain only the reserved officer prefix. */
export function parseOfficerTransferBill(bytes:Uint8Array,date:string,merchantId:string):Movement[]{
 const rows=parseWechatBillCsv(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 const header=rows.shift(),values=rows.pop(),summary=rows.pop();
 const columns=['记账时间','微信支付业务单号','资金流水单号','业务名称','业务类型','收支类型','收支金额(元)','业务凭证号'];
 const totals=['资金流水总笔数','收入笔数','收入金额','支出笔数','支出金额'];
 if(!header||new Set(header).size!==header.length||!columns.every(key=>header.includes(key))||
    !summary||new Set(summary).size!==summary.length||!totals.every(key=>summary.includes(key))||
    !values||values.length!==summary.length)invalid();
 let incoming=0n,outgoing=0n,credits=0,debits=0;
 const movements:Movement[]=[];
 for(const row of rows){
  if(row.length!==header.length)invalid();
  const field=(name:string)=>row[header.indexOf(name)]!;
  const when=field('记账时间');
  if(!when.startsWith(date+' ')||!/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(when))invalid();
  const amount=cents(field('收支金额(元)')),direction=field('收支类型');
  if(direction==='支出'){debits++;outgoing+=amount;}
  else if(direction==='收入'){credits++;incoming+=amount;}
  else invalid();
  const outBill=field('业务凭证号');
  if(!outBill.startsWith('OF'))continue;
  const provider=field('微信支付业务单号');
  if(!officerBillNumber.test(outBill)||!/^[A-Za-z0-9_-]{8,64}$/.test(provider)||
     provider!==field('资金流水单号')||amount<1n)invalid();
  movements.push({key:movementKey(merchantId,outBill,provider),cents:Number(direction==='支出'?amount:-amount)});
 }
 const total=(field:string)=>values[summary.indexOf(field)]!;
 const checkCount=(field:string,n:number)=>/^\d+(?:\.0+)?$/.test(total(field))&&Number(total(field))===n;
 if(!checkCount('资金流水总笔数',rows.length)||!checkCount('收入笔数',credits)||!checkCount('支出笔数',debits)||
    cents(total('收入金额'))!==incoming||cents(total('支出金额'))!==outgoing)invalid();
 return movements;
}

/** WeChat may debit on creation and credit back after midnight. Resolve all
 * touched days together, including a receipt arriving after a pending check.
 * Never settle from the bill, or infer success from a debit awaiting a result. */
export function reconcileOfficerTransferBills(statements:Statement[],locals:LocalTransfer[],merchantId:string){
 const daily=new Map<string,{day:string;local_count:number;provider_count:number;mismatches:number;pending:boolean}>();
 const grouped=new Map<string,Array<Movement&{day:string}>>();
 for(const {day,transfer_movements:entries} of statements){
  if(daily.has(day)||!Array.isArray(entries))invalid();
  daily.set(day,{day,local_count:0,provider_count:entries.length,mismatches:0,pending:false});
  for(const move of entries){
   if(!/^[a-f0-9]{64}$/.test(move.key)||!Number.isSafeInteger(move.cents)||!move.cents)invalid();
   const list=grouped.get(move.key)??[];
   list.push({...move,day});grouped.set(move.key,list);
  }
 }
 for(const row of locals){
  const key=row.provider_order_id?movementKey(merchantId,row.out_order_no,row.provider_order_id):null;
  const moves=key?grouped.get(key)??[]:[];
  if(key)grouped.delete(key);
  const start=row.start_day,end=row.end_day;
  const days=new Set([start,...(end?[end]:[]),...moves.map(m=>m.day)]);
  const debit=moves.filter(m=>m.cents>0),credit=moves.filter(m=>m.cents<0);
  const paid=row.state==='paid'&&row.transfer_state==='SUCCESS';
  const failed=row.state==='review'&&(row.transfer_state==='CANCELLED'||row.transfer_state==='FAIL');
  // Statement time is the account posting time, which can trail the channel
  // result. A verified late return must also repair the prior day's mismatch.
  const last=end===null?null:moves.reduce((date,m)=>m.day>date?m.day:date,end);
  const covered=last!==null&&last>=start&&
    [...daily.keys()].filter(day=>day>=start&&day<=last).length===1+(Date.parse(last)-Date.parse(start))/86400000;
  const bad=debit.length>1||credit.length>1||
    moves.some(m=>Math.abs(m.cents)!==Number(row.net_cents)||m.day<start)||
    (debit[0]&&credit[0]&&debit[0].day>credit[0].day)||
    (paid?(!row.posted||credit.length>0||covered&&debit.length!==1):row.settled)||
    (failed&&covered&&debit.length!==credit.length)||
    (end!==null&&(!key||(!paid&&!failed)||end<start));
  for(const day of days){
   const result=daily.get(day);if(!result)continue;
   result.local_count++;
   if(bad)result.mismatches++;
   else if(!covered||(!paid&&!failed))result.pending=true;
  }
 }
 for(const moves of grouped.values())for(const {day} of moves)daily.get(day)!.mismatches++;
 return [...daily.values()].map(({pending,...row})=>({...row,state:row.mismatches?'mismatch':pending?'pending':'matched'}));
}

export class SharingOfficerTransferBills{
 private nextDownloadAt=0;
 constructor(private pool:pg.Pool,private config:AppConfig,private merchantId:string,
  private channel:Pick<WechatPayV3Client,'downloadOfficerTransferBill'>){}
 private async download(day:string){
  // A busy worker immediately drains the next date. The merchant's fund-flow
  // application endpoint permits three requests per second (4013071235).
  const now=Date.now(),slot=Math.max(now,this.nextDownloadAt);
  this.nextDownloadAt=slot+350;
  if(slot>now)await delay(slot-now);
  return this.channel.downloadOfficerTransferBill(day);
 }
 async runOne(asOf=new Date()){
  if(!this.config.wechatOfficerTransfer)return false;
  const job=await claimBill(this.pool,this.merchantId,asOf,'merchant_transfer');
  if(!job)return false;
  try{
   // Once verified, recheck late receipts against the original daily evidence.
   const bill=job.transfer_movements===null?await this.download(job.day):null;
   const entries=bill?parseOfficerTransferBill(bill.bytes,job.day,this.merchantId):job.transfer_movements;
   const mismatches=await transaction(this.pool,async c=>{
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-transfer-bill',0))");
    const stored=await c.query(`UPDATE sharing_profit_bill SET lease=NULL,source_sha256=$3,transfer_movements=$4,
       next_at=clock_timestamp()+interval '4 hours',state='pending'
      WHERE channel='merchant_transfer' AND bill_date=$1 AND lease=$2`,
     [job.day,job.lease,bill?.sourceSha256??job.source_sha256,JSON.stringify(entries)]);
    if(!stored.rowCount)return 0;
    const statements=(await c.query<Statement>(`SELECT bill_date::text AS day,transfer_movements FROM sharing_profit_bill
      WHERE channel='merchant_transfer' AND transfer_movements IS NOT NULL AND source_sha256 IS NOT NULL
       AND bill_date>=($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date-89`,[asOf])).rows;
    const locals=(await c.query<LocalTransfer>(`SELECT w.out_order_no,w.provider_order_id,w.net_cents,w.state,w.transfer_state,
       (COALESCE(w.transfer_deadline-interval '24 hours',w.started_at) AT TIME ZONE 'Asia/Shanghai')::date::text AS start_day,
       (w.transfer_finished_at AT TIME ZONE 'Asia/Shanghai')::date::text AS end_day,
       EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='settlement'
         AND e.source_fact_id=w.id AND e.amount_cents=w.gross_cents AND e.referrer_member_id=w.member_id) AS posted,
       EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='settlement') AS settled
      FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
      WHERE w.channel='merchant_transfer' AND p.merchant_id=$1 AND w.submissions>0 AND w.started_at IS NOT NULL
       AND (w.transfer_finished_at IS NULL OR w.transfer_finished_at>=$2::timestamptz-interval '91 days')`,
     [this.merchantId,asOf])).rows;
    const results=reconcileOfficerTransferBills(statements,locals,this.merchantId);
    const changed=await c.query(`UPDATE sharing_profit_bill b SET state=r.state,local_count=r.local_count,
       provider_count=r.provider_count,mismatches=r.mismatches,checked_at=transaction_timestamp()
      FROM jsonb_to_recordset($1::jsonb) r(day date,state text,local_count int,provider_count int,mismatches int)
      WHERE b.channel='merchant_transfer' AND b.bill_date=r.day AND b.lease IS NULL AND
       (b.bill_date=$2 OR (b.state,b.local_count,b.provider_count,b.mismatches)
         IS DISTINCT FROM (r.state,r.local_count,r.provider_count,r.mismatches))
      RETURNING b.mismatches`,[JSON.stringify(results),job.day]);
    return changed.rows.reduce((sum,r)=>sum+r.mismatches,0);
   });
   if(mismatches)console.error('CISME_OFFICER_TRANSFER_BILL_MISMATCH',job.day,mismatches);
  }catch{
   await this.pool.query(`UPDATE sharing_profit_bill SET state='unavailable',lease=NULL,checked_at=clock_timestamp(),
     next_at=clock_timestamp()+interval '4 hours' WHERE channel='merchant_transfer' AND bill_date=$1 AND lease=$2`,
    [job.day,job.lease]);
   throw new Error('OFFICER_TRANSFER_BILL_UNAVAILABLE');
  }
  return true;
 }
}
