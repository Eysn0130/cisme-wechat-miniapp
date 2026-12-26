-- Run with psql -X -f. Output contains order suffixes, no member identifiers.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='10s';

WITH evidence AS (
 SELECT o.id,o.member_id,o.order_number,o.paid_at,o.status AS order_status,q.sharing_source,s.program,
  s.referrer_member_id,payment.count AS payment_count,payment.discount_cents,
  c.order_id IS NOT NULL AS staged,c.approved_at,registered.estimate_cents,quote_proof.count AS quote_count,
  accrual.count AS accrual_count,accrual.cents AS accrued_cents,accrual.correct_owner,
  (s.buyer_member_id=o.member_id AND s.referrer_member_id<>o.member_id
   -- The original rate is immutable even when a later recipient uses another agreement.
   AND s.basis_points=frozen.basis_points AND s.cash_merchandise_cents=frozen.cash_merchandise_cents
   AND CASE WHEN frozen.sharing_v2_application_version IS NULL THEN policy.basis_points=frozen.basis_points
    ELSE frozen.basis_points=3000 AND sharing_v2_approval_at(frozen.referrer_member_id,frozen.sharing_v2_application_version) IS NOT NULL END
   AND (s.sharing_v2_application_version IS NULL
     OR sharing_v2_approval_at(s.referrer_member_id,s.sharing_v2_application_version) IS NOT NULL)
   AND (frozen.sharing_visit_id IS NULL OR bound_visit.visitor_id=o.member_id AND bound_link.officer_id=frozen.referrer_member_id
        AND bound_visit.bound_at IS NOT NULL)
   AND CASE WHEN frozen.sharing_relation_event_id IS NOT NULL THEN
    relation.buyer_id=o.member_id AND relation.to_officer_id=frozen.referrer_member_id
      AND relation.visit_id IS NOT DISTINCT FROM frozen.sharing_visit_id
   WHEN frozen.sharing_v2_intent_id IS NOT NULL THEN
    intent.buyer_id=o.member_id AND intent.officer_id=frozen.referrer_member_id
      AND intent.visit_id IS NOT DISTINCT FROM frozen.sharing_visit_id
   ELSE q.member_id=o.member_id AND bound_visit.share_id=q.sharing_source->>'shareId'
     AND bound_visit.visit_key=q.sharing_source->>'visitKey' AND EXISTS(
       SELECT 1 FROM commerce_order_line line WHERE line.order_id=o.id AND line.product_id=q.product_id
        AND line.product_code=bound_link.product_code)
   END) IS TRUE AS source_matches,
  (GREATEST(0,s.cash_merchandise_cents-payment.discount_cents)*s.basis_points+5000)/10000 AS frozen_cents,
  EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=o.id) AS composition_review,
  EXISTS(SELECT 1 FROM audit_log a WHERE a.object_type='commerce_order' AND a.object_id=o.id
    AND a.action='commerce.order.create' AND a.after_state->>'sharingAttribution'='tracked') AS tracked_checkout,
  EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=o.member_id
    AND e.to_officer_id IS NOT NULL AND e.occurred_at<=o.created_at) AS prior_relation,
  visits.has_visit,visits.same_product
 FROM commerce_order o
 LEFT JOIN commerce_checkout_quote q ON q.id=o.source_quote_id
 LEFT JOIN effective_commission_order_snapshot s ON s.order_id=o.id
 LEFT JOIN commission_order_snapshot frozen ON frozen.order_id=s.order_id
 LEFT JOIN sharing_policy policy ON policy.id=s.sharing_policy_id
 LEFT JOIN sharing_relation_event relation ON relation.id=frozen.sharing_relation_event_id
 LEFT JOIN sharing_v2_referral_intent intent ON intent.id=frozen.sharing_v2_intent_id
 LEFT JOIN sharing_visit bound_visit ON bound_visit.id=frozen.sharing_visit_id
 LEFT JOIN sharing_link bound_link ON bound_link.share_id=bound_visit.share_id
 LEFT JOIN sharing_confirmed_order c ON c.order_id=o.id
 LEFT JOIN sharing_relation_event related ON related.id=c.relation_event_id
 CROSS JOIN LATERAL (
  SELECT count(*) AS count,min(a.discount_cents) AS discount_cents FROM commission_payment_inbox p
  LEFT JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=p.id
  WHERE p.order_id=o.id AND p.state='applied'
 ) payment
 CROSS JOIN LATERAL (
  SELECT count(*) AS count,COALESCE(sum(e.amount_cents),0) AS cents,
   COALESCE(bool_and(e.referrer_member_id=s.referrer_member_id),false) AS correct_owner
  FROM effective_commission_ledger_entry e WHERE e.order_id=o.id AND e.kind='accrual'
 ) accrual
 CROSS JOIN LATERAL (
  SELECT CASE WHEN count(*)=1 THEN
   min(((p.cash_merchandise_cents-p.discount_cents)*p.basis_points+5000)/10000) END AS estimate_cents
  FROM sharing_confirmed_order_proof(o.id,c.relation_event_id) p
  WHERE c.approved_at IS NULL AND p.buyer_id=o.member_id AND p.officer_id=related.to_officer_id
    AND p.policy_id=c.policy_id AND p.application_version IS NOT DISTINCT FROM c.application_version
    AND p.basis_points=c.basis_points AND p.cash_merchandise_cents=c.cash_merchandise_cents
 ) registered
 CROSS JOIN LATERAL (
  SELECT count(*) AS count FROM sharing_paid_quote_attribution(o.id)
  WHERE s.order_id IS NULL AND c.order_id IS NULL AND q.sharing_source IS NOT NULL
 ) quote_proof
 CROSS JOIN LATERAL (
  SELECT count(*)>0 AS has_visit,COALESCE(bool_or(l.product_code<>'' AND EXISTS(
   SELECT 1 FROM commerce_order_line k WHERE k.order_id=o.id AND k.product_code=l.product_code)),false) AS same_product
  FROM sharing_visit v JOIN sharing_link l USING(share_id)
  WHERE v.visitor_id=o.member_id AND l.officer_id<>o.member_id
    AND v.visited_at<=q.created_at AND v.bound_at<=o.created_at
 ) visits
 WHERE o.transaction_source_kind='verified_commerce' AND (o.status='paid' OR payment.count>0)
), checks AS (
 SELECT *,CASE
  WHEN order_status<>'paid' OR payment_count<>1 OR discount_cents IS NULL OR composition_review THEN 'payment_review'
  WHEN program='sharing_officer' AND NOT source_matches THEN 'snapshot_source_gap'
  WHEN program='sharing_officer' AND (
   accrued_cents<>frozen_cents OR accrual_count<>CASE WHEN frozen_cents>0 THEN 1 ELSE 0 END
   OR frozen_cents>0 AND NOT correct_owner) THEN 'snapshot_ledger_gap'
  WHEN program='sharing_officer' THEN 'snapshot_matches'
  WHEN program IS NOT NULL THEN 'separate_commission_program'
  WHEN accrual_count>0 THEN 'accrual_without_snapshot'
  WHEN approved_at IS NOT NULL THEN 'approved_missing_snapshot'
  WHEN estimate_cents IS NOT NULL THEN 'registered_awaiting_approval'
  WHEN staged THEN 'registered_proof_review'
  WHEN quote_count=1 THEN 'original_quote_repair_available'
  WHEN quote_count>1 THEN 'original_quote_proof_conflict'
  WHEN tracked_checkout THEN 'tracked_checkout_missing_snapshot'
  WHEN sharing_source IS NOT NULL THEN 'original_quote_needs_review'
  WHEN prior_relation THEN 'prior_relationship_needs_review'
  WHEN same_product THEN 'same_product_visit_only'
  WHEN has_visit THEN 'general_visit_only'
  ELSE 'no_sharing_evidence'
 END AS state FROM evidence
)
SELECT state,count(*) AS orders,count(DISTINCT member_id) AS buyers,
 sum(estimate_cents) AS estimate_cents,
 array_agg(right(order_number,5) ORDER BY paid_at,id) FILTER(WHERE state NOT IN ('snapshot_matches','no_sharing_evidence')) AS order_suffixes
