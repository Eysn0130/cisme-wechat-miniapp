import type pg from 'pg';
import {transaction,type DbClient} from './db.js';

export const sharingV2BasisPoints=3000;
const shanghaiOffset=8*3600_000;

export function sharingV2Period(at:Date){
 const local=new Date(at.getTime()+shanghaiOffset);
 if(local.getUTCDate()===31)local.setUTCMonth(local.getUTCMonth()+1,1);
 return local.toISOString().slice(0,7);
}

export function sharingV2Cutoff(period:string){
 const [year,month]=period.split('-').map(Number);
 const end=new Date(Date.UTC(year!,month!,0));
 return new Date(Date.UTC(year!,month!-1,Math.min(end.getUTCDate()+1,31))-shanghaiOffset);
}

export function sharingV2PaymentWindow(period:string){
 const [year,month]=period.split('-').map(Number);
 const next=new Date(Date.UTC(year!,month!,1)).toISOString().slice(0,7);
 return {start:next+'-10',end:next+'-15'};
}

export async function setSharingV2Intent(client:DbClient,buyer:string,officer:string){
 const pending=(await client.query(`SELECT id,officer_id,source FROM sharing_v2_referral_intent
  WHERE buyer_id=$1 AND state='pending' FOR UPDATE`,[buyer])).rows[0];
 if(pending?.officer_id===officer&&pending.source==='member_choice')return;
 // A historical link intent and a new confirmation have distinct evidence and order snapshots.
 if(pending)await client.query("UPDATE sharing_v2_referral_intent SET state='superseded' WHERE id=$1",[pending.id]);
 await client.query("INSERT INTO sharing_v2_referral_intent(buyer_id,officer_id,source) VALUES($1,$2,'member_choice')",[buyer,officer]);
}

export async function clearSharingV2Referrals(client:DbClient,officer:string){
 // The current projection is cleared. Immutable relation and order snapshots retain history.
 const removed=await client.query("DELETE FROM sharing_customer_relation WHERE officer_id=$1",[officer]);
 await client.query("UPDATE sharing_v2_referral_intent SET state='released' WHERE officer_id=$1 AND state='pending'",[officer]);
 return removed.rowCount??0;
}

// A verified cash purchase is independent of the amount of commission (which
// can round to zero). Do not infer a referral from an unverified visit.
const paidReferralSql=`o.status='paid' AND o.transaction_source_kind='verified_commerce'
 AND o.paid_at IS NOT NULL AND payment.state='applied'
 AND payment.amount_cents=o.total_cents-o.credit_tender_cents
 AND amounts.payer_total_cents+amounts.discount_cents=payment.amount_cents
 AND amounts.payer_total_cents>o.shipping_cents`;

// Refund intents reserve gross amounts. Only a successful refund supplies
// the actual cash component, which can differ when WeChat restores a coupon.
export const sharingRefundCashSql=`CASE WHEN amounts.discount_cents>0 THEN a.payer_refund_cents
 ELSE i.eligible_merchandise_refund_cents END`;
export const sharingRefundTotalSql=`COALESCE((SELECT sum(${sharingRefundCashSql})
 FROM commission_refund_intent i JOIN commerce_refund_amount a ON a.refund_intent_id=i.id
 WHERE i.order_id=o.id AND i.state='succeeded'),0)`;
export const retainedCashSql=`(s.cash_merchandise_cents-amounts.discount_cents-${sharingRefundTotalSql})`;
const remainingPurchaseSql=`s.program='sharing_officer' AND s.source_kind='verified_commerce'
 AND s.buyer_member_id=o.member_id AND s.referrer_member_id<>s.buyer_member_id
 AND ${paidReferralSql} AND ${retainedCashSql}>0`;

const paymentJoin=`FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 JOIN commission_payment_inbox payment ON payment.order_id=o.id
 JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id`;

const supportingPurchaseSql=`EXISTS(SELECT 1 ${paymentJoin}
 WHERE s.buyer_member_id=r.buyer_id AND s.referrer_member_id=r.officer_id
 AND (s.sharing_relation_event_id=e.id OR (s.sharing_relation_event_id IS NULL AND o.paid_at>=r.effective_at))
 AND ${remainingPurchaseSql})`;

