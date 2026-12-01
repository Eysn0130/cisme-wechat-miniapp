-- migrate:up
-- A correction applies only to the original paid order. Its source remains
-- the exact authenticated visit frozen in that order's quote.
CREATE TABLE sharing_order_attribution_repair (
  order_id uuid PRIMARY KEY REFERENCES commerce_order(id),
  sharing_visit_id uuid NOT NULL REFERENCES sharing_visit(id),
  sharing_policy_id uuid NOT NULL REFERENCES sharing_policy(id),
  approved_by uuid NOT NULL REFERENCES member(id),
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 300)
);

CREATE FUNCTION sharing_paid_quote_attribution(order_key uuid)
RETURNS TABLE(order_id uuid, buyer_id uuid, officer_id uuid, visit_id uuid, policy_id uuid,
  application_version integer, basis_points integer, cash_merchandise_cents bigint,
  discount_cents bigint, payment_id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT o.id,o.member_id,l.officer_id,v.id,policy.id,application.application_version,
    CASE WHEN application.application_version IS NULL THEN policy.basis_points ELSE 3000 END,
    product_cash.amount,amount.discount_cents,payment.id
  FROM commerce_order o
  JOIN commerce_checkout_quote q ON q.id=o.source_quote_id AND q.member_id=o.member_id
  JOIN sharing_visit v ON v.share_id=q.sharing_source->>'shareId' AND v.visit_key=q.sharing_source->>'visitKey'
    AND v.visitor_id=o.member_id
  JOIN sharing_link l ON l.share_id=v.share_id AND l.officer_id<>o.member_id
  JOIN member buyer ON buyer.id=o.member_id AND buyer.status='active'
  JOIN member officer ON officer.id=l.officer_id AND officer.status='active'
  JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
  JOIN commerce_verified_payment_amount amount ON amount.payment_inbox_id=payment.id
  JOIN LATERAL (
    SELECT sum(ol.line_total_cents-ol.credit_tender_cents)::bigint AS amount
    FROM commerce_order_line ol WHERE ol.order_id=o.id
    HAVING count(*)=1 AND bool_and(ol.product_id=q.product_id AND ol.product_code=l.product_code)
  ) product_cash ON true
  JOIN LATERAL (
    SELECT p.* FROM sharing_policy p WHERE p.created_at<=o.created_at ORDER BY p.version DESC LIMIT 1
  ) policy ON policy.enabled
  JOIN LATERAL (
    SELECT e.to_state FROM sharing_officer_event e
    WHERE e.member_id=l.officer_id AND e.occurred_at<=o.created_at ORDER BY e.version DESC LIMIT 1
  ) historical_officer ON historical_officer.to_state='active'
  LEFT JOIN LATERAL (
    SELECT a.application_version FROM sharing_v2_application a
    WHERE a.member_id=l.officer_id AND a.accepted_at<=o.created_at ORDER BY a.application_version DESC LIMIT 1
  ) application ON true
  WHERE o.id=order_key AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
    AND v.visited_at<=payment.received_at AND v.bound_at<=payment.received_at
    AND product_cash.amount=o.subtotal_cents-o.member_discount_cents-o.credit_tender_cents
    AND product_cash.amount+o.shipping_cents=payment.amount_cents
    AND product_cash.amount>amount.discount_cents AND (amount.discount_cents=0 OR o.shipping_cents=0)
    AND (policy.attribution_days IS NULL OR v.visited_at>o.created_at-make_interval(days=>policy.attribution_days))
    AND (application.application_version IS NULL OR sharing_v2_approval_at(l.officer_id,application.application_version)<=v.visited_at)
    AND NOT EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=o.member_id AND e.occurred_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i
      WHERE i.buyer_id=o.member_id AND i.source='member_choice' AND i.created_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation r WHERE r.referred_member_id=o.member_id AND r.confirmed_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commission_refund_intent r WHERE r.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commerce_refund_request r WHERE r.order_id=o.id AND r.state IN ('requested','approved'))
    AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected'))
    AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=o.id AND w.in_complaint)
    AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation e WHERE e.order_id=o.id)
$$;

CREATE FUNCTION guard_sharing_order_attribution_repair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM sharing_paid_quote_attribution(NEW.order_id) p
    WHERE p.visit_id=NEW.sharing_visit_id AND p.policy_id=NEW.sharing_policy_id
      AND NEW.approved_by NOT IN(p.buyer_id,p.officer_id))
  THEN RAISE EXCEPTION 'SHARING_ATTRIBUTION_REPAIR_REQUIRES_ORDER_PROOF' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sharing_order_attribution_repair_guard BEFORE INSERT ON sharing_order_attribution_repair
  FOR EACH ROW EXECUTE FUNCTION guard_sharing_order_attribution_repair();
CREATE TRIGGER sharing_order_attribution_repair_immutable BEFORE UPDATE OR DELETE ON sharing_order_attribution_repair
  FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

CREATE INDEX audit_sharing_checkout_tracking ON audit_log(created_at,object_id)
  WHERE action='commerce.order.create' AND after_state->>'sharingAttribution'='tracked';

