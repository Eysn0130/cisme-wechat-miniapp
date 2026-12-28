import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {transaction} from './db.js';
import {officerBillNumber} from './wechatOfficerTransferProtocol.js';
import {DomainError} from '@cisme/domain';
import type {AppConfig} from '@cisme/config';
import type pg from 'pg';
import {openSharingPayload} from './sharingOfficerCrypto.js';
import {parseWechatBillCsv} from './tradeBillReconciliation.js';
import type {WechatPayV3Client} from './wechatPayV3.js';

type Entry={transaction:string;merchantOrder:string;providerOrder:string;detail:string;receiver:string;cents:number;orderCents:number};
type LocalSplit={
 state:'paid'|'closed';out_order_no:string;provider_order_id:string;detail_id:string;provider_transaction_id:string;
 payment_cents:string;net_cents:string;unsplit_cents:string|null;ledger_ok:boolean;receiver:string|null;
};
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
 const required=['分账时间','分账方','微信订单号','微信分账/回退单号','分账明细单号','商户分账/回退单号','订单金额','分账接收方','金额','业务类型','处理状态'];
 if(!required.every(k=>header.includes(k)))invalid();
 const summary=rows.findIndex(r=>r[0]==='总条数');
 if(summary<0||summary!==rows.length-2)invalid();
 const totals=rows[summary]!,values=rows[summary+1]!;
 const count=values[0]??'';
 if(!/^\d+(?:\.0+)?$/.test(count)||Number(count)!==summary||new Set(totals).size!==totals.length||
    values.length!==totals.length)invalid();
 const entries=new Map<string,Entry>(),releases=new Map<string,Entry>(),details=new Set<string>();
 let total=0n,released=0n;
 for(const row of rows.slice(0,summary)){
  if(row.length!==header.length)invalid();
  const field=(key:string)=>row[header.indexOf(key)]!;
  const time=field('分账时间'),kind=field('业务类型');
  if(!time.startsWith(date+' ')||!/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)||
     field('分账方')!==merchantId||field('处理状态')!=='成功')invalid();
  const amount=cents(field('金额')),orderAmount=cents(field('订单金额'));
  if(amount<1n||amount>orderAmount||orderAmount>9900000000n)invalid();
  const entry={transaction:field('微信订单号'),merchantOrder:field('商户分账/回退单号'),
    providerOrder:field('微信分账/回退单号'),detail:field('分账明细单号'),receiver:field('分账接收方'),
    cents:Number(amount),orderCents:Number(orderAmount)};
  if(details.has(entry.detail)||Object.values(entry).some(v=>!v))invalid();
  details.add(entry.detail);
  if(kind==='分出'&&!entries.has(entry.merchantOrder)){
   entries.set(entry.merchantOrder,entry);total+=amount;
  }else if(kind==='解冻'&&entry.receiver===merchantId&&!releases.has(entry.merchantOrder)){
   releases.set(entry.merchantOrder,entry);released+=amount;
  }else invalid(); // No local instruction can authorize a return or an overdue unfreeze.
 }
 const sum=(key:string)=>cents(values[totals.indexOf(key)]??'');
 if(total!==sum('分账成功出资金')||released!==sum('解冻资金给分账方')||
    sum('分账失败已转回分账方')!==0n||sum('分账回退资金')!==0n)invalid();
 return {entries,releases};
}

/** Count only personal receipts. A merchant release may accompany a receipt,
 * but a submitted unfreeze-only order must have its own verified detail. */