// A signed payment can be queued briefly before it is posted. Never
// manufacture a binding or post money from this intermediate state.
export const queuedReferralSql=`SELECT s.buyer_member_id,s.referrer_member_id,s.sharing_v2_application_version,s.created_at
 ${paymentJoin}
 WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce'
 AND s.buyer_member_id=o.member_id AND s.referrer_member_id<>s.buyer_member_id
 AND payment.state='pending' AND o.status='pending_payment'
 AND payment.amount_cents=o.total_cents-o.credit_tender_cents AND amounts.payer_total_cents>o.shipping_cents
 AND s.cash_merchandise_cents>amounts.discount_cents`;

// Reuse the very same evidence for historical catch-up and the payment transaction.
// A later manual decision, a different application, a prior release or a
// superseded first-touch intent must never be resurrected by a worker replay.
export const unprotectedPaidSql=`SELECT s.order_id,s.buyer_member_id,o.paid_at
 ${paymentJoin}
 JOIN sharing_officer so ON so.member_id=s.referrer_member_id AND so.state='active'
 JOIN member seller ON seller.id=so.member_id AND seller.status='active'
 JOIN member customer ON customer.id=o.member_id AND customer.status='active'
 WHERE ${remainingPurchaseSql}
 AND s.sharing_relation_event_id IS NULL
 AND so.v2_application_version IS NOT DISTINCT FROM s.sharing_v2_application_version
 AND NOT EXISTS(SELECT 1 FROM sharing_order_attribution_repair WHERE order_id=o.id)
 AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry l WHERE l.order_id=o.id AND l.kind='release')
 AND NOT EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=o.member_id AND e.occurred_at>s.created_at)
 AND NOT EXISTS(SELECT 1 FROM sharing_customer_relation r WHERE r.buyer_id=o.member_id
   AND (r.removed_at IS NOT NULL OR r.expires_at IS NULL OR r.expires_at>statement_timestamp()))
 AND ((s.sharing_v2_intent_id IS NULL AND s.sharing_visit_id IS NOT NULL
        AND sharing_product_customer_available(o.member_id,so.member_id))
   OR EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.id=s.sharing_v2_intent_id
        AND i.state='pending' AND i.source='member_choice' AND i.buyer_id=o.member_id AND i.officer_id=so.member_id))`;

export async function protectPaidCustomer(client:DbClient,buyer:string){
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 const first=(await client.query(`${unprotectedPaidSql} AND o.member_id=$1
   ORDER BY o.paid_at,payment.applied_at,s.order_id LIMIT 1`,[buyer])).rows[0];
 if(first)await bindSharingCustomer(client,first.order_id,true);
}

export async function reconcilePaidCustomers(pool:pg.Pool,limit=25){
 return transaction(pool,async client=>{
  const candidates=(await client.query(`SELECT DISTINCT buyer_member_id FROM (${unprotectedPaidSql}) c
    ORDER BY buyer_member_id LIMIT $1`,[limit])).rows;
  for(const row of candidates)await protectPaidCustomer(client,row.buyer_member_id);
  return candidates.length;
 });
}

// Only reverse a provisional relationship when no paid merchandise remains.
// A second purchase under the same protection keeps it alive.
export async function reconcileRefundedCustomer(client:DbClient,buyer:string,officer:string){
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 // Preserve administrator removals, but do not offer to restore a protection
 // that subsequently lost all payment support.
 await client.query(`UPDATE sharing_customer_relation r SET expires_at=clock_timestamp(),control_version=control_version+1
  FROM sharing_relation_event e WHERE r.buyer_id=$1 AND r.officer_id=$2 AND r.paid_protection
   AND r.removed_at IS NOT NULL AND r.expires_at IS NULL AND e.buyer_id=r.buyer_id AND e.version=r.version
   AND NOT ${supportingPurchaseSql}`,[buyer,officer]);
 await client.query(`WITH ended AS (
  DELETE FROM sharing_customer_relation r USING sharing_relation_event e
  WHERE r.buyer_id=$1 AND r.officer_id=$2 AND r.paid_protection AND r.removed_at IS NULL
   AND e.buyer_id=r.buyer_id AND e.version=r.version AND e.to_officer_id=r.officer_id
   AND NOT ${supportingPurchaseSql}
  RETURNING e.id,r.control_version
 ) INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
   SELECT 'worker:refund-inbox','sharing.protection_ended','sharing_relation_event',id,'MERCHANDISE_FULLY_REFUNDED',
    jsonb_build_object('controlVersion',control_version),gen_random_uuid()::text FROM ended`,[buyer,officer]);
}

