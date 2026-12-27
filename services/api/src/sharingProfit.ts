import {createHash} from 'node:crypto';
import {transferBinding,verifySupplementOrder,type TransferGateway} from './sharingOfficerTransferChannel.js';
import {legacyTransferFixture,supplementRules,supplementScopeSql,transferDailyBalance} from './sharingSupplement.js';
import type {OfficerTransferResult} from './wechatOfficerTransferProtocol.js';
import type {AppConfig} from '@cisme/config';
import {DomainError} from '@cisme/domain';
import type pg from 'pg';
import {transaction,type DbClient} from './db.js';
import {sharingProfitAmounts} from './commissionPolicy.js';
import {priorityOffsetSql,profitRequestWaits,sharingProfitAgreement,verifiedSharingOrderSql} from './sharingOfficer.js';
import {retainedCashSql,sharingDisputeSql} from './sharingOfficerV2.js';
import {lockOfficerOrders,offsetPlan} from './sharingPayout.js';
import {profitRequestJoins,requestedProfitSql} from './sharingProfitRequest.js';
import {openSharingPayload,sealSharingPayload} from './sharingOfficerCrypto.js';
import type {ProfitSharingBinding,ProfitSharingResult,WechatProfitSharingClient} from './wechatProfitSharingProtocol.js';

type Profile={merchantId:string;appId:string};
type Job={
 channel:'profit_sharing'|'merchant_transfer';agreement_version:string;transfer_state:string|null;
 transfer_notify_url:string|null;transfer_cutoff:Date|null;transfer_deadline:Date|null;package_sealed:string|null;
 id:string;order_id:string;lease:string;state:'waiting'|'processing';attempts:number;submissions:number;
 member_id:string|null;payment_id:string|null;out_order_no:string|null;receiver_sealed:string|null;
 basis_cents:string|null;gross_cents:string|null;net_cents:string|null;offset_plan:Offset[];
 verified_paid_at:Date;started_at:Date|null;query_only:boolean;provider_order_id:string|null;transaction_id:string;effective_date:string;issue:string|null;
};
type Offset={orderId:string;amountCents:number};
type Plan={member:string;payment:string;openid:string|null;basis:number;gross:number;tax:number;
 offset:number;net:number;entries:Offset[]};
type Pending={issue:string;retrySeconds?:number};
const principal='worker:wechat-profit-sharing';

async function event(c:Pick<DbClient,'query'>,job:Pick<Job,'order_id'>,kind:string,digest?:string){
 await c.query('INSERT INTO sharing_profit_event(order_id,event,evidence_sha256) VALUES($1,$2,$3)',
  [job.order_id,kind,digest??null]);
}