export function reconcileProfitBill(bytes:Uint8Array,day:string,merchantId:string,locals:LocalSplit[]){
 const localCount=locals.filter(row=>row.state==='paid').length;
 let bill;
 try{bill=parseProfitBill(bytes,day,merchantId);}
 catch{
  // A downloaded, signed-digest-verified file that fails validation needs
  // reconciliation. It is not a missing file or a transient network failure.
  return {localCount,providerCount:null,mismatches:1};
 }
 const {entries,releases}=bill,providerCount=entries.size;
 let mismatches=0;
 for(const row of locals){
  const payment=Number(row.payment_cents),net=Number(row.net_cents);
  const matches=(entry:Entry)=>entry.transaction===row.provider_transaction_id&&
    entry.providerOrder===row.provider_order_id&&entry.orderCents===payment;
  const paid=row.state==='paid',payout=entries.get(row.out_order_no),release=releases.get(row.out_order_no);
  let bad=!row.ledger_ok;
  if(paid){
   if(!payout||!matches(payout)||payout.cents!==net||payout.detail!==row.detail_id||payout.receiver!==row.receiver)bad=true;
  }else if(!release||payout||net!==0||release.detail!==row.detail_id)bad=true;
  if(release){
   // The original order amount includes fees and may predate refunds.
   // Only the signed available balance from this dispatch can price a release.
   const available=Number(row.unsplit_cents);
   if(!matches(release)||!Number.isSafeInteger(available)||available>payment||available!==release.cents+net||
      (paid&&release.detail===row.detail_id))bad=true;
  }
  if(bad)mismatches++;
  entries.delete(row.out_order_no);
  releases.delete(row.out_order_no);
 }
 return {localCount,providerCount,mismatches:mismatches+entries.size+releases.size};
}

type Channel='profit_sharing'|'merchant_transfer';
// A late signed GET can confirm yesterday's unfreeze today. Use the provider's
// Shanghai day for matching, and the local observation time only for freshness.
// Only pre-existing orders may lack the dated evidence. A conflicting digest
// cannot silently turn into a match using the local observation date.
const unfreezeDaySql=`LEFT JOIN LATERAL (
  SELECT true AS recorded,CASE WHEN e.evidence_sha256=w.result_sha256
    THEN substring(e.event FROM '^UNFREEZE_DAY:([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date END AS day
  FROM sharing_profit_event e WHERE e.order_id=w.order_id AND w.channel='profit_sharing'
    AND w.state='closed' AND starts_with(e.event,'UNFREEZE_DAY:')
  ORDER BY e.id DESC LIMIT 1
 ) unfreeze ON true`;

// Claims and recovery requests must agree on merchant, channel, dispatch
// interval and the Shanghai statement window. A late receipt may shorten it.
const billDatesSql=`WITH dates AS (
    SELECT ((COALESCE($2::timestamptz,statement_timestamp()) AT TIME ZONE 'Asia/Shanghai')-interval '10 hours 15 minutes')::date AS today
   ), activity AS (
    SELECT LEAST((w.started_at AT TIME ZONE 'Asia/Shanghai')::date,unfreeze.day) AS start_day,
       COALESCE(unfreeze.day,(COALESCE(w.transfer_finished_at,w.paid_at,last_event.at,COALESCE($2::timestamptz,statement_timestamp()))
         AT TIME ZONE 'Asia/Shanghai')::date) AS end_day,
       COALESCE(last_event.at,w.started_at) AS latest
    FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
    ${unfreezeDaySql}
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
   )`;

async function claimBill(pool:pg.Pool,merchantId:string,asOf:Date,channel:Channel){
  // Include dispatch days even if a crash left no receipt. The operation
  // account also covers days with no local completion, so orphan debits surface.
  return (await pool.query(`${billDatesSql}, retired AS (
    UPDATE sharing_profit_bill b SET recheck_requested=false,lease=NULL
    WHERE $3='profit_sharing' AND b.channel=$3 AND b.recheck_requested AND b.state='unavailable'
      AND (b.lease IS NULL OR b.next_at<=clock_timestamp()) AND EXISTS(SELECT FROM activity)
      AND NOT EXISTS(SELECT FROM due WHERE day=b.bill_date)
    RETURNING b.bill_date,b.attempts
   ), logged AS (
    INSERT INTO audit_log(principal_id,action,object_type,reason_code,after_state,trace_id)
    SELECT 'worker:profit_sharing','sharing.profit_bill.recheck_expired','sharing_profit_bill',
      'NO_LONGER_ELIGIBLE',jsonb_build_object('day',bill_date,'attempts',attempts),gen_random_uuid()::text FROM retired
   ) INSERT INTO sharing_profit_bill(channel,bill_date,lease,next_at,attempts)
   SELECT $3,due.day,gen_random_uuid(),clock_timestamp()+interval '10 minutes',1 FROM due
   LEFT JOIN sharing_profit_bill b ON b.channel=$3 AND b.bill_date=due.day
   WHERE b.bill_date IS NULL OR b.next_at<=clock_timestamp() AND
      (b.lease IS NOT NULL OR b.recheck_requested OR (b.attempts=0 AND b.state='pending') OR due.latest>b.checked_at
       -- A return can post on a day with no local activity. Retry an unavailable
       -- operations statement on the same bounded schedule even without a new event.
       OR b.attempts<6 AND b.state<>'matched' AND
          (due.latest IS NOT NULL OR ($3='merchant_transfer' AND b.state='unavailable')))
   ORDER BY b.next_at NULLS FIRST,due.day LIMIT 1
   ON CONFLICT(channel,bill_date) DO UPDATE SET lease=EXCLUDED.lease,next_at=EXCLUDED.next_at,attempts=sharing_profit_bill.attempts+1
     WHERE sharing_profit_bill.next_at<=clock_timestamp()
   RETURNING bill_date::text AS day,lease,transfer_movements,source_sha256`,[merchantId,asOf,channel])).rows[0];
}

