import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {transaction} from './db.js';
import {grantMemberPoints,pointPolicyByVersion} from './pointsLedger.js';

function shoppingPointsChecks(scope:string){return `
WITH evidence AS (
 SELECT o.id,o.order_number,o.member_id,o.paid_at,o.points_policy_version,o.shopping_points_multiplier,
  m.status AS member_status,policy.version AS approved_policy,policy.rules->>'taskVersion' AS task_version,
  shipment.receipt_confirmed_at,shipment.id IS NOT NULL AS has_shipment,
  EXISTS(SELECT 1 FROM commerce_shipment_event e
    WHERE e.shipment_id=shipment.id AND e.event_type='receipt_confirmed'
      AND date_trunc('milliseconds',e.occurred_at)=date_trunc('milliseconds',shipment.receipt_confirmed_at)) AS receipt_proof,
  payments.count AS payment_count,payments.verified_paid_at,payments.cash-o.shipping_cents AS cash_cents,refunds.cash AS refunded_cents,
  refunds.known,g.amount-g.reversed_total AS granted_points,g.rule_version AS granted_policy,
  (EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=o.id AND i.state IN ('prepared','abnormal'))
    OR EXISTS(SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
      WHERE r.order_id=o.id AND (r.state='requested' OR r.state='approved' AND i.id IS NULL))
    OR EXISTS(SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
      WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected')
        AND NOT(c.state='refund_pending' AND COALESCE(i.state='succeeded',false)))
    OR EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=o.id AND w.in_complaint)
  ) AS refund_under_review,
  EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=o.id) AS payment_under_review,
  EXISTS(SELECT 1 FROM points_transaction t
    WHERE t.business_key='club:'||o.member_id||':order:'||o.id||':shopping') AS has_points_transaction
 FROM commerce_order o
 JOIN member m ON m.id=o.member_id
 LEFT JOIN member_points_policy policy ON policy.version=o.points_policy_version AND policy.approved_at IS NOT NULL
 LEFT JOIN commerce_shipment shipment ON shipment.order_id=o.id
 LEFT JOIN points_grant g ON g.member_id=o.member_id AND g.source_type='order'
   AND g.source_id=o.id::text AND g.component='shopping'
 CROSS JOIN LATERAL (
  SELECT count(*) AS count,min(p.verified_paid_at) AS verified_paid_at,min(a.payer_total_cents) AS cash
  FROM commission_payment_inbox p LEFT JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=p.id
  WHERE p.order_id=o.id AND p.state='applied'
 ) payments
 CROSS JOIN LATERAL (
  SELECT COALESCE(sum(f.payer_refund_cents-i.shipping_cash_refund_cents),0) AS cash,
   COALESCE(bool_and(f.payer_refund_cents IS NOT NULL AND f.payer_refund_cents>=i.shipping_cash_refund_cents),true) AS known
  FROM commission_refund_intent i LEFT JOIN commission_refund_inbox f
   ON f.refund_intent_id=i.id AND f.state='applied' AND f.refund_status='SUCCESS'
  WHERE i.order_id=o.id AND i.state='succeeded'
 ) refunds
 WHERE o.status='paid' AND o.transaction_source_kind='verified_commerce' AND ${scope}
), computed AS (
 SELECT *,CASE WHEN payment_count=1 AND known AND refunded_cents BETWEEN 0 AND cash_cents
   THEN floor((cash_cents-refunded_cents)/100::numeric)*shopping_points_multiplier END::int AS expected_points
 FROM evidence
)
SELECT *,CASE
 WHEN payment_count<>1 OR cash_cents IS NULL OR payment_under_review THEN 'payment_review'
 WHEN NOT known OR refund_under_review THEN 'refund_review'
 WHEN expected_points IS NULL THEN 'cash_mismatch'
 WHEN approved_policy IS NULL THEN 'rule_review'
 WHEN granted_points IS NOT NULL AND (granted_points<>expected_points OR granted_policy IS DISTINCT FROM approved_policy) THEN 'points_mismatch'
 WHEN granted_points IS NULL AND has_points_transaction THEN 'ledger_incomplete'
 WHEN expected_points=0 THEN 'no_points_due'
 WHEN COALESCE(task_version,'1')<>'2' AND receipt_confirmed_at IS NULL THEN 'awaiting_receipt'
 WHEN COALESCE(task_version,'1')<>'2' AND NOT receipt_proof THEN 'receipt_proof_review'
 WHEN granted_points IS NOT NULL THEN 'matched'
 WHEN member_status<>'active' THEN 'member_review'
 ELSE 'missing_points'
 END AS state
FROM computed`;}