CREATE OR REPLACE FUNCTION guard_sharing_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.program <> 'sharing_officer' THEN RETURN NEW; END IF;
 IF NEW.referrer_member_id=NEW.buyer_member_id
   OR NOT EXISTS(SELECT 1 FROM sharing_policy p WHERE p.id=NEW.sharing_policy_id
     AND (NEW.sharing_v2_application_version IS NOT NULL OR p.basis_points=NEW.basis_points))
   OR (NEW.sharing_v2_application_version IS NOT NULL AND (
     NEW.basis_points<>3000 OR NEW.source_kind<>'verified_commerce'
     OR sharing_v2_approval_at(NEW.referrer_member_id,NEW.sharing_v2_application_version) IS NULL
   ))
   OR NOT (
    EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.id=NEW.sharing_relation_event_id
      AND e.buyer_id=NEW.buyer_member_id AND e.to_officer_id=NEW.referrer_member_id AND e.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id)
    OR (NEW.source_kind='verified_commerce' AND EXISTS(
      SELECT 1 FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
      WHERE i.id=NEW.sharing_v2_intent_id AND i.state='pending' AND o.state='active'
        AND o.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
        AND i.buyer_id=NEW.buyer_member_id AND i.officer_id=NEW.referrer_member_id AND i.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id
    ))
    OR (NEW.source_kind='verified_commerce' AND NEW.sharing_relation_event_id IS NULL
      AND NEW.sharing_v2_intent_id IS NULL AND EXISTS(
        SELECT 1 FROM sharing_order_attribution_repair r
        JOIN sharing_paid_quote_attribution(NEW.order_id) p ON p.order_id=r.order_id
        WHERE r.sharing_visit_id=NEW.sharing_visit_id AND r.sharing_policy_id=NEW.sharing_policy_id
          AND p.buyer_id=NEW.buyer_member_id AND p.officer_id=NEW.referrer_member_id
          AND p.application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
          AND p.cash_merchandise_cents=NEW.cash_merchandise_cents AND p.basis_points=NEW.basis_points
      ))
    OR (NEW.source_kind='verified_commerce' AND NEW.sharing_relation_event_id IS NULL
      AND NEW.sharing_v2_intent_id IS NULL AND EXISTS(
        SELECT 1 FROM sharing_product_checkout_visit(NEW.order_id) v
        JOIN commerce_order o ON o.id=NEW.order_id
        WHERE v.visit_id=NEW.sharing_visit_id AND v.officer_id=NEW.referrer_member_id
          AND o.member_id=NEW.buyer_member_id
          AND v.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
      ))
   )
 THEN RAISE EXCEPTION 'SHARING_SNAPSHOT_SOURCE_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM sharing_order_attribution_repair)
  THEN RAISE EXCEPTION 'SHARING_ATTRIBUTION_REPAIR_ROLLBACK_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_sharing_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.program <> 'sharing_officer' THEN RETURN NEW; END IF;
 IF NEW.referrer_member_id=NEW.buyer_member_id
   OR NOT EXISTS(SELECT 1 FROM sharing_policy p WHERE p.id=NEW.sharing_policy_id
     AND (NEW.sharing_v2_application_version IS NOT NULL OR p.basis_points=NEW.basis_points))
   OR (NEW.sharing_v2_application_version IS NOT NULL AND (
     NEW.basis_points<>3000 OR NEW.source_kind<>'verified_commerce'
     OR sharing_v2_approval_at(NEW.referrer_member_id,NEW.sharing_v2_application_version) IS NULL
   ))
   OR NOT (
    EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.id=NEW.sharing_relation_event_id
      AND e.buyer_id=NEW.buyer_member_id AND e.to_officer_id=NEW.referrer_member_id AND e.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id)
    OR (NEW.source_kind='verified_commerce' AND EXISTS(
      SELECT 1 FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
      WHERE i.id=NEW.sharing_v2_intent_id AND i.state='pending' AND o.state='active'
        AND o.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
        AND i.buyer_id=NEW.buyer_member_id AND i.officer_id=NEW.referrer_member_id AND i.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id
    ))
    OR (NEW.source_kind='verified_commerce' AND NEW.sharing_relation_event_id IS NULL
      AND NEW.sharing_v2_intent_id IS NULL AND EXISTS(
        SELECT 1 FROM sharing_product_checkout_visit(NEW.order_id) v
        JOIN commerce_order o ON o.id=NEW.order_id
        WHERE v.visit_id=NEW.sharing_visit_id AND v.officer_id=NEW.referrer_member_id
          AND o.member_id=NEW.buyer_member_id
          AND v.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
      ))
   )
 THEN RAISE EXCEPTION 'SHARING_SNAPSHOT_SOURCE_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

DROP INDEX audit_sharing_checkout_tracking;
DROP TABLE sharing_order_attribution_repair;
DROP FUNCTION guard_sharing_order_attribution_repair();
DROP FUNCTION sharing_paid_quote_attribution(uuid);