// No network I/O inside a transaction. A lease permits a read, never a new
// payout number. Reserve the exact request before dispatch, even on a crash.
export class SharingProfitWorker{
 constructor(private pool:pg.Pool,private config:AppConfig,private profile:Profile,private channel:WechatProfitSharingClient,
  private transfer?:TransferGateway){}
 private async claim(){
  const transfer=Boolean(this.transfer&&(legacyTransferFixture(this.config)||supplementRules(this.config)));
  return (await this.pool.query<Job>(`WITH next AS (
    SELECT w.order_id,p.provider_transaction_id,p.verified_paid_at FROM sharing_profit_order w
    JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
    WHERE w.state IN ('waiting','processing') AND w.next_at<=clock_timestamp()
      AND ((w.channel='profit_sharing' AND (w.agreement_version='V2.0.4' OR w.state='processing'))
        OR (w.channel='merchant_transfer' AND $3 AND (w.state='processing' OR $5))) AND p.app_id=$1 AND p.merchant_id=$2
      AND (w.state='processing' OR p.verified_paid_at<=clock_timestamp()-interval '1 minute')
      -- Do not lease and postpone every sibling of an in-flight split. Keep
      -- its original due time, so the next receipt immediately frees the queue.
      AND (w.state='processing' OR w.channel<>'profit_sharing' OR NOT EXISTS(
        SELECT FROM effective_commission_order_snapshot s JOIN sharing_profit_order busy
          ON busy.member_id=s.referrer_member_id AND busy.channel='profit_sharing'
           AND busy.state='processing' AND NOT busy.query_only
        WHERE s.order_id=w.order_id))
      -- A parked positive order does not need to compete with its owner's tap.
      -- Revisit it for a new request, a reversal, a possible full offset or expiry.
      AND (w.state='processing' OR w.channel<>'profit_sharing'
        OR w.lease IS NOT NULL OR w.issue IS NULL OR w.issue NOT IN ('AWAITING_REQUEST','AWAITING_RELEASE')
        OR p.verified_paid_at+make_interval(days=>LEAST(w.freeze_days,$4))<=clock_timestamp()+interval '1 minute'
        OR EXISTS(SELECT FROM sharing_profit_event e WHERE e.order_id=w.order_id
          AND e.event='MEMBER_REQUESTED' AND e.evidence_sha256 IS NOT NULL)
        OR EXISTS(SELECT FROM commission_ledger_entry e WHERE e.order_id=w.order_id
          AND e.kind IN ('accrual','refund_reversal') HAVING COALESCE(sum(e.amount_cents),0)<=0)
        OR EXISTS(SELECT FROM effective_commission_order_snapshot s JOIN sharing_recovery_balance b
          ON b.member_id=s.referrer_member_id AND b.cash_due>0 WHERE s.order_id=w.order_id))
    ORDER BY w.next_at,w.order_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED
   ) UPDATE sharing_profit_order w SET lease=gen_random_uuid(),next_at=clock_timestamp()+interval '90 seconds',
      attempts=attempts+1 FROM next WHERE w.order_id=next.order_id
   RETURNING w.*,w.effective_on::text AS effective_date,next.verified_paid_at,next.provider_transaction_id AS transaction_id`,
   [this.profile.appId,this.profile.merchantId,transfer,this.config.wechatProfitSharing!.freezeDays,
    legacyTransferFixture(this.config)||this.config.wechatOfficerTransfer?.enabled===true])).rows[0];
 }
 private async locked<T>(job:Job,work:(c:DbClient)=>Promise<T>){
  return transaction(this.pool,async c=>{
   await c.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
   await c.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[job.order_id]);
   const active=await c.query('SELECT 1 FROM sharing_profit_order WHERE order_id=$1 AND lease=$2 AND next_at>clock_timestamp() FOR UPDATE',
    [job.order_id,job.lease]);
   if(!active.rowCount)return undefined;
   return work(c);
  });
 }
 private async postpone(job:Job,issue:string,seconds=300){
  await transaction(this.pool,async c=>{
   const updated=await c.query(`UPDATE sharing_profit_order SET lease=NULL,issue=$3,
    query_only=query_only OR $3 IN ('QUERY_ONLY','WINDOW_EXPIRED','ORIGINAL_CHANGED_QUERY_ONLY')
      OR (state='processing' AND ((channel='profit_sharing' AND attempts>=12) OR (submissions>=3 AND $3='NOT_FOUND'))),
    state=CASE WHEN state='waiting' AND $3='WINDOW_EXPIRED' THEN 'expired'
      WHEN state='waiting' AND $3='QUERY_ONLY' THEN 'review' ELSE state END,
    next_at=clock_timestamp()+make_interval(secs=>$4)
    WHERE order_id=$1 AND lease=$2 RETURNING state`,[job.order_id,job.lease,issue,seconds]);
   if(updated.rowCount&&job.issue!==issue){
    await event(c,job,issue);
    if(['WINDOW_EXPIRED','QUERY_ONLY','ORIGINAL_CHANGED_QUERY_ONLY','LEDGER_MISMATCH','SOURCE_MISMATCH','LIMIT_EXCEEDED','IDENTITY_REQUIRED'].includes(issue))
     console.error('CISME_SHARING_REVIEW_REQUIRED',issue);
   }
  });
 }
 // A lease or remote read can reorder the queue. Follow the bound request
 // sequence only while a recovery remains. Once reserved, offsetPlan already
 // excludes the predecessor's cash from every other job.
 private async pendingOffset(c:DbClient,member:string,orderId:string,available:number,requestId:string|null){
  // One member has a single recovery balance. A paused or unverified
  // supplement must not prevent an authorized split from using it.
  const terms=this.config.wechatProfitSharing!;
  const configured=supplementRules(this.config);
  let rules=configured?.enabled&&this.transfer?configured:null;
  if(rules)try{this.transfer!.authorize();}catch{rules=null;}
  const supplementSql=rules?` OR (${supplementScopeSql('$9')} AND w.transfer_cutoff=$10::timestamptz
    AND w.effective_on=$11::date AND w.transfer_notify_url=$12)`:'';
  const earlier=`(${requestedProfitSql} AND ($5::bigint IS NULL OR latest_request.request_id<$5))`;
  const {rows}=await c.query(`SELECT w.channel,${retainedCashSql} AS retained,${earlier} AS earlier
    FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
    JOIN commerce_order o ON o.id=w.order_id
    JOIN commerce_shipment ship ON ship.order_id=o.id JOIN sharing_policy policy ON policy.id=s.sharing_policy_id
    JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
    JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
    JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.member_id=o.member_id AND a.state='paid'
      AND a.out_trade_no=o.order_number AND a.app_id=payment.app_id AND a.merchant_id=payment.merchant_id
      AND a.amount_cents=payment.amount_cents AND a.currency=payment.currency
    ${profitRequestJoins('w')}
    WHERE s.referrer_member_id=$1 AND w.order_id<>$2 AND ${verifiedSharingOrderSql}
     AND w.state='waiting' AND w.submissions=0 AND NOT w.query_only
     AND payment.app_id=$7 AND payment.merchant_id=$8
     AND ((w.channel='profit_sharing' AND w.agreement_version='V2.0.4' AND w.effective_on<=$6::date
       AND payment.verified_paid_at+make_interval(days=>LEAST(w.freeze_days,$3))>clock_timestamp()+interval '1 minute')${supplementSql})
     AND (w.issue IS NULL OR w.issue=ANY($4::text[])
       OR (w.channel='merchant_transfer' AND w.issue IN ('LIMIT_EXCEEDED','DAILY_LIMIT')))
     AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>policy.release_days)
     AND NOT ${sharingDisputeSql('s')}
     AND (${priorityOffsetSql} OR ${earlier})`,
    [member,orderId,terms.freezeDays,profitRequestWaits,requestId,this.config.wechatProfitSharingEnabled?terms.effectiveOn:null,
     this.profile.appId,this.profile.merchantId,...(rules?[rules.cohort,rules.cutoff,rules.effectiveOn,this.transfer!.notifyUrl]:[])]);
  let daily:number|undefined;
  for(const row of rows){
   const net=sharingProfitAmounts(Math.max(0,Number(row.retained))).net;
   if(!net)continue;
   if(net<=available)return true;
   if(!row.earlier)continue;
   if(row.channel==='profit_sharing')return true;
   // A historical limit is neither an enduring hold nor authorization. Only
   // a currently executable predecessor may delay another channel's claim.
   const payable=net-available;
   if(!rules||payable<10||payable>rules.perBillCents)continue;
   daily??=await transferDailyBalance(c,rules,member);
   if(payable<=daily)return true;
  }
  return false;
 }
 private async plan(c:DbClient,job:Job):Promise<Plan|Pending>{
  const terms=this.config.wechatProfitSharing!;
  const historical=job.channel==='merchant_transfer',rules=this.config.wechatOfficerTransfer;
  const supplement=historical&&!legacyTransferFixture(this.config);
  const personal=!historical||supplement;
  if(supplement&&(!supplementRules(this.config)||!await verifySupplementOrder(c,this.config,job.order_id)))
   return {issue:job.state==='processing'?'ORIGINAL_CHANGED_QUERY_ONLY':'SOURCE_MISMATCH'};
  const agreement=sharingProfitAgreement(job.effective_date,job.agreement_version);
  const row=(await c.query(`SELECT s.referrer_member_id AS owner,payment.id AS payment, payment.amount_cents,
     w.channel='profit_sharing' AND payment.verified_paid_at + make_interval(days=>LEAST(w.freeze_days,$7)) <= clock_timestamp()+interval '1 minute' AS expired,
     ${retainedCashSql} AS retained,${sharingDisputeSql('s')} AS disputed,
     request_consent.agreement_version=$5 AND request_consent.agreement_digest=$6 AS accepted,
     CASE WHEN request_identity.openid<>attempt.payer_openid THEN request_identity.openid END AS openid,
     ${requestedProfitSql} AS requested,${priorityOffsetSql} AS priority,latest_request.request_id,
     EXISTS(SELECT FROM commerce_shipment ship JOIN sharing_policy p ON p.id=s.sharing_policy_id
       WHERE ship.order_id=s.order_id AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>p.release_days)) AS matured,
     (SELECT COALESCE(sum(amount_cents),0) FROM commission_ledger_entry e
       WHERE e.order_id=s.order_id AND e.kind IN ('accrual','refund_reversal')) AS earned,
     (SELECT COALESCE(sum(amount_cents),0) FROM commission_ledger_entry e
       WHERE e.order_id=s.order_id AND e.kind='release') AS released,
     EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.member_id=s.referrer_member_id AND l.state='reviewed' AND l.payout_by IS NOT NULL)
       OR EXISTS(SELECT 1 FROM sharing_profit_order other WHERE other.member_id=s.referrer_member_id
          AND other.channel='profit_sharing' AND other.order_id<>s.order_id AND other.state='processing' AND NOT other.query_only) AS busy
    FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
    JOIN commerce_order o ON o.id=s.order_id JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
    JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
    JOIN commerce_payment_attempt attempt ON attempt.order_id=o.id AND attempt.state='paid' AND attempt.member_id=o.member_id
      AND attempt.out_trade_no=o.order_number AND attempt.app_id=payment.app_id AND attempt.merchant_id=payment.merchant_id
      AND attempt.amount_cents=payment.amount_cents
    ${profitRequestJoins('w')}
    WHERE w.order_id=$1 AND payment.app_id=$2 AND payment.merchant_id=$3 AND payment.provider_transaction_id=$4
     AND ${verifiedSharingOrderSql} AND s.basis_points=3000 AND s.buyer_member_id<>s.referrer_member_id
     AND s.cash_merchandise_cents=payment.amount_cents-o.shipping_cents
     AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='settlement')
     AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox p WHERE p.order_id=o.id AND p.id<>payment.id)`,
   [job.order_id,this.profile.appId,this.profile.merchantId,job.transaction_id,agreement.version,agreement.digest,terms.freezeDays])).rows[0];
  if(personal&&job.state==='processing'&&Number(job.net_cents)>0&&!row?.requested)
   return {issue:'ORIGINAL_CHANGED_QUERY_ONLY'};
  if(!row)return {issue:'SOURCE_MISMATCH'};
  if(row.expired)return {issue:'WINDOW_EXPIRED'};
  if((supplement?rules?.effectiveOn!==job.effective_date:terms.effectiveOn<job.effective_date)||(historical?
    !rules?.enabled||rules.cutoff!==job.transfer_cutoff?.toISOString()||this.transfer?.notifyUrl!==job.transfer_notify_url
    :!this.config.wechatProfitSharingEnabled))return {issue:'SUBMISSION_PAUSED'};
  if(row.disputed||row.busy)return {issue:'ON_HOLD',retrySeconds:personal&&!row.disputed?5:300};
  const basis=Number(row.retained),amount=sharingProfitAmounts(basis);
  if(amount.gross!==Number(row.earned))return {issue:'LEDGER_MISMATCH'};
  if(amount.gross>Number(row.released)||(personal&&amount.gross&&!row.matured))
   return {issue:'AWAITING_RELEASE',retrySeconds:row.requested&&row.matured?10:300};
  if(amount.gross&&!row.accepted)return {issue:'AWAITING_CONSENT'};
  if(amount.gross&&!row.openid)return {issue:'IDENTITY_REQUIRED'};
  await lockOfficerOrders(c,row.owner);
  const {entries,offset,carry}=await offsetPlan(c,row.owner,amount.net,job.order_id);
  const net=amount.net-offset;
  // The preflight and locked reservation require the current owner's request.
  // A zero-cash unfreeze needs no personal request.
  if(personal&&job.state==='waiting'&&net>0&&!row.requested)return {issue:'AWAITING_REQUEST'};
  if(personal&&job.state==='waiting'&&offset>0&&(!row.priority||net>0)&&
     await this.pendingOffset(c,row.owner,job.order_id,offset+carry,row.requested?row.request_id:null))
   return {issue:'AWAITING_OFFSET',retrySeconds:10};
  if(historical&&net&&rules){
   if(net<10||net>rules.perBillCents)return {issue:'LIMIT_EXCEEDED'};
   // The same advisory lock covers reservation and ledger posting. Carry
   // prior pending bills forward so an overnight confirmation cannot overspend.
   if(net>await transferDailyBalance(c,rules,row.owner,job.order_id))return {issue:'DAILY_LIMIT'};
  }
  if(!historical&&BigInt(net)*10000n>BigInt(row.amount_cents)*BigInt(terms.maxBps))return {issue:'LIMIT_EXCEEDED'};
  return {member:row.owner,payment:row.payment,openid:net?row.openid:null,basis,
   gross:amount.gross,tax:amount.tax,offset,net,entries};
 }
 private binding(job:Job):ProfitSharingBinding{
  const openid=job.receiver_sealed?openSharingPayload(this.config,job.receiver_sealed,'profit:'+job.id).openid:null;
  if(!job.out_order_no||job.net_cents===null||Number(job.net_cents)>0&&!openid)throw new Error('PROFIT_BINDING_MISSING');
  return {...this.profile,transactionId:job.transaction_id,outOrderNo:job.out_order_no,
   receiverOpenid:openid,amountCents:Number(job.net_cents),providerOrderId:job.provider_order_id};
 }
 private async submit(job:Job){
  const preview=await this.locked(job,c=>this.plan(c,job));
  if(!preview)return;
  if('issue' in preview)return this.postpone(job,preview.issue,preview.retrySeconds);
  const retry=job.state==='processing';
  if(retry){
   const original=this.binding(job);
   if(job.member_id!==preview.member||job.payment_id!==preview.payment||original.receiverOpenid!==preview.openid||
    original.amountCents!==preview.net||Number(job.basis_cents)!==preview.basis||
    job.offset_plan.length!==preview.entries.length||job.offset_plan.some((e,i)=>
      e.orderId!==preview.entries[i]?.orderId||e.amountCents!==preview.entries[i]?.amountCents))
    return this.postpone(job,'ORIGINAL_CHANGED_QUERY_ONLY',900);
  }
  const available=await this.channel.queryProfitSharingAmount({merchantId:this.profile.merchantId,transactionId:job.transaction_id});
  if(available.unsplitCents<preview.net)return this.postpone(job,'INSUFFICIENT_UNSPLIT',900);
  const empty=!retry&&preview.basis===0&&available.unsplitCents===0;
  const receiver=preview.openid&&!retry?await this.channel.addProfitSharingReceiver({...this.profile,
   receiverOpenid:preview.openid,relationType:this.config.wechatProfitSharing!.relationType}):null;
  // Recheck after both remote reads. Refund/transfer/recovery wins before this
  // commit. Afterwards only verified settlement or an explicit failure can win.
  const reserved=await this.locked(job,async c=>{
   const plan=await this.plan(c,job);
   if('issue' in plan&&plan.issue==='ORIGINAL_CHANGED_QUERY_ONLY')return 'query' as const;
   if('issue' in plan&&plan.issue==='ON_HOLD'&&plan.retrySeconds===5)return 'busy' as const;
   if('issue' in plan||JSON.stringify(plan)!==JSON.stringify(preview))return null;
   const result=retry?
    await c.query(`UPDATE sharing_profit_order SET submissions=submissions+1,issue=NULL,attempts=0 WHERE order_id=$1
      AND state='processing' AND provider_order_id IS NULL AND submissions<3 RETURNING *`,[job.order_id]):
    await c.query(`UPDATE sharing_profit_order SET state='processing',member_id=$2,payment_id=$3,
      receiver_sealed=$4,out_order_no=$5,basis_cents=$6,gross_cents=$7,tax_cents=$8,offset_cents=$9,net_cents=$10,
      offset_plan=$11,started_at=clock_timestamp(),issue=NULL,submissions=$12,attempts=0
      WHERE order_id=$1 AND state='waiting' RETURNING *`,[job.order_id,plan.member,plan.payment,
     plan.openid?sealSharingPayload(this.config,{openid:plan.openid},'profit:'+job.id):null,
     (plan.net?'PS':'UF')+job.id.replaceAll('-',''),plan.basis,plan.gross,plan.tax,plan.offset,plan.net,JSON.stringify(plan.entries),empty?0:1]);
   if(!result.rowCount)return null;
   if(empty){
    // A fully reversed source plus a signed zero balance needs no payment
    // or release. Never infer this from NOT_ENOUGH, 404, or an unknown POST.
    await c.query(`UPDATE sharing_profit_order SET state='closed',lease=NULL,result_sha256=$2
      WHERE order_id=$1 AND submissions=0 AND basis_cents=0`,[job.order_id,available.rawSha256]);
    await event(c,job,'REFUNDED_EMPTY',available.rawSha256);
    return 'empty' as const;
   }
   // This verified balance already reflects payment fees. It is only a
   // reconciliation input, never another amount owed to the receiver.
   await event(c,job,'UNSPLIT_CENTS:'+available.unsplitCents,available.rawSha256);
   if(receiver)await event(c,job,'RECEIVER_BOUND',receiver.rawSha256);
   await event(c,job,retry?'RESUBMIT_ORIGINAL':'RESERVED',available.rawSha256);
   return {...job,...result.rows[0]} as Job;
  });
  if(!reserved)return this.postpone(job,'SOURCE_CHANGED',60);
  if(reserved==='query')return this.postpone(job,'ORIGINAL_CHANGED_QUERY_ONLY',900);
  if(reserved==='busy')return this.postpone(job,'ON_HOLD',5);
  if(reserved==='empty')return;
  let receipt;
  try{receipt=await this.channel.createProfitSharing(this.binding(reserved));}
  catch(error){
   if(!retry&&error instanceof DomainError&&['WECHAT_PROFIT_SHARING_REJECTED','WECHAT_PROFIT_SHARING_EMPTY'].includes(error.code)){
    // A signed definitive refusal of the first attempt cannot consume a
    // recovery. On replay the original may have succeeded, so retain its hold.
    await this.locked(reserved,async c=>{
     await c.query(`UPDATE sharing_profit_order SET state='review',lease=NULL,issue=$2,query_only=true
       WHERE order_id=$1 AND submissions=1 AND provider_order_id IS NULL`,[job.order_id,error.code]);
     await event(c,job,error.code);
    });
    return;
   }
   throw error;
  }
  await this.record(reserved,receipt,false);
 }
 private async record(job:Job,result:ProfitSharingResult,queried:boolean){
  await this.locked(job,async c=>{
   if(!queried||result.state==='PROCESSING'){
    await c.query(`UPDATE sharing_profit_order SET provider_order_id=$2,lease=NULL,issue=NULL,query_only=query_only OR attempts>=12,
     next_at=clock_timestamp()+make_interval(secs=>$3) WHERE order_id=$1`,
     [job.order_id,result.providerOrderId,Math.min(3600,5*2**Math.min(10,job.attempts))]);
    await event(c,job,queried?'PENDING':'ACCEPTED',result.rawSha256);
    return;
   }
   const success=result.state==='SUCCESS';
   const paid=success&&Number(job.net_cents)>0;
   const state=success?(paid?'paid':'closed'):'review';
   if(!job.member_id||!result.finishedAt||!result.detailId)throw new Error('PROFIT_RESULT_INCOMPLETE');
   const finished=Date.parse(result.finishedAt);
   if(!job.started_at||!Number.isFinite(finished)||finished<Math.floor(+job.verified_paid_at/1000)*1000||
      finished<+job.started_at-300000||finished>Date.now()+300000)
     throw new DomainError('WECHAT_PROFIT_SHARING_INVALID','微信分账时间与原单不符',409);
   await lockOfficerOrders(c,job.member_id);
   await c.query(`UPDATE sharing_profit_order SET state=$2,provider_order_id=$3,detail_id=$4,
     paid_at=$5,result_sha256=$6,issue=$7,lease=NULL WHERE order_id=$1`,
    [job.order_id,state,result.providerOrderId,result.detailId,paid?result.finishedAt:null,result.rawSha256,
     success?null:result.failReason??'CLOSED']);
   if(state==='closed'){
    const day=new Date(finished+8*3600_000).toISOString().slice(0,10);
    await event(c,job,'UNFREEZE_DAY:'+day,result.rawSha256);
   }
   await event(c,job,state.toUpperCase(),result.rawSha256);
   if(!success||!Number(job.gross_cents))return;
   await this.book(c,job);
  });
 }
 private async book(c:DbClient,job:Job){
   if(!Number(job.gross_cents))return;
   await c.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
     VALUES($1,$2,$3,'settlement',$4,$5,$6)`,
    [job.order_id,job.member_id,'profit:'+job.id,job.gross_cents,job.id,principal]);
   for(const offset of job.offset_plan){
    await c.query(`INSERT INTO sharing_recovery(order_id,amount_cents,received_cents,tax_adjustment_cents,
      reference,note,offset_profit_id,offset_cents) VALUES($1,$2,0,0,$3,$5,$4,$2)`,
     [offset.orderId,offset.amountCents,'profit:'+job.id+':'+offset.orderId,job.id,job.channel==='merchant_transfer'?'微信转账抵扣':'微信分账抵扣']);
   }
 }
 private async processTransfer(job:Job){
  if(job.state==='waiting')return this.submitTransfer(job);
  const mayRepeat=!job.query_only&&job.submissions<3&&job.started_at&&Date.now()-+job.started_at<86400000;
  let result:OfficerTransferResult;
  try{
   result=await this.transfer!.channel.queryOfficerTransfer(transferBinding(this.config,this.profile,job));
  }catch(error){
   if(error instanceof DomainError&&error.code==='WECHAT_OFFICER_TRANSFER_NOT_FOUND'&&!job.provider_order_id&&
     mayRepeat&&job.issue==='NOT_FOUND'&&job.attempts>=2)return this.submitTransfer(job);
   if(job.started_at&&Date.now()-+job.started_at>=86400000)return this.postpone(job,'QUERY_ONLY',3600);
   throw error;
  }
  // A lost POST response also loses package_info. A signed WAIT for the
  // original bill can recover it only under the same idempotency binding.
  if(result.state==='WAIT_USER_CONFIRM'&&!job.package_sealed&&mayRepeat&&this.config.wechatOfficerTransfer?.enabled){
   this.checkTransferTime(job,result);
   return this.submitTransfer(job,result.providerBillNo);
  }
  await this.recordTransfer(job,result,true);
 }
 private async submitTransfer(job:Job,recoverBill?:string){
  const gateway=this.transfer!,retry=job.state==='processing';
  if(!this.config.wechatOfficerTransfer?.enabled)return this.postpone(job,'SUBMISSION_PAUSED');
  gateway.authorize();
  const reserved=await this.locked(job,async c=>{
   const plan=await this.plan(c,job);
   if('issue' in plan)return plan;
   if(retry){
    const original=transferBinding(this.config,this.profile,job);
    if(job.member_id!==plan.member||job.payment_id!==plan.payment||original.payeeOpenid!==plan.openid||
      original.amountCents!==plan.net||Number(job.basis_cents)!==plan.basis||
      job.offset_plan.length!==plan.entries.length||job.offset_plan.some((entry,i)=>
        entry.orderId!==plan.entries[i]?.orderId||entry.amountCents!==plan.entries[i]?.amountCents))
      return {issue:'ORIGINAL_CHANGED_QUERY_ONLY'};
   }
   gateway.authorize();
   const result=retry?
    await c.query(`UPDATE sharing_profit_order SET submissions=submissions+1,issue=NULL,attempts=0,provider_order_id=COALESCE($2,provider_order_id)
      WHERE order_id=$1 AND state='processing' AND submissions<3 AND NOT query_only AND package_sealed IS NULL
        AND (provider_order_id IS NULL OR provider_order_id=$2)
        AND started_at>clock_timestamp()-interval '24 hours'
        AND NOT EXISTS(SELECT FROM sharing_officer_transfer_notice WHERE order_id=$1) RETURNING *`,[job.order_id,recoverBill??null]):
    await c.query(`UPDATE sharing_profit_order SET state='processing',member_id=$2,payment_id=$3,
      receiver_sealed=$4,out_order_no=$5,basis_cents=$6,gross_cents=$7,tax_cents=$8,offset_cents=$9,net_cents=$10,
      offset_plan=$11,started_at=clock_timestamp(),issue=NULL,submissions=$12,attempts=0
      WHERE order_id=$1 AND state='waiting' RETURNING *`,[job.order_id,plan.member,plan.payment,
       plan.openid?sealSharingPayload(this.config,{openid:plan.openid},'profit:'+job.id):null,
       'OF'+job.id.replaceAll('-','').slice(0,30),plan.basis,plan.gross,plan.tax,plan.offset,plan.net,
       JSON.stringify(plan.entries),plan.net?1:0]);
   if(!result.rowCount)return {issue:'QUERY_ONLY'};
   const current:Job={...job,...result.rows[0]};
   if(!plan.net){
    const digest=createHash('sha256').update(JSON.stringify([job.id,plan.basis,plan.entries])).digest('hex');
    await c.query(`UPDATE sharing_profit_order SET state='closed',lease=NULL,result_sha256=$2 WHERE order_id=$1`,
      [job.order_id,digest]);
    await this.book(c,current);
    await event(c,current,'NO_TRANSFER_DUE',digest);
    return;
   }
   await event(c,current,retry?'REPEAT_ORIGINAL_TRANSFER':'TRANSFER_RESERVED');
   return {current};
  });
  if(!reserved)return;
  if('issue' in reserved)return this.postpone(job,reserved.issue,reserved.retrySeconds);
  const current=reserved.current;
  let result;
  try{
   gateway.authorize();
   result=await gateway.channel.createOfficerTransfer(transferBinding(this.config,this.profile,current));
  }catch(error){
   if(!retry&&error instanceof DomainError&&error.code==='WECHAT_OFFICER_TRANSFER_REJECTED'){
    await this.locked(current,async c=>{
     const declined=await c.query(`UPDATE sharing_profit_order SET state='review',lease=NULL,issue=$2,query_only=true
      WHERE order_id=$1 AND provider_order_id IS NULL AND submissions=1
       AND NOT EXISTS(SELECT FROM sharing_officer_transfer_notice WHERE order_id=$1)`,[job.order_id,error.code]);
     if(declined.rowCount)await event(c,current,error.code);
    });
    return;
   }
   throw error;
  }
  await this.recordTransfer(current,result,false);
 }
 private checkTransferTime(job:Pick<Job,'started_at'|'transfer_deadline'|'provider_order_id'>,result:OfficerTransferResult){
  const start=Date.parse(result.createdAt),end=Date.parse(result.updatedAt??result.createdAt);
  if(!job.started_at||!Number.isFinite(start)||!Number.isFinite(end)||start<+job.started_at-300000||
    end<start||end>Date.now()+300000||(job.transfer_deadline&&+job.transfer_deadline!==start+86400000)||
    (job.provider_order_id&&job.provider_order_id!==result.providerBillNo))
   throw new DomainError('WECHAT_OFFICER_TRANSFER_INVALID','转账单号或时间不符',409);
  return new Date(start+86400000);
 }
 private async recordTransfer(job:Job,result:OfficerTransferResult,queried:boolean){
  const deadline=this.checkTransferTime(job,result);
  const terminal=queried&&['SUCCESS','FAIL','CANCELLED'].includes(result.state);
  await this.locked(job,async c=>{
   const notices=await c.query('SELECT provider_bill_no,state FROM sharing_officer_transfer_notice WHERE order_id=$1',[job.order_id]);
   if(notices.rows.some(r=>r.provider_bill_no!==result.providerBillNo||(terminal&&r.state!==result.state)))
    throw new DomainError('WECHAT_OFFICER_TRANSFER_INVALID','转账回执不符',409);
   if(!terminal){
    const wait=result.state==='WAIT_USER_CONFIRM'&&+deadline>Date.now()&&!notices.rowCount;
    const pkg=wait?(result.packageInfo?sealSharingPayload(this.config,{package:result.packageInfo},
      'transfer-package:'+job.id):job.package_sealed):null;
    const review=wait&&!pkg&&job.submissions>=3;
    const issue=review?'PACKAGE_MISSING':+deadline<=Date.now()?'TRANSFER_OVERDUE':null;
    await c.query(`UPDATE sharing_profit_order SET provider_order_id=$2,transfer_state=$3,transfer_deadline=$4,
      package_sealed=$5,lease=NULL,issue=$6,query_only=query_only OR $7,
      next_at=clock_timestamp()+make_interval(secs=>$8) WHERE order_id=$1`,
     [job.order_id,result.providerBillNo,result.state,deadline,pkg,issue,review||+deadline<=Date.now(),
      !queried||notices.rowCount?5:wait?120:Math.min(1800,10*2**Math.min(8,job.attempts))]);
    if(!queried||job.transfer_state!==result.state||job.issue!==issue){
     await event(c,job,issue??(queried?'TRANSFER_'+result.state:'TRANSFER_ACCEPTED'),result.rawSha256);
     if(issue)console.error('CISME_SHARING_REVIEW_REQUIRED',issue);
    }
    return;
   }
   if(!job.member_id||!result.updatedAt)throw new Error('TRANSFER_RESULT_INCOMPLETE');
   const paid=result.state==='SUCCESS';
   await lockOfficerOrders(c,job.member_id);
   await c.query(`UPDATE sharing_profit_order SET state=$2,provider_order_id=$3,transfer_state=$4,
     transfer_deadline=$5,transfer_finished_at=$6,paid_at=$7,result_sha256=$8,issue=$9,lease=NULL,package_sealed=NULL
     WHERE order_id=$1`,[job.order_id,paid?'paid':'review',result.providerBillNo,result.state,deadline,result.updatedAt,
      paid?result.updatedAt:null,result.rawSha256,paid?null:result.failReason??result.state]);
   await event(c,job,'TRANSFER_'+result.state,result.rawSha256);
   if(paid)await this.book(c,job);
   else console.error('CISME_SHARING_REVIEW_REQUIRED','TRANSFER_'+result.state);
  });
 }
 // Terminal conflicts never re-enter the submission or accounting paths.
 // The append-only claim survives a crash and throttles concurrent workers.
 async recheckTransferConflict(){
  if(!this.transfer)return false;
  const job=await transaction(this.pool,async c=>{
   await c.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-transfer-conflict',0))");
   const row=(await c.query<Pick<Job,'id'|'order_id'|'receiver_sealed'|'out_order_no'|'net_cents'|
       'transfer_notify_url'|'started_at'|'transfer_deadline'|'provider_order_id'>>(`
     WITH checks AS (
       SELECT order_id,max(occurred_at) FILTER(WHERE event='TRANSFER_CONFLICT_QUERY') AS last_check
       FROM sharing_profit_event WHERE event IN ('TRANSFER_NOTICE_CONFLICT','TRANSFER_CONFLICT_QUERY')
       GROUP BY order_id HAVING bool_or(event='TRANSFER_NOTICE_CONFLICT')
     )
     SELECT w.id,w.order_id,w.receiver_sealed,w.out_order_no,w.net_cents,w.transfer_notify_url,
       w.started_at,w.transfer_deadline,COALESCE(w.provider_order_id,n.provider_bill_no) AS provider_order_id
      FROM checks JOIN sharing_profit_order w USING(order_id)
      JOIN commission_payment_inbox p ON p.id=w.payment_id AND p.app_id=$1 AND p.merchant_id=$2
      JOIN sharing_officer_transfer_notice n ON n.order_id=w.order_id AND n.state IS DISTINCT FROM w.transfer_state
      WHERE w.channel='merchant_transfer' AND w.state IN ('paid','review') AND w.submissions>0
       AND w.started_at>clock_timestamp()-interval '30 days'
       AND (checks.last_check IS NULL OR checks.last_check<=clock_timestamp()-interval '4 hours')
      ORDER BY checks.last_check NULLS FIRST,n.received_at,w.order_id LIMIT 1`,[this.profile.appId,this.profile.merchantId])).rows[0];
   if(row)await event(c,row,'TRANSFER_CONFLICT_QUERY');
   return row;
  });
  if(!job)return false;
  try{
   const result=await this.transfer.channel.queryOfficerTransfer(transferBinding(this.config,this.profile,job));
   this.checkTransferTime(job,result);
   await event(this.pool,job,'TRANSFER_CONFLICT_RESULT_'+result.state,result.rawSha256);
  }catch{
   await event(this.pool,job,'TRANSFER_CONFLICT_UNAVAILABLE');
   throw new Error('SHARING_TRANSFER_CONFLICT_UNAVAILABLE');
  }
  return true;
 }
 async runOne(){
  const job=await this.claim();
  if(!job)return false;
  try{
   if(job.channel==='merchant_transfer')await this.processTransfer(job);
   else if(job.state==='waiting')await this.submit(job);
   else {
    let result;
    try{result=await this.channel.queryProfitSharing(this.binding(job));}
    catch(error){
     // Only a signed order-not-found allows another attempt. Never generate a
     // replacement number, change recipients, or repeat a known rejection.
     if(job.agreement_version==='V2.0.4'&&error instanceof DomainError&&error.code==='WECHAT_PROFIT_SHARING_NOT_FOUND'&&
       !job.query_only&&!job.provider_order_id&&job.submissions<3&&job.attempts>=2&&job.issue==='NOT_FOUND'){
      await this.submit(job);
      return true;
     }
     throw error;
    }
    await this.record(job,result,true);
   }
  }catch(error){
   const code=error instanceof DomainError?error.code:'';
   const rejected=['WECHAT_OFFICER_TRANSFER_INVALID','WECHAT_OFFICER_TRANSFER_REJECTED','WECHAT_PROFIT_SHARING_REJECTED','WECHAT_PROFIT_SHARING_EMPTY','WECHAT_PROFIT_SHARING_INVALID'].includes(code);
   const issue=rejected||job.query_only?'QUERY_ONLY':
    ['WECHAT_OFFICER_TRANSFER_NOT_FOUND','WECHAT_PROFIT_SHARING_NOT_FOUND'].includes(code)?'NOT_FOUND':'UNKNOWN';
   await this.postpone(job,issue,rejected?3600:Math.min(3600,15*2**Math.min(job.attempts,8)));
   if(issue!=='NOT_FOUND')throw new Error('SHARING_PROFIT_'+issue);
  }
  return true;
 }
}
