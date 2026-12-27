import {sealSharingPayload,openSharingPayload,sharingCommandDigest} from './sharingOfficerCrypto.js';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type pg from 'pg';
import type {AppConfig} from '@cisme/config';
import {sharingOfficerAgreement,sharingOfficerProfitAgreement,sharingOfficerWalletAgreement,type Capability} from '@cisme/contracts';
import {AuthorityService,memberAdministrationCapabilities,matchesMemberAdministrationRoot,requireActiveMemberWithClient} from './authority.js';
import {transaction,type DbClient} from './db.js';
import {commissionBuckets,roundedCommissionCents,sharingProfitAmounts} from './commissionPolicy.js';
import {sharingFail as fail,sharingText as text,sharingId as id,sharingInt as int,sharingPolicyInput} from './sharingOfficerPolicy.js';
import {pageLimit,pageScope,readPageCursor,finishPage} from './keysetPage.js';
import {retainedCashSql,sharingRefundTotalSql,sharingDisputeSql,queuedReferralSql,protectPaidCustomer,restorePerformanceCustomers,bindReleasedSharingCustomer,clearSharingV2Referrals,setSharingV2Intent,sharingV2BasisPoints} from './sharingOfficerV2.js';
import {changeSharingCustomer,customerAccess,lockOfficerHierarchy,preventCustomerCycle} from './sharingOfficerCustomerAdmin.js';
import {sharingCustomerOptions,transferSharingCustomer} from './sharingOfficerTransfer.js';
import {dashboardCustomerCount,dashboardCustomers,dashboardOrderFilters,dashboardProfiles,dashboardPurchases} from './sharingOfficerDashboard.js';
import {lockOfficerOrders,offsetPlan} from './sharingPayout.js';
import {profitRequestJoins,requestedProfitSql} from './sharingProfitRequest.js';
import {legacyTransferFixture,supplementMembership,supplementRules,supplementScopeSql,transferDailyBalance} from './sharingSupplement.js';

type Row=Record<string,any>;
type ClaimChannel='profit_sharing'|'merchant_transfer';
type ClaimScope=ClaimChannel|'earnings';
type ClaimBinding={orderId:string;channel:ClaimChannel;digest:string;deadline:string|null};
type ProfitRequest=ClaimBinding&{cashless:boolean};
type ClaimSource={rows:(ClaimBinding&{requested:boolean;net:number;paid:bigint})[];
 recovery:number;transferDaily:number;perBill:number;maxBps:number};

function authorized(check:(()=>void)|undefined){
 if(!check)return false;
 try{check();return true;}catch{return false;}
}

// Wallet counts and writes use the same verified queue. Each possible action
// gets its own projection, never the sum of two independent recovery plans.
function planClaims(source:ClaimSource|null,scope:ClaimScope,target?:string):ProfitRequest[]{
 if(!source)return [];
 // A single split can follow a bound supplement or an automatic full offset,
 // but a transfer is never a valid target of the legacy single-order action.
 if(target&&!source.rows.some(row=>row.orderId===target&&row.channel==='profit_sharing'))return [];
 let {recovery,transferDaily}=source;
 const plan:ProfitRequest[]=[];
 for(const row of source.rows){
  if(scope!=='earnings'&&row.channel!==scope)continue;
  const offset=Math.min(recovery,row.net),net=row.net-offset;
  if(target&&target!==row.orderId&&!row.requested&&net>0)continue;
  if(row.channel==='merchant_transfer'){
   if(net>0&&(net<10||net>source.perBill||net>transferDaily))continue;
   transferDaily-=net;
  }else if(BigInt(net)*10000n>row.paid*BigInt(source.maxBps))continue;
  recovery-=offset;
  if(!row.requested||!net)plan.push({orderId:row.orderId,channel:row.channel,digest:row.digest,
   deadline:row.deadline,cashless:net===0});
 }
 return plan;
}
function claimCount(source:ClaimSource|null,scope:ClaimScope){
 return planClaims(source,scope).filter(row=>!row.cashless).length;
}

// Local waits can survive a change in consent or identity. Neither a tap nor
// offset priority may override a pending channel retry or a dispatched order.
export const profitRequestWaits=['AWAITING_RELEASE','AWAITING_CONSENT','AWAITING_REQUEST','IDENTITY_REQUIRED',
 'ON_HOLD','SUBMISSION_PAUSED','SOURCE_CHANGED','AWAITING_OFFSET'];
export type CheckoutSharingSource={shareId:string;visitKey:string};
type OfficerVisitLink={officer_id:string;product_code:string;state:string;publication_status:string|null;
 qualification_status:string|null;member_status:string};
function commandCapability(action:string):Capability|null{
 if(action==='officer_state'||action==='customer_relation'||action==='transfer_customer')return 'member.manage';if(action==='policy')return 'commission.rate.manage';
 return ['prepare_month','review_line','void_line','begin_payment','mark_unknown','confirm_failure','record_payment','record_recovery','retry_profit','approve_order_attribution'].includes(action)?'commission.settlement.approve':null;
}
export const sharingHash=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
type AgreementAcceptance={version:string;digest:string;effectiveOn:string;acceptedAt:string};
const approvalRevisionEffectiveOn='2026-12-15';
function applicationAgreement(effectiveOn:string|null,profit=false,transfer=false){
 const template=transfer?sharingOfficerWalletAgreement:profit?sharingOfficerProfitAgreement:sharingOfficerAgreement;
 const document=effectiveOn?{
  ...template,draftNotice:'',
  closing:[template.closing[0],`协议版本：${template.version}`,`生效日期：${effectiveOn}`]
 }:template;
 return {...document,effectiveOn,digest:sharingHash({...document,effectiveOn})};
}
export function sharingProfitAgreement(effectiveOn:string,version:string=sharingOfficerProfitAgreement.version){
 if(version!==sharingOfficerProfitAgreement.version&&version!==sharingOfficerWalletAgreement.version)
  fail('SHARING_AGREEMENT_CHANGED','结算协议版本需核对',409);
 return applicationAgreement(effectiveOn,true,version===sharingOfficerWalletAgreement.version);
}
type AgreementDocument=ReturnType<typeof applicationAgreement>;
function requireAcceptance(input:Row,document:AgreementDocument){
 const agreement=input.agreement;
 if(agreement?.accepted!==true)fail('SHARING_AGREEMENT_REQUIRED','请先阅读并勾选分享官合作协议',409);
 if(agreement.version!==document.version||agreement.digest!==document.digest||agreement.effectiveOn!==document.effectiveOn)
  fail('SHARING_AGREEMENT_CHANGED','合作协议已更新，请重新阅读并确认',409);
}
async function saveAgreement(client:DbClient,document:AgreementDocument){
 const {digest,...snapshot}=document;
 await client.query(`INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
  VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[document.version,digest,document.effectiveOn,JSON.stringify(snapshot)]);
}
async function recordProfitConsent(client:DbClient,actor:string,document:AgreementDocument){
 const params=[actor,document.version,document.effectiveOn,document.digest];
 await client.query(`INSERT INTO sharing_profit_consent(member_id,agreement_version,effective_on,agreement_digest)
  VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,params);
 const accepted=(await client.query(`SELECT confirmed_at FROM sharing_profit_consent WHERE member_id=$1
  AND agreement_version=$2 AND effective_on=$3 AND agreement_digest=$4`,params)).rows[0];
 if(!accepted)fail('SHARING_AGREEMENT_CHANGED','协议记录需核对，请联系客服',409);
 return {version:document.version,digest:document.digest,effectiveOn:document.effectiveOn,acceptedAt:accepted.confirmed_at.toISOString()};
}
export const currentSharingPolicySql=`SELECT p.* FROM sharing_policy p ORDER BY p.version DESC LIMIT 1`;
export const sharingQualificationProduct='aigerong-scalp-repair-essence-100';
export async function pendingSharingReferrer(client:DbClient,buyer:string,enabled:boolean){
 const row=(await client.query(`SELECT o.referral_code AS code,m.display_name AS label,i.id AS id,
     $2::boolean AND o.state='active' AND m.status='active'
       AND (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version) IS NOT NULL) AS eligible
   FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
   JOIN member m ON m.id=i.officer_id WHERE i.buyer_id=$1 AND i.state='pending' AND i.source='member_choice'`,[buyer,enabled])).rows[0];
 return row??null;
}
async function sharingRootException(client:DbClient,config:AppConfig,owner:string){
 if(!await matchesMemberAdministrationRoot(client,config,owner))return false;
 const capabilities=await memberAdministrationCapabilities(client,config.env,owner);
 return capabilities.includes('member.manage')&&capabilities.includes('member.profile.read');
}
export async function canPromoteSharingOfficer(client:DbClient,config:AppConfig,owner:string,state:string|undefined){
 return state==='active'||state==='promotion_only'&&await sharingRootException(client,config,owner);
}
/** A referral shared from published content or a gift has no catalog target.
 * The empty product code keeps one canonical referral link per officer while
 * preserving every existing product link and its visit history. */
export async function officerShareLink(client: DbClient, owner: string, productCode = ""): Promise<string> {
 const row = (await client.query<{share_id:string}>(`INSERT INTO sharing_link(share_id,officer_id,product_code) VALUES($1,$2,$3)
  ON CONFLICT(officer_id,product_code) DO UPDATE SET officer_id=EXCLUDED.officer_id RETURNING share_id`,
  [randomUUID().replaceAll('-',''),owner,productCode])).rows[0]!;
 return row.share_id;
}
/** Paid canonical product units, excluding units reserved by an open return or
 * already refunded. Unallocated external refunds require reconciliation first. */
export async function sharingQualification(client:DbClient,memberId:string){
 const row=(await client.query<{met:boolean}>(`SELECT EXISTS(SELECT 1 FROM commerce_order_line l
   JOIN commerce_order o ON o.id=l.order_id JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
   WHERE o.member_id=$1 AND o.status='paid' AND o.transaction_source_kind='verified_commerce' AND l.product_code=$2 AND l.unit_price_cents>0
   AND l.quantity>COALESCE((SELECT sum((x->>'quantity')::integer) FROM commerce_aftersale_case c
     LEFT JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
     CROSS JOIN LATERAL jsonb_array_elements(c.lines) x
     WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected') AND x->>'lineId'=l.id::text),0)
   AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected') AND jsonb_array_length(c.lines)=0)
   AND NOT EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=o.id AND i.request_id IS NULL AND i.state<>'closed')
   AND NOT EXISTS(SELECT 1 FROM commerce_refund_request r WHERE r.order_id=o.id AND r.state IN ('requested','approved')
     AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c WHERE c.refund_request_id=r.id))
 ) AS met`,[memberId,sharingQualificationProduct])).rows[0];
 return {met:row?.met===true,productCode:sharingQualificationProduct,quantity:1,priceCents:29800};
}
// A pause, an expired merchant grant, or removal of payment credentials
// cannot turn deployed sharing-officer payments back into new bank wires.
export function bankPayoutRetired(config:AppConfig){
 return config.env==='production'||config.env==='staging'||config.wechatProfitSharingEnabled===true||
  Boolean(config.wechatProfitSharingEffectiveOn||config.wechatOfficerTransfer);
}
export function officerPolicyView(p:Row|undefined,wechatProfitSharing=false,retired=wechatProfitSharing,wechatOfficerTransfer=false){
 return p?{id:p.id,wechatProfitSharing,wechatOfficerTransfer,bankPayoutRetired:retired,version:p.version,enabled:p.enabled,attributionDays:p.attribution_days,
 priority:p.priority,selfPurchase:p.self_purchase,basisPoints:p.basis_points,releaseDays:p.release_days}:null;}
