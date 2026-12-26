-- migrate:up
-- A correction is additional evidence. The checkout, payment, first exposure,
-- frozen commission and the original ledger ID all remain immutable. No API
-- role is granted the ability to transfer an order.
CREATE TABLE sharing_order_reassignment (
 order_id uuid PRIMARY KEY REFERENCES commission_order_snapshot(order_id),
 accrual_id uuid NOT NULL UNIQUE REFERENCES commission_ledger_entry(id),
 relation_event_id uuid NOT NULL REFERENCES sharing_relation_event(id),
 application_version integer NOT NULL CHECK (application_version>0),
 approval_ref text NOT NULL CHECK (approval_ref ~ '^[a-zA-Z0-9_.:-]{8,120}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON sharing_order_reassignment FROM PUBLIC,CURRENT_USER;
CREATE TRIGGER sharing_reassignment_immutable BEFORE UPDATE OR DELETE ON sharing_order_reassignment
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

-- Only an explicit operations decision for the same buyer may replace a
-- single, unreleased paid accrual. Never use the new officer's visits as a
-- substitute for the historical checkout. Do not recalculate the rate.
CREATE FUNCTION guard_sharing_reassignment() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 IF NOT EXISTS(
  SELECT 1 FROM commission_order_snapshot s
  JOIN commerce_order o ON o.id=s.order_id AND o.member_id=s.buyer_member_id
  JOIN commission_ledger_entry a ON a.order_id=o.id AND a.id=NEW.accrual_id AND a.kind='accrual'
    AND a.referrer_member_id=s.referrer_member_id
  JOIN commission_payment_inbox p ON p.id=a.source_fact_id AND p.order_id=o.id AND p.state='applied'
  JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
  JOIN sharing_relation_event e ON e.id=NEW.relation_event_id AND e.buyer_id=o.member_id
    AND e.from_officer_id=s.referrer_member_id AND e.to_officer_id NOT IN(o.member_id,s.referrer_member_id)
  JOIN sharing_customer_relation r ON r.buyer_id=o.member_id AND r.version=e.version AND r.officer_id=e.to_officer_id
  JOIN sharing_officer so ON so.member_id=e.to_officer_id AND so.state='active'
  JOIN member buyer ON buyer.id=e.buyer_id AND buyer.status='active'
  JOIN member recipient ON recipient.id=e.to_officer_id AND recipient.status='active'
  WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce'
    AND o.transaction_source_kind='verified_commerce' AND o.status='paid' AND o.paid_at IS NOT NULL
    AND p.amount_cents=o.total_cents-o.credit_tender_cents
    AND v.payer_total_cents+v.discount_cents=p.amount_cents
    AND s.cash_merchandise_cents=p.amount_cents-o.shipping_cents AND s.cash_merchandise_cents>v.discount_cents
    AND s.basis_points=3000 AND a.amount_cents=((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000
    AND e.source='operations_confirmed' AND e.visit_id IS NULL AND e.occurred_at>=a.occurred_at
    AND r.source=e.source AND r.visit_id IS NULL AND r.removed_at IS NULL
    AND r.effective_at=e.occurred_at AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
    AND so.v2_application_version=NEW.application_version
    AND sharing_v2_approval_at(so.member_id,NEW.application_version)<=o.created_at
    AND (SELECT h.to_state FROM sharing_officer_event h WHERE h.member_id=so.member_id
      AND h.occurred_at<=o.created_at ORDER BY h.version DESC LIMIT 1)='active'
    AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry l WHERE l.order_id=o.id AND l.id<>a.id)
    AND NOT EXISTS(SELECT 1 FROM sharing_settlement_allocation x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM sharing_recovery x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM sharing_confirmed_order x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM sharing_order_attribution_repair x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commission_refund_intent x WHERE x.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commerce_refund_request x WHERE x.order_id=o.id AND x.state IN ('requested','approved'))
    AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case x WHERE x.order_id=o.id AND x.state NOT IN ('cancelled','rejected'))
    AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation x WHERE x.order_id=o.id AND x.in_complaint)
 ) THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_EVIDENCE_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_reassignment_guard BEFORE INSERT ON sharing_order_reassignment
 FOR EACH ROW EXECUTE FUNCTION guard_sharing_reassignment();

CREATE VIEW effective_commission_order_snapshot AS
 SELECT s.order_id,s.buyer_member_id,COALESCE(e.to_officer_id,s.referrer_member_id) AS referrer_member_id,
  s.referral_code_id,s.rate_rule_id,s.basis_points,s.cash_merchandise_cents,s.source_kind,s.created_at,
  s.program,s.sharing_policy_id,
  CASE WHEN x.order_id IS NULL THEN s.sharing_visit_id END AS sharing_visit_id,
  COALESCE(x.relation_event_id,s.sharing_relation_event_id) AS sharing_relation_event_id,
  COALESCE(x.application_version,s.sharing_v2_application_version) AS sharing_v2_application_version,
  CASE WHEN x.order_id IS NULL THEN s.sharing_v2_intent_id END AS sharing_v2_intent_id
 FROM commission_order_snapshot s LEFT JOIN sharing_order_reassignment x ON x.order_id=s.order_id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id;

-- Redirect only the original accrual. New reversals, releases and settlements
-- have to be posted to the effective beneficiary themselves.
CREATE VIEW effective_commission_ledger_entry AS
 SELECT a.id,a.order_id,COALESCE(e.to_officer_id,a.referrer_member_id) AS referrer_member_id,
  a.event_key,a.kind,a.amount_cents,a.reverse_of,a.source_fact_id,a.actor_principal_id,a.occurred_at
 FROM commission_ledger_entry a LEFT JOIN sharing_order_reassignment x ON x.accrual_id=a.id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id;

-- Change only the beneficiary lookups in the four existing money guards.
CREATE OR REPLACE FUNCTION guard_commission_refund_reversal_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='refund_reversal' AND NOT EXISTS(SELECT 1 FROM commission_refund_inbox r
    JOIN commission_refund_intent i ON i.id=r.refund_intent_id
    JOIN effective_commission_ledger_entry a ON a.id=NEW.reverse_of AND a.kind='accrual'
      AND a.order_id=NEW.order_id AND a.referrer_member_id=NEW.referrer_member_id
    WHERE r.id=NEW.source_fact_id AND i.order_id=NEW.order_id AND r.state='applied' AND r.refund_status='SUCCESS')
  THEN RAISE EXCEPTION 'COMMISSION_VERIFIED_REFUND_REQUIRED' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_commission_release_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE program_kind text;
BEGIN
 IF NEW.kind<>'release' THEN RETURN NEW; END IF;
 SELECT program INTO program_kind FROM effective_commission_order_snapshot WHERE order_id=NEW.order_id;
 IF program_kind='sharing_officer' THEN
  PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
    JOIN sharing_policy p ON p.id=s.sharing_policy_id JOIN commerce_shipment ship ON ship.order_id=s.order_id
    WHERE s.order_id=NEW.order_id AND s.referrer_member_id=NEW.referrer_member_id AND p.id=NEW.source_fact_id
     AND o.status='paid' AND s.source_kind='verified_commerce'
     AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>p.release_days)
     AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=s.order_id)
     AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=s.order_id AND w.in_complaint=true)
     AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent ci ON ci.request_id=c.refund_request_id
       WHERE c.order_id=s.order_id AND c.state NOT IN ('cancelled','rejected') AND NOT(c.state='refund_pending' AND ci.state='succeeded'))
     AND NOT EXISTS(SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
       WHERE r.order_id=s.order_id AND (r.state='requested' OR r.state='approved' AND (i.id IS NULL OR i.state IN ('prepared','abnormal'))))
   ) OR EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=NEW.order_id AND kind='release')
   OR NEW.amount_cents<>(SELECT COALESCE(sum(amount_cents),0) FROM commission_ledger_entry WHERE order_id=NEW.order_id AND kind IN ('accrual','refund_reversal'))
   OR NEW.amount_cents<=0
  THEN RAISE EXCEPTION 'SHARING_RELEASE_NOT_ELIGIBLE' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM commerce_fulfillment_attestation f JOIN commerce_order o ON o.id=f.order_id
   JOIN effective_commission_order_snapshot s ON s.order_id=o.id WHERE f.id=NEW.source_fact_id AND f.state='verified'
    AND f.order_id=NEW.order_id AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
    AND s.referrer_member_id=NEW.referrer_member_id)
  THEN RAISE EXCEPTION 'COMMISSION_VERIFIED_FULFILLMENT_REQUIRED' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_sharing_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner uuid; net bigint; released bigint; paid bigint; held bigint;
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 SELECT s.referrer_member_id INTO owner FROM effective_commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce';
 IF owner IS NULL OR NOT EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.id=NEW.line_id AND l.member_id=owner AND l.state='prepared')
 THEN RAISE EXCEPTION 'SHARING_ALLOCATION_OWNER_MISMATCH' USING ERRCODE='23514'; END IF;
 SELECT COALESCE(sum(amount_cents) FILTER(WHERE kind IN ('accrual','refund_reversal')),0),COALESCE(sum(amount_cents) FILTER(WHERE kind='release'),0),COALESCE(sum(amount_cents) FILTER(WHERE kind='settlement'),0)
  INTO net,released,paid FROM commission_ledger_entry WHERE order_id=NEW.order_id;
 SELECT COALESCE(sum(a.amount_cents),0) INTO held FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE a.order_id=NEW.order_id AND l.state IN ('prepared','reviewed');
 IF NEW.amount_cents>LEAST(net,released)-paid-held THEN RAISE EXCEPTION 'SHARING_ALLOCATION_EXCEEDS_AVAILABLE' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION sharing_recovery_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b sharing_recovery_balance%ROWTYPE;
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 SELECT * INTO b FROM sharing_recovery_balance WHERE order_id=NEW.order_id;
 IF NOT FOUND OR NEW.amount_cents>b.outstanding OR NEW.tax_adjustment_cents NOT BETWEEN 0 AND b.tax_due
   OR NEW.received_cents+NEW.offset_cents>b.cash_due OR b.member_id=NEW.actor_id
   OR (NEW.receipt_parent IS NOT NULL AND (NEW.received_cents<>NEW.amount_cents OR NOT EXISTS(
    SELECT 1 FROM sharing_recovery parent JOIN effective_commission_order_snapshot cs ON cs.order_id=parent.order_id
    WHERE parent.id=NEW.receipt_parent AND parent.receipt_parent IS NULL AND parent.actor_id=NEW.actor_id
     AND parent.received_cents=parent.amount_cents AND cs.referrer_member_id=b.member_id AND cs.order_id<>NEW.order_id)))
   OR (NEW.offset_line_id IS NOT NULL AND NOT EXISTS(
     SELECT 1 FROM sharing_settlement_line l CROSS JOIN LATERAL jsonb_array_elements(l.offset_plan) j
     WHERE l.id=NEW.offset_line_id AND l.state='paid' AND l.member_id=b.member_id
       AND j->>'orderId'=NEW.order_id::text AND (j->>'amountCents')::bigint=NEW.offset_cents))
 THEN RAISE EXCEPTION 'SHARING_RECOVERY_LIMIT'; END IF;
 RETURN NEW;