// A repeat order may have been created under the first payment's protection
// and paid only after that payment was refunded. Reuse its exact event only
// for a refund-driven removal. Never infer ownership from a missing row.
export async function protectPaidRepeat(client:DbClient,buyer:string,orderId:string){
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 await client.query(`INSERT INTO sharing_customer_relation
  (buyer_id,officer_id,visit_id,source,effective_at,policy_id,version,control_version,paid_protection)
  SELECT e.buyer_id,e.to_officer_id,e.visit_id,e.source,o.paid_at,s.sharing_policy_id,e.version,
    (ended.after_state->>'controlVersion')::int+1,true
  ${paymentJoin}
  JOIN sharing_relation_event e ON e.id=s.sharing_relation_event_id AND e.buyer_id=s.buyer_member_id
    AND e.to_officer_id=s.referrer_member_id
  JOIN LATERAL (SELECT after_state FROM audit_log WHERE object_type='sharing_relation_event'
    AND object_id=e.id AND action='sharing.protection_ended' AND principal_id='worker:refund-inbox'
    AND reason_code='MERCHANDISE_FULLY_REFUNDED' ORDER BY created_at DESC,id DESC LIMIT 1) ended ON true
  JOIN sharing_officer so ON so.member_id=e.to_officer_id AND so.state='active'
  JOIN member seller ON seller.id=so.member_id AND seller.status='active'
  JOIN member customer ON customer.id=e.buyer_id AND customer.status='active'
  WHERE e.buyer_id=$1 AND s.order_id=$2 AND ${remainingPurchaseSql}
   AND so.v2_application_version IS NOT DISTINCT FROM s.sharing_v2_application_version
   AND NOT EXISTS(SELECT 1 FROM sharing_officer_event h WHERE h.member_id=so.member_id
    AND h.to_state='terminated' AND h.occurred_at>=s.created_at)
   AND NOT EXISTS(SELECT 1 FROM sharing_relation_event later WHERE later.buyer_id=e.buyer_id AND later.version>e.version)
   AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation WHERE referred_member_id=e.buyer_id)
   AND NOT EXISTS(SELECT 1 FROM sharing_performance_release WHERE relation_id=e.id)
   AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.buyer_id=e.buyer_id
    AND i.state='pending' AND i.source='member_choice')
   AND NOT EXISTS(SELECT 1 FROM sharing_customer_relation WHERE buyer_id=e.buyer_id)
  FOR SHARE OF so,seller,customer ON CONFLICT(buyer_id) DO NOTHING`,[buyer,orderId]);
}