FROM checks GROUP BY state ORDER BY state;


WITH customers AS (
 SELECT r.officer_id,count(*) AS effective_direct_customers,
  count(*) FILTER(WHERE e.id IS NULL OR e.to_officer_id IS DISTINCT FROM r.officer_id
   OR e.visit_id IS DISTINCT FROM r.visit_id OR e.source IS DISTINCT FROM r.source
   OR r.visit_id IS NOT NULL AND (v.visitor_id IS DISTINCT FROM r.buyer_id OR l.officer_id IS DISTINCT FROM r.officer_id)) AS relation_gaps
 FROM sharing_customer_relation r
 LEFT JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version
 LEFT JOIN sharing_visit v ON v.id=r.visit_id LEFT JOIN sharing_link l ON l.share_id=v.share_id
 WHERE r.removed_at IS NULL AND r.effective_at<=transaction_timestamp()
  AND (r.expires_at IS NULL OR r.expires_at>transaction_timestamp())
 GROUP BY r.officer_id
), paid AS (
 SELECT s.referrer_member_id,count(*) AS attributed_paid_orders
 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 WHERE s.program='sharing_officer' AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
 GROUP BY s.referrer_member_id
)
SELECT so.state,count(*) AS officers,sum(COALESCE(c.effective_direct_customers,0)) AS effective_direct_customers,
 sum(COALESCE(c.relation_gaps,0)) AS relation_gaps,sum(COALESCE(p.attributed_paid_orders,0)) AS attributed_paid_orders,
 count(*) FILTER(WHERE COALESCE(p.attributed_paid_orders,0)>0) AS officers_with_paid_orders
