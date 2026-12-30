import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Capability } from '@cisme/contracts';
import { DomainError } from '@cisme/domain';
import { transaction, type DbClient } from './db.js';
import { AuthorityService, requireHistoricalMemberWithClient } from './authority.js';
import { finishPage, pageLimit, pageScope, readPageCursor } from './keysetPage.js';
import type { RefundCommandService } from './refundCommand.js';
import { allocateAftersaleClaim } from './aftersaleAllocation.js';
import { enqueue } from './outbox.js';
import { guardPickupAction, guardWarehousePickup, type AftersalePickup } from './aftersalePickup.js';
import { unverifiedWechatRefundSql, wechatComplaintSql } from './sharingOfficerV2.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY=/^[A-Za-z0-9._:-]{8,200}$/;
export const AFTERSALE_CAPABILITIES:Capability[]=['commerce.aftersale.review','commerce.return.receive','commerce.return.inspect'];
const actionCaps:Record<string,Capability>={request_info:'commerce.aftersale.review',reject:'commerce.aftersale.review',
  approve_return:'commerce.aftersale.review',send_return_instruction:'commerce.aftersale.review',
  approve_refund_without_return:'commerce.aftersale.review',request_refund:'commerce.aftersale.review',reopen_refund:'commerce.aftersale.review',
  resolve_old_route:'commerce.aftersale.review',
  receive_return:'commerce.return.receive',inspect_return:'commerce.return.inspect'};