export async function bindReleasedSharingCustomer(client:DbClient,orderId:string){
 const source=(await client.query(`SELECT s.buyer_member_id FROM effective_commission_order_snapshot s
    WHERE s.order_id=$1 AND s.program='sharing_officer'`,[orderId])).rows[0];
 if(!source)return;
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${source.buyer_member_id}`]);
 const promoted=await client.query(`UPDATE sharing_customer_relation r SET paid_protection=false,
   expires_at=CASE WHEN s.sharing_v2_application_version IS NULL THEN clock_timestamp()+make_interval(days=>p.attribution_days) END
   FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id,sharing_policy p,sharing_relation_event e
   WHERE s.order_id=$1 AND r.buyer_id=s.buyer_member_id AND r.officer_id=s.referrer_member_id
    AND e.buyer_id=r.buyer_id AND e.version=r.version AND p.id=r.policy_id AND r.paid_protection
    AND (s.sharing_relation_event_id=e.id OR (s.sharing_relation_event_id IS NULL AND o.paid_at>=r.effective_at))`,[orderId]);
 if(!promoted.rowCount)await bindSharingCustomer(client,orderId,false);
}

async function bindSharingCustomer(client:DbClient,orderId:string,protect:boolean){
 const snapshot=(await client.query(`SELECT buyer_member_id,referrer_member_id,sharing_v2_intent_id,(SELECT paid_at::text FROM commerce_order WHERE id=$1) AS paid_at,
   sharing_visit_id,sharing_policy_id,sharing_v2_application_version
   FROM effective_commission_order_snapshot WHERE order_id=$1 AND program='sharing_officer'
     AND NOT EXISTS(SELECT 1 FROM sharing_order_attribution_repair WHERE order_id=$1)
     AND (sharing_v2_intent_id IS NOT NULL OR (sharing_relation_event_id IS NULL AND sharing_visit_id IS NOT NULL))`,[orderId])).rows[0];
 if(!snapshot)return;
 const buyer=snapshot.buyer_member_id;
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 const choice=snapshot.sharing_v2_intent_id
  ? (await client.query(`SELECT i.officer_id,i.visit_id,i.source,o.v2_application_version,p.attribution_days
    FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
    JOIN member m ON m.id=i.officer_id JOIN member buyer ON buyer.id=i.buyer_id
    JOIN sharing_policy p ON p.id=$2
    WHERE i.id=$1 AND i.state='pending' AND i.source='member_choice'
      AND o.state='active' AND m.status='active' AND buyer.status='active'
      AND o.v2_application_version IS NOT DISTINCT FROM $3::int
    FOR UPDATE OF i FOR SHARE OF o,m,buyer`,[snapshot.sharing_v2_intent_id,snapshot.sharing_policy_id,snapshot.sharing_v2_application_version])).rows[0]
  : (await client.query(`SELECT o.member_id AS officer_id,$4::uuid AS visit_id,'product_checkout' AS source,
      o.v2_application_version,p.attribution_days
    FROM sharing_officer o JOIN member m ON m.id=o.member_id JOIN member buyer ON buyer.id=$1
    JOIN sharing_policy p ON p.id=$3
    WHERE o.member_id=$2 AND o.state='active' AND m.status='active' AND buyer.status='active'
      AND o.v2_application_version IS NOT DISTINCT FROM $5::int
      AND sharing_product_customer_available(buyer.id,o.member_id)
    FOR SHARE OF o,m,buyer`,[buyer,snapshot.referrer_member_id,snapshot.sharing_policy_id,snapshot.sharing_visit_id,snapshot.sharing_v2_application_version])).rows[0];
 if(!choice)return;
 const prior=(await client.query("SELECT officer_id FROM sharing_customer_relation WHERE buyer_id=$1 FOR UPDATE",[buyer])).rows[0];
 const version=(await client.query(`SELECT COALESCE(max(version),0)+1 AS version FROM sharing_relation_event WHERE buyer_id=$1`,[buyer])).rows[0].version;
 await client.query(`INSERT INTO sharing_relation_event(buyer_id,version,from_officer_id,to_officer_id,visit_id,source)
  VALUES($1,$2,$3,$4,$5,$6)`,[buyer,version,prior?.officer_id??null,choice.officer_id,choice.visit_id,choice.source]);
 await client.query(`INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version,paid_protection)
  VALUES($1,$2,$3,$4,COALESCE($8::timestamptz,clock_timestamp()),clock_timestamp()+make_interval(days=>$7),$5,$6,$9)
  ON CONFLICT(buyer_id) DO UPDATE SET officer_id=$2,visit_id=$3,source=$4,effective_at=excluded.effective_at,expires_at=excluded.expires_at,policy_id=$5,version=$6,removed_at=NULL,paid_protection=excluded.paid_protection`,
 [buyer,choice.officer_id,choice.visit_id,choice.source,snapshot.sharing_policy_id,version,protect||choice.v2_application_version?null:choice.attribution_days,protect?snapshot.paid_at:null,protect]);
 if(snapshot.sharing_v2_intent_id){
  await client.query("UPDATE sharing_v2_referral_intent SET state='bound' WHERE id=$1",[snapshot.sharing_v2_intent_id]);
 }
}

// Called under the approving officer's row lock. A later choice, removal,
// reassignment, expiry or account closure must survive re-approval.
export async function restorePerformanceCustomers(client:DbClient,officer:string,actor:string,version:number){
 const prior=(await client.query(`SELECT id,version,system_assessment FROM sharing_officer_event
  WHERE member_id=$1 AND to_state='terminated' ORDER BY version DESC LIMIT 1`,[officer])).rows[0];
 if(!prior?.system_assessment)return;
 const candidates=(await client.query(`SELECT e.buyer_id,e.version,e.visit_id,e.source,a.policy_id,a.expires_at::text AS expires
  FROM sharing_performance_release a JOIN sharing_relation_event e ON e.id=a.relation_id
  WHERE a.termination_id=$1 AND e.to_officer_id=$2 AND e.buyer_id<>$2 ORDER BY e.buyer_id`,[prior.id,officer])).rows;
 let restored=0;
 for(const row of candidates){
  const buyer=row.buyer_id;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
  const inserted=await client.query(`WITH RECURSIVE chain(id) AS (
    SELECT $1::uuid UNION SELECT r.officer_id FROM chain c JOIN sharing_customer_relation r ON r.buyer_id=c.id
    WHERE r.removed_at IS NULL AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
   ), restored AS (
    INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version)
    SELECT $2,$1,$3,$4,clock_timestamp(),$5::timestamptz,$6,$7::int+1
    WHERE ($5::timestamptz IS NULL OR $5>clock_timestamp())
     AND EXISTS(SELECT 1 FROM member WHERE id=$2 AND status='active' AND registration_completed_at IS NOT NULL)
     AND NOT EXISTS(SELECT 1 FROM chain WHERE id=$2)
     AND NOT EXISTS(SELECT 1 FROM sharing_relation_event WHERE buyer_id=$2 AND version>$7)
     AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent WHERE buyer_id=$2 AND state='pending' AND source='member_choice')
     AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation WHERE referred_member_id=$2)
     ON CONFLICT(buyer_id) DO NOTHING RETURNING *
   ) INSERT INTO sharing_relation_event(buyer_id,version,to_officer_id,visit_id,source,occurred_at)
     SELECT buyer_id,version,officer_id,visit_id,source,effective_at FROM restored`,
   [officer,buyer,row.visit_id,row.source,row.expires,row.policy_id,row.version]);
  restored+=inserted.rowCount??0;
 }
 await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
   VALUES($1,'sharing.performance_reinstatement','sharing_officer',$2,$3,$4)`,
  [`member:${actor}`,officer,{terminationVersion:prior.version,version,restored,skipped:candidates.length-restored},`sharing-restore:${officer}:${version}`]);
}