FROM sharing_officer so
LEFT JOIN customers c ON c.officer_id=so.member_id LEFT JOIN paid p ON p.referrer_member_id=so.member_id
GROUP BY so.state ORDER BY so.state;

-- An ordinary change of referrer never moves past sales. Verify any
-- exceptional effective owner against both original facts and the decision.
SELECT count(*) AS corrected_orders, count(*) FILTER (WHERE
  original.referrer_member_id IS DISTINCT FROM decision.from_officer_id
  OR original.buyer_member_id IS DISTINCT FROM decision.buyer_id
  OR a.order_id IS DISTINCT FROM x.order_id OR a.kind IS DISTINCT FROM 'accrual'
  OR a.referrer_member_id IS DISTINCT FROM decision.from_officer_id
  OR current_owner.referrer_member_id IS DISTINCT FROM COALESCE(latest.to_officer_id,decision.to_officer_id)
  OR current_owner.sharing_relation_event_id IS DISTINCT FROM COALESCE(latest.relation_event_id,decision.id)
  OR decision.source IS DISTINCT FROM 'operations_confirmed'
  OR EXISTS (SELECT 1 FROM effective_commission_ledger_entry l WHERE l.order_id=x.order_id
       AND l.referrer_member_id IS DISTINCT FROM current_owner.referrer_member_id)
  OR NOT EXISTS (SELECT 1 FROM audit_log log WHERE log.object_id=x.order_id AND log.object_type='commerce_order'
       AND log.action='sharing.order_attribution.reassigned' AND log.after_state->>'approvalRef'=x.approval_ref
       AND log.after_state->>'relationEventId'=decision.id::text)
 ) AS correction_gaps