export function officerView(r:Row|undefined){return r?{state:r.state,version:r.version,applicationNote:r.application_note,
 reviewReason:r.review_reason,appliedAt:r.created_at,updatedAt:r.updated_at,referralCode:r.referral_code,
 ...(r.agreement_version?{agreementVersion:r.agreement_version}:{})}:null;}
// Until a payout is locked, estimate from retained merchandise after discounts
// and confirmed refunds. A late refund cannot rewrite a confirmed receipt.
function profitView(r:Row,owner:boolean){
 if(!r.profit_state)return null;
 const {gross,tax,net}=r.profit_gross==null
  ?sharingProfitAmounts(Math.max(0,Number(r.cash_merchandise_cents)-Number(r.refunded)))
  :{gross:Number(r.profit_gross),tax:Number(r.profit_tax),net:Number(r.profit_net)};
 const actionable=r.profit_state==='processing'&&r.profit_channel==='merchant_transfer'&&r.transfer_state==='WAIT_USER_CONFIRM'
   &&r.transfer_confirmable===true&&r.disputed===false&&net>0&&new Date(r.transfer_deadline).getTime()>Date.now()
   &&r.profit_basis!=null&&Number(r.profit_basis)===Number(r.cash_merchandise_cents)-Number(r.refunded);
 return {channel:r.profit_channel,state:actionable?'awaiting_confirmation':r.profit_state,
  requested:r.profit_requested===true,
  transferState:r.transfer_state??null,transferDeadline:r.transfer_deadline??null,
  ...(owner&&actionable?{canConfirm:true}:{}),grossCents:gross,taxCents:tax,netCents:net,
  offsetCents:Number(r.profit_offset??0),paidAt:r.profit_paid_at??null};
}
export function sharingOrderView(r:Row,retired=false,owner=false){
 const buckets=commissionBuckets({accruedCents:Number(r.accrued),reversedCents:Number(r.reversed),releasedCents:Number(r.released),paidCents:Number(r.paid),heldCents:Number(r.held)});
 const disputed=r.disputed===true;
 // Historical entitlements keep the original beneficiary, rate and claim.
 // Exclude every reserved cent. In-flight wires must reconcile first.
 const legacyUnpaidGrossCents=retired&&!r.profit_state&&r.order_status==='paid'&&!r.attribution_review_pending
  ?Math.max(0,buckets.netEarnedCents-buckets.settledCents-buckets.paymentHeldCents):0;
 const blocked=legacyUnpaidGrossCents>0||disputed||r.profit_state==='review'||r.profit_state==='expired';
 const attributionReviewCents=r.attribution_review_pending&&!disputed&&r.attribution_review_cash_cents!=null
  ?Number(roundedCommissionCents(BigInt(r.attribution_review_cash_cents),BigInt(r.basis_points))):0;
 return {id:r.order_id,...(legacyUnpaidGrossCents>0?{legacyWechatPending:true,legacyUnpaidGrossCents}:{}),
  profitSharing:profitView(r,owner),orderNumber:r.order_number,createdAt:r.created_at,paidAt:r.paid_at,orderStatus:r.order_status,
  officerCode:r.officer_code,productName:r.product_name,productCode:r.product_code,skuLabel:r.sku_label,productImage:r.product_image,quantity:r.quantity,
  fulfillmentState:r.receipt_confirmed_at?'received':r.shipped_at?'shipped':'unshipped',
  basisPoints:r.basis_points,policyVersion:r.policy_version,releaseDays:r.release_days,
  ...(r.attribution_review_pending?{attributionReviewPending:true,attributionReviewCents}:{}),
  ...(r.agreement_version?{agreementVersion:r.agreement_version}:{}),
  cashMerchandiseCents:Number(r.cash_merchandise_cents),refundedMerchandiseCents:Number(r.refunded),
  ...buckets,pendingCents:buckets.pendingCents+(blocked?buckets.availableCents:0),
  availableCents:blocked?0:buckets.availableCents,recoveredCents:Number(r.recovered),outstandingRecoveryCents:r.cash_due==null?Math.max(0,buckets.recoveryCents-Number(r.recovered)):Number(r.cash_due)+Number(r.tax_due),
  recoveryTaxCents:Number(r.tax_due??0),recoveryCashCents:Number(r.cash_due??0),disputed,receiptAt:r.receipt_confirmed_at,eligibleAt:r.receipt_confirmed_at?new Date(new Date(r.receipt_confirmed_at).getTime()+r.release_days*86400_000).toISOString():null};
}
export const sharingOrderProjection=`SELECT s.order_id,o.order_number,s.created_at,s.created_at::text AS created_cursor_at,o.created_at AS ordered_at,o.created_at::text AS ordered_cursor_at,s.buyer_member_id,o.paid_at,o.status AS order_status,s.attribution_review_pending,s.attribution_review_cash_cents,
 so.referral_code AS officer_code,s.basis_points,s.cash_merchandise_cents-COALESCE(amounts.discount_cents,0) AS cash_merchandise_cents,
 s.sharing_v2_application_version,agreement.agreement_version,p.version AS policy_version,p.release_days,
 (SELECT string_agg(l.product_name,'、' ORDER BY l.line_number) FROM commerce_order_line l WHERE l.order_id=s.order_id) AS product_name,
 (SELECT sum(l.quantity)::int FROM commerce_order_line l WHERE l.order_id=s.order_id) AS quantity,
 (SELECT l.product_code FROM commerce_order_line l WHERE l.order_id=s.order_id ORDER BY l.line_number LIMIT 1) AS product_code,
 (SELECT l.sku_label FROM commerce_order_line l WHERE l.order_id=s.order_id ORDER BY l.line_number LIMIT 1) AS sku_label,
 (SELECT l.image_path FROM commerce_order_line l WHERE l.order_id=s.order_id ORDER BY l.line_number LIMIT 1) AS product_image,
 ship.shipped_at,ship.receipt_confirmed_at,
 ${sharingRefundTotalSql}::text AS refunded,
 COALESCE((SELECT sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='accrual'),0)::text AS accrued,
 COALESCE((SELECT -sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='refund_reversal'),0)::text AS reversed,
 COALESCE((SELECT sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='release'),0)::text AS released,
 COALESCE((SELECT sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='settlement'),0)::text AS paid,
 (COALESCE((SELECT sum(a.amount_cents) FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE a.order_id=s.order_id AND l.state IN ('prepared','reviewed')),0)
  + CASE WHEN profit.state='processing' THEN COALESCE(profit.gross_cents,0) ELSE 0 END)::text AS held,
 COALESCE((SELECT sum(r.amount_cents) FROM sharing_recovery r WHERE r.order_id=s.order_id),0)::text AS recovered,
 CASE WHEN profit.state='processing' AND profit.query_only OR profit.state='waiting' AND
   (profit.issue IN ('LIMIT_EXCEEDED','SOURCE_MISMATCH','LEDGER_MISMATCH') OR
    profit.issue='IDENTITY_REQUIRED' AND (request_identity.openid IS NULL OR EXISTS(
     SELECT FROM commerce_payment_attempt a WHERE a.order_id=s.order_id AND a.state='paid' AND a.payer_openid=request_identity.openid)))
   THEN 'review' ELSE profit.state END AS profit_state,profit.gross_cents AS profit_gross,profit.tax_cents AS profit_tax,
 ${requestedProfitSql} AS profit_requested,profit.channel AS profit_channel,profit.basis_cents AS profit_basis,profit.transfer_state,profit.transfer_deadline,
 (profit.member_id=s.referrer_member_id AND profit.package_sealed IS NOT NULL AND profit.package_sealed<>''
   AND profit.transfer_deadline>clock_timestamp() AND NOT profit.query_only
   AND (${requestedProfitSql} OR NOT EXISTS(SELECT FROM sharing_profit_event t
     WHERE t.order_id=profit.order_id AND t.event='HISTORICAL_TRANSFER_ROUTED' AND t.evidence_sha256 IS NOT NULL))
   AND NOT EXISTS(SELECT 1 FROM sharing_officer_transfer_notice n WHERE n.order_id=profit.order_id)) AS transfer_confirmable,
 (profit.channel='profit_sharing' AND profit.state='review' AND profit.started_at IS NULL AND profit.submissions=0 AND profit.issue='QUERY_ONLY'
   AND payment.verified_paid_at+make_interval(days=>profit.freeze_days)>now()+interval '1 minute') AS profit_can_retry,
 profit.net_cents AS profit_net,profit.offset_cents AS profit_offset,profit.paid_at AS profit_paid_at,
 balance.cash_due,balance.tax_due,${sharingDisputeSql('s')} AS disputed
 FROM (
  SELECT order_id,buyer_member_id,referrer_member_id,created_at,basis_points,cash_merchandise_cents,sharing_v2_application_version,sharing_policy_id,program,source_kind,
    sharing_relation_event_id,sharing_visit_id,sharing_v2_intent_id,false AS attribution_review_pending,NULL::bigint AS attribution_review_cash_cents FROM effective_commission_order_snapshot WHERE program='sharing_officer'
  UNION ALL
  SELECT c.order_id,e.buyer_id,e.to_officer_id,c.created_at,c.basis_points,c.cash_merchandise_cents,c.application_version,c.policy_id,
    'sharing_officer','verified_commerce',c.relation_event_id,NULL::uuid,NULL::uuid,true,
    (SELECT CASE WHEN count(*)=1 THEN min(proof.cash_merchandise_cents-proof.discount_cents) END
     FROM sharing_confirmed_order_proof(c.order_id,c.relation_event_id) proof
     WHERE proof.buyer_id=e.buyer_id AND proof.officer_id=e.to_officer_id
       AND proof.policy_id=c.policy_id AND proof.basis_points=c.basis_points
       AND proof.cash_merchandise_cents=c.cash_merchandise_cents
       AND proof.application_version IS NOT DISTINCT FROM c.application_version) AS attribution_review_cash_cents
    FROM sharing_confirmed_order c JOIN sharing_relation_event e ON e.id=c.relation_event_id
    WHERE c.approved_at IS NULL
 ) s JOIN commerce_order o ON o.id=s.order_id JOIN sharing_policy p ON p.id=s.sharing_policy_id JOIN sharing_officer so ON so.member_id=s.referrer_member_id
 LEFT JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
 LEFT JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
 LEFT JOIN commerce_shipment ship ON ship.order_id=s.order_id
 LEFT JOIN sharing_profit_order profit ON profit.order_id=s.order_id AND (profit.member_id IS NULL OR profit.member_id=s.referrer_member_id)
 ${profitRequestJoins('profit')}
 LEFT JOIN sharing_recovery_balance balance ON balance.order_id=s.order_id LEFT JOIN sharing_v2_application agreement ON agreement.member_id=s.referrer_member_id AND agreement.application_version=s.sharing_v2_application_version`;