// A refund seen by get_order (including a later trade notice after receipt
// polling stopped) blocks payout until verified refunds cover the original.
// Only the refund inbox may reverse the ledger.
export const unverifiedWechatRefundSql=(alias:string)=>`((EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=${alias}.order_id AND w.platform_order_state=5)
     OR ${alias}.order_id IN (SELECT n.order_id FROM wechat_trade_notice n WHERE n.state='observed'
       AND n.order_id IS NOT NULL AND n.observation->>'platformOrderState'='5'))
   AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox paid WHERE paid.order_id=${alias}.order_id
     AND paid.state='applied' AND paid.amount_cents=(
       SELECT sum(r.refund_cents) FROM commission_refund_intent r
       WHERE r.order_id=paid.order_id AND r.payment_inbox_id=paid.id AND r.state='succeeded')))`;

// Receipt polling can be complete before an order notice triggers another
// verified get_order. Use the latest confirmed answer, not a sticky complaint.
export const wechatComplaintSql=(alias:string)=>`COALESCE((SELECT observed.flag FROM (
     SELECT r.in_complaint AS flag,r.observed_at AS at FROM commerce_wechat_receipt_observation r
       WHERE r.order_id=${alias}.order_id AND r.observed_at IS NOT NULL AND r.in_complaint IS NOT NULL
     UNION ALL
     SELECT n.observation->>'inComplaint'='true',n.processed_at FROM wechat_trade_notice n
       WHERE n.order_id=${alias}.order_id AND n.state='observed' AND n.processed_at IS NOT NULL
        AND n.observation->>'inComplaint' IN ('true','false')
   ) observed ORDER BY observed.at DESC,observed.flag DESC LIMIT 1),false)`;