FROM sharing_order_reassignment x
 JOIN commission_order_snapshot original ON original.order_id=x.order_id
 JOIN commission_ledger_entry a ON a.id=x.accrual_id
 JOIN sharing_relation_event decision ON decision.id=x.relation_event_id
 JOIN effective_commission_order_snapshot current_owner ON current_owner.order_id=x.order_id
 LEFT JOIN sharing_latest_order_transfer latest ON latest.order_id=x.order_id;

-- Rebuild the ownership chain from the original snapshot, any one-time
-- correction, then each admin decision. Later refunds never change the
-- amount recorded at transfer time. Check them independently under the last owner.
WITH chain AS (
 SELECT t.*,lag(t.to_officer_id) OVER history AS previous_owner,
  lag(t.ledger_ids) OVER history AS previous_entries,
  lag(t.recorded_at) OVER history AS previous_at,
  count(*) OVER (PARTITION BY t.relation_event_id) AS event_count,
  sum(t.amount_cents) OVER (PARTITION BY t.relation_event_id) AS event_cents
 FROM sharing_order_transfer t
 WINDOW history AS (PARTITION BY t.order_id ORDER BY t.relation_version)
)
SELECT count(*) AS transfers,count(DISTINCT t.order_id) AS transferred_orders,
 count(*) FILTER (WHERE
  t.from_officer_id IS DISTINCT FROM COALESCE(t.previous_owner,correction.to_officer_id,original.referrer_member_id)
  OR t.previous_at>t.recorded_at OR NOT (t.ledger_ids @> t.previous_entries)
  OR decision.source<>'operations_confirmed' OR decision.visit_id IS NOT NULL
  OR decision.occurred_at>t.recorded_at OR decision.version<>t.relation_version
  OR decision.buyer_id<>original.buyer_member_id OR decision.from_officer_id IS DISTINCT FROM t.from_officer_id
  OR decision.to_officer_id<>t.to_officer_id
  OR (t.application_version IS NOT NULL AND
     (sharing_v2_approval_at(t.to_officer_id,t.application_version)<=decision.occurred_at) IS NOT TRUE)
  OR NOT EXISTS(SELECT 1 FROM audit_log log WHERE log.object_id=decision.buyer_id AND log.object_type='member'
       AND log.action='sharing.customer.transfer' AND log.principal_id='member:'||t.actor_id::text
       AND log.after_state->>'relationEventId'=decision.id::text
       AND log.after_state->>'officerId'=t.to_officer_id::text
       AND log.after_state->>'transferCount'=t.event_count::text AND log.after_state->>'transferCents'=t.event_cents::text)
  OR captured.entries<>cardinality(t.ledger_ids) OR captured.net IS DISTINCT FROM t.amount_cents
  OR current_owner.referrer_member_id<>latest.to_officer_id
  OR current_owner.sharing_relation_event_id IS DISTINCT FROM latest.relation_event_id
  OR current_owner.sharing_v2_application_version IS DISTINCT FROM latest.application_version
  OR EXISTS (SELECT 1 FROM effective_commission_ledger_entry l WHERE l.order_id=t.order_id
       AND l.referrer_member_id<>latest.to_officer_id)
 ) AS transfer_gaps
FROM chain t
 JOIN commission_order_snapshot original ON original.order_id=t.order_id
 LEFT JOIN sharing_order_reassignment x ON x.order_id=t.order_id
 LEFT JOIN sharing_relation_event correction ON correction.id=x.relation_event_id
 JOIN sharing_relation_event decision ON decision.id=t.relation_event_id
 JOIN sharing_latest_order_transfer latest ON latest.order_id=t.order_id
 JOIN effective_commission_order_snapshot current_owner ON current_owner.order_id=t.order_id
 CROSS JOIN LATERAL (
  SELECT count(*) AS entries,sum(l.amount_cents) FILTER(WHERE l.kind IN ('accrual','refund_reversal')) AS net
  FROM commission_ledger_entry l WHERE l.order_id=t.order_id AND l.id=ANY(t.ledger_ids)
 ) captured;

ROLLBACK;