// A zero-cash predecessor has priority over later claims, never permission
// to send cash. Its marker follows the same identity and attribution as a tap.
export const priorityOffsetSql=`EXISTS(SELECT FROM sharing_profit_event priority
 WHERE priority.order_id=w.order_id AND priority.event='OFFSET_PRIORITY'
   AND priority.evidence_sha256=request_binding.digest)`;
export const verifiedSharingOrderSql=`s.program='sharing_officer' AND s.source_kind='verified_commerce'
 AND o.transaction_source_kind='verified_commerce' AND o.status='paid' AND o.paid_at IS NOT NULL
 AND o.member_id=s.buyer_member_id AND payment.id IS NOT NULL AND amounts.payment_inbox_id IS NOT NULL
 AND payment.amount_cents=o.total_cents-o.credit_tender_cents AND amounts.payer_total_cents+amounts.discount_cents=payment.amount_cents`;
const customerOrdersSql=`${sharingOrderProjection} WHERE ${verifiedSharingOrderSql}
 AND s.referrer_member_id=$1
 AND (NOT s.attribution_review_pending OR s.attribution_review_cash_cents IS NOT NULL)`;
export async function sharingWalletTotals(client:DbClient,memberId:string,retired=false){
 const source=(await client.query(`${sharingOrderProjection} WHERE ${verifiedSharingOrderSql} AND s.referrer_member_id=$1`,[memberId])).rows;
 const rows=source.map(row=>sharingOrderView(row,retired));
 let awaitingTransferOrderId:string|null=null,earliestDeadline=Infinity;
 const orderMonths=[...new Set<string>(source.map(row=>new Date(+row.ordered_at+8*3600_000).toISOString().slice(0,7)))].sort().reverse();
 const metrics={attributionReviewCents:0,pendingCents:0,availableCents:0,paymentHeldCents:0,settledCents:0,outstandingRecoveryCents:0,recoveryCashCents:0,recoveryTaxCents:0,
  paidMerchandiseCents:0,refundedMerchandiseCents:0,orderCount:rows.length};
 const breakdown={creditConvertedCents:0,recoveryCents:0,reservedRecoveryCents:0,netEarnedCents:0};
 for(const row of rows){
  if(row.profitSharing?.state==='awaiting_confirmation'){
   const deadline=new Date(row.profitSharing.transferDeadline).getTime();
   if(deadline<earliestDeadline||(deadline===earliestDeadline&&awaitingTransferOrderId&&row.id<awaitingTransferOrderId)){
    earliestDeadline=deadline;awaitingTransferOrderId=row.id;
   }
  }
  for(const key of ['availableCents','paymentHeldCents','settledCents','outstandingRecoveryCents','recoveryCashCents','recoveryTaxCents'] as const)metrics[key]+=row[key];
  for(const key of ['creditConvertedCents','recoveryCents','reservedRecoveryCents','netEarnedCents'] as const)breakdown[key]+=row[key];
  metrics.attributionReviewCents+=row.attributionReviewCents??0;
  metrics.pendingCents+=row.pendingCents+row.paymentHeldCents-row.reservedRecoveryCents;
  metrics.paidMerchandiseCents+=row.cashMerchandiseCents;
  metrics.refundedMerchandiseCents+=row.refundedMerchandiseCents;
 }
 const paid=(await client.query(`SELECT COALESCE(sum(tax_cents),0)::text AS tax,COALESCE(sum(net_cents),0)::text AS net
  FROM (SELECT tax_cents,net_cents FROM sharing_settlement_line WHERE member_id=$1 AND state='paid'
  UNION ALL SELECT tax_cents,net_cents FROM sharing_profit_order WHERE member_id=$1 AND state IN ('paid','closed')) payments`,[memberId])).rows[0];
 return {metrics:{...metrics,settledTaxCents:Number(paid.tax),settledNetCents:Number(paid.net)},breakdown,orderMonths,awaitingTransferOrderId};
}