export const sharingDisputeSql=(alias:string)=>`(EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=${alias}.order_id)
 OR ${wechatComplaintSql(alias)}
 OR ${unverifiedWechatRefundSql(alias)}
 OR EXISTS(SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent ci ON ci.request_id=c.refund_request_id
 WHERE c.order_id=${alias}.order_id AND c.state NOT IN ('cancelled','rejected') AND NOT(c.state='refund_pending' AND COALESCE(ci.state='succeeded',false)))
 OR EXISTS(SELECT 1 FROM commission_refund_intent pending WHERE pending.order_id=${alias}.order_id
    AND pending.state IN ('prepared','abnormal'))
 OR EXISTS(SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
 WHERE r.order_id=${alias}.order_id AND (r.state='requested' OR r.state='approved' AND i.id IS NULL)))`;

// Qualification uses individual Shanghai anniversaries. Accounting periods,
// including the separate 31st-day rollover, only govern settlement.
export const performanceDeadlineSql="((anchor_at AT TIME ZONE 'Asia/Shanghai')+interval '3 months') AT TIME ZONE 'Asia/Shanghai'";
export const sharingPerformanceSql=`WITH active AS (
 SELECT so.member_id,so.v2_application_version,approval.id AS approval_id,
  COALESCE(sharing_v2_approval_at(so.member_id,so.v2_application_version),approval.occurred_at) AS approved_at
 FROM sharing_officer so
 LEFT JOIN LATERAL(SELECT id,occurred_at FROM sharing_officer_event h
   WHERE so.v2_application_version IS NULL AND h.member_id=so.member_id AND h.to_state='active'
    AND h.from_state='pending' ORDER BY h.version DESC LIMIT 1) approval ON true
 WHERE so.state='active'
), recommendations AS (
 SELECT a.member_id,o.id,CASE
   WHEN l.occurred_at IS NOT NULL THEN l.occurred_at
   -- Zero-rate and sub-cent commissions never receive a ledger release.
   WHEN ${retainedCashSql}*s.basis_points<5000
     AND ship.receipt_confirmed_at+make_interval(days=>p.release_days)<=statement_timestamp()
     AND NOT ${sharingDisputeSql('s')}
   THEN ship.receipt_confirmed_at+make_interval(days=>p.release_days)
  END AS valid_at,${sharingDisputeSql('s')} AS disputed
 FROM active a JOIN effective_commission_order_snapshot s ON s.referrer_member_id=a.member_id
 JOIN commerce_order o ON o.id=s.order_id
 JOIN commission_payment_inbox payment ON payment.order_id=o.id
 JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
 JOIN sharing_policy p ON p.id=s.sharing_policy_id
 LEFT JOIN commerce_shipment ship ON ship.order_id=o.id
 LEFT JOIN effective_commission_ledger_entry l ON l.order_id=o.id AND l.kind='release' AND l.referrer_member_id=a.member_id
 LEFT JOIN sharing_order_transfer t ON t.order_id=s.order_id AND t.relation_event_id=s.sharing_relation_event_id
 WHERE ${remainingPurchaseSql} AND COALESCE(t.recorded_at,s.created_at)>=a.approved_at
  AND s.sharing_v2_application_version IS NOT DISTINCT FROM a.v2_application_version
 UNION ALL
 -- A proven historical referral awaiting independent financial review can
 -- defer termination. It cannot create a qualifying release or a ledger entry.
 SELECT a.member_id,o.id,NULL::timestamptz,false FROM active a
 JOIN sharing_relation_event e ON e.to_officer_id=a.member_id AND e.source='operations_confirmed'
 JOIN sharing_confirmed_order c ON c.relation_event_id=e.id AND c.approved_at IS NULL
 JOIN commerce_order o ON o.id=c.order_id AND o.member_id=e.buyer_id AND o.member_id<>a.member_id
 JOIN commission_payment_inbox payment ON payment.order_id=o.id
 JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
 WHERE ${paidReferralSql} AND c.application_version IS NOT DISTINCT FROM a.v2_application_version
  AND o.paid_at>=a.approved_at AND c.cash_merchandise_cents>amounts.discount_cents
  AND c.cash_merchandise_cents-amounts.discount_cents>COALESCE((
    SELECT sum(a.payer_refund_cents-i.shipping_cash_refund_cents) FROM commission_refund_intent i
    JOIN commerce_refund_amount a ON a.refund_intent_id=i.id WHERE i.order_id=o.id AND i.state='succeeded'),0)
), anchors AS (
 SELECT a.*,greatest(a.approved_at,max(r.valid_at)) AS anchor_at,
   count(r.id) FILTER(WHERE r.valid_at IS NULL OR r.disputed) AS pending_orders
 FROM active a LEFT JOIN recommendations r ON r.member_id=a.member_id
 GROUP BY a.member_id,a.v2_application_version,a.approval_id,a.approved_at
)
 SELECT anchors.*,${performanceDeadlineSql} AS due_at FROM anchors`;