export const shoppingPointsAuditSql=shoppingPointsChecks('($1::uuid IS NULL OR o.id=$1)');

type ShoppingPointsCheck={id:string;member_id:string;approved_policy:string;expected_points:number;state:string};

/** Recover only the missing shopping component, through the regular points ledger. */
export async function reconcileMissingShoppingPoints(pool:pg.Pool,orderId:string){
 return transaction(pool,async c=>{
  // Payment, refunds and receipt writers serialize against the same order.
  const order=(await c.query<{member_id:string}>('SELECT member_id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId])).rows[0];
  if(!order)return {state:'order_not_found',issued:0};
  const member=(await c.query<{status:string}>('SELECT status FROM member WHERE id=$1 FOR UPDATE',[order.member_id])).rows[0];
  if(member?.status!=='active')return {state:'member_review',issued:0};
  const row=(await c.query<ShoppingPointsCheck>(shoppingPointsAuditSql,[orderId])).rows[0];
  if(!row||row.state!=='missing_points')return {state:row?.state??'not_applicable',issued:0};
  const policy=await pointPolicyByVersion(c,row.approved_policy);
  if(!policy)return {state:'rule_review',issued:0};
  const issuedAt=(await c.query<{now:Date}>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const grantId=await grantMemberPoints(c,{owner:row.member_id,sourceType:'order',sourceId:row.id,
   component:'shopping',amount:row.expected_points,policy,now:issuedAt});
  await c.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
   VALUES('worker:member-points','points.order.shopping_recovered','commerce_order',$1,'MISSING_SHOPPING_GRANT',$2,$3)`,
   [row.id,{grantId,points:row.expected_points,policyVersion:policy.version},randomUUID()]);
  return {state:'issued',issued:row.expected_points};
 });
}


type MissedShoppingPoints={
 id:string;member_id:string;source_kind:'payment'|'receipt';source_at:Date;has_source:boolean;
};

/** Restore a missing canonical event, or recover only the shopping grant when its event already completed. */
export async function recoverMissedOrderShoppingPoints(pool:pg.Pool,limit=30){
 const missingGrants=shoppingPointsChecks(`g.id IS NULL AND m.status='active' AND policy.version IS NOT NULL
  AND (policy.rules->>'taskVersion'='2' OR shipment.receipt_confirmed_at IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM member_points_source_event e WHERE e.source_id=o.id::text
    AND e.kind IN ('payment','receipt') AND e.state='pending')`);
 const candidates=(await pool.query<MissedShoppingPoints>(`WITH audit AS (${missingGrants}), eligible AS (
  SELECT id,member_id,CASE WHEN task_version='2' THEN 'payment' ELSE 'receipt' END AS source_kind,
   CASE WHEN task_version='2' THEN verified_paid_at ELSE receipt_confirmed_at END AS source_at
  FROM audit WHERE state='missing_points'
 )
 SELECT q.*,e.id IS NOT NULL AS has_source
 FROM eligible q LEFT JOIN member_points_source_event e ON e.kind=q.source_kind AND e.source_id=q.id::text
 WHERE q.source_at IS NOT NULL AND (e.id IS NULL OR e.member_id=q.member_id AND e.state<>'pending')
 ORDER BY q.source_at,q.id LIMIT $1`,[limit])).rows;

 let queued=0,issued=0;
 for(const row of candidates){
  if(row.has_source){
   // Check the facts again under the order lock. Contending workers or a normal
   // event can already have issued the shopping grant.
   if((await reconcileMissingShoppingPoints(pool,row.id)).state==='issued')issued++;
  }else{
   const result=await pool.query(`INSERT INTO member_points_source_event(kind,source_id,member_id,occurred_at)
    VALUES($1,$2,$3,$4) ON CONFLICT(kind,source_id) DO NOTHING`,[row.source_kind,row.id,row.member_id,row.source_at]);
   queued+=result.rowCount??0;
  }
 }
 return {checked:candidates.length,queued,issued};
}
