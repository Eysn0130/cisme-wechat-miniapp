import {allocateReceipt,beginPayment,lockOfficerOrders,offsetPlan,payoutState,reconcilePayment,verifyRecovery} from './sharingPayout.js';
import {approveSharingOrderAttribution} from './sharingOfficerOrderAttribution.js';
import {randomUUID} from 'node:crypto';
import type {DbClient} from './db.js';
import {transaction} from './db.js';
import {memberAdministrationCapabilities,requireActiveMemberWithClient} from './authority.js';
import {SharingOfficerService,sharingOrderProjection,sharingOrderView,currentSharingPolicySql,officerPolicyView,verifiedSharingOrderSql} from './sharingOfficer.js';
import {sharingMemberCards,sharingReviewDetail,sharingReviewQueue} from './sharingOfficerReview.js';
import {sharingAdminCustomers} from './sharingOfficerCustomerAdmin.js';
import {sharingFail as fail,sharingId as id,sharingInt as int,sharingText as text,sharingMonth,sharingTax,csvCell} from './sharingOfficerPolicy.js';
import {pageLimit,pageScope,readPageCursor,finishPage} from './keysetPage.js';
import {sharingRefundCashSql,sharingV2Cutoff,sharingV2PaymentWindow} from './sharingOfficerV2.js';
type Row=Record<string,any>;
const v2AllocationSql=`EXISTS(SELECT 1 FROM sharing_settlement_allocation sa
 JOIN effective_commission_order_snapshot cs ON cs.order_id=sa.order_id WHERE sa.line_id=l.id AND cs.sharing_v2_application_version IS NOT NULL)`;

function lineView(r:Row,retired=false){return {id:r.id,batchId:r.batch_id,period:r.period,state:payoutState(r),version:r.version,
 offsetCents:Number(r.offset_cents),offsets:r.offset_plan,carryCents:Number(r.carry_cents),payoutStartedAt:r.payout_started_at,
 grossCents:Number(r.gross_cents),taxCents:r.tax_cents===null?null:Number(r.tax_cents),netCents:r.net_cents===null?null:Number(r.net_cents),
 taxNote:r.tax_note,reviewedAt:r.reviewed_at,paidAt:r.paid_at,paymentReference:r.payment_reference,createdAt:r.created_at,
 ...(!retired&&r.v2_allocation?{paymentWindow:sharingV2PaymentWindow(r.period)}:{})};}