export async function assessSharingV2Performance(pool:pg.Pool,limit=25,asOf?:Date){
 return transaction(pool,async client=>{
  const now=asOf??(await client.query<{at:Date}>('SELECT clock_timestamp() AS at')).rows[0]!.at;
  const through=new Date(now.getTime()+shanghaiOffset).toISOString().slice(0,7);
  const selected=(await client.query(`SELECT d.* FROM (${sharingPerformanceSql}) d
    JOIN sharing_officer o ON o.member_id=d.member_id AND o.state='active'
    WHERE d.approved_at IS NOT NULL AND d.pending_orders=0 AND d.due_at<=$1
     AND NOT EXISTS(SELECT 1 FROM (${queuedReferralSql}) q WHERE q.referrer_member_id=d.member_id
       AND q.sharing_v2_application_version IS NOT DISTINCT FROM d.v2_application_version AND q.created_at>=d.approved_at)
    ORDER BY d.due_at,d.member_id LIMIT $2 FOR UPDATE OF o SKIP LOCKED`,[now,limit])).rows;
  let terminated=0;
  for(const officer of selected){
   // Existing monthly records are immutable. They cannot postpone a new
   // anniversary or stand in for the exact decision recorded in the audit log.
   const counts=[0,0,0];
   if(officer.approval_id)await client.query(`INSERT INTO sharing_legacy_assessment(approval_id,through_period,valid_order_counts,terminated)
    VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING`,[officer.approval_id,through,counts]);
   else await client.query(`INSERT INTO sharing_v2_assessment(member_id,application_version,through_period,valid_order_counts,terminated)
    VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`,[officer.member_id,officer.v2_application_version,through,counts]);
   const reason='连续三个月有效推荐业绩为零';
   const row=(await client.query(`UPDATE sharing_officer SET state='terminated',review_reason=$2,version=version+1,
    updated_at=clock_timestamp() WHERE member_id=$1 RETURNING version`,[officer.member_id,reason])).rows[0];
   const termination=(await client.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,system_assessment)
    VALUES($1,$2,'active','terminated',NULL,$3,true) RETURNING id`,[officer.member_id,row.version,reason])).rows[0];
   await client.query(`INSERT INTO sharing_performance_release(termination_id,relation_id,policy_id,expires_at)
    SELECT $1,e.id,r.policy_id,r.expires_at FROM sharing_customer_relation r
    JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version AND e.to_officer_id=r.officer_id
    WHERE r.officer_id=$2 AND r.removed_at IS NULL AND r.effective_at<=clock_timestamp()
     AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())`,[termination.id,officer.member_id]);
   const cleared=await clearSharingV2Referrals(client,officer.member_id);
   await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
    VALUES('worker:sharing-v2-performance','sharing.monthly_eligibility','sharing_officer',$1,$2,$3)`,
   [officer.member_id,{applicationVersion:officer.v2_application_version,approvedAt:officer.approved_at,anchorAt:officer.anchor_at,dueAt:officer.due_at,assessedAt:now,counts,cleared},`sharing-v2:${through}:${officer.member_id}`]);
   terminated++;
  }
  return terminated;
 },'SERIALIZABLE');
}