// A local denial can race the initial grant check. The existing bill
// evidence and any authorized one-shot recheck must survive that race.
async function releaseDeniedBill(pool:pg.Pool,channel:Channel,job:{day:string;lease:string},error:unknown){
 const denied=error instanceof DomainError
  ?['FORMAL_COMMERCE_NOT_AUTHORIZED','FORMAL_PAYMENT_RECOVERY_NOT_AUTHORIZED','FORMAL_PAYMENT_CAPABILITY_NOT_AUTHORIZED'].includes(error.code)
  :error instanceof Error&&['FAIL_CLOSED:FORMAL_RECOVERY_GRANT_INVALID','FAIL_CLOSED:FORMAL_RECOVERY_GRANT_BINDING',
    'FAIL_CLOSED:FORMAL_WECHAT_PAY_MERCHANT_CERTIFICATE_REQUIRED'].includes(error.message);
 if(!denied)return;
 await pool.query(`UPDATE sharing_profit_bill SET lease=NULL,attempts=attempts-1,
    next_at=clock_timestamp()+interval '15 minutes'
  WHERE channel=$1 AND bill_date=$2 AND lease=$3 AND attempts>0`,[channel,job.day,job.lease]);
 throw error;
}

// Operator-only recovery for an already exhausted date. Never reset the
// counter, alter a matched statement, or call a payment API from here.
export async function requestProfitBillRecheck(pool:pg.Pool,merchantId:string,day:string,expectedAttempts:number,authorize:()=>string){
 if(!merchantId||!/^20\d\d-\d\d-\d\d$/.test(day)||!Number.isSafeInteger(expectedAttempts)||expectedAttempts<6)
   throw new Error('INVALID_BILL_RECHECK');
 return transaction(pool,async c=>{
  const approval=authorize();
  if(!approval)throw new Error('BILL_QUERY_GRANT_REQUIRED');
  const requested=await c.query(`${billDatesSql} UPDATE sharing_profit_bill SET recheck_requested=true
    WHERE channel=$3 AND bill_date=$4::date AND state='unavailable' AND attempts=$5
      AND lease IS NULL AND NOT recheck_requested AND next_at<=clock_timestamp()
      AND bill_date>=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-88
      AND bill_date IN (SELECT day FROM due WHERE latest IS NOT NULL)
    RETURNING bill_date`,[merchantId,null,'profit_sharing',day,expectedAttempts]);
  if(!requested.rowCount)return false;
  await c.query(`INSERT INTO audit_log(principal_id,action,object_type,reason_code,after_state,trace_id)
    VALUES ('db:'||session_user,'sharing.profit_bill.recheck','sharing_profit_bill','EXHAUSTED_QUERY',
      jsonb_build_object('day',$1::text,'attempts',$2::int,'approval',$3::text),gen_random_uuid()::text)`,
    [day,expectedAttempts,approval]);
  return true;
 });
}