export class SharingOfficerService {
 constructor(readonly pool:pg.Pool,readonly authority:AuthorityService,private config:AppConfig,
  private readonly authorizeProfitRequest?:()=>void,private readonly authorizeSupplement?:()=>void){}
 get wechatProfitSharingEnabled(){return this.config.wechatProfitSharingEnabled===true;}
 get wechatOfficerTransferEnabled(){return legacyTransferFixture(this.config)&&this.config.wechatOfficerTransfer?.enabled===true;}
 get bankPayoutRetired(){return bankPayoutRetired(this.config);}
 private profitEffectiveDate(){
  const date=this.config.wechatProfitSharingEffectiveOn;
  return date&&date<=new Date(Date.now()+8*3600_000).toISOString().slice(0,10)?date:null;
 }
 private async profitDocument(client:DbClient,actor:string,officer:Row|undefined){
  const date=this.profitEffectiveDate();
  if(!date||!officer)return null;
  const unified=legacyTransferFixture(this.config);
  const pending=(await client.query<{effective_on:string;version:string}>(`
    SELECT to_char(w.effective_on,'YYYY-MM-DD') AS effective_on,w.agreement_version AS version
    FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
    JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
    WHERE s.referrer_member_id=$1 AND w.state='waiting' AND w.effective_on<=$2::date
     AND w.channel='profit_sharing' AND w.agreement_version='V2.0.4'
     AND NOT EXISTS(SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=$1
       AND c.agreement_version=w.agreement_version AND c.effective_on=w.effective_on)
    ORDER BY w.effective_on LIMIT 1`,[actor,date])).rows[0];
  if(pending)return sharingProfitAgreement(pending.effective_on,pending.version);
  return (this.wechatProfitSharingEnabled||this.wechatOfficerTransferEnabled)&&officer.state==='active'
   ?applicationAgreement(date,true,unified):null;
 }
 private effectiveAgreementDate(){
  if(this.bankPayoutRetired)return this.wechatProfitSharingEnabled?this.profitEffectiveDate():null;
  const configured=this.config.sharingAgreementV2EffectiveOn;
  const date=configured&&configured<approvalRevisionEffectiveOn?approvalRevisionEffectiveOn:configured;
  const today=new Date(Date.now()+8*3600_000).toISOString().slice(0,10);
  return date&&date<=today?date:null;
 }
 seal(value:unknown,scope:string){return sealSharingPayload(this.config,value,scope);}
 unseal(value:string,scope:string):Row{return openSharingPayload(this.config,value,scope);}
 async command(actorId:string|undefined,keyInput:string,action:string,input:Row,operation:(client:DbClient,actor:string)=>Promise<unknown>){
  const key=text(keyInput,'请求编号',8,160);
  // Relationship and monthly preparation commands use explicit buyer,
  // hierarchy or finance locks. Their checks need a fresh snapshot after any wait.
  const freshAfterLock=commandCapability(action)==='commission.settlement.approve'||['transfer_customer','prepare_month','customer_relation','change_referrer','request_profit','request_all_profit','request_supplement','confirm_supplement','request_all_earnings'].includes(action);
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   const required=commandCapability(action);if(required)await this.require(client,actor,required);
   const fingerprint=sharingCommandDigest(this.config,{action,input});
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-command:${actor}:${key}`]);
   const customer=action==='customer_relation'||action==='transfer_customer'?await customerAccess(client,this.config,actor):null;
   if(customer&&!customer.adjustCustomers)fail('CAPABILITY_REQUIRED','仅最高管理员可调整客户归属',403);
   const prior=(await client.query('SELECT request_hash,response FROM sharing_command WHERE actor_id=$1 AND request_key=$2',[actor,key])).rows[0];
   if(prior){
    if(prior.request_hash!==fingerprint)fail('IDEMPOTENCY_CONFLICT','同一请求编号对应了不同内容');
    if(customer&&!customer.finance&&(prior.response?.transferCount||prior.response?.paidCount))
     fail('CAPABILITY_REQUIRED','查看佣金调整结果需要结算审批权限',403);
    return prior.response;
   }
   const result=await operation(client,actor);
   // Row locks prevent revocations while a write is in flight, but a grant
   // can also expire during an order or relation lock wait.
   if(customer){
    await this.require(client,actor,'member.manage');
    await this.require(client,actor,'member.profile.read');
    const receipt=result as Row;
    if(receipt.transferCount||receipt.paidCount)await this.require(client,actor,'commission.settlement.approve');
   }
   await client.query('INSERT INTO sharing_command(actor_id,request_key,request_hash,response,required_capability) VALUES($1,$2,$3,$4,$5)',[actor,key,fingerprint,JSON.stringify(result),required]);
   const application=action==='apply' ? result as {version:number;agreement?:AgreementAcceptance;rootException?:boolean} : undefined;
   const evidence={requestHash:fingerprint,...(application?.agreement?{applicationVersion:application.version-(application.rootException?1:0),agreement:application.agreement}:{}),
    ...(application?.rootException?{rootException:true,approvalVersion:application.version}:{}),
    ...(action==='retry_profit'||action==='request_profit'?{orderId:input.orderId}:{}),
    ...(action==='request_all_profit'||action==='request_supplement'||action==='request_all_earnings'?{requestedCount:(result as Row).requestedCount}:{}),
    ...(action==='confirm_profit'||action==='confirm_supplement'?{agreement:(result as Row).agreement}:{})};
   await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
    VALUES($1,$2,'sharing_officer',$3,$4,$5)`,[`member:${actor}`,`sharing.${action}`,actor,evidence,key]);
   return result;
  },freshAfterLock?'READ COMMITTED':'SERIALIZABLE');
 }
 customerAccess(client:DbClient,actor:string){return customerAccess(client,this.config,actor);}
 async customerOptions(actorId:string|undefined,input:Row){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   return sharingCustomerOptions(client,this.config,actor,input);
  },'REPEATABLE READ');
 }
 async require(client:DbClient,actor:string,cap:Capability){await this.authority.requireWithClient(client,actor,cap);}
 canPromote(client:DbClient,actor:string,state:string|undefined){return canPromoteSharingOfficer(client,this.config,actor,state);}
 async mine(actorId:string|undefined,principalId?:string){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId),p=(await client.query(currentSharingPolicySql)).rows[0];
   const officer=(await client.query(`SELECT o.*,a.agreement_version FROM sharing_officer o
    LEFT JOIN sharing_v2_application a ON a.member_id=o.member_id AND a.application_version=o.v2_application_version
    WHERE o.member_id=$1`,[actor])).rows[0];
   const payee=this.bankPayoutRetired?null:(await client.query('SELECT version,updated_at FROM sharing_payee WHERE member_id=$1',[actor])).rows[0];
   const profitAgreement=await this.profitDocument(client,actor,officer);
   const profitConsentRequired=profitAgreement!==null&&!(await client.query(`SELECT 1 FROM sharing_profit_consent
    WHERE member_id=$1 AND agreement_version=$2 AND effective_on=$3 AND agreement_digest=$4`,
    [actor,profitAgreement.version,profitAgreement.effectiveOn,profitAgreement.digest])).rowCount;
   const {metrics,orderMonths,awaitingTransferOrderId}=await sharingWalletTotals(client,actor,this.bankPayoutRetired);
   const membership=officer?await supplementMembership(client,this.config,actor,principalId):null;
   const supplementDocument=membership?.pending?sharingProfitAgreement(membership.effectiveOn,'V2.0.5'):null;
   const consentRequired=Boolean(supplementDocument&&supplementDocument.digest!==membership?.digest);
   const combined=Boolean(membership?.remaining&&!consentRequired);
   const claims=officer?await this.claimSource(client,actor,principalId,combined?'earnings':'profit_sharing'):null;
   const claimableCount=claimCount(claims,'profit_sharing');
   const earningsClaimableCount=combined?claimCount(claims,'earnings'):claimableCount;
   const supplement=membership?.remaining?{orderCount:membership.remaining,consentRequired,
    ...(consentRequired&&supplementDocument?{agreement:supplementDocument}:{}),
    awaitingOrderId:awaitingTransferOrderId&&membership.orders.has(awaitingTransferOrderId)?awaitingTransferOrderId:null,
    claimableCount:consentRequired?0:claimCount(claims,'merchant_transfer')}:null;
   const customerCount=officer?.state==='active'?await dashboardCustomerCount(client,actor):null;
   const relation=await this.relationWithClient(client,actor);
   const pendingReferrer=await pendingSharingReferrer(client,actor,p?.enabled===true);
   const linkReferrer=!relation&&!pendingReferrer&&p?.enabled ? await this.linkReferrer(client,actor,p) : null;
   const qualification=await sharingQualification(client,actor);
   const promotionOnly=officer?.state==='promotion_only';
   const offersApplication=Boolean(p?.enabled&&(!officer||['rejected','terminated','promotion_only'].includes(officer.state)));
   const rootException=offersApplication&&await sharingRootException(client,this.config,actor);
   const effectiveOn=this.effectiveAgreementDate();
   const applicationOpen=Boolean(p?.enabled&&(!this.bankPayoutRetired||effectiveOn));
   const canApply=applicationOpen&&offersApplication&&(rootException||!promotionOnly&&qualification.met);
   // Older clients infer a purchase CTA from policy.enabled alone. Suppress
   // it only for prospective applicants; keep active sharing and attribution.
   const policy=officerPolicyView(officer?.v2_application_version&&p?{...p,basis_points:sharingV2BasisPoints}:p,
    this.wechatProfitSharingEnabled,this.bankPayoutRetired,this.wechatOfficerTransferEnabled);
   if(policy&&!applicationOpen&&(!officer||officer.state==='rejected'))policy.enabled=false;
   return {memberId:actor,officer:officerView(officer),applicationOpen,policy,relation,
    ...(supplement?{supplement}:{}),awaitingTransferOrderId:legacyTransferFixture(this.config)?awaitingTransferOrderId:null,claimableCount,earningsClaimableCount,profitConsentRequired,profitAgreement:profitConsentRequired?profitAgreement:null,
    pendingReferrer,linkReferrer,
    qualification,canApply,...(rootException?{rootException:true}:{}),
    ...(offersApplication?{applicationAgreement:applicationAgreement(effectiveOn,this.bankPayoutRetired,legacyTransferFixture(this.config))}:{}),
    canShare:Boolean(p?.enabled&&(officer?.state==='active'||promotionOnly&&rootException)),payee:payee?{version:payee.version,updatedAt:payee.updated_at}:null,
    metrics,orderMonths,customerCount};
  },'REPEATABLE READ');
 }
 async commandStatus(actorId:string|undefined,keyInput:string,abandon=false){
  const key=text(keyInput,'请求编号',8,160);
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-command:${actor}:${key}`]);
   const prior=(await client.query('SELECT request_hash,response,required_capability FROM sharing_command WHERE actor_id=$1 AND request_key=$2',[actor,key])).rows[0];
   if(prior){
    let allowed=!prior.required_capability||await this.authority.has(actor,prior.required_capability,client);
    if(prior.response?.transferred===true||typeof prior.response?.removed==='boolean'){
     const access=await customerAccess(client,this.config,actor);
     allowed=access.adjustCustomers&&(access.finance||!(prior.response.transferCount||prior.response.paidCount));
    }
    return {state:prior.request_hash==='abandoned'?'abandoned':'completed',...(allowed?{result:prior.response}:{redacted:true})};
   }
   if(abandon){await client.query(`INSERT INTO sharing_command(actor_id,request_key,request_hash,response) VALUES($1,$2,'abandoned','{"abandoned":true}')`,[actor,key]);return {state:'abandoned'};}
   return {state:'not_found'};
  });
 }
 async profitRequestDeadline(client:DbClient,actor:string,orderId:string,principalId:string|undefined){
  const plan=planClaims(await this.claimSource(client,actor,principalId,'earnings'),'earnings',orderId.toLowerCase());
  return plan.find(row=>row.orderId===orderId.toLowerCase()&&!row.cashless)?.deadline??null;
 }
 async ownsTransferConfirmation(client:DbClient,actor:string,orderId:string,principalId?:string){
  return legacyTransferFixture(this.config)||
    Boolean((await supplementMembership(client,this.config,actor,principalId))?.orders.has(orderId.toLowerCase()));
 }
 // A receipt permits consent to this order. The scheduled worker separately
 // enforces release, live balance, recovery offsets and the final payee binding.
 private async claimSource(client:DbClient,actor:string,principalId:string|undefined,mode:ClaimScope,scope:string[]|null=null):Promise<ClaimSource|null>{
  const profile=this.config.env==='test'?this.config.commerce.simulatedPayment??this.config.commerce.formalProtocol:this.config.commerce.formalProtocol;
  const terms=this.config.wechatProfitSharing;
  if(!profile||!terms||profile.appId!==this.config.wechat.appId||!principalId)return null;
  const profit=mode!=='merchant_transfer'&&this.wechatProfitSharingEnabled&&
   this.profitEffectiveDate()===terms.effectiveOn&&authorized(this.authorizeProfitRequest);
  const configured=mode!=='profit_sharing'?supplementRules(this.config):null;
  const rules=configured?.enabled&&authorized(this.authorizeSupplement)?configured:null;
  if(!profit&&!rules)return null;
  const deadlineSql=`CASE WHEN w.channel='profit_sharing' THEN
    payment.verified_paid_at+make_interval(days=>LEAST(w.freeze_days,$5))-interval '1 minute' END`;
  const supplementSql=rules?` OR (${supplementScopeSql('$9')} AND w.transfer_cutoff=$10::timestamptz AND w.effective_on=$11::date
    AND EXISTS(SELECT FROM commission_ledger_entry l WHERE l.order_id=w.order_id AND l.kind='release'
      AND l.amount_cents>=(SELECT sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=w.order_id
       AND e.kind IN ('accrual','refund_reversal'))))`:'';
  const rows=(await client.query(`SELECT w.order_id,w.channel,w.agreement_version,${requestedProfitSql} AS requested,
     to_char(w.effective_on,'YYYY-MM-DD') AS day,request_consent.agreement_digest,
     request_binding.digest,${deadlineSql} AS deadline,payment.amount_cents,${retainedCashSql} AS retained,
     (SELECT sum(e.amount_cents) FROM commission_ledger_entry e WHERE e.order_id=w.order_id
       AND e.kind IN ('accrual','refund_reversal')) AS earned
    FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
    JOIN commerce_order o ON o.id=w.order_id JOIN sharing_policy policy ON policy.id=s.sharing_policy_id
    JOIN commerce_shipment ship ON ship.order_id=o.id
    JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
    JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
    JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.member_id=o.member_id AND a.state='paid'
     AND a.out_trade_no=o.order_number AND a.app_id=payment.app_id AND a.merchant_id=payment.merchant_id
     AND a.amount_cents=payment.amount_cents AND a.currency=payment.currency
    ${profitRequestJoins('w')}
    WHERE ($1::uuid[] IS NULL OR w.order_id=ANY($1) OR ${requestedProfitSql}) AND s.referrer_member_id=$2 AND s.buyer_member_id<>$2 AND s.basis_points=3000
     AND ${verifiedSharingOrderSql} AND s.cash_merchandise_cents=payment.amount_cents-o.shipping_cents
     AND payment.app_id=$3 AND payment.merchant_id=$4 AND payment.verified_paid_at<=clock_timestamp()
     -- Honor the effective order snapshot for both single and combined requests.
     AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>policy.release_days)
     AND ((w.channel='profit_sharing' AND w.agreement_version='V2.0.4' AND w.effective_on<=$6::date
       AND ${deadlineSql}>clock_timestamp())${supplementSql})
     AND w.state='waiting' AND w.lease IS NULL AND NOT w.query_only AND w.submissions=0 AND w.started_at IS NULL
     AND w.out_order_no IS NULL AND w.provider_order_id IS NULL AND w.detail_id IS NULL
     AND ((w.issue IS NULL AND w.attempts=0) OR w.issue=ANY($7::text[])
       OR (w.channel='merchant_transfer' AND w.issue IN ('DAILY_LIMIT','LIMIT_EXCEEDED')))
     -- Only pre-reservation failures can be superseded. Respect channel
     -- backoff, require a later worker check and never waive a finance hold.
     AND NOT EXISTS(SELECT FROM sharing_profit_event e WHERE e.order_id=w.order_id
       AND e.event NOT IN ('MEMBER_REQUESTED','OFFSET_PRIORITY') AND e.event<>ALL($7::text[])
       AND NOT (w.channel='merchant_transfer' AND e.event IN ('HISTORICAL_TRANSFER_ROUTED','SUPPLEMENT_COHORT_PINNED','DAILY_LIMIT','LIMIT_EXCEEDED'))
       AND NOT (e.event IN ('INSUFFICIENT_UNSPLIT','UNKNOWN','QUERY_ONLY','FINANCE_RECHECK') AND EXISTS(
        SELECT FROM sharing_profit_event checked WHERE checked.order_id=w.order_id
          AND checked.event='AWAITING_REQUEST' AND checked.id>e.id
          AND (e.event<>'QUERY_ONLY' OR EXISTS(SELECT FROM sharing_profit_event f
            WHERE f.order_id=w.order_id AND f.event='FINANCE_RECHECK' AND f.id>e.id AND f.id<checked.id)))))
     AND request_binding.digest IS NOT NULL
     AND (NOT ${requestedProfitSql} OR w.next_at<=transaction_timestamp()
       OR (w.channel='merchant_transfer' AND w.issue IN ('DAILY_LIMIT','LIMIT_EXCEEDED')))
     AND ('wechat_miniprogram:'||request_identity.identity_id)=$8 AND request_identity.openid<>a.payer_openid
     AND NOT ${sharingDisputeSql('s')}
     AND NOT EXISTS(SELECT FROM commission_payment_inbox p WHERE p.order_id=o.id AND p.id<>payment.id)
     AND NOT EXISTS(SELECT FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='settlement')
     AND NOT EXISTS(SELECT FROM sharing_settlement_line l WHERE l.member_id=$2 AND l.state='reviewed' AND l.payout_by IS NOT NULL)
    ORDER BY (payment.verified_paid_at<=transaction_timestamp()-interval '1 minute' AND
      EXISTS(SELECT FROM commission_ledger_entry e WHERE e.order_id=w.order_id AND e.kind='release')) DESC,
      (${priorityOffsetSql} AND NOT ${requestedProfitSql}) DESC,
      CASE WHEN ${requestedProfitSql} THEN latest_request.request_id END NULLS LAST,
      LEAST(w.next_at,transaction_timestamp()),w.order_id
    ${scope?'FOR UPDATE OF w SKIP LOCKED':''}`,
    [scope,actor,profile.appId,profile.merchantId,terms.freezeDays,profit?terms.effectiveOn:null,
     profitRequestWaits,principalId,...(rules?[rules.cohort,rules.cutoff,rules.effectiveOn]:[])])).rows;
  if(!rows.length)return null;
  const agreements=new Map<string,string>(),eligible:ClaimSource['rows']=[];
  for(const row of rows){
   const key=row.agreement_version+'@'+row.day;
   if(!agreements.has(key))agreements.set(key,sharingProfitAgreement(row.day,row.agreement_version).digest);
   if(row.agreement_digest!==agreements.get(key)||Number(row.retained)<=0)continue;
   const amount=sharingProfitAmounts(Number(row.retained));
   if(!amount.net||amount.gross!==Number(row.earned))continue;
   eligible.push({orderId:row.order_id,channel:row.channel,digest:row.digest,deadline:row.deadline?.toISOString()??null,
    net:amount.net,paid:BigInt(row.amount_cents),requested:row.requested});
  }
  const {carry}=await offsetPlan(client,actor,0);
  const daily=rules?await transferDailyBalance(client,rules,actor):0;
  return {rows:eligible,recovery:carry,transferDaily:daily,perBill:rules?.perBillCents??0,maxBps:terms.maxBps};
 }
 // The initial bound set is retained across database retries. After taking the
 // finance/order locks a second read can only remove candidates. Orders that
 // become eligible later need a new tap, including after an empty response.
 private async requestProfits(client:DbClient,actor:string,principalId:string|undefined,initial:ProfitRequest[],mode:ClaimScope,target?:string){
  const empty={requested:false,requestedCount:0};
  const selected=(row:ProfitRequest)=>!row.cashless&&(!target||(target===row.orderId&&row.channel==='profit_sharing'));
  if(!initial.some(selected))return empty;
  const snapshot=new Map(initial.map(row=>[row.orderId,row]));
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
  await lockOfficerOrders(client,actor);
  const current=await this.claimSource(client,actor,principalId,mode,[...snapshot.keys()]);
  const plan=planClaims(current,mode,target).filter(row=>{
   const before=snapshot.get(row.orderId);
   return before?.channel===row.channel&&before.digest===row.digest&&(row.cashless||(!before.cashless&&selected(row)));
  });
  if(!plan.some(selected))return empty;
  // Wake any fully offset predecessor in the same queue without authorizing
  // a payout for it. Only positive entries get a bound MEMBER_REQUESTED event.
  const result=await client.query(`WITH eligible AS (
    SELECT * FROM unnest($1::uuid[],$2::text[],$3::timestamptz[],$4::boolean[],$5::text[])
      WITH ORDINALITY AS e(order_id,digest,deadline,cashless,channel,position)
   ), due AS (
    UPDATE sharing_profit_order w SET next_at=LEAST(w.next_at,transaction_timestamp()),
      issue=CASE WHEN e.cashless AND w.channel='merchant_transfer' AND w.issue IN ('DAILY_LIMIT','LIMIT_EXCEEDED')
        THEN 'AWAITING_OFFSET' ELSE w.issue END
     FROM eligible e WHERE e.order_id=w.order_id AND (e.deadline>clock_timestamp() OR w.channel='merchant_transfer')
       AND w.channel=e.channel AND w.state='waiting' AND w.lease IS NULL AND w.submissions=0 AND NOT w.query_only
     RETURNING w.order_id,e.digest,e.cashless,e.position
   ), recorded AS (
    INSERT INTO sharing_profit_event(order_id,event,evidence_sha256)
     SELECT order_id,CASE WHEN cashless THEN 'OFFSET_PRIORITY' ELSE 'MEMBER_REQUESTED' END,digest
      FROM due d WHERE NOT cashless OR NOT EXISTS(
       SELECT FROM sharing_profit_event p WHERE p.order_id=d.order_id AND p.event='OFFSET_PRIORITY' AND p.evidence_sha256=d.digest)
      ORDER BY d.position
    RETURNING event
   ) SELECT count(*)::integer AS count FROM recorded WHERE event='MEMBER_REQUESTED'`,
    [plan.map(row=>row.orderId),plan.map(row=>row.digest),plan.map(row=>row.deadline),plan.map(row=>row.cashless),
     plan.map(row=>row.channel)]);
  const requestedCount=Number(result.rows[0].count);
  return {requested:requestedCount>0,requestedCount};
 }
 async memberCommand(actorId:string|undefined,key:string,action:string,input:Row,principalId?:string){
  if(!['apply','confirm_profit','request_profit','request_all_profit','request_all_earnings','request_supplement','confirm_supplement','payee','share','bind_visit','change_referrer'].includes(action))fail('SHARING_ACTION_INVALID','操作无效',422);
  let initial:ProfitRequest[]|undefined;
  return this.command(actorId,key,action,input,async(client,actor)=>{
   if(action==='request_profit'||action==='request_all_profit'||action==='request_supplement'||action==='request_all_earnings'){
    const single=action==='request_profit';
    if(!input||typeof input!=='object'||Array.isArray(input)||
       (single?Object.keys(input).length!==1||!Object.hasOwn(input,'orderId'):Object.keys(input).length!==0))
     fail('SHARING_INPUT_INVALID',single?'仅可提交本人订单编号':'仅可申请本人当前可提订单',422);
    const orderId=single?id(input.orderId).toLowerCase():undefined;
    const mode:ClaimScope=single||action==='request_all_earnings'?'earnings':action==='request_supplement'?'merchant_transfer':'profit_sharing';
    if(mode==='merchant_transfer'&&!supplementRules(this.config)?.enabled)fail('SHARING_TRANSFER_UNAVAILABLE','当前暂无可申请的补发订单',409);
    initial??=planClaims(await this.claimSource(client,actor,principalId,mode),mode,orderId);
    const result=await this.requestProfits(client,actor,principalId,initial,mode,orderId);
    if(!single)return result;
    if(!result.requested)fail('SHARING_PROFIT_REQUEST_UNAVAILABLE','当前订单暂不可提取，请核对订单状态');
    return {orderId,requested:true};
   }
   if(action==='bind_visit')return this.bindVisit(client,actor,input);
   if(action==='change_referrer')return this.changeReferrer(client,actor,input);
   const p=(await client.query(currentSharingPolicySql)).rows[0];
   const officer=(await client.query('SELECT * FROM sharing_officer WHERE member_id=$1 FOR UPDATE',[actor])).rows[0];
   if(action==='confirm_profit'||action==='confirm_supplement'){
    const membership=action==='confirm_supplement'&&officer?await supplementMembership(client,this.config,actor,principalId):null;
    const document=action==='confirm_supplement'
     ?membership?.pending?sharingProfitAgreement(membership.effectiveOn,'V2.0.5'):null
     :await this.profitDocument(client,actor,officer);
    if(!document)fail('SHARING_AGREEMENT_NOT_EFFECTIVE','当前暂无待确认的微信分账协议',409);
    if(Object.keys(input).some(key=>key!=='agreement')||
      Object.keys(input.agreement??{}).some(key=>!['accepted','version','digest','effectiveOn'].includes(key)))
     fail('SHARING_INPUT_INVALID','仅可确认本人协议',422);
    requireAcceptance(input,document);
    await saveAgreement(client,document);
    return {confirmed:true,agreement:await recordProfitConsent(client,actor,document)};
   }
   if(action==='apply'){
    if(!p?.enabled)fail('SHARING_APPLICATION_UNAVAILABLE','分享官申请尚未开放',503);
    if(officer&&!['rejected','terminated','promotion_only'].includes(officer.state))fail('SHARING_APPLICATION_EXISTS','申请已提交，请查看当前状态');
    const rootException=await sharingRootException(client,this.config,actor);
    if(officer?.state==='promotion_only'&&!rootException)fail('SHARING_OFFICER_INACTIVE','分享官资格当前不可推广',403);
    const effectiveOn=this.effectiveAgreementDate();
    if(this.bankPayoutRetired&&!effectiveOn)fail('SHARING_AGREEMENT_NOT_EFFECTIVE','分享官申请暂未开放',409);
    if(!rootException&&!(await sharingQualification(client,actor)).met)fail('SHARING_PURCHASE_REQUIRED','购买精华套组1组后可申请；退款或售后中的商品暂不计入',409);
    const document=effectiveOn?applicationAgreement(effectiveOn,this.bankPayoutRetired,legacyTransferFixture(this.config)):null;
    if(document)requireAcceptance(input,document);
    else if(this.bankPayoutRetired||rootException||input.agreement!==undefined||officer?.v2_application_version)
     fail('SHARING_AGREEMENT_NOT_EFFECTIVE','合作协议尚未启用',409);
    const note=input.note===undefined?'':text(input.note,'申请说明',0,500);
    const row=(await client.query(`INSERT INTO sharing_officer(member_id,state,application_note,referral_code) VALUES($1,'pending',$2,$3)
     ON CONFLICT(member_id) DO UPDATE SET state='pending',application_note=$2,review_reason='',version=sharing_officer.version+1,updated_at=clock_timestamp() RETURNING *`,[actor,note,(await client.query('SELECT user_code FROM member_card_number WHERE member_id=$1',[actor])).rows[0].user_code])).rows[0];
    if(effectiveOn&&document){
     const {digest}=document;
     await saveAgreement(client,document);
     if(this.wechatProfitSharingEnabled)await recordProfitConsent(client,actor,document);
     await client.query(`INSERT INTO sharing_v2_application(member_id,application_version,agreement_version,agreement_digest,effective_on,accepted_at)
      VALUES($1,$2,$3,$4,$5,$6)`,[actor,row.version,document.version,digest,effectiveOn,row.updated_at]);
     await client.query('UPDATE sharing_officer SET v2_application_version=$2 WHERE member_id=$1',[actor,row.version]);
    }
    await this.event(client,actor,row,officer?.state??null,rootException?'最高管理员本人确认合作协议':'购买条件已核验，提交申请');
    const reason='最高管理员特例，免购买及二次审核';
    const opened=rootException?(await client.query(`UPDATE sharing_officer SET state='active',review_reason=$2,
      version=version+1,updated_at=clock_timestamp() WHERE member_id=$1 RETURNING *`,[actor,reason])).rows[0]:row;
    if(rootException){
     await this.event(client,actor,opened,'pending',reason,true);
     await restorePerformanceCustomers(client,actor,actor,opened.version);
    }
    return {state:opened.state,version:opened.version,referralCode:opened.referral_code,...(rootException?{rootException:true}:{}),
     ...(effectiveOn&&document?{agreement:{version:document.version,digest:document.digest,effectiveOn,acceptedAt:row.updated_at.toISOString()}}:{})};
   }
   if(!officer)fail('SHARING_OFFICER_REQUIRED','请先申请分享官资格',403);
   if(action==='payee'){
    if(this.bankPayoutRetired)fail('SHARING_PAYEE_RETIRED','微信零钱收款无需填写银行账户',409);
    if(officer.state==='promotion_only')fail('SHARING_AGREEMENT_REQUIRED','请本人确认分享官合作协议',409);
    const payload={legalName:text(input.legalName,'收款人姓名',2,80),channel:text(input.channel,'收款方式',1,60),account:text(input.account,'收款账号',3,160)};
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-payee:${actor}`]);
    const expected=int(input.expectedVersion,'资料版本',0,2_000_000_000),current=(await client.query('SELECT version FROM sharing_payee WHERE member_id=$1 FOR UPDATE',[actor])).rows[0];
    if((current?.version??0)!==expected)fail('VERSION_CONFLICT','结算资料已更新，请重新打开');
    const updated=(await client.query(`INSERT INTO sharing_payee(member_id,encrypted_payload) VALUES($1,$2)
     ON CONFLICT(member_id) DO UPDATE SET encrypted_payload=$2,version=sharing_payee.version+1,updated_at=clock_timestamp() RETURNING version`,[actor,this.seal(payload,`sharing-payee:${actor}`)])).rows[0];return {saved:true,version:updated.version};
   }
   if(!p?.enabled||!await this.canPromote(client,actor,officer.state))fail('SHARING_OFFICER_INACTIVE','分享官资格当前不可推广',403);
   const code=text(input.productCode,'商品',3,64);
   const product=(await client.query("SELECT code FROM catalog_product WHERE code=$1 AND publication_status='published' AND qualification_status='eligible'",[code])).rows[0];
   if(!product)fail('SHARING_PRODUCT_UNAVAILABLE','该商品当前不可推广',404);
   const shareId=await officerShareLink(client,actor,code);
   return {shareId,productCode:code,path:`/pages/product/index?id=${encodeURIComponent(code)}&officer_share=${shareId}`};
  });
 }
 async event(client:DbClient,actor:string,row:Row,from:string|null,reason:string,rootException=false){await client.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,root_exception)
  VALUES($1,$2,$3,$4,$5,$6,$7)`,[row.member_id,row.version,from,row.state,actor,reason,rootException]);}
 async visit(shareId:string,visitKeyInput:unknown){
  if(!/^[0-9a-f]{32}$/.test(shareId))fail('SHARING_LINK_NOT_FOUND','分享链接不可用',404);
  const visitKey=text(visitKeyInput,'访问凭据',16,160);
  return transaction(this.pool,client=>this.recordVisit(client,shareId,visitKey));
 }
 async recordVisit(client:DbClient,shareId:string,visitKey:string){
   const link=await this.visitLink(client,shareId);
   if(!link||link.product_code&&(link.publication_status!=='published'||link.qualification_status!=='eligible'))
    fail('SHARING_LINK_NOT_FOUND','分享内容当前不可查看',404);
   const productCode: string | null = link.product_code || null;
   const policy=(await client.query(currentSharingPolicySql)).rows[0];
   if(link.member_status!=='active'||!policy?.enabled||!await canPromoteSharingOfficer(client,this.config,link.officer_id,link.state))
    return {productCode,visitToken:null};
   const ciphertext=await this.saveVisit(client,shareId,visitKey,null);
   return {productCode,visitToken:this.unseal(ciphertext!,`sharing-visit:${shareId}:${visitKey}`).token};
 }
 /** A verified checkout can complete its own visit if background sync was interrupted. */
 async recordCheckoutVisit(client:DbClient,buyerId:string,productCode:string,{shareId,visitKey}:CheckoutSharingSource){
   const link=await this.visitLink(client,shareId);
   if(!link||link.product_code!==productCode||link.officer_id===buyerId||link.state!=='active'||link.member_status!=='active'
     ||link.publication_status!=='published'||link.qualification_status!=='eligible')return;
   if(!(await client.query(currentSharingPolicySql)).rows[0]?.enabled)return;
   await this.saveVisit(client,shareId,visitKey,buyerId);
 }
 private async visitLink(client:DbClient,shareId:string){
   return (await client.query<OfficerVisitLink>(`SELECT l.officer_id,l.product_code,o.state,p.publication_status,p.qualification_status,m.status AS member_status
    FROM sharing_link l JOIN sharing_officer o ON o.member_id=l.officer_id JOIN member m ON m.id=l.officer_id
    LEFT JOIN catalog_product p ON p.code=l.product_code WHERE l.share_id=$1`,[shareId])).rows[0];
 }
 private async saveVisit(client:DbClient,shareId:string,visitKey:string,buyerId:string|null){
   const token=randomBytes(32).toString('base64url');
   const visit=(await client.query<{token_ciphertext:string}>(`INSERT INTO sharing_visit(share_id,visit_key,token_hash,token_ciphertext,visitor_id,bound_at)
    VALUES($1,$2,$3,$4,$5,CASE WHEN $5::uuid IS NOT NULL THEN clock_timestamp() END)
    ON CONFLICT(share_id,visit_key) DO UPDATE SET visitor_id=COALESCE(sharing_visit.visitor_id,EXCLUDED.visitor_id),
      bound_at=COALESCE(sharing_visit.bound_at,EXCLUDED.bound_at)
    WHERE EXCLUDED.visitor_id IS NULL OR sharing_visit.visitor_id IS NULL OR sharing_visit.visitor_id=EXCLUDED.visitor_id
    RETURNING token_ciphertext`,[shareId,visitKey,sharingHash(token),this.seal({token},`sharing-visit:${shareId}:${visitKey}`),buyerId])).rows[0];
   return visit?.token_ciphertext;
 }
 private async bindVisit(client:DbClient,actor:string,input:Row){
  const token=text(input.visitToken,'访问凭据',43,43),hash=sharingHash(token);
  const visit=(await client.query('SELECT id,visitor_id FROM sharing_visit WHERE token_hash=$1 FOR UPDATE',[hash])).rows[0];
  if(!visit)fail('SHARING_VISIT_NOT_FOUND','访问凭据无效',404);
  if(visit.visitor_id&&visit.visitor_id!==actor)fail('SHARING_VISIT_ALREADY_BOUND','访问凭据已使用',409);
  await client.query('UPDATE sharing_visit SET visitor_id=$1,bound_at=COALESCE(bound_at,clock_timestamp()) WHERE id=$2',[actor,visit.id]);
  // A chat forward can preserve the original link. This proves a visit, not who recommended the buyer.
  return {recorded:true};
 }
 private async linkReferrer(client:DbClient,buyer:string,policy:Row){
  const sort=policy.priority==='first'?'ASC':'DESC';
  const result=await client.query<{code:string;label:string}>(`SELECT o.referral_code AS code,m.display_name AS label
   FROM sharing_visit v JOIN sharing_link l ON l.share_id=v.share_id
   JOIN sharing_officer o ON o.member_id=l.officer_id JOIN member m ON m.id=o.member_id
   WHERE v.visitor_id=$1 AND v.bound_at IS NOT NULL AND o.member_id<>$1 AND o.state='active' AND m.status='active'
     AND ($2::int IS NULL OR v.visited_at>transaction_timestamp()-make_interval(days=>$2))
     AND (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version)<=v.visited_at)
     AND (l.product_code='' OR EXISTS(SELECT 1 FROM catalog_product p WHERE p.code=l.product_code
       AND p.publication_status='published' AND p.qualification_status='eligible'))
     AND NOT EXISTS(SELECT 1 FROM sharing_customer_relation r
       WHERE r.buyer_id=$1 AND r.officer_id=o.member_id AND r.removed_at IS NOT NULL)
   ORDER BY v.visited_at ${sort},v.id ${sort} LIMIT 1`,[buyer,policy.attribution_days]);
  return result.rows[0]??null;
 }
 private async setChosenRelation(client:DbClient,buyer:string,officer:string,at:Date,p:Row,prior:Row|undefined){
  const version=(await client.query('SELECT COALESCE(max(version),0)+1 AS version FROM sharing_relation_event WHERE buyer_id=$1',[buyer])).rows[0].version;
  const expiry=p.attribution_days===null?null:new Date(at.getTime()+p.attribution_days*86400_000);
  await client.query(`INSERT INTO sharing_relation_event(buyer_id,version,from_officer_id,to_officer_id,visit_id,source)
   VALUES($1,$2,$3,$4,NULL,'member_choice')`,[buyer,version,prior?.officer_id??null,officer]);
  await client.query(`INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version)
   VALUES($1,$2,NULL,'member_choice',$3,$4,$5,$6) ON CONFLICT(buyer_id) DO UPDATE
   SET officer_id=EXCLUDED.officer_id,visit_id=NULL,source='member_choice',effective_at=EXCLUDED.effective_at,
       expires_at=EXCLUDED.expires_at,policy_id=EXCLUDED.policy_id,version=EXCLUDED.version,removed_at=NULL,paid_protection=false`,
   [buyer,officer,at,expiry,p.id,version]);
 }
 async relationWithClient(client:DbClient,buyer:string){
  const r=(await client.query(`SELECT r.*,o.referral_code,o.state,a.agreement_version,m.display_name FROM sharing_customer_relation r
   JOIN sharing_officer o ON o.member_id=r.officer_id JOIN member m ON m.id=o.member_id
   LEFT JOIN sharing_v2_application a ON a.member_id=o.member_id AND a.application_version=o.v2_application_version
   WHERE r.buyer_id=$1 AND r.removed_at IS NULL AND r.effective_at<=clock_timestamp()
     AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())`,[buyer])).rows[0];
  return r?{code:r.referral_code,label:r.display_name,displayName:r.display_name,version:r.version,state:r.state,expiresAt:r.expires_at,source:r.source,
   ...(r.agreement_version?{agreementVersion:r.agreement_version}:{})}:null;
 }
 async previewReferrer(actorId:string|undefined,codeInput:unknown){
  const code=text(codeInput,'用户编号',12,12).toUpperCase();
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   const row=(await client.query(`SELECT n.member_id,n.user_code,m.display_name,o.state,o.v2_application_version,
    (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version) IS NOT NULL) AS approved FROM member_card_number n
    JOIN member m ON m.id=n.member_id LEFT JOIN sharing_officer o ON o.member_id=n.member_id
    WHERE n.user_code=$1 AND m.status='active'`,[code])).rows[0];
   if(!row)fail('SHARING_REFERRER_UNAVAILABLE','未找到此用户编号',404);
   if(row.member_id===actor)fail('SHARING_SELF_REFERRAL','不能将自己设为推荐人',422);
   const p=(await client.query(currentSharingPolicySql)).rows[0];
   const current=await this.relationWithClient(client,actor);
  const pending=await pendingSharingReferrer(client,actor,p?.enabled===true);
  const unchanged=current?.code===row.user_code;
  if(!unchanged&&row.state==='active')await preventCustomerCycle(client,actor,row.member_id);
  return {code:row.user_code,label:row.display_name,displayName:row.display_name,
    eligible:row.state==='active'&&row.approved===true&&p?.enabled===true,unchanged,
    onFirstValidOrder:!unchanged&&(!!row.v2_application_version||!!current?.agreementVersion||!!pending),current};
  });
 }
 private async changeReferrer(client:DbClient,actor:string,input:Row){
  if(input.confirmed!==true)fail('SHARING_REFERRER_CONFIRM_REQUIRED','请确认更换后的推荐人',422);
  const code=text(input.code,'用户编号',12,12).toUpperCase();
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${actor}`]);
  await lockOfficerHierarchy(client,actor);
  const p=(await client.query(currentSharingPolicySql)).rows[0];
  if(!p?.enabled)fail('SHARING_UNAVAILABLE','当前暂不可更换推荐人',503);
  const prior=(await client.query(`SELECT r.*,o.v2_application_version,
    r.removed_at IS NULL AND r.effective_at<=clock_timestamp()
      AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp()) AS is_current
   FROM sharing_customer_relation r
   JOIN sharing_officer o ON o.member_id=r.officer_id WHERE r.buyer_id=$1 FOR UPDATE OF r`,[actor])).rows[0];
  const current=prior?.is_current?prior:undefined;
  if((current?.version??0)!==int(input.expectedVersion,'推荐关系版本',0,2_000_000_000))fail('VERSION_CONFLICT','推荐人已更新，请重新确认');
  const pending=await pendingSharingReferrer(client,actor,true);
  if((pending?.id??null)!==(input.expectedPendingId??null))fail('VERSION_CONFLICT','待生效推荐人已更新，请重新确认');
  const officer=(await client.query(`SELECT o.member_id,o.v2_application_version FROM sharing_officer o JOIN member m ON m.id=o.member_id
   WHERE o.referral_code=$1 AND o.state='active' AND m.status='active'
   AND (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version) IS NOT NULL)
   FOR SHARE OF o,m`,[code])).rows[0];
  if(!officer)fail('SHARING_REFERRER_UNAVAILABLE','该分享官当前不可选择',404);
  if(officer.member_id===actor)fail('SHARING_SELF_REFERRAL','不能将自己设为推荐人',422);
  if(current?.officer_id===officer.member_id){
   await client.query("UPDATE sharing_v2_referral_intent SET state='superseded' WHERE buyer_id=$1 AND state='pending' AND source='member_choice'",[actor]);
   return this.relationWithClient(client,actor);
  }
  await preventCustomerCycle(client,actor,officer.member_id);
  if(officer.v2_application_version||current?.v2_application_version||pending){
   await setSharingV2Intent(client,actor,officer.member_id);
   return {pendingReferrer:await pendingSharingReferrer(client,actor,true),current:await this.relationWithClient(client,actor)};
  }
  const at=(await client.query('SELECT clock_timestamp() AS at')).rows[0].at;
  await this.setChosenRelation(client,actor,officer.member_id,at,p,prior);
  return this.relationWithClient(client,actor);
 }
 async readOwnPayee(actorId:string|undefined,reveal:boolean){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   if(this.bankPayoutRetired)return {payee:null};
   const payee=(await client.query(`SELECT p.version,p.updated_at,p.encrypted_payload FROM sharing_payee p
    JOIN sharing_officer o ON o.member_id=p.member_id AND o.state<>'promotion_only'
    WHERE p.member_id=$1`,[actor])).rows[0];
   if(!payee)return {payee:null};
   const summary={version:payee.version,updatedAt:payee.updated_at};
   if(!reveal)return {payee:summary};
   const {legalName,channel,account}=this.unseal(payee.encrypted_payload,`sharing-payee:${actor}`);
   if(typeof legalName!=='string'||typeof channel!=='string'||typeof account!=='string'||account.length<3)
    fail('SHARING_PAYEE_INVALID','收款资料暂无法读取，重新填写后可保存',409);
   await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,trace_id)
    VALUES($1,'sharing.payee_self_reveal','sharing_payee',$2,$3)`,[`member:${actor}`,actor,randomUUID()]);
   return {payee:{...summary,legalName,channel,account}};
  });
 }
 async readPayee(actorId:string|undefined,targetInput:string,settlement?:{lineId?:unknown;expectedVersion?:unknown}){
  return transaction(this.pool,async client=>{
   const actor=await this.authority.requireWithClient(client,actorId,'commission.settlement.approve'),target=id(targetInput);
   if(!settlement)fail('SHARING_PAYMENT_SCOPE_REQUIRED','请从付款明细查看收款资料',403);
   const lineId=id(settlement.lineId);
   const line=(await client.query(`SELECT state,version,payee_version,payee_snapshot,payout_by,payout_unknown_at FROM sharing_settlement_line
     WHERE id=$1 AND member_id=$2 FOR SHARE`,[lineId,target])).rows[0];
   if(!line||line.version!==int(settlement.expectedVersion,'结算版本',1,2_000_000_000))
    fail('VERSION_CONFLICT','结算记录已更新，请重新加载');
   if(this.bankPayoutRetired&&line.state!=='paid')
    fail('SHARING_BANK_RETIRED','历史付款请核对实际出款凭证，不能发起新汇款',409);
   if(line?.state==='voided')fail('SHARING_LINE_FINAL','本条月结已撤销');
   if(line&&line.state!=='paid'&&(!line.payout_by||line.payout_by!==actor||line.payout_unknown_at))
    fail('SHARING_PAYMENT_NOT_STARTED','请先锁定付款，结果待查时不得重复汇款');
   if(line.state==='reviewed'){
    const current=(await client.query('SELECT version FROM sharing_payee WHERE member_id=$1 FOR SHARE',[target])).rows[0];
    const sources=(await client.query(`${sharingOrderProjection} JOIN sharing_settlement_allocation a ON a.order_id=s.order_id
     WHERE a.line_id=$1 AND ${verifiedSharingOrderSql} AND s.referrer_member_id=$2`,[lineId,target])).rows;
    if(!current||current.version!==line.payee_version||!sources.length||sources.some(r=>{
     const view=sharingOrderView(r);return view.disputed||view.reservedRecoveryCents>0;
    }))fail('SHARING_PAYMENT_RECHECK','收款资料或订单已变化，请核对银行结果，勿再次付款');
   }
   const payload=line.payee_snapshot,version=line.payee_version;
   if(!payload)fail('SHARING_PAYEE_MISSING','该记录尚无可核对的收款资料');
   await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
    VALUES($1,'sharing.payee_read','sharing_payee',$2,$3,$4)`,[`member:${actor}`,target,lineId?{lineId}:null,randomUUID()]);
   return {...this.unseal(payload,`sharing-payee:${target}`),version};
  });
 }
 async customers(actorId:string|undefined,query:{limit?:unknown;cursor?:unknown}={}){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   const officer=(await client.query("SELECT 1 FROM sharing_officer WHERE member_id=$1 AND state='active'",[actor])).rows[0];
   if(!officer)fail('SHARING_CUSTOMERS_UNAVAILABLE','当前资格暂不可查看客户资料',403);
   return dashboardCustomers(client,this.config.env,actor,query,customerOrdersSql,this.config.wechat.appId);
  },'REPEATABLE READ');
 }
 async customerPurchases(actorId:string|undefined,key:string,query:{limit?:unknown;cursor?:unknown}={}){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   return dashboardPurchases(client,actor,id(key).toLowerCase(),query,customerOrdersSql);
  },'REPEATABLE READ');
 }
 async orders(actorId:string|undefined,query:{limit?:unknown;cursor?:unknown;id?:string;lineId?:string;view?:string;month?:unknown;fulfillment?:unknown}={}){
  return transaction(this.pool,async client=>{
   const actor=await requireActiveMemberWithClient(client,actorId);
   const timeline=query.view==='timeline';
   if(!timeline&&(query.view!==undefined||query.month!==undefined||query.fulfillment!==undefined))
    fail('SHARING_ORDER_VIEW_INVALID','列表类型无效',422);
   const {month,fulfillment}=dashboardOrderFilters(query.month,query.fulfillment);
   const scope=pageScope(timeline?['officer-timeline',actor,query.id??'',query.lineId??'',month??'',fulfillment??'']
    :['officer-orders',actor,query.id??'',query.lineId??'']);
   const limit=pageLimit(query.limit),cursor=readPageCursor(query.cursor,scope);
   const orderAt=timeline?'o.created_at':'s.created_at';
   const filter=timeline?`
    AND ($7::date IS NULL OR (o.created_at >= ($7::date::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND o.created_at < (($7::date + INTERVAL '1 month') AT TIME ZONE 'Asia/Shanghai')))
    AND ($8::text IS NULL OR CASE $8
      WHEN 'unshipped' THEN o.status='paid' AND ship.shipped_at IS NULL AND ship.receipt_confirmed_at IS NULL
      WHEN 'shipped' THEN o.status='paid' AND ship.shipped_at IS NOT NULL AND ship.receipt_confirmed_at IS NULL
      WHEN 'received' THEN ship.receipt_confirmed_at IS NOT NULL ELSE false END)`:'';
   const params:unknown[]=[actor,query.id?id(query.id):null,cursor?.at??null,cursor?.id??null,limit+1,query.lineId?id(query.lineId):null];
   if(timeline)params.push(month?month+'-01':null,fulfillment??null);
   const rows=(await client.query(`${sharingOrderProjection}
    WHERE ${verifiedSharingOrderSql} AND s.referrer_member_id=$1
    AND ($2::uuid IS NULL OR s.order_id=$2) AND ($3::timestamptz IS NULL OR (${orderAt},s.order_id)<($3,$4::uuid))
    AND ($6::uuid IS NULL OR EXISTS(SELECT 1 FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE a.order_id=s.order_id AND a.line_id=$6 AND l.member_id=$1))
    ${filter} ORDER BY ${orderAt} DESC,s.order_id DESC LIMIT $5`,params)).rows;
   const page=finishPage(rows.map(row=>({id:row.order_id,cursorAt:timeline?row.ordered_cursor_at:row.created_cursor_at,row})),limit,scope);
   const buyerIds=timeline?page.items.filter(({row})=>!row.attribution_review_pending||row.attribution_review_cash_cents!=null).map(({row})=>row.buyer_member_id):[];
   const active=buyerIds.length>0&&(await client.query("SELECT 1 FROM sharing_officer WHERE member_id=$1 AND state='active'",[actor])).rowCount;
   const profiles=await dashboardProfiles(client,this.config.env,active?buyerIds:[]);
   return {...page,items:page.items.map(({row})=>({...sharingOrderView(row,this.bankPayoutRetired,true),...(timeline?{
    orderedAt:row.ordered_at,buyer:row.attribution_review_pending&&row.attribution_review_cash_cents==null?null:profiles.get(row.buyer_member_id)??null
   }:{})}))};
  },'REPEATABLE READ');
 }
 async adminCommand(actorId:string|undefined,key:string,action:string,input:Row){
  if(['request_profit','request_all_profit','request_supplement','confirm_supplement','request_all_earnings'].includes(action))fail('SHARING_ACTION_INVALID','请从本人的推广订单操作',403);
  return this.command(actorId,key,action,input,async(client,actor)=>{
   if(action==='customer_relation')return changeSharingCustomer(client,actor,input);
   if(action==='transfer_customer')return transferSharingCustomer(client,this.config,actor,input);
   if(action==='policy'){
    await this.require(client,actor,'commission.rate.manage');const p=sharingPolicyInput(input);
    if(this.bankPayoutRetired&&p.basisPoints!==sharingV2BasisPoints)
     fail('SHARING_PROFIT_RATE_LOCKED','分享官税前佣金比例固定为30%',422);
    if(this.wechatProfitSharingEnabled&&this.config.wechatProfitSharing&&p.releaseDays>=this.config.wechatProfitSharing.freezeDays)
     fail('SHARING_PROFIT_RELEASE_INVALID','收货后等待天数须短于微信分账期限',422);
    const current=(await client.query(currentSharingPolicySql)).rows[0];if((current?.version??0)!==int(input.expectedVersion,'规则版本',0,2_000_000_000))fail('VERSION_CONFLICT','规则已更新，请重新加载');
    const row=(await client.query(`INSERT INTO sharing_policy(enabled,attribution_days,priority,self_purchase,basis_points,release_days,reason,created_by,created_principal)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[p.enabled,p.attributionDays,p.priority,p.selfPurchase,p.basisPoints,p.releaseDays,p.reason,actor,`member:${actor}`])).rows[0];return officerPolicyView(row,this.wechatProfitSharingEnabled,this.bankPayoutRetired,this.wechatOfficerTransferEnabled);
   }
   if(action==='officer_state'){
    await this.require(client,actor,'member.manage');const target=id(input.memberId).toLowerCase(),desired=text(input.state,'资格状态'),expected=int(input.expectedVersion,'申请版本',1,2_000_000_000);
    if(target===actor)fail('SHARING_SELF_REVIEW_FORBIDDEN','不能审核自己的分享官资格',403);
    const targetMember=await requireActiveMemberWithClient(client,target);
    const row=(await client.query('SELECT * FROM sharing_officer WHERE member_id=$1 FOR UPDATE',[targetMember])).rows[0];
    if(!row||row.version!==expected)fail('VERSION_CONFLICT','申请已更新，请重新加载');
    const allowed:Record<string,string[]>={pending:['active','rejected'],active:['suspended','terminated'],suspended:['active','terminated'],promotion_only:['terminated'],rejected:[],terminated:[]};
    if(!allowed[row.state]?.includes(desired))fail('SHARING_STATE_INVALID','当前不能切换到此资格状态');
    const approving=row.state==='pending'&&desired==='active';
    if(approving&&!(await sharingQualification(client,target)).met)
      fail('SHARING_PURCHASE_REQUIRED','该会员的精华套组购买条件未达成，请核对退款及售后状态',409);
    const reason=text(approving?input.reason??'':input.reason,'处理依据',approving?0:2);
    const updated=(await client.query('UPDATE sharing_officer SET state=$2,review_reason=$3,version=version+1,updated_at=clock_timestamp() WHERE member_id=$1 RETURNING *',[target,desired,reason])).rows[0];
    if(desired==='terminated'){
     if(row.v2_application_version)await clearSharingV2Referrals(client,target);
     else await client.query("UPDATE sharing_v2_referral_intent SET state='released' WHERE officer_id=$1 AND state='pending'",[target]);
    }
    await this.event(client,actor,updated,row.state,reason);
    if(approving)await restorePerformanceCustomers(client,target,actor,updated.version);
    return {state:updated.state,version:updated.version,referralCode:updated.referral_code};
   }
   fail('SHARING_ACTION_INVALID','操作无效',422);
  });
 }
}

/** Same transaction as order creation; explicit customer ownership is independent of points/legacy referral. */
export async function snapshotSharingOfficer(client:DbClient,orderId:string,buyerId:string,sourceKind:string,cashMerchandiseCents:number){
 const policy=(await client.query(currentSharingPolicySql)).rows[0];if(!policy?.enabled)return null;
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyerId}`]);
 if(sourceKind==='verified_commerce'){
  await protectPaidCustomer(client,buyerId);
  if((await client.query(`SELECT 1 FROM (${queuedReferralSql}) q WHERE q.buyer_member_id=$1
     AND NOT EXISTS(SELECT 1 FROM sharing_customer_relation r WHERE r.buyer_id=$1 AND r.removed_at IS NULL
       AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp()))
     LIMIT 1`,[buyerId])).rowCount)fail('SHARING_PAYMENT_SYNCING','上一笔付款正在确认，请稍后重试',409);
 }
 const intent=(await client.query(`SELECT i.officer_id,i.visit_id,i.id AS intent_id,o.v2_application_version,NULL::uuid AS relation_event_id,
   o.state='active' AND m.status='active'
     AND (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version) IS NOT NULL) AS eligible
  FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id JOIN member m ON m.id=o.member_id
  WHERE i.buyer_id=$1 AND i.state='pending' AND i.source='member_choice'
  FOR SHARE OF i,o,m`,[buyerId])).rows[0];
 // Keep the confirmed choice visible during suspension. New orders must not silently revert to a different officer.
 if(intent&&(!intent.eligible||sourceKind!=='verified_commerce'))return null;
 const relation=intent??(await client.query(`SELECT r.officer_id,r.visit_id,e.id AS relation_event_id,NULL::uuid AS intent_id,o.v2_application_version FROM sharing_customer_relation r
  JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version
  JOIN sharing_officer o ON o.member_id=r.officer_id JOIN member m ON m.id=o.member_id
  WHERE r.buyer_id=$1 AND r.removed_at IS NULL AND r.officer_id<>$1 AND o.state='active' AND m.status='active'
   AND r.effective_at<=clock_timestamp() AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
   AND (o.v2_application_version IS NULL OR sharing_v2_approval_at(o.member_id,o.v2_application_version) IS NOT NULL)
  FOR SHARE OF r,o,m`,[buyerId])).rows[0]??(
    sourceKind==='verified_commerce'&&cashMerchandiseCents>0
      ? (await client.query(`SELECT v.officer_id,v.visit_id,v.v2_application_version,
          NULL::uuid AS relation_event_id,NULL::uuid AS intent_id
          FROM sharing_product_checkout_visit($1) v`,[orderId])).rows[0]
      : undefined
  );
 if(!relation||sourceKind!=='verified_commerce'&&relation.v2_application_version)return null;
 return (await client.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,basis_points,
  cash_merchandise_cents,source_kind,program,sharing_policy_id,sharing_visit_id,sharing_relation_event_id,sharing_v2_application_version,sharing_v2_intent_id)
  VALUES($1,$2,$3,$4,$5,$6,'sharing_officer',$7,$8,$9,$10,$11) ON CONFLICT(order_id) DO NOTHING RETURNING order_id,program`,
  [orderId,buyerId,relation.officer_id,relation.v2_application_version?sharingV2BasisPoints:policy.basis_points,cashMerchandiseCents,sourceKind,policy.id,
   relation.visit_id,relation.relation_event_id,relation.v2_application_version,relation.intent_id])).rows[0]??null;
}

/** Immutable release based on recorded receipt and the order's locked company policy. */
export async function releaseSharingCommissions(pool:pg.Pool,limit=50){
 return transaction(pool,async client=>{
  const candidates=(await client.query(`SELECT s.order_id,balance.net FROM effective_commission_order_snapshot s
   JOIN sharing_policy p ON p.id=s.sharing_policy_id JOIN commerce_order o ON o.id=s.order_id
   JOIN commerce_shipment ship ON ship.order_id=s.order_id
   JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
   JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
   CROSS JOIN LATERAL (SELECT COALESCE(sum(e.amount_cents),0) AS net FROM commission_ledger_entry e
     WHERE e.order_id=s.order_id AND e.kind IN ('accrual','refund_reversal')) balance
   CROSS JOIN LATERAL (SELECT ${retainedCashSql} AS cents) retained
   WHERE ${verifiedSharingOrderSql} AND amounts.payer_total_cents>o.shipping_cents
    AND retained.cents>0 AND balance.net=trunc((retained.cents*s.basis_points+5000)/10000)
    AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>p.release_days)
    AND NOT ${sharingDisputeSql('s')}
    AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=s.order_id AND e.kind='release')
    AND (balance.net>0 OR EXISTS(
      SELECT 1 FROM sharing_customer_relation r JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version
      WHERE r.buyer_id=s.buyer_member_id AND r.officer_id=s.referrer_member_id AND r.paid_protection AND r.removed_at IS NULL
       AND (s.sharing_relation_event_id=e.id OR (s.sharing_relation_event_id IS NULL AND o.paid_at>=r.effective_at)))
     OR EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.id=s.sharing_v2_intent_id
       AND i.state='pending' AND i.source='member_choice'))
   ORDER BY ship.receipt_confirmed_at,s.order_id LIMIT $1 FOR UPDATE OF o SKIP LOCKED`,[limit])).rows;
  let released=0;
  for(const row of candidates){
   const amount=Number(row.net);
   // A retained cent can complete a purchase without creating a money entry.
   if(amount===0){await bindReleasedSharingCustomer(client,row.order_id);continue;}
   const release=await client.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
    SELECT order_id,referrer_member_id,$2,'release',$3,sharing_policy_id,'worker:sharing-release' FROM effective_commission_order_snapshot WHERE order_id=$1
    ON CONFLICT(event_key) DO NOTHING`,[row.order_id,`sharing-release:${row.order_id}`,amount]);
   if(release.rowCount){
    await bindReleasedSharingCustomer(client,row.order_id);
    // A request is allowed on receipt, before this periodic release runs.
    // Only wake a release wait. Never disturb a lease or a channel backoff.
    await client.query(`UPDATE sharing_profit_order SET next_at=LEAST(next_at,clock_timestamp())
     WHERE order_id=$1 AND state='waiting' AND channel='profit_sharing' AND issue='AWAITING_RELEASE'
      AND lease IS NULL AND submissions=0 AND NOT query_only`,[row.order_id]);
    released++;
   }
  }return released;
 });
}