const attentionFilters=['requested','instruction','old_route','receiving','inspection'] as const;
const stages=['review','returns','refunds','closed'] as const;
type Stage=typeof stages[number];
function stagePredicate(stage:Stage){
  const succeeded="EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.request_id=commerce_aftersale_case.refund_request_id AND i.state='succeeded')";
  if(stage==='review')return "state IN ('requested','need_info','awaiting_instruction')";
  if(stage==='returns')return "state IN ('awaiting_return','return_in_transit','return_received')";
  if(stage==='refunds')return `state IN ('quality_checked','refund_exception_approved','refund_pending') AND NOT (${succeeded})`;
  return `state IN ('rejected','cancelled') OR (state='refund_pending' AND ${succeeded})`;
}
type AttentionFilter=typeof attentionFilters[number];
function attentionFilter(value:unknown,management:boolean):AttentionFilter|null{
  if(value===undefined)return null;
  if(!management||typeof value!=='string'||!attentionFilters.includes(value as AttentionFilter))
    fail('AFTERSALE_FILTER_INVALID','售后筛选条件无效',422);
  return value as AttentionFilter;
}
function attentionCapability(filter:AttentionFilter):Capability{
  return filter==='receiving'?'commerce.return.receive':filter==='inspection'?'commerce.return.inspect':'commerce.aftersale.review';
}
function attentionPredicate(filter:AttentionFilter):string{
  if(filter==='requested')return "state='requested'";
  if(filter==='instruction')return "state='awaiting_instruction'";
  if(filter==='receiving')return "state='return_in_transit'";
  if(filter==='inspection')return "state='return_received'";
  return `state IN ('awaiting_return','return_in_transit') AND shipped_instruction_version IS NOT NULL
    AND route_review_outcome IS NULL AND (return_destination->>'version') ~ '^[0-9]+$'
    AND shipped_instruction_version < (return_destination->>'version')::integer`;
}
function fail(code:string,message:string,status=409):never{throw new DomainError(code,message,status);}
function id(value:unknown):string{if(typeof value!=='string'||!UUID.test(value))fail('AFTERSALE_ID_INVALID','售后编号无效',422);return value;}
function key(value:unknown):string{if(typeof value!=='string'||!KEY.test(value))fail('IDEMPOTENCY_KEY_INVALID','请求键无效',400);return value;}
function note(value:unknown):string{if(typeof value!=='string'||Array.from(value.trim()).length<3||Array.from(value.trim()).length>500||/[\u0000-\u0008\u000b-\u001f]/.test(value))fail('AFTERSALE_NOTE_INVALID','请填写 3 至 500 字的说明',422);return value.trim();}
function requestReason(value:unknown,noReason:boolean):string{
  if(noReason&&(value===undefined||value===''))return '';
  if(noReason&&typeof value==='string'&&!value.trim())return '';
  return note(value);
}
export function returnInstruction(input:Record<string,unknown>){
  const field=(name:string,min:number,max:number)=>{
    const raw=input[name];if(typeof raw!=='string'||raw.trim().length<min||raw.trim().length>max||/[\u0000-\u001f]/.test(raw))
      fail('RETURN_INSTRUCTION_INVALID','请完整填写本案退货收件信息',422);
    return raw.trim();
  };
  const recipientName=field('recipientName',1,80),phone=field('phone',7,20),region=field('region',2,100),address=field('address',5,300);
  const phoneDigits=phone.replace(/\D/g,'');
  if(!/^\+?[0-9]+(?:-[0-9]+)*$/.test(phone)||phoneDigits.length<7||phoneDigits.length>15)
    fail('RETURN_INSTRUCTION_INVALID','请填写可联系的收件电话',422);
  const freightPayer=input.freightPayer;
  if(!['merchant','member'].includes(String(freightPayer)))fail('RETURN_INSTRUCTION_INVALID','请确认本案运费承担方',422);
  const instructions=input.instructions===undefined?'':field('instructions',0,500);
  return {recipientName,phone,region,address,freightPayer:String(freightPayer),instructions};
}
export function configuredReturnWarehouse(raw: string | undefined) {
  if (!raw) return undefined;
  try {
    const fields: unknown = JSON.parse(raw);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error();
    return returnInstruction({ ...fields, freightPayer: 'merchant' });
  } catch {
    throw new Error('AFTERSALE_RETURN_WAREHOUSE_INVALID');
  }
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type CaseRow={id:string;order_id:string;member_id:string;kind:string;state:string;reason:string;lines:unknown[];
  amount_cents:string;version:number;request_hash:string;claim_basis:string;support_conversation_id:string|null;return_destination:unknown;return_carrier:string|null;
  return_tracking:string|null;shipped_instruction_version:number|null;quality_result:string|null;refund_request_id:string|null;created_at:Date;updated_at:Date;
  route_review_outcome:string|null;route_reviewed_at:Date|null;
  exception_kind:string|null;exception_evidence_reference:string|null;exception_approved_by:string|null;exception_approved_at:Date|null};
type CaseConversation={id:string;status:string;next_sequence:string};
function unshippedRefundEligible(row:CaseRow,order:{status:string;transaction_source_kind:string;has_shipment:boolean}|undefined){
  return Boolean(order?.status==='paid'&&order.transaction_source_kind==='verified_commerce'&&!order.has_shipment
    &&['requested','need_info','awaiting_instruction','awaiting_return'].includes(row.state)
    &&row.shipped_instruction_version===null&&!row.return_tracking&&!row.exception_kind&&!row.refund_request_id);
}
function refundEligible(row:CaseRow,order:{status:string;transaction_source_kind:string;has_shipment:boolean}|undefined){
  return Boolean(order?.status==='paid'&&order.transaction_source_kind==='verified_commerce'&&!row.refund_request_id
    &&(unshippedRefundEligible(row,order)||row.state==='refund_exception_approved'
      ||row.kind==='return_refund'&&row.state==='quality_checked'));
}

/** Return receipt, inspection, stock movement and refund are separate facts. */
export class AftersaleService{
  constructor(private readonly pool:pg.Pool,private readonly authority:AuthorityService,
    private readonly wholeRefundBeforeDispatch=false,
    private readonly returnWarehouse?: ReturnType<typeof returnInstruction>,
    private readonly pickup?:AftersalePickup){}
  private async shipped(client:DbClient,orderId:string){
    return Boolean((await client.query(`SELECT 1 FROM commerce_shipment WHERE order_id=$1
      UNION ALL SELECT 1 FROM commerce_shipping_sync WHERE order_id=$1`,[orderId])).rowCount);
  }
  private async wholeRefundAmount(client:DbClient,orderId:string){
    const row=(await client.query<{remainder:string}>(`SELECT o.total_cents-COALESCE((
      SELECT sum(a.gross_cents) FROM commission_refund_intent i
      JOIN commerce_refund_amount a ON a.refund_intent_id=i.id
      WHERE i.order_id=o.id AND i.state='succeeded'),0) AS remainder FROM commerce_order o WHERE o.id=$1`,[orderId])).rows[0];
    return Number(row?.remainder);
  }
  private async management(client:DbClient,memberId:string|undefined,cap?:Capability){
    if(cap){await this.authority.requireWithClient(client,memberId,cap);return;}
    // Lock the actual grant selected, including its post-wait expiry check.
    for(const capability of AFTERSALE_CAPABILITIES){
      try{await this.authority.requireWithClient(client,memberId,capability);return;}
      catch(error){if(!(error instanceof DomainError)||error.code!=='CAPABILITY_REQUIRED')throw error;}
    }
    fail('CAPABILITY_REQUIRED','当前账号没有售后处理权限',403);
  }
  private async caseConversation(client:DbClient,owner:string){
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`support-member:${owner}`]);
    return (await client.query<CaseConversation>(
      'SELECT id,status,next_sequence FROM support_conversation WHERE member_id=$1 FOR UPDATE',[owner])).rows[0]
      ??(await client.query<CaseConversation>(`INSERT INTO support_conversation(member_id,status) VALUES($1,'waiting_human')
        RETURNING id,status,next_sequence`,[owner])).rows[0]!;
  }
  private async notifyDecision(client:DbClient,conversationId:string,row:CaseRow,body:string){
    const conversation=(await client.query<CaseConversation>(
      'SELECT id,status,next_sequence FROM support_conversation WHERE id=$1 AND member_id=$2 FOR UPDATE',
      [conversationId,row.member_id])).rows[0];
    if(!conversation)fail('AFTERSALE_SUPPORT_LINK_REQUIRED','原客服会话不可用，请刷新后重试');
    const order=(await client.query<{order_number:string}>('SELECT order_number FROM commerce_order WHERE id=$1',[row.order_id])).rows[0]!;
    const message=(await client.query<{id:string;created_at:Date}>(`INSERT INTO support_message
      (conversation_id,sequence,sender_type,sender_principal_id,body,content_type,retention_purpose,client_message_id)
      VALUES($1,$2,'system','system:aftersale',$3,'system','transaction',$4) RETURNING id,created_at`,
      [conversation.id,conversation.next_sequence,`订单尾号 ${order.order_number.slice(-4)}\n${body}`,`aftersale-decision:${row.id}:v${row.version}`])).rows[0]!;
    const updated=(await client.query<{version:number}>(`UPDATE support_conversation SET next_sequence=next_sequence+1,
      member_unread_count=member_unread_count+1,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version`,
      [conversation.id])).rows[0]!;
    await enqueue(client,{eventType:'support.message.created.v1',aggregateType:'support_conversation',aggregateId:conversation.id,
      aggregateVersion:updated.version,businessKey:`support-message:${message.id}`,
      payload:{conversationId:conversation.id,messageId:message.id,senderType:'system',sequence:Number(conversation.next_sequence)},occurredAt:message.created_at});
  }
  private async view(client:DbClient,row:CaseRow,operator?:string,canIssueInstruction=false){
    const refund=row.refund_request_id?(await client.query(`SELECT r.state,r.version AS review_version,r.decided_at,i.state AS refund_state,
      i.submission_state,i.execution_kind,i.finalized_at,i.submission_last_error_code,
      COALESCE(i.state='prepared' AND i.submission_quarantined_at IS NOT NULL,false) AS submission_held,
      EXISTS(SELECT 1 FROM commission_refund_inbox f
        WHERE f.refund_intent_id=i.id AND f.state='exception' AND f.quarantined_at IS NOT NULL) AS inbox_held
      FROM commerce_refund_request r
      LEFT JOIN commission_refund_intent i ON i.request_id=r.id WHERE r.id=$1`,[row.refund_request_id])).rows[0]:null;
    const order=(await client.query<{order_number:string;status:string;transaction_source_kind:string;has_shipment:boolean;refund_beneficiary:boolean;merchant_return_freight:boolean;product_images:Record<string,{productCode:string;image:string}>}>(`SELECT o.order_number,o.status,o.transaction_source_kind,
      COALESCE(o.fulfillment_policy #>> '{returnFreight,noReason}'='merchant_reasonable_cost',false) AS merchant_return_freight,
      (SELECT jsonb_object_agg(l.id, jsonb_build_object('productCode',l.product_code,'image',l.image_path))
        FROM commerce_order_line l WHERE l.order_id=o.id) AS product_images,
      (EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id) OR
       EXISTS(SELECT 1 FROM commerce_shipping_sync s WHERE s.order_id=o.id)) AS has_shipment,
      EXISTS(SELECT 1 FROM effective_commission_order_snapshot p WHERE p.order_id=o.id AND p.referrer_member_id=$2) AS refund_beneficiary
      FROM commerce_order o WHERE o.id=$1`,[row.order_id,operator??null])).rows[0];
    const partialBeforeDispatch=Boolean(operator&&this.wholeRefundBeforeDispatch&&unshippedRefundEligible(row,order)
      &&Number(row.amount_cents)!==await this.wholeRefundAmount(client,row.order_id));
    const restocked=row.quality_result==='sellable'?(await client.query<{quantity:number}>(`
      SELECT COALESCE(sum(delta),0)::integer AS quantity FROM catalog_inventory_adjustment
      WHERE adjusted_by='system:aftersale-restock' AND idempotency_key LIKE $1`,[`return:${row.id}:%`])).rows[0]?.quantity??0:0;
    const rejectionReason=row.state==='rejected'?(await client.query<{note:string}>(`SELECT note FROM commerce_aftersale_event
      WHERE case_id=$1 AND action='reject' ORDER BY case_version DESC LIMIT 1`,[row.id])).rows[0]?.note:undefined;
    // Older mini program packages use canReview to hide all actions on the buyer's own case.
    return {id:row.id,orderId:row.order_id,orderNumber:order?.order_number??'',
      fulfillment:{state:order?.has_shipment?'shipped':'unshipped',canRefundWithoutReturn:unshippedRefundEligible(row,order)},
      ...(operator?{canReview:true,canStartRefund:!partialBeforeDispatch&&refundEligible(row,order),
        ...(partialBeforeDispatch?{partialBeforeDispatch:true}:{}),
        refundApprovalAllowed:(!row.exception_kind||row.member_id!==operator)&&row.exception_approved_by!==operator&&!order?.refund_beneficiary}:{}),
      kind:row.kind,state:row.state,reason:row.reason,claimBasis:row.claim_basis,
      ...(rejectionReason?{rejectionReason}:{}),
      ...(canIssueInstruction && row.kind==='return_refund' && ['requested','awaiting_instruction','awaiting_return'].includes(row.state)
        ? { merchantReturnFreight:order?.merchant_return_freight??false,
            defaultReturnWarehouse: this.returnWarehouse??null } : {}),
      supportConversationId:row.support_conversation_id,requestedAt:row.created_at,
      lines:(row.lines as Array<{lineId:string}>).map(line=>({...line,...order?.product_images?.[line.lineId]})),
      amountCents:Number(row.amount_cents),version:row.version,returnDestination:row.return_destination?((d:any)=>({version:d.version,recipientName:d.recipientName,phone:d.phone,region:d.region??'',address:d.address,freightPayer:d.freightPayer??'to_be_confirmed',instructions:d.instructions??''}))(row.return_destination):null,
      returnCarrier:row.return_carrier,returnTracking:row.return_tracking,
      shippedInstructionVersion:row.shipped_instruction_version,
      returnRouteReviewRequired:['awaiting_return','return_in_transit'].includes(row.state)&&row.route_review_outcome===null&&row.shipped_instruction_version!==null&&
        row.shipped_instruction_version<Number((row.return_destination as {version?:number}|null)?.version??0),
      routeReviewOutcome:row.route_review_outcome,routeReviewedAt:row.route_reviewed_at,
      qualityResult:row.quality_result,
      exceptionResolution:row.exception_kind?{kind:row.exception_kind,evidenceReference:row.exception_evidence_reference,
        approvedAt:row.exception_approved_at}:null,
      refundRequestId:row.refund_request_id,refund:refund?{reviewState:refund.state,channelState:refund.refund_state??null,
        submissionState:refund.submission_state??null,executionKind:refund.execution_kind??null,
        requiresAttention:refund.submission_held||refund.inbox_held||refund.refund_state==='abnormal',
        ...(operator&&refund.submission_held&&refund.submission_last_error_code==='WECHAT_REFUND_BALANCE_INSUFFICIENT'
          ?{submissionIssue:'balance_insufficient' as const}:{}),
        approvedAt:refund.state==='approved'?refund.decided_at??null:null,
        completedAt:refund.refund_state==='succeeded'?refund.finalized_at??null:null,
        ...(operator?{reviewVersion:refund.review_version}:{})}:null,
      resolved:refund?.refund_state==='succeeded',
      inventoryStatus:restocked>0?'restocked':'separate_ledger_required',...(restocked>0?{restockedQuantity:restocked}:{}),
      createdAt:row.created_at,updatedAt:row.updated_at};
  }
  private async event(client:DbClient,row:CaseRow,actor:string,action:string,why:string,from:string|null,k:string,fingerprint:string){
    await client.query(`INSERT INTO commerce_aftersale_event(case_id,actor_member_id,action,note,from_state,to_state,case_version,idempotency_key,request_hash,refund_request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[row.id,actor,action,why,from,row.state,row.version,k,fingerprint,row.refund_request_id]);
    await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
      VALUES($1,$2,'commerce_aftersale_case',$3,$4,$5)`,[`member:${actor}`,`commerce.aftersale.${action}`,row.id,
      {state:row.state,version:row.version},`aftersale:${row.id}:${row.version}`]);
  }
  async availability(memberId:string|undefined,orderInput:string,closedRights=false){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const orderId=id(orderInput);
    return transaction(this.pool,async client=>{
      await requireHistoricalMemberWithClient(client,memberId,closedRights);
      const order=(await client.query('SELECT status,transaction_source_kind FROM commerce_order WHERE id=$1 AND member_id=$2',[orderId,memberId])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND','订单不存在',404);
      if(order.status!=='paid'||order.transaction_source_kind!=='verified_commerce')
        fail('AFTERSALE_PAYMENT_REQUIRED','仅已核验支付的订单可申请售后',409);
      const lines=(await client.query<{id:string;quantity:number}>(
        'SELECT id,quantity FROM commerce_order_line WHERE order_id=$1 ORDER BY line_number',[orderId])).rows;
      const prior=(await client.query<{lines:Array<{lineId:string;quantity:number}>}>(`SELECT c.lines FROM commerce_aftersale_case c
        JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
        WHERE c.order_id=$1 AND i.state='succeeded'`,[orderId])).rows.flatMap(row=>row.lines);
      const used=new Map<string,number>();for(const item of prior)used.set(item.lineId,(used.get(item.lineId)??0)+Number(item.quantity));
      const shipped=await this.shipped(client,orderId),requiresWholeOrder=this.wholeRefundBeforeDispatch&&!shipped;
      return {orderId,fulfillmentState:shipped?'shipped':'unshipped',...(requiresWholeOrder?{requiresWholeOrder:true}:{}),
        lines:lines.map(line=>({lineId:line.id,remainingQuantity:Math.max(0,line.quantity-(used.get(line.id)??0))}))};
    });
  }
  async request(memberId:string|undefined,orderInput:string,kInput:string,input:Record<string,unknown>,closedRights=false){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const orderId=id(orderInput),k=key(kInput),kind=input.kind,claimBasis=input.claimBasis===undefined?'other':String(input.claimBasis);
    if(kind!=='refund_only'&&kind!=='return_refund')fail('AFTERSALE_KIND_INVALID','请选择仅退款或退货退款',422);
    if(!['other','no_reason','quality','wrong_item','missing_item','delivery_issue'].includes(claimBasis)
      ||claimBasis==='no_reason'&&kind!=='return_refund')fail('AFTERSALE_CLAIM_BASIS_INVALID','请选择适用的售后情形',422);
    const why=requestReason(input.reason,claimBasis==='no_reason');
    const selection=input.lines===undefined?null:Array.isArray(input.lines)?input.lines.map(value=>{
      if(!value||typeof value!=='object')fail('AFTERSALE_SELECTION_INVALID','请选择商品及数量',422);
      const line=value as Record<string,unknown>;
      if(typeof line.lineId!=='string'||!UUID.test(line.lineId)||!Number.isSafeInteger(line.quantity)||Number(line.quantity)<1)
        fail('AFTERSALE_SELECTION_INVALID','请选择商品及数量',422);
      return {lineId:line.lineId,quantity:Number(line.quantity)};
    }).sort((a,b)=>a.lineId.localeCompare(b.lineId)):fail('AFTERSALE_SELECTION_INVALID','请选择商品及数量',422);
    const fingerprint=hash({orderId,kind,why,claimBasis,selection});
    return transaction(this.pool,async client=>{
      await requireHistoricalMemberWithClient(client,memberId,closedRights);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`aftersale:${memberId}:${k}`]);
      const replay=(await client.query<CaseRow>('SELECT * FROM commerce_aftersale_case WHERE member_id=$1 AND idempotency_key=$2',[memberId,k])).rows[0];
      if(replay){if(replay.request_hash!==fingerprint)fail('IDEMPOTENCY_CONFLICT','请求键对应不同售后内容');return this.view(client,replay);}
      if((await client.query('SELECT 1 FROM commerce_aftersale_event WHERE actor_member_id=$1 AND idempotency_key=$2',[memberId,k])).rowCount)fail('IDEMPOTENCY_CONFLICT','请求键已用于其他售后操作');
      const order=(await client.query('SELECT * FROM commerce_order WHERE id=$1 AND member_id=$2 FOR UPDATE',[orderId,memberId])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND','订单不存在',404);
      if(order.status!=='paid'||order.transaction_source_kind!=='verified_commerce'||!(await client.query("SELECT 1 FROM commission_payment_inbox WHERE order_id=$1 AND state='applied'",[orderId])).rowCount)
        fail('AFTERSALE_PAYMENT_REQUIRED','仅已核验支付的订单可申请售后');
      if((await client.query(`SELECT 1 FROM commission_refund_intent
        WHERE order_id=$1 AND request_id IS NULL AND state<>'closed'`,[orderId])).rowCount)
        fail('AFTERSALE_EXISTING_REFUND','本单已有平台退款，请联系客服核对原记录');
      if((await client.query(`SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
        WHERE c.order_id=$1 AND c.state NOT IN ('cancelled','rejected')
          AND NOT (c.state='refund_pending' AND COALESCE(i.state='succeeded',false))`,[orderId])).rowCount)
        fail('AFTERSALE_ACTIVE_CASE','本单已有售后案件，请在原案件中继续');
      if((await client.query(`SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
        LEFT JOIN commerce_aftersale_case c ON c.refund_request_id=r.id
        WHERE r.order_id=$1 AND (r.state='requested' OR r.state='approved' AND
          (i.id IS NULL OR i.state NOT IN ('closed','succeeded') OR c.id IS NULL))`,[orderId])).rowCount)
        fail('AFTERSALE_EXISTING_REFUND','本单已有退款事实，请先核对原退款');
      // Dispatch takes the same order lock. A refund-only case created after
      // handoff cannot reach its refund command; direct the buyer to the
      // return path before recording a case that an operator cannot finish.
      const shipped=await this.shipped(client,orderId);
      if(kind==='refund_only'&&!['delivery_issue','missing_item'].includes(claimBasis)&&shipped)
        fail('AFTERSALE_RETURN_REQUIRED','本单已登记交寄，请选择退货退款；未收到或漏发请选相应问题类型');
      const lines=(await client.query('SELECT id,product_name,sku_label,quantity,line_total_cents,credit_tender_cents FROM commerce_order_line WHERE order_id=$1 ORDER BY line_number',[orderId])).rows;
      if(!lines.length)fail('AFTERSALE_LINES_MISSING','商品事实缺失，请联系在线客服');
      const prior=(await client.query<{lines:Array<{lineId:string;quantity:number;amountCents:number;
        cashRefundCents:number;creditRefundCents:number;eligibleCashRefundCents:number;
        otherCashRefundCents:number;allocationPolicyVersion?:string}>}>(`SELECT c.lines FROM commerce_aftersale_case c
        JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
        WHERE c.order_id=$1 AND i.state='succeeded' ORDER BY c.created_at,c.id`,[orderId])).rows.flatMap(row=>row.lines);
      if(prior.some(line=>[line.amountCents,line.cashRefundCents,line.creditRefundCents,
        line.eligibleCashRefundCents,line.otherCashRefundCents].some(value=>value===undefined)))
        fail('AFTERSALE_PRIOR_COMPONENT_MISSING','历史退款组成缺失，请联系售后核对',409);
      const eligible=Number((await client.query<{cash_merchandise_cents:string}>(
        'SELECT cash_merchandise_cents FROM effective_commission_order_snapshot WHERE order_id=$1',[orderId])).rows[0]?.cash_merchandise_cents??0);
      const allocation=allocateAftersaleClaim({lines,shippingCents:Number(order.shipping_cents),eligibleCashCents:eligible,
        prior:prior.map(line=>({lineId:line.lineId,quantity:Number(line.quantity),amountCents:line.amountCents,
          cashRefundCents:line.cashRefundCents,creditRefundCents:line.creditRefundCents,
          eligibleCashRefundCents:line.eligibleCashRefundCents,otherCashRefundCents:line.otherCashRefundCents})),selected:selection});
      if(this.wholeRefundBeforeDispatch&&!shipped&&allocation.amountCents!==await this.wholeRefundAmount(client,orderId))
        fail('AFTERSALE_WHOLE_ORDER_REQUIRED','未交寄订单请对全部未退款商品申请退款',422);
      if(allocation.amountCents<1||allocation.cashRefundCents<0||
        allocation.cashRefundCents===0&&allocation.creditRefundCents!==allocation.amountCents)
        fail('AFTERSALE_REFUND_COMPONENT_INVALID','本次商品金额与原支付组成不一致，请联系客服核对',409);
      const labels=new Map(lines.map(line=>[line.id,line]));
      const claimLines=allocation.lines.map((line,index)=>({...line,
        productName:labels.get(line.lineId)!.product_name,skuLabel:labels.get(line.lineId)!.sku_label,
        shippingRefundCents:index===0?allocation.shippingRefundCents:0}));
      // The case, support association, message and durable notification event
      // commit together. A later delivery/transport failure cannot erase the case.
      const conversation=await this.caseConversation(client,memberId);
      const row=(await client.query<CaseRow>(`INSERT INTO commerce_aftersale_case(order_id,member_id,kind,reason,lines,amount_cents,idempotency_key,request_hash,claim_basis,support_conversation_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[orderId,memberId,kind,why,JSON.stringify(claimLines),allocation.amountCents,k,fingerprint,claimBasis,conversation.id])).rows[0]!;
      await this.event(client,row,memberId,'request',why||'七日无理由退货申请',null,k,fingerprint);
      const message=(await client.query<{id:string;created_at:Date}>(`INSERT INTO support_message
        (conversation_id,sequence,sender_type,sender_principal_id,body,content_type,client_message_id)
        VALUES($1,$2,'system','system:aftersale',$3,'system',$4) RETURNING id,created_at`,
        [conversation.id,conversation.next_sequence,'售后申请已收到，客服会继续处理。',`aftersale-request:${row.id}`])).rows[0]!;
      const support=(await client.query<{version:number}>(`UPDATE support_conversation SET next_sequence=next_sequence+1,
        team_unread_count=team_unread_count+1,status=CASE WHEN status IN ('resolved','ai_active') THEN 'waiting_human' ELSE status END,
        current_handler_principal_id=CASE WHEN status='resolved' THEN NULL ELSE current_handler_principal_id END,
        resolved_at=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version`,[conversation.id])).rows[0]!;
      await enqueue(client,{eventType:'support.message.created.v1',aggregateType:'support_conversation',aggregateId:conversation.id,
        aggregateVersion:support.version,businessKey:`support-message:${message.id}`,
        payload:{conversationId:conversation.id,messageId:message.id,senderType:'system',sequence:Number(conversation.next_sequence)},occurredAt:message.created_at});
      return this.view(client,row);
    },'SERIALIZABLE');
  }
  async list(memberId:string|undefined,query:{orderId?:string;limit?:string;cursor?:string;attention?:string;stage?:string}={},management=false,closedRights=false){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    if(query.stage!==undefined&&(!management||!stages.includes(query.stage as Stage)))fail('AFTERSALE_FILTER_INVALID','售后筛选条件无效',422);
    const stage=query.stage as Stage|undefined;
    const orderId=query.orderId?id(query.orderId):null,filter=attentionFilter(query.attention,management),limit=pageLimit(query.limit),
      scope=pageScope(['aftersale',memberId,String(management),orderId,filter,...(stage?[stage]:[])]),cursor=readPageCursor(query.cursor,scope);
    return transaction(this.pool,async client=>{
      if(management)await this.management(client,memberId,filter?attentionCapability(filter):undefined);else await requireHistoricalMemberWithClient(client,memberId,closedRights);
      const rows=(await client.query<CaseRow & {cursor_at:string}>(`SELECT *,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
        FROM commerce_aftersale_case WHERE ($1::boolean OR member_id=$2)
        ${filter?`AND (${attentionPredicate(filter)})`:''}
        ${stage?`AND (${stagePredicate(stage)})`:''}
        AND ($3::uuid IS NULL OR order_id=$3) AND ($4::timestamptz IS NULL OR (created_at,id)<($4::timestamptz,$5::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $6`,[management,memberId,orderId,cursor?.at??null,cursor?.id??null,limit+1])).rows;
      const page=finishPage(await Promise.all(rows.map(async row=>({...await this.view(client,row,management?memberId:undefined),
        cursorAt:row.cursor_at}))),limit,scope);
      if(!management)return page;
      const total=(await client.query<{n:number}>(`SELECT count(*)::int AS n FROM commerce_aftersale_case
        WHERE ($1::uuid IS NULL OR order_id=$1) ${filter?`AND (${attentionPredicate(filter)})`:''}
        ${stage?`AND (${stagePredicate(stage)})`:''}`,[orderId])).rows[0]?.n??0;
      return {...page,totalCount:total};
    },'REPEATABLE READ');
  }
  async detail(memberId:string|undefined,caseInput:string,management=false,closedRights=false){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const caseId=id(caseInput);
    return transaction(this.pool,async client=>{
      if(management)await this.management(client,memberId);else await requireHistoricalMemberWithClient(client,memberId,closedRights);
      const row=(await client.query<CaseRow>('SELECT * FROM commerce_aftersale_case WHERE id=$1 AND ($2::boolean OR member_id=$3)',[caseId,management,memberId])).rows[0];
      if(!row)fail('AFTERSALE_NOT_FOUND','售后案件不存在',404);
      let canIssueInstruction=false;
      if(management && ['requested','awaiting_instruction','awaiting_return'].includes(row.state) && row.kind==='return_refund'){
        try {
          await this.authority.requireWithClient(client,memberId,'commerce.aftersale.review');
          canIssueInstruction=true;
        } catch(error) {
          if(!(error instanceof DomainError)||error.code!=='CAPABILITY_REQUIRED')throw error;
        }
      }
      const events=(await client.query(`SELECT action,note,from_state AS "fromState",to_state AS "toState",case_version AS "version",refund_request_id AS "refundRequestId",created_at AS "createdAt"
        FROM commerce_aftersale_event WHERE case_id=$1 ORDER BY case_version DESC LIMIT 101`,[caseId])).rows;
      const instructions=(await client.query<{version:number;recipient_name:string;phone:string;region:string;address:string;freight_payer:string;instructions:string;issued_at:Date}>(
        `SELECT version,recipient_name,phone,region,address,freight_payer,instructions,issued_at
         FROM commerce_aftersale_return_instruction WHERE case_id=$1 ORDER BY version DESC`,[caseId])).rows;
      return {...await this.view(client,row,management?memberId:undefined,canIssueInstruction),
        ...(this.pickup?{jdPickup:await this.pickup.view(client,row)}:{}),events:events.slice(0,100).reverse(),historyTruncated:events.length>100,
        returnInstructionHistory:instructions.map(item=>({version:item.version,recipientName:item.recipient_name,
          phone:item.phone,region:item.region,address:item.address,freightPayer:item.freight_payer,
          instructions:item.instructions,issuedAt:item.issued_at}))};
    },'REPEATABLE READ');
  }
  async contact(memberId:string|undefined,caseInput:string,traceId:string){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const caseId=id(caseInput);
    return transaction(this.pool,async client=>{
      await this.management(client,memberId,'commerce.aftersale.review');
      await this.authority.requireWithClient(client,memberId,'support.read');
      await this.authority.requireWithClient(client,memberId,'support.reply');
      const row=(await client.query<CaseRow>('SELECT * FROM commerce_aftersale_case WHERE id=$1 FOR UPDATE',[caseId])).rows[0];
      if(!row)fail('AFTERSALE_NOT_FOUND','售后记录不存在',404);
      if(row.refund_request_id&&(await client.query(
        "SELECT 1 FROM commission_refund_intent WHERE request_id=$1 AND state='succeeded'",[row.refund_request_id])).rowCount)
        fail('AFTERSALE_CASE_CLOSED','这笔售后已经办结');
      const conversation=await this.caseConversation(client,row.member_id);
      if(row.support_conversation_id&&row.support_conversation_id!==conversation.id)
        fail('AFTERSALE_SUPPORT_LINK_REQUIRED','原客服会话不可用，请刷新后重试');
      if(conversation.status==='resolved'||conversation.status==='ai_active'){
        await this.authority.requireWithClient(client,memberId,'support.assign');
        await client.query(`UPDATE support_conversation SET status='waiting_human',current_handler_principal_id=NULL,
          resolved_at=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[conversation.id]);
        await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,before_state,after_state,trace_id)
          VALUES($1,'support.conversation.reopen_for_aftersale','support_conversation',$2,$3,$4,$5)`,
          [`member:${memberId}`,conversation.id,{status:conversation.status},{status:'waiting_human',caseId},traceId]);
      }
      return {caseId,orderId:row.order_id,conversationId:conversation.id};
    });
  }
  async forConversation(memberId:string|undefined,conversationInput:string,caseInput?:string){
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const conversationId=id(conversationInput),caseId=caseInput===undefined?null:id(caseInput);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,memberId,'support.read');
      await this.authority.requireWithClient(client,memberId,'commerce.aftersale.review');
      const rows=(await client.query<CaseRow>(`SELECT c.* FROM commerce_aftersale_case c
        JOIN support_conversation s ON s.member_id=c.member_id
        WHERE s.id=$1 AND (c.support_conversation_id=s.id OR c.support_conversation_id IS NULL)
        AND ($2::uuid IS NULL OR c.id=$2)
        ORDER BY c.created_at DESC,c.id DESC LIMIT 20`,[conversationId,caseId])).rows;
      return {items:await Promise.all(rows.map(row=>this.view(client,row,caseId?memberId:undefined)))};
    },'REPEATABLE READ');
  }
  async act(memberId:string|undefined,caseInput:string,kInput:string,input:Record<string,unknown>,management=false,refund?:RefundCommandService,
    via?:{conversationId:string;principalId:string|undefined}|{warehouse:{orderId:string;scope:string;receiptVersion:number}},closedRights=false){
    const context=via&&'conversationId' in via?via:undefined;
    const warehouse=via&&'warehouse' in via?via.warehouse:undefined;
    if(!memberId)fail('AUTH_REQUIRED','请先登录后继续',401);
    const caseId=id(caseInput),k=key(kInput),action=String(input.action??''),why=note(input.note),version=input.expectedVersion;
    if(input.approveRefund!==undefined&&(action!=='request_refund'||typeof input.approveRefund!=='boolean'))
      fail('AFTERSALE_ACTION_INVALID','退款确认参数无效',422);
    if(!Number.isSafeInteger(version)||Number(version)<1)fail('VERSION_INVALID','请刷新案件后重试',422);
    if(management?!Object.hasOwn(actionCaps,action):!['cancel','provide_info','report_old_route','ship_return'].includes(action))fail('AFTERSALE_ACTION_INVALID','售后操作无效',422);
    const carrier=action==='ship_return'?input.carrier:null,tracking=action==='ship_return'?input.tracking:null;
    if(action==='ship_return'&&(typeof carrier!=='string'||carrier.trim().length<1||carrier.length>80||typeof tracking!=='string'||!/^[A-Za-z0-9-]{6,64}$/.test(tracking)))fail('RETURN_TRACKING_INVALID','请填写真实快递公司和 6 至 64 位运单号',422);
    const quality=action==='inspect_return'?input.qualityResult:null;
    if(action==='inspect_return'&&quality!=='sellable'&&quality!=='unsellable')fail('RETURN_QUALITY_INVALID','请选择质检结果',422);
    const exceptionKind=action==='approve_refund_without_return'?input.exceptionKind:null;
    const evidenceReference=action==='approve_refund_without_return'?input.evidenceReference:null;
    const routeOutcome=action==='resolve_old_route'?input.routeOutcome:null;
    if(action==='resolve_old_route'&&!['carrier_contacted','rerouted','received'].includes(String(routeOutcome)))
      fail('AFTERSALE_ROUTE_OUTCOME_INVALID','请选择实际处理结果',422);
    if(action==='approve_refund_without_return'&&(
      !['lost_in_transit','item_missing','carrier_intercepted','return_impracticable'].includes(String(exceptionKind))
      ||typeof evidenceReference!=='string'||!/^[A-Za-z0-9._:/-]{8,200}$/.test(evidenceReference)))
      fail('AFTERSALE_EXCEPTION_EVIDENCE_REQUIRED','请核对无需寄回的情形和依据编号',422);
    if(input.returnInstruction!==undefined && (action!=='approve_return'|| !input.returnInstruction ||
      typeof input.returnInstruction!=='object'||Array.isArray(input.returnInstruction)))
      fail('RETURN_INSTRUCTION_INVALID','请完整填写本案退货收件信息',422);
    const instruction=action==='send_return_instruction'?returnInstruction(input):
      input.returnInstruction===undefined?null:returnInstruction(input.returnInstruction as Record<string,unknown>);
    const instructionVersion=['ship_return','report_old_route'].includes(action)?input.instructionVersion:null;
    if(instructionVersion!==null&&instructionVersion!==undefined&&(!Number.isSafeInteger(instructionVersion)||Number(instructionVersion)<1))
      fail('RETURN_INSTRUCTION_VERSION_INVALID','请选择实际使用的退货指引版本',422);
    const fingerprint=hash({caseId,action,why,version,carrier,tracking,quality,instruction,instructionVersion,exceptionKind,evidenceReference,routeOutcome,
      ...(input.approveRefund!==undefined?{approveRefund:input.approveRefund}:{})});
    return transaction(this.pool,async client=>{
      if(management)await this.management(client,memberId,actionCaps[action]);else await requireHistoricalMemberWithClient(client,memberId,closedRights);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`aftersale:${memberId}:${k}`]);
      const pointer=(await client.query<CaseRow>('SELECT * FROM commerce_aftersale_case WHERE id=$1 AND ($2::boolean OR member_id=$3)',[caseId,management,memberId])).rows[0];
      if(!pointer)fail('AFTERSALE_NOT_FOUND','售后案件不存在',404);
      // Use the same order lock as dispatch/refund commands before the case lock.
      const order=(await client.query<{status:string;transaction_source_kind:string;merchant_return_freight:boolean}>(
        `SELECT status,transaction_source_kind,
          COALESCE(fulfillment_policy #>> '{returnFreight,noReason}'='merchant_reasonable_cost',false) AS merchant_return_freight
          FROM commerce_order WHERE id=$1 FOR UPDATE`,[pointer.order_id])).rows[0];
      const row=(await client.query<CaseRow>('SELECT * FROM commerce_aftersale_case WHERE id=$1 FOR UPDATE',[caseId])).rows[0]!;
      if(context){
        // Refund completion and support commands use this lock before the chat row.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`support-member:${row.member_id}`]);
        const linked=(await client.query<{status:string;current_handler_principal_id:string|null}>(
          'SELECT status,current_handler_principal_id FROM support_conversation WHERE id=$1 AND member_id=$2 FOR UPDATE',
          [context.conversationId,row.member_id])).rows[0];
        if(row.support_conversation_id!==null&&row.support_conversation_id!==context.conversationId||linked?.status!=='human_active'
          ||!context.principalId||linked.current_handler_principal_id!==context.principalId)
          fail('AFTERSALE_CHAT_ASSIGNMENT_REQUIRED','请在本案对应的已接管会话中处理',403);
      }
      const replay=(await client.query('SELECT case_id,request_hash FROM commerce_aftersale_event WHERE actor_member_id=$1 AND idempotency_key=$2',[memberId,k])).rows[0];
      if(replay){if(replay.case_id!==caseId||replay.request_hash!==fingerprint)fail('IDEMPOTENCY_CONFLICT','请求键对应不同操作');return this.view(client,row,management?memberId:undefined);}
      if(row.version!==version)fail('VERSION_CONFLICT','售后案件已更新，请刷新后核对');
      if(warehouse){
        // Worker-only context, never read from an HTTP body. Validate the
        // durable inbound evidence under the same order and case locks as
        // manual receipt. Leave exceptions and address changes with operations.
        if(!management || action!=='receive_return' || row.order_id!==warehouse.orderId ||
          order?.status!=='paid' || order.transaction_source_kind!=='verified_commerce' ||
          !(await client.query(`SELECT FROM commerce_aftersale_case c
            JOIN commerce_wdt_trade w ON w.order_id=c.order_id AND w.scope=$2 AND w.state='shipped'
            JOIN commerce_shipment s ON s.order_id=c.order_id AND s.logistics_state<>'exception'
            JOIN commerce_wdt_aftersale a ON a.case_id=c.id AND a.case_version=$3 AND a.case_version<=c.version
              AND a.erp_status=4 AND a.state='accepted' AND a.receipt='received'
            JOIN commerce_aftersale_return_instruction i ON i.case_id=c.id AND i.version=c.shipped_instruction_version
            WHERE c.id=$1 AND c.kind='return_refund' AND c.state='return_in_transit'
              AND c.exception_kind IS NULL AND c.refund_request_id IS NULL AND c.quality_result IS NULL
              AND i.version::text=c.return_destination->>'version' AND c.route_review_outcome IS NULL
              AND NOT EXISTS(SELECT FROM commerce_aftersale_return_instruction n WHERE n.case_id=c.id AND n.version>i.version)
              AND NOT EXISTS(SELECT FROM commerce_wdt_review wr WHERE wr.order_id=c.order_id)
              AND NOT EXISTS(SELECT FROM commission_payment_composition_observation co WHERE co.order_id=c.order_id)
              AND NOT EXISTS(SELECT FROM commission_refund_intent ri WHERE ri.order_id=c.order_id AND ri.state IN ('prepared','abnormal'))
              AND NOT EXISTS(SELECT FROM commerce_refund_request rr WHERE rr.order_id=c.order_id AND rr.state='requested')
              AND NOT ${wechatComplaintSql('c')} AND NOT ${unverifiedWechatRefundSql('c')}
            FOR SHARE OF a,w,s`,[caseId,warehouse.scope,warehouse.receiptVersion])).rowCount)
          fail('WDT_RETURN_REVIEW','请核对退货入库凭证与本案寄回信息');
        await guardWarehousePickup(client,row);
      }
      await guardPickupAction(client,caseId,action);
      let state:string|undefined,destination=row.return_destination,refundId=row.refund_request_id;
      if(action==='cancel'&&['requested','need_info','awaiting_instruction','awaiting_return'].includes(row.state)
        &&row.shipped_instruction_version===null)state='cancelled';
      if(action==='provide_info'&&row.state==='need_info')state='requested';
      if(action==='request_info'&&row.state==='requested')state='need_info';
      if(action==='reject'&&['requested','need_info'].includes(row.state))state='rejected';
      if(action==='approve_return'&&row.state==='requested'&&row.kind==='return_refund'){
        state='awaiting_instruction';
      }
      const issueInstruction=instruction&&row.kind==='return_refund'&&!row.return_tracking&&row.shipped_instruction_version===null
        &&((action==='approve_return'&&row.state==='requested')||
          (action==='send_return_instruction'&&['awaiting_instruction','awaiting_return'].includes(row.state)));
      if(issueInstruction){
        if(order?.merchant_return_freight&&instruction.freightPayer!=='merchant')
          fail('RETURN_FREIGHT_POLICY_CONFLICT','本单退货运费由商家承担',422);
        const latest=(await client.query<{version:number}>(`SELECT version FROM commerce_aftersale_return_instruction
          WHERE case_id=$1 ORDER BY version DESC LIMIT 1`,[caseId])).rows[0];
        destination={version:(latest?.version??0)+1,...instruction};state='awaiting_return';
      }
      if(action==='approve_refund_without_return'&&
        ['requested','need_info','awaiting_instruction','awaiting_return','return_in_transit'].includes(row.state)
        &&row.exception_kind===null){
        if(row.kind==='refund_only'&&!['delivery_issue','missing_item'].includes(row.claim_basis)
          &&!(await client.query('SELECT 1 FROM commerce_shipment WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_shipping_sync WHERE order_id=$1',[row.order_id])).rowCount)
          fail('AFTERSALE_EXCEPTION_NOT_APPLICABLE','本案尚无免寄回例外依据');
        state='refund_exception_approved';
      }
      if(action==='ship_return'&&row.state==='awaiting_return')state='return_in_transit';
      if(action==='report_old_route'&&row.state==='awaiting_return'&&row.kind==='return_refund'
        &&row.shipped_instruction_version===null)state='awaiting_return';
      let shippedInstructionVersion:number|null=null;
      if((action==='ship_return'||action==='report_old_route')&&state){
        shippedInstructionVersion=instructionVersion===undefined?
          row.shipped_instruction_version??Number((row.return_destination as {version?:number}|null)?.version):Number(instructionVersion);
        if(!Number.isSafeInteger(shippedInstructionVersion)||shippedInstructionVersion<1||
          !(await client.query(`SELECT 1 FROM commerce_aftersale_return_instruction WHERE case_id=$1 AND version=$2`,
            [caseId,shippedInstructionVersion])).rowCount)
          fail('RETURN_INSTRUCTION_VERSION_INVALID','所选退货指引不属于本案，请刷新核对',422);
        if(row.shipped_instruction_version!==null&&row.shipped_instruction_version!==shippedInstructionVersion)
          fail('RETURN_INSTRUCTION_VERSION_CHANGED','原寄件依据已记录，请按同一版本补充物流',409);
        if(action==='report_old_route'&&shippedInstructionVersion>=Number((row.return_destination as {version?:number}|null)?.version))
          fail('AFTERSALE_OLD_ROUTE_REQUIRED','请选择实际已使用的旧版退货指引',422);
      }
      if(action==='receive_return'&&row.state==='return_in_transit')state='return_received';
      if(action==='resolve_old_route'&&['awaiting_return','return_in_transit','return_received'].includes(row.state)
        &&row.shipped_instruction_version!==null
        &&row.shipped_instruction_version<Number((row.return_destination as {version?:number}|null)?.version??0)
        &&(row.route_review_outcome===null||row.route_review_outcome==='carrier_contacted')
        &&!(row.route_review_outcome==='carrier_contacted'&&routeOutcome==='carrier_contacted'))state=row.state;
      if(action==='inspect_return'&&row.state==='return_received')state='quality_checked';
      if(action==='request_refund'){
        if(!refund)fail('REFUND_UNAVAILABLE','退款提交仍需经过正式交易授权',503);
        const shipped=await this.shipped(client,row.order_id);
        const canRefund=refundEligible(row,order?{...order,has_shipment:shipped}:undefined);
        if(!canRefund&&shipped&&(input.approveRefund===true||row.kind==='refund_only'))
          fail('AFTERSALE_RETURN_REQUIRED','已发货的商品需完成退货质检或获准免寄回才能退款');
        if(!canRefund)
          fail('AFTERSALE_STATE_CONFLICT','当前案件尚不满足退款条件，请核对退货进度');
        if(this.wholeRefundBeforeDispatch&&!shipped&&Number(row.amount_cents)!==await this.wholeRefundAmount(client,row.order_id))
          fail('AFTERSALE_WHOLE_ORDER_REQUIRED','未交寄订单需对全部未退款商品处理退款。请在案件中联系买家重新提交',422);
        const requested=await refund.requestWithClient(client,row.member_id,row.order_id,`aftersale-refund:${row.id}:${row.version}`,
          {amountCents:Number(row.amount_cents),reason:row.claim_basis==='no_reason'?'七日无理由退货申请':row.reason},row.id);
        refundId=requested.id;state='refund_pending';
      }
      if(action==='reopen_refund'&&row.state==='refund_pending'){
        const prior=(await client.query(`SELECT r.state,i.state AS channel_state FROM commerce_refund_request r
          LEFT JOIN commission_refund_intent i ON i.request_id=r.id WHERE r.id=$1`,[row.refund_request_id])).rows[0];
        if(prior?.state==='rejected'||prior?.channel_state==='closed'){
          state=row.exception_kind?'refund_exception_approved':row.kind==='return_refund'&&row.quality_result?'quality_checked':'requested';refundId=null;
        }
      }
      if(!state)fail('AFTERSALE_STATE_CONFLICT','当前案件状态不允许此操作，请刷新核对');
      const decisionMessage=action==='approve_return'&&!issueInstruction?'已同意退货。请收到退货指引后再寄回商品。'
        :action==='reject'?`本次售后申请未通过。\n原因：${why}\n如需协助，请在此会话联系人工客服。`
        :action==='request_info'?`请补充本次售后的信息。\n${why}`
        :action==='request_refund'&&input.approveRefund===true?'已同意退款，请在订单详情查看退款进度。':null;
      let supportConversationId=row.support_conversation_id??context?.conversationId??null;
      if(!supportConversationId&&(issueInstruction||decisionMessage))
        supportConversationId=(await this.caseConversation(client,row.member_id)).id;
      const changed=(await client.query<CaseRow>(`UPDATE commerce_aftersale_case SET state=$2,version=version+1,updated_at=clock_timestamp(),
        return_destination=$3,return_carrier=COALESCE($4,return_carrier),return_tracking=COALESCE($5,return_tracking),
        quality_result=COALESCE($6,quality_result),refund_request_id=$7,support_conversation_id=$8,
        exception_kind=COALESCE($9,exception_kind),exception_evidence_reference=COALESCE($10,exception_evidence_reference),
        exception_approved_by=CASE WHEN $9::text IS NOT NULL THEN $11::uuid ELSE exception_approved_by END,
        exception_approved_at=CASE WHEN $9::text IS NOT NULL THEN clock_timestamp() ELSE exception_approved_at END,
        shipped_instruction_version=COALESCE($12,shipped_instruction_version),
        route_review_outcome=COALESCE($13,route_review_outcome),
        route_reviewed_at=CASE WHEN $13::text IS NOT NULL THEN clock_timestamp() ELSE route_reviewed_at END
        WHERE id=$1 RETURNING *`,
        [caseId,state,destination,carrier,tracking,quality,refundId,supportConversationId,exceptionKind,evidenceReference,memberId,shippedInstructionVersion,routeOutcome])).rows[0]!;
      if(action==='request_refund'&&input.approveRefund===true){
        await refund!.decideWithClient(client,memberId,refundId!,`aftersale-approve:${row.id}:${row.version}`,
          {decision:'approve',expectedVersion:1,reason:why});
      }
      if(action==='inspect_return'&&quality==='sellable')
        await this.restockInspectedReturn(client,changed,memberId);
      if(decisionMessage&&supportConversationId)await this.notifyDecision(client,supportConversationId,changed,decisionMessage);
      if(issueInstruction){
        if(!supportConversationId)fail('AFTERSALE_SUPPORT_LINK_REQUIRED','请先关联原客服会话后发送退货指引');
        const snapshot=destination as typeof instruction&{version:number};
        await client.query(`INSERT INTO commerce_aftersale_return_instruction
          (case_id,version,recipient_name,phone,region,address,freight_payer,instructions,issued_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [caseId,snapshot.version,instruction.recipientName,instruction.phone,instruction.region,instruction.address,
            instruction.freightPayer,instruction.instructions,memberId]);
        const conversation=(await client.query<{id:string;next_sequence:string;version:number}>(
          'SELECT id,next_sequence,version FROM support_conversation WHERE id=$1 FOR UPDATE',[supportConversationId])).rows[0];
        if(!conversation)fail('AFTERSALE_SUPPORT_LINK_REQUIRED','原客服会话不可用，请刷新核对');
        const message=(await client.query<{id:string;created_at:Date}>(`INSERT INTO support_message
          (conversation_id,sequence,sender_type,sender_principal_id,body,content_type,linked_case_id,return_instruction_snapshot,client_message_id)
          VALUES($1,$2,'system','system:aftersale',$3,'return_instruction',$4,$5,$6) RETURNING id,created_at`,
          [conversation.id,conversation.next_sequence,`本案退货指引已发送 · 第 ${snapshot.version} 版`,caseId,JSON.stringify(snapshot),
            `aftersale-return:${caseId}:v${snapshot.version}`])).rows[0]!;
        const updated=(await client.query<{version:number}>(`UPDATE support_conversation SET next_sequence=next_sequence+1,
          member_unread_count=member_unread_count+1,version=version+1,updated_at=clock_timestamp()
          WHERE id=$1 RETURNING version`,[conversation.id])).rows[0]!;
        await enqueue(client,{eventType:'support.message.created.v1',aggregateType:'support_conversation',aggregateId:conversation.id,
          aggregateVersion:updated.version,businessKey:`support-message:${message.id}`,
          payload:{conversationId:conversation.id,messageId:message.id,senderType:'system',sequence:Number(conversation.next_sequence)},occurredAt:message.created_at});
      }
      if(['ship_return','report_old_route'].includes(action)&&row.shipped_instruction_version===null&&shippedInstructionVersion!==null&&
        shippedInstructionVersion<Number((row.return_destination as {version?:number}|null)?.version)){
        if(!supportConversationId)fail('AFTERSALE_SUPPORT_LINK_REQUIRED','原客服会话不可用，请刷新核对');
        const conversation=(await client.query<{id:string;next_sequence:string;version:number}>(
          'SELECT id,next_sequence,version FROM support_conversation WHERE id=$1 FOR UPDATE',[supportConversationId])).rows[0];
        if(!conversation)fail('AFTERSALE_SUPPORT_LINK_REQUIRED','原客服会话不可用，请刷新核对');
        const message=(await client.query<{id:string;created_at:Date}>(`INSERT INTO support_message
          (conversation_id,sequence,sender_type,sender_principal_id,body,content_type,client_message_id)
          VALUES($1,$2,'system','system:aftersale',$3,'system',$4) RETURNING id,created_at`,
          [conversation.id,conversation.next_sequence,`用户已按第 ${shippedInstructionVersion} 版退货指引寄出；当前为第 ${(row.return_destination as {version:number}).version} 版。请核对旧地址物流并主动协助。`,
            `aftersale-old-route:${caseId}`])).rows[0]!;
        const updated=(await client.query<{version:number}>(`UPDATE support_conversation SET next_sequence=next_sequence+1,
          team_unread_count=team_unread_count+1,version=version+1,updated_at=clock_timestamp()
          WHERE id=$1 RETURNING version`,[conversation.id])).rows[0]!;
        await enqueue(client,{eventType:'support.message.created.v1',aggregateType:'support_conversation',aggregateId:conversation.id,
          aggregateVersion:updated.version,businessKey:`support-message:${message.id}`,
          payload:{conversationId:conversation.id,messageId:message.id,senderType:'system',sequence:Number(conversation.next_sequence)},occurredAt:message.created_at});
      }
      await this.event(client,changed,memberId,action,why,row.state,k,fingerprint);
      return this.view(client,changed,management?memberId:undefined);
    },'SERIALIZABLE');
  }

  private async restockInspectedReturn(client:DbClient,row:CaseRow,actor:string){
    const lines=(await client.query<{sku_id:string;quantity:number}>(`
      SELECT l.sku_id,SUM(claim.quantity)::integer AS quantity
      FROM jsonb_to_recordset($2::jsonb) AS claim("lineId" uuid,quantity integer)
      JOIN commerce_order_line l ON l.id=claim."lineId" AND l.order_id=$1
      JOIN commerce_shipment s ON s.order_id=l.order_id
      JOIN commerce_shipment_line sent ON sent.shipment_id=s.id AND sent.order_line_id=l.id
      JOIN commerce_inventory_reservation held ON held.order_id=l.order_id AND held.sku_id=l.sku_id AND held.status='consumed'
      WHERE claim.quantity BETWEEN 1 AND sent.quantity
      GROUP BY l.sku_id ORDER BY l.sku_id`,[row.order_id,JSON.stringify(row.lines)])).rows;
    const reason='退货已签收并质检可售',system='system:aftersale-restock';
    for(const line of lines){
      const before=(await client.query<{stock_on_hand:number;version:number}>(`
        SELECT stock_on_hand,version FROM catalog_inventory_level WHERE sku_id=$1 FOR UPDATE`,[line.sku_id])).rows[0];
      if(!before||before.stock_on_hand+line.quantity>2000000000)
        fail('AFTERSALE_RESTOCK_UNAVAILABLE','退货库存无法入账，请核对对应规格的库存',409);
      const key=`return:${row.id}:${line.sku_id}`,afterQuantity=before.stock_on_hand+line.quantity;
      const adjustment=(await client.query<{id:string;adjusted_at:Date}>(`
        INSERT INTO catalog_inventory_adjustment(sku_id,delta,before_quantity,after_quantity,reason,adjusted_by,idempotency_key,adjusted_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()) ON CONFLICT(adjusted_by,idempotency_key) DO NOTHING RETURNING id,adjusted_at`,
        [line.sku_id,line.quantity,before.stock_on_hand,afterQuantity,reason,system,key])).rows[0];
      if(!adjustment)continue;
      await client.query(`UPDATE catalog_inventory_level SET stock_on_hand=$2,version=version+1,updated_by=$3,updated_at=$4 WHERE sku_id=$1`,
        [line.sku_id,afterQuantity,system,adjustment.adjusted_at]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'catalog.inventory.adjust','catalog_sku',$2,'AFTERSALE_RETURN_RESTOCKED',$3,$4,$5)`,
        [`member:${actor}`,line.sku_id,{quantity:before.stock_on_hand,version:before.version},
          {quantity:afterQuantity,version:before.version+1,adjustmentId:adjustment.id,caseId:row.id},key]);
      await enqueue(client,{eventType:'catalog.inventory.adjusted.v1',aggregateType:'catalog_sku',aggregateId:line.sku_id,
        aggregateVersion:before.version+1,businessKey:`catalog-inventory:${adjustment.id}`,
        payload:{skuId:line.sku_id,adjustmentId:adjustment.id,delta:line.quantity,afterQuantity},occurredAt:adjustment.adjusted_at});
    }
  }
}