END $$;

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_order_reassignment) THEN
   RAISE EXCEPTION 'SHARING_REASSIGNMENT_REQUIRES_EVIDENCE_PRESERVATION';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION guard_commission_refund_reversal_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='refund_reversal' AND NOT EXISTS(SELECT 1 FROM commission_refund_inbox r
    JOIN commission_refund_intent i ON i.id=r.refund_intent_id
    JOIN commission_ledger_entry a ON a.id=NEW.reverse_of AND a.kind='accrual'
      AND a.order_id=NEW.order_id AND a.referrer_member_id=NEW.referrer_member_id
    WHERE r.id=NEW.source_fact_id AND i.order_id=NEW.order_id AND r.state='applied' AND r.refund_status='SUCCESS')
  THEN RAISE EXCEPTION 'COMMISSION_VERIFIED_REFUND_REQUIRED' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION guard_commission_release_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE program_kind text;
BEGIN
 IF NEW.kind<>'release' THEN RETURN NEW; END IF;
 SELECT program INTO program_kind FROM commission_order_snapshot WHERE order_id=NEW.order_id;
 IF program_kind='sharing_officer' THEN
  PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
    JOIN sharing_policy p ON p.id=s.sharing_policy_id JOIN commerce_shipment ship ON ship.order_id=s.order_id
    WHERE s.order_id=NEW.order_id AND s.referrer_member_id=NEW.referrer_member_id AND p.id=NEW.source_fact_id
     AND o.status='paid' AND s.source_kind='verified_commerce'
     AND ship.receipt_confirmed_at<=clock_timestamp()-make_interval(days=>p.release_days)
     AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=s.order_id)
     AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=s.order_id AND w.in_complaint=true)
     AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent ci ON ci.request_id=c.refund_request_id
       WHERE c.order_id=s.order_id AND c.state NOT IN ('cancelled','rejected') AND NOT(c.state='refund_pending' AND ci.state='succeeded'))
     AND NOT EXISTS(SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
       WHERE r.order_id=s.order_id AND (r.state='requested' OR r.state='approved' AND (i.id IS NULL OR i.state IN ('prepared','abnormal'))))
   ) OR EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=NEW.order_id AND kind='release')
   OR NEW.amount_cents<>(SELECT COALESCE(sum(amount_cents),0) FROM commission_ledger_entry WHERE order_id=NEW.order_id AND kind IN ('accrual','refund_reversal'))
   OR NEW.amount_cents<=0
  THEN RAISE EXCEPTION 'SHARING_RELEASE_NOT_ELIGIBLE' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM commerce_fulfillment_attestation f JOIN commerce_order o ON o.id=f.order_id
   JOIN commission_order_snapshot s ON s.order_id=o.id WHERE f.id=NEW.source_fact_id AND f.state='verified'
    AND f.order_id=NEW.order_id AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
    AND s.referrer_member_id=NEW.referrer_member_id)
  THEN RAISE EXCEPTION 'COMMISSION_VERIFIED_FULFILLMENT_REQUIRED' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION guard_sharing_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner uuid; net bigint; released bigint; paid bigint; held bigint;
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 SELECT s.referrer_member_id INTO owner FROM commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce';
 IF owner IS NULL OR NOT EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.id=NEW.line_id AND l.member_id=owner AND l.state='prepared')
 THEN RAISE EXCEPTION 'SHARING_ALLOCATION_OWNER_MISMATCH' USING ERRCODE='23514'; END IF;
 SELECT COALESCE(sum(amount_cents) FILTER(WHERE kind IN ('accrual','refund_reversal')),0),COALESCE(sum(amount_cents) FILTER(WHERE kind='release'),0),COALESCE(sum(amount_cents) FILTER(WHERE kind='settlement'),0)
  INTO net,released,paid FROM commission_ledger_entry WHERE order_id=NEW.order_id;
 SELECT COALESCE(sum(a.amount_cents),0) INTO held FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE a.order_id=NEW.order_id AND l.state IN ('prepared','reviewed');
 IF NEW.amount_cents>LEAST(net,released)-paid-held THEN RAISE EXCEPTION 'SHARING_ALLOCATION_EXCEEDS_AVAILABLE' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION sharing_recovery_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b sharing_recovery_balance%ROWTYPE;
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 SELECT * INTO b FROM sharing_recovery_balance WHERE order_id=NEW.order_id;
 IF NOT FOUND OR NEW.amount_cents>b.outstanding OR NEW.tax_adjustment_cents NOT BETWEEN 0 AND b.tax_due
   OR NEW.received_cents+NEW.offset_cents>b.cash_due OR b.member_id=NEW.actor_id
   OR (NEW.receipt_parent IS NOT NULL AND (NEW.received_cents<>NEW.amount_cents OR NOT EXISTS(
    SELECT 1 FROM sharing_recovery parent JOIN commission_order_snapshot cs ON cs.order_id=parent.order_id
    WHERE parent.id=NEW.receipt_parent AND parent.receipt_parent IS NULL AND parent.actor_id=NEW.actor_id
     AND parent.received_cents=parent.amount_cents AND cs.referrer_member_id=b.member_id AND cs.order_id<>NEW.order_id)))
   OR (NEW.offset_line_id IS NOT NULL AND NOT EXISTS(
     SELECT 1 FROM sharing_settlement_line l CROSS JOIN LATERAL jsonb_array_elements(l.offset_plan) j
     WHERE l.id=NEW.offset_line_id AND l.state='paid' AND l.member_id=b.member_id
       AND j->>'orderId'=NEW.order_id::text AND (j->>'amountCents')::bigint=NEW.offset_cents))
 THEN RAISE EXCEPTION 'SHARING_RECOVERY_LIMIT'; END IF;
 RETURN NEW;
END $$;
DROP VIEW effective_commission_ledger_entry;
DROP VIEW effective_commission_order_snapshot;
DROP TABLE sharing_order_reassignment;
DROP FUNCTION guard_sharing_reassignment();