export class SharingOfficerFinance {
 constructor(private service:SharingOfficerService){}
 async settlements(actorId:string|undefined,query:{cursor?:unknown;limit?:unknown;id?:string}={}){
  return transaction(this.service.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId),limit=pageLimit(query.limit),scope=pageScope(['officer-settlements',actor,query.id??'']),cursor=readPageCursor(query.cursor,scope);
   const rows=(await client.query(`SELECT l.*,l.created_at::text AS cursor_at,b.period,${v2AllocationSql} AS v2_allocation FROM sharing_settlement_line l
    JOIN sharing_settlement_batch b ON b.id=l.batch_id WHERE l.member_id=$1 AND ($2::uuid IS NULL OR l.id=$2)
    AND ($3::timestamptz IS NULL OR (l.created_at,l.id)<($3,$4::uuid)) ORDER BY l.created_at DESC,l.id DESC LIMIT $5`,
    [actor,query.id?id(query.id):null,cursor?.at??null,cursor?.id??null,limit+1])).rows;
   const page=finishPage(rows.map(r=>({...lineView(r,this.service.bankPayoutRetired),cursorAt:r.cursor_at})),limit,scope);
   return {...page,items:page.items.map(({cursorAt:_,...r})=>r)};
  },'REPEATABLE READ');
 }
 async management(actorId:string|undefined,query:{section?:string;cursor?:unknown;limit?:unknown;filter?:string;batchId?:string;lineId?:string;memberId?:string;version?:string;customerFilter?:string;orderId?:string}={}){
  return transaction(this.service.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId),authority=this.service.authority;
   const capabilities=await memberAdministrationCapabilities(client,authority.environment,actor);
   const canManage=capabilities.includes('member.manage'),canConfigure=capabilities.includes('commission.rate.manage'),
    canRead=capabilities.includes('commission.read'),canFinance=capabilities.includes('commission.settlement.approve');
   if(!canManage&&!canConfigure&&!canRead&&!canFinance)fail('CAPABILITY_REQUIRED','没有分享官管理权限',403);
   const section=query.section??'officers',limit=pageLimit(query.limit),scope=pageScope(['sharing-admin',actor,section==='officers'?'officers-by-event':section,query.filter??'',query.batchId??'',query.lineId??'',query.memberId??'',query.orderId??'']);
   const cursor=section==='customers'?null:readPageCursor(query.cursor,scope);
   const target=query.memberId?id(query.memberId).toLowerCase():null;
   const profile=capabilities.includes('member.profile.read'),canReadPoints=profile&&capabilities.includes('commerce.money.reconcile');
   const adjustCustomers=canManage&&profile&&(await this.service.customerAccess(client,actor)).adjustCustomers;
   const p=(await client.query(currentSharingPolicySql)).rows[0],result={memberId:actor,
    scope:{manage:canManage,customers:canManage&&profile,adjustCustomers,configure:canConfigure,read:canRead,finance:canFinance,
     profile,points:canReadPoints},
    policy:officerPolicyView(p,this.service.wechatProfitSharingEnabled,this.service.bankPayoutRetired,this.service.wechatOfficerTransferEnabled)};
   if(section==='customers'){
    await authority.requireWithClient(client,actor,'member.manage');
    await authority.requireWithClient(client,actor,'member.profile.read');
    if(canReadPoints)await authority.requireWithClient(client,actor,'commerce.money.reconcile');
    const officer=target??id(null),filter=query.customerFilter??'retained';
    const page=await sharingAdminCustomers(client,actor,officer,filter,limit,query.cursor);
    const cards=await sharingMemberCards(client,page.items.map(row=>row.id),{profile,points:canReadPoints},authority.environment);
    await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
     VALUES($1,'sharing.admin.customers.read','member',$2,'SHARING_RELATION_CONTROL',$3,$4)`,
     [`member:${actor}`,officer,{filter,count:page.items.length,points:canReadPoints},randomUUID()]);
    return {...result,...page,items:page.items.map(row=>({...row,...cards.get(row.id)}))};
   }
   if(section==='officers'||section==='officer-detail'){
    const detail=section==='officer-detail';
    if(!canManage&&(detail||!canRead))fail('CAPABILITY_REQUIRED','没有分享官资料查看权限',403);
    await authority.requireWithClient(client,actor,canManage?'member.manage':'commission.read');
    const points=!detail&&canReadPoints;
    const orders=detail&&profile&&capabilities.includes('commerce.order.read');
    const commission=detail&&profile&&(canRead||canFinance);
    if(profile)await authority.requireWithClient(client,actor,'member.profile.read');
    if(points)await authority.requireWithClient(client,actor,'commerce.money.reconcile');
    if(orders)await authority.requireWithClient(client,actor,'commerce.order.read');
    if(commission)await authority.requireWithClient(client,actor,canRead?'commission.read':'commission.settlement.approve');
    const access={profile,points,orders,commission};
    if(detail)return {...result,detail:await sharingReviewDetail(client,actor,target??id(null),int(Number(query.version),'申请版本',1,2_000_000_000),access,authority.environment)};
    return {...result,...await sharingReviewQueue(client,query.filter??'all',target,cursor,limit,scope,access,authority.environment)};
   }
   if(section==='policy'){
    if(!canConfigure)fail('CAPABILITY_REQUIRED','没有分享官规则管理权限',403);return result;
   }
   if(section==='orders'){
    if(!canRead&&!canFinance)fail('CAPABILITY_REQUIRED','没有佣金订单查看权限',403);
    await authority.requireWithClient(client,actor,canRead?'commission.read':'commission.settlement.approve');
    const rows=(await client.query(`${sharingOrderProjection} WHERE ${verifiedSharingOrderSql}
     AND ($1::timestamptz IS NULL OR (s.created_at,s.order_id)<($1,$2::uuid))
     AND ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM sharing_settlement_allocation a WHERE a.line_id=$4 AND a.order_id=s.order_id)) AND ($5::uuid IS NULL OR s.referrer_member_id=$5)
     AND ($6::uuid IS NULL OR s.order_id=$6)
     ORDER BY s.created_at DESC,s.order_id DESC LIMIT $3`,
     [cursor?.at??null,cursor?.id??null,limit+1,query.lineId?id(query.lineId):null,target,query.orderId?id(query.orderId):null])).rows;
    const page=finishPage(rows.map(r=>({...sharingOrderView(r,this.service.bankPayoutRetired),cursorAt:r.created_at.toISOString()})),limit,scope);
    return {...result,...page,items:page.items.map(({cursorAt:_,...r})=>r)};
   }
   if(section==='batches'){
    if(!canFinance)fail('CAPABILITY_REQUIRED','没有财务管理权限',403);
    const rows=(await client.query(`SELECT b.*,b.created_at::text AS cursor_at,
     (SELECT count(*)::int FROM sharing_settlement_line l WHERE l.batch_id=b.id AND l.state<>'voided') AS line_count
     FROM sharing_settlement_batch b WHERE ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.batch_id=b.id AND l.member_id=$4)) AND ($1::timestamptz IS NULL OR (b.created_at,b.id)<($1,$2::uuid))
     ORDER BY b.created_at DESC,b.id DESC LIMIT $3`,[cursor?.at??null,cursor?.id??null,limit+1,target])).rows;
    const page=finishPage(rows.map(r=>({id:r.id,cursorAt:r.cursor_at,period:r.period,lineCount:r.line_count,cutoffAt:r.cutoff_at})),limit,scope);
    return {...result,...page,items:page.items.map(({cursorAt:_,...r})=>r)};
   }
   if(section==='lines'){
    if(!canFinance)fail('CAPABILITY_REQUIRED','没有财务管理权限',403);
    const batchId=id(query.batchId),rows=(await client.query(`SELECT l.*,l.created_at::text AS cursor_at,b.period,o.referral_code,m.display_name,${v2AllocationSql} AS v2_allocation
     FROM sharing_settlement_line l JOIN sharing_settlement_batch b ON b.id=l.batch_id JOIN sharing_officer o ON o.member_id=l.member_id
     JOIN member m ON m.id=l.member_id WHERE l.batch_id=$1 AND ($5::uuid IS NULL OR l.member_id=$5) AND ($6::uuid IS NULL OR l.id=$6) AND ($2::timestamptz IS NULL OR (l.created_at,l.id)<($2,$3::uuid))
     ORDER BY l.created_at DESC,l.id DESC LIMIT $4`,[batchId,cursor?.at??null,cursor?.id??null,limit+1,target,query.lineId?id(query.lineId):null])).rows;
    const page=finishPage(rows.map(r=>({...lineView(r,this.service.bankPayoutRetired),memberId:r.member_id,displayName:r.display_name,referralCode:r.referral_code,operator:r.payout_by===actor,cursorAt:r.cursor_at})),limit,scope);
    return {...result,...page,items:page.items.map(({cursorAt:_,...r})=>r)};
   }
   fail('SHARING_SECTION_INVALID','分类无效',422);
  },'REPEATABLE READ');
 }
 async orderDetail(actorId:string|undefined,orderInput:string,management=false,query:{cursor?:unknown;limit?:unknown}={},principalId?:string){
  return transaction(this.service.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId),orderId=id(orderInput);
   const grants=management?await memberAdministrationCapabilities(client,this.service.authority.environment,actor):[];
   const finance=grants.includes('commission.settlement.approve');
   if(management&&!finance&&!grants.includes('commission.read'))fail('CAPABILITY_REQUIRED','没有佣金订单查看权限',403);
   const raw=(await client.query(`${sharingOrderProjection} WHERE s.order_id=$1 AND ${verifiedSharingOrderSql}
    AND ($2::boolean OR s.referrer_member_id=$3)`,[orderId,management,actor])).rows[0];
   if(!raw)fail('SHARING_ORDER_NOT_FOUND','推广订单不存在',404);
   let attributionReview: {reason:string}|undefined;
   if(finance&&raw.attribution_review_pending){
    await this.service.require(client,actor,'commission.settlement.approve');
    attributionReview=(await client.query<{reason:string}>(`SELECT c.reason FROM sharing_confirmed_order c
      JOIN sharing_relation_event e ON e.id=c.relation_event_id
      WHERE c.order_id=$1 AND $2 NOT IN(e.buyer_id,e.to_officer_id) AND c.approved_at IS NULL`,[orderId,actor])).rows[0];
   }
   const scope=pageScope(['sharing-movements',actor,orderId,management]),limit=pageLimit(query.limit),cursor=readPageCursor(query.cursor,scope);
   const records=(await client.query(`WITH records AS (
    SELECT e.id,e.occurred_at AS at,jsonb_build_object('kind',e.kind,'amountCents',e.amount_cents,'sourceFactId',e.source_fact_id) AS payload
     FROM commission_ledger_entry e WHERE e.order_id=$1
    UNION ALL SELECT i.id,i.finalized_at,jsonb_build_object('kind','refund_record','state',i.state,'merchandiseCents',${sharingRefundCashSql},'reference',i.out_refund_no)
     FROM commission_refund_intent i JOIN commerce_refund_amount a ON a.refund_intent_id=i.id
     JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=i.payment_inbox_id
     WHERE i.order_id=$1 AND i.state='succeeded'
    UNION ALL SELECT l.id,COALESCE(l.paid_at,l.created_at),jsonb_build_object('kind','payment_record','state',
      CASE WHEN l.state='reviewed' AND l.payout_unknown_at IS NOT NULL THEN 'unknown' WHEN l.state='reviewed' AND l.payout_by IS NOT NULL THEN 'paying' ELSE l.state END,'offsetCents',l.offset_cents,'period',b.period,'orderGrossCents',a.amount_cents,
     'settlementGrossCents',l.gross_cents,'settlementTaxCents',l.tax_cents,'settlementNetCents',l.net_cents,'paidAt',l.paid_at,'reference',l.payment_reference)
     FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id JOIN sharing_settlement_batch b ON b.id=l.batch_id WHERE a.order_id=$1
    UNION ALL SELECT r.id,r.recorded_at,jsonb_build_object('kind',CASE WHEN r.offset_line_id IS NULL AND r.offset_profit_id IS NULL THEN 'recovery_record' ELSE 'offset_record' END,'offsetCents',r.offset_cents,'amountCents',r.amount_cents,'receivedCents',r.received_cents,
     'taxAdjustmentCents',r.tax_adjustment_cents,'note',r.note,'reference',CASE WHEN r.offset_profit_id IS NULL THEN COALESCE((SELECT parent.reference FROM sharing_recovery parent WHERE parent.id=r.receipt_parent),r.reference) END) FROM sharing_recovery r WHERE r.order_id=$1
   ) SELECT id,at,at::text AS cursor_at,payload FROM records
    WHERE ($2::timestamptz IS NULL OR (at,id)<($2,$3::uuid)) ORDER BY at DESC,id DESC LIMIT $4`,[orderId,cursor?.at??null,cursor?.id??null,limit+1])).rows;
   const page=finishPage(records.map(r=>({id:r.id,cursorAt:r.cursor_at,at:r.at,...r.payload})),limit,scope);
   const owner=!management&&(raw.profit_channel!=='merchant_transfer'||!raw.transfer_confirmable||
    await this.service.ownsTransferConfirmation(client,actor,orderId,principalId));
   const view=sharingOrderView(raw,this.service.bankPayoutRetired,owner);
   if(!management&&view.profitSharing?.channel==='profit_sharing'){
    const requestDeadline=!view.profitSharing.requested&&view.profitSharing.state==='waiting'
     ?await this.service.profitRequestDeadline(client,actor,orderId,principalId):null;
    return {order:{...view,profitSharing:{...view.profitSharing,canRequest:Boolean(requestDeadline),...(requestDeadline?{requestDeadline}:{})}},...page,
     items:page.items.map(({cursorAt:_,...r})=>r)};
   }
   const retry=finance&&this.service.wechatProfitSharingEnabled&&view.profitSharing&&raw.profit_can_retry&&
    actor!==raw.buyer_member_id&&!(await client.query('SELECT 1 FROM effective_commission_order_snapshot WHERE order_id=$1 AND referrer_member_id=$2',[orderId,actor])).rowCount;
   return {order:retry?{...view,profitSharing:{...view.profitSharing,canRetry:true}}:view,...page,items:page.items.map(({cursorAt:_,...r})=>r),
    ...(management?{scope:{finance}}:{}),...(attributionReview?{attributionReview}:{})};
  },'REPEATABLE READ');
 }
 async command(actorId:string|undefined,key:string,action:string,input:Row){
  if(action==='approve_order_attribution')return this.service.command(actorId,key,action,input,
   (client,actor)=>approveSharingOrderAttribution(client,actor,input,key));
  if(!['prepare_month','review_line','void_line','begin_payment','mark_unknown','confirm_failure','record_payment','record_recovery','retry_profit'].includes(action))return this.service.adminCommand(actorId,key,action,input);
  return this.service.command(actorId,key,action,input,async(client,actor)=>{
   await this.service.require(client,actor,'commission.settlement.approve');
   await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
   await this.service.require(client,actor,'commission.settlement.approve');
   // Allow only cancellation of uncommitted reservations, verified
   // resolution of a prior lock, and recovery of previously paid amounts.
   if(this.service.bankPayoutRetired&&['prepare_month','review_line','begin_payment'].includes(action))
    fail('SHARING_BANK_RETIRED','已停止新增银行付款，历史未结佣金保留待核对',409);
   if(action==='retry_profit'){
    const orderId=id(input.orderId);
    if(!this.service.wechatProfitSharingEnabled||input.confirmed!==true||Object.keys(input).some(k=>!['orderId','confirmed'].includes(k)))
      fail('SHARING_RETRY_CONFIRMATION','请先确认分账核验信息');
    await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId]);
    const resumed=await client.query(`UPDATE sharing_profit_order w SET state='waiting',query_only=false,issue=NULL,
      attempts=0,next_at=clock_timestamp() FROM effective_commission_order_snapshot s,commission_payment_inbox p
      WHERE w.order_id=$1 AND s.order_id=w.order_id AND p.order_id=w.order_id AND p.state='applied'
       AND $2 NOT IN(s.buyer_member_id,s.referrer_member_id)
       AND w.channel='profit_sharing' AND w.state='review' AND w.submissions=0 AND w.started_at IS NULL AND w.issue='QUERY_ONLY'
       AND p.verified_paid_at+make_interval(days=>w.freeze_days)>clock_timestamp()+interval '1 minute'`,[orderId,actor]);
    if(!resumed.rowCount)fail('SHARING_RETRY_UNAVAILABLE','该订单不能重新发起，请核对原单');
    await client.query("INSERT INTO sharing_profit_event(order_id,event) VALUES($1,'FINANCE_RECHECK')",[orderId]);
    return {orderId,state:'waiting'};
   }
   if(action==='prepare_month')return this.prepare(client,actor,input);
   if(action==='record_recovery')return this.recovery(client,actor,input);
   const lineId=id(input.lineId),expected=int(input.expectedVersion,'结算版本',1,2_000_000_000);
   const owner=(await client.query('SELECT member_id FROM sharing_settlement_line WHERE id=$1',[lineId])).rows[0];
   if(owner)await lockOfficerOrders(client,owner.member_id);
   const line=(await client.query('SELECT * FROM sharing_settlement_line WHERE id=$1 FOR UPDATE',[lineId])).rows[0];
   if(!line||line.version!==expected)fail('VERSION_CONFLICT','结算记录已更新，请重新加载');
   if(line.member_id===actor)fail('SHARING_BENEFICIARY_REVIEW_FORBIDDEN','不能审核或登记自己的付款',403);
   if(line.payout_by||action==='record_payment'||action==='mark_unknown'||action==='confirm_failure')
    return lineView(await reconcilePayment(client,line,action,actor,input));
   if(action==='void_line'){
    if(!['prepared','reviewed'].includes(line.state))fail('SHARING_LINE_FINAL','该结算记录不能撤销');
    const reason=text(input.reason,'撤销依据',2,300);
    const updated=(await client.query("UPDATE sharing_settlement_line SET state='voided',payment_note=$2,version=version+1 WHERE id=$1 RETURNING *",[lineId,reason])).rows[0];return lineView(updated);
   }
   if(!['prepared','reviewed'].includes(line.state))fail('SHARING_LINE_FINAL','该结算记录不能再次处理');
   await this.validateLine(client,line);
   if(action==='begin_payment')return lineView(await beginPayment(client,line,actor,input));
   if(action!=='review_line')fail('SHARING_ACTION_INVALID','月结操作无效');
   if((await client.query("SELECT 1 FROM sharing_settlement_line WHERE member_id=$1 AND state='reviewed' AND id<>$2",[line.member_id,line.id])).rowCount)
    fail('SHARING_PREVIOUS_REVIEW','请先处理该分享官已审核的月结');
   const tax=sharingTax(Number(line.gross_cents),input.taxCents,input.taxNote);
   const budget=Number(line.gross_cents)-tax.taxCents;
   const plan=await offsetPlan(client,line.member_id,budget);
   const payee=(await client.query('SELECT * FROM sharing_payee WHERE member_id=$1 FOR SHARE',[line.member_id])).rows[0];
   if(!payee&&budget>plan.offset)fail('SHARING_PAYEE_MISSING','会员尚未提交收款资料');
   const updated=(await client.query(`UPDATE sharing_settlement_line SET state='reviewed',tax_cents=$2,tax_note=$3,
     reviewed_by=$4,reviewed_at=clock_timestamp(),payee_version=$5,payee_snapshot=$6,version=version+1,
     offset_cents=$7,offset_plan=$8,carry_cents=$9 WHERE id=$1 RETURNING *`,[lineId,tax.taxCents,tax.taxNote,actor,
     payee?.version??null,payee?.encrypted_payload??null,plan.offset,JSON.stringify(plan.entries),plan.carry])).rows[0];
   return lineView(updated);
  });
 }
 private async validateLine(client:DbClient,line:Row){
  const sources=(await client.query(`${sharingOrderProjection} JOIN sharing_settlement_allocation a ON a.order_id=s.order_id
   WHERE a.line_id=$1 AND NOT EXISTS(SELECT 1 FROM sharing_profit_order sp WHERE sp.order_id=s.order_id) AND ${verifiedSharingOrderSql} AND s.referrer_member_id=$2`,[line.id,line.member_id])).rows;
  const expected=(await client.query('SELECT count(*)::int AS n FROM sharing_settlement_allocation WHERE line_id=$1',[line.id])).rows[0].n;
  if(sources.length!==expected)fail('SHARING_SETTLEMENT_SOURCE_CHANGED','付款核验记录已变化，请重新核对');
  if(!sources.length)fail('SHARING_ALLOCATION_MISSING','结算来源缺失');
  for(const source of sources){const view=sharingOrderView(source);
   if(view.disputed||view.orderStatus!=='paid'||view.reservedRecoveryCents>0||view.outstandingRecoveryCents>0)
    fail('SHARING_SETTLEMENT_SOURCE_CHANGED','来源订单出现退款或售后，请撤销该明细后重新生成');}
 }
 private async prepare(client:DbClient,actor:string,input:Row){
  const now=(await client.query('SELECT clock_timestamp() AS at')).rows[0].at as Date,{period,cutoff}=sharingMonth(input.period,now);
  const v2Cutoff=sharingV2Cutoff(period);
  const batch=(await client.query(`INSERT INTO sharing_settlement_batch(period,cutoff_at,created_by) VALUES($1,$2,$3)
   ON CONFLICT(period) DO UPDATE SET period=EXCLUDED.period RETURNING *`,[period,cutoff,actor])).rows[0];
  // Work in bounded officer pages. Repeating prepare only picks unprepared officers.
  const owners=(await client.query(`SELECT DISTINCT s.referrer_member_id AS member_id FROM effective_commission_order_snapshot s
   WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce' AND s.created_at<$2
    AND NOT EXISTS(SELECT 1 FROM sharing_profit_order sp WHERE sp.order_id=s.order_id)
    AND NOT EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.batch_id=$1 AND l.member_id=s.referrer_member_id AND l.state<>'voided')
    AND EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='release'
      AND e.occurred_at<CASE WHEN s.sharing_v2_application_version IS NULL THEN $2 ELSE $4::timestamptz END)
    AND ($3::uuid IS NULL OR s.referrer_member_id>$3::uuid)
   ORDER BY s.referrer_member_id LIMIT 11`,[batch.id,cutoff,input.afterMemberId?id(input.afterMemberId):null,v2Cutoff])).rows;
  let created=0;const skipped:Array<{code:string;amountCents:number;reason:string}>=[];
  for(const owner of owners.slice(0,10)){
   await lockOfficerOrders(client,owner.member_id);
   const views=(await client.query(`${sharingOrderProjection} WHERE ${verifiedSharingOrderSql} AND s.referrer_member_id=$1
    AND s.created_at<$2 AND NOT EXISTS(SELECT 1 FROM sharing_profit_order sp WHERE sp.order_id=s.order_id)`,[owner.member_id,cutoff])).rows.map(row=>sharingOrderView(row));

   const allocations:Array<{orderId:string;amount:number}>=[];
   for(const row of views){
    if(row.disputed||row.orderStatus!=='paid'||row.availableCents<=0)continue;
    const release=(await client.query("SELECT 1 FROM commission_ledger_entry WHERE order_id=$1 AND kind='release' AND occurred_at<$2",[row.id,row.agreementVersion?v2Cutoff:cutoff])).rowCount;
    if(release)allocations.push({orderId:row.id,amount:row.availableCents});
   }
   const gross=allocations.reduce((sum,r)=>sum+r.amount,0);if(!gross)continue;
   if(!Number.isSafeInteger(gross)||gross>9_900_000_000)fail('SHARING_AMOUNT_INVALID','结算金额超出范围');
   const status=(await client.query(`SELECT EXISTS(SELECT 1 FROM sharing_payee WHERE member_id=$1) AS payee,
     EXISTS(SELECT 1 FROM sharing_settlement_line WHERE member_id=$1 AND state IN ('prepared','reviewed')) AS busy`,[owner.member_id])).rows[0];
   if(status.busy||(!status.payee&&(await offsetPlan(client,owner.member_id,gross)).offset<gross)){
    skipped.push({code:views[0]!.officerCode,amountCents:gross,reason:status.busy?'上期未完成':this.service.wechatProfitSharingEnabled?'历史未付款待核对':'缺收款资料'});continue;
   }
   const line=(await client.query(`INSERT INTO sharing_settlement_line(batch_id,member_id,gross_cents) VALUES($1,$2,$3) RETURNING id`,[batch.id,owner.member_id,gross])).rows[0];
   for(const a of allocations)await client.query('INSERT INTO sharing_settlement_allocation(line_id,order_id,amount_cents) VALUES($1,$2,$3)',[line.id,a.orderId,a.amount]);created++;
  }
  return {batchId:batch.id,period,created,hasMore:owners.length>10,afterMemberId:owners.length>10?owners[9]!.member_id:null,skipped};
 }
 private async recovery(client:DbClient,actor:string,input:Row){
  const orderId=id(input.orderId);await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId]);
  const row=(await client.query(`${sharingOrderProjection} WHERE s.order_id=$1 AND s.program='sharing_officer'`,[orderId])).rows[0];
  if(!row)fail('SHARING_ORDER_NOT_FOUND','推广订单不存在',404);
  const snapshot=(await client.query('SELECT referrer_member_id FROM effective_commission_order_snapshot WHERE order_id=$1',[orderId])).rows[0];
  if(!snapshot||snapshot.referrer_member_id===actor)fail('SHARING_BENEFICIARY_REVIEW_FORBIDDEN','不能登记自己的佣金回收',403);
  if(input.receivedConfirmed!==true)fail('SHARING_RECOVERY_CONFIRM_REQUIRED','请核对实收和税务凭证');
  if(input.combine===true)return allocateReceipt(client,actor,snapshot.referrer_member_id,orderId,input);
  const {amount,received,tax,reference,note}=await verifyRecovery(client,actor,orderId,snapshot.referrer_member_id,input);
  const result=(await client.query(`INSERT INTO sharing_recovery(order_id,amount_cents,received_cents,tax_adjustment_cents,note,reference,actor_id)
   VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,recorded_at`,[orderId,amount,received,tax,note,reference,actor])).rows[0];return {id:result.id,recordedAt:result.recorded_at,amountCents:amount,receivedCents:received,taxAdjustmentCents:tax};
 }
 async exportBatch(actorId:string|undefined,batchIdInput:string,query:{cursor?:unknown;limit?:unknown}={}){
  const batchId=id(batchIdInput),page=await this.management(actorId,{...query,section:'lines',batchId,limit:query.limit??50});
  const items='items' in page?page.items as Row[]:[];
  const headings=['结算明细编号','月份','分享官编号','税前佣金（元）','扣税（元）','历史抵扣（元）','本期实付（元）','结转（元）','原单及抵扣金额','状态','付款时间','付款流水号'];
  const csv='\uFEFF'+[headings,...items.map(r=>[r.id,r.period,r.referralCode,(r.grossCents/100).toFixed(2),r.taxCents===null?'':(r.taxCents/100).toFixed(2),r.state==='paid'?(r.offsetCents/100).toFixed(2):'',r.state==='paid'?(r.netCents/100).toFixed(2):'',r.state==='paid'?(r.carryCents/100).toFixed(2):'',r.state==='paid'?r.offsets.map((a:Row)=>a.orderNumber+' '+(a.amountCents/100).toFixed(2)).join(' | '):'',r.state,r.paidAt??'',r.paymentReference??''])].map(row=>row.map(csvCell).join(',')).join('\r\n');
  await this.service.pool.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
   VALUES($1,'sharing.settlement_export','sharing_settlement_batch',$2,$3,$4)`,[`member:${actorId}`,batchId,{rows:items.length},`sharing-export:${batchId}`]);
  return {csv,nextCursor:'nextCursor' in page?page.nextCursor:null,hasMore:'hasMore' in page?page.hasMore:false};
 }
}