export class SharingProfitBills{
 constructor(private pool:pg.Pool,private config:AppConfig,private merchantId:string,
  private channel:Pick<WechatPayV3Client,'downloadProfitSharingBill'>){}
 async runOne(asOf=new Date()){
  const job=await claimBill(this.pool,this.merchantId,asOf,'profit_sharing');
  if(!job)return false;
  try{
   const bill=await this.channel.downloadProfitSharingBill(job.day);
   const locals=(await this.pool.query<Omit<LocalSplit,'receiver'>&{id:string;receiver_sealed:string|null}>(`
     WITH dispatch AS (
       SELECT DISTINCT ON (order_id) order_id,evidence_sha256 FROM sharing_profit_event
        WHERE event IN ('RESERVED','RESUBMIT_ORIGINAL') ORDER BY order_id,id DESC
     ), balance AS (
       SELECT DISTINCT ON (order_id) order_id,evidence_sha256,substring(event FROM '^UNSPLIT_CENTS:([0-9]+)$') AS cents
        FROM sharing_profit_event WHERE starts_with(event,'UNSPLIT_CENTS:') ORDER BY order_id,id DESC
     ), closed AS (
       SELECT order_id,max(occurred_at) AS at FROM sharing_profit_event WHERE event='CLOSED' GROUP BY order_id
     )
     SELECT w.id,w.state,w.out_order_no,w.provider_order_id,w.detail_id,w.receiver_sealed,w.net_cents,
      p.provider_transaction_id,p.amount_cents AS payment_cents,b.cents AS unsplit_cents,
      (SELECT CASE WHEN w.gross_cents=0 THEN count(*)=0 ELSE count(*)=1 AND
         bool_and(e.source_fact_id=w.id AND e.amount_cents=w.gross_cents AND e.referrer_member_id=w.member_id) END
       FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='settlement')
       AND w.offset_cents=(SELECT COALESCE(sum(r.offset_cents),0) FROM sharing_recovery r WHERE r.offset_profit_id=w.id)
       AND (unfreeze.recorded IS NULL OR unfreeze.day IS NOT NULL)
       AS ledger_ok
     FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
     LEFT JOIN dispatch d ON d.order_id=w.order_id
     LEFT JOIN balance b ON b.order_id=w.order_id AND b.evidence_sha256=d.evidence_sha256
     LEFT JOIN closed c ON c.order_id=w.order_id
     ${unfreezeDaySql}
     WHERE p.merchant_id=$1 AND w.channel='profit_sharing' AND w.state IN ('paid','closed') AND w.submissions>0
       AND COALESCE(unfreeze.day,(COALESCE(w.paid_at,c.at,w.started_at) AT TIME ZONE 'Asia/Shanghai')::date)=$2`,
    [this.merchantId,job.day])).rows;
   const {mismatches,localCount,providerCount}=reconcileProfitBill(bill.bytes,job.day,this.merchantId,locals.map(row=>{
    let receiver:string|null=null;
    if(row.state==='paid'&&row.receiver_sealed){
     try{receiver=openSharingPayload(this.config,row.receiver_sealed,'profit:'+row.id).openid;}
     catch{/* An unreadable original recipient cannot match any statement row. */}
    }
    return {...row,receiver};
   }));
   await this.pool.query(`UPDATE sharing_profit_bill SET recheck_requested=false,lease=NULL,state=$3,local_count=$4,provider_count=$5,
    mismatches=$6,source_sha256=$7,checked_at=clock_timestamp(),next_at=clock_timestamp()+interval '4 hours'
     WHERE channel='profit_sharing' AND bill_date=$1 AND lease=$2`,[job.day,job.lease,mismatches?'mismatch':'matched',localCount,providerCount,mismatches,bill.sourceSha256]);
   if(mismatches)console.error('CISME_SHARING_BILL_MISMATCH',job.day,mismatches);
  }catch(error){
   await releaseDeniedBill(this.pool,'profit_sharing',job,error);
   await this.pool.query(`UPDATE sharing_profit_bill SET recheck_requested=false,state='unavailable',lease=NULL,checked_at=clock_timestamp(),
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
  }catch(error){
   await releaseDeniedBill(this.pool,'merchant_transfer',job,error);
   await this.pool.query(`UPDATE sharing_profit_bill SET recheck_requested=false,state='unavailable',lease=NULL,checked_at=clock_timestamp(),
     next_at=clock_timestamp()+interval '4 hours' WHERE channel='merchant_transfer' AND bill_date=$1 AND lease=$2`,
    [job.day,job.lease]);
   throw new Error('OFFICER_TRANSFER_BILL_UNAVAILABLE');
  }
  return true;
 }
}
