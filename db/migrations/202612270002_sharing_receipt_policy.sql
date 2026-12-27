-- migrate:up
-- SO-WX-20. A documented cutover may shorten the receipt hold on a named
-- paid, marked, unshipped order. No cutover is applied by this migration.
-- Keep the original checkout policy and the effective amendment separately.
CREATE TABLE sharing_receipt_policy_change (
 order_id uuid PRIMARY KEY REFERENCES sharing_profit_order(order_id),
 original_policy_id uuid NOT NULL REFERENCES sharing_policy(id),
 receipt_policy_id uuid NOT NULL REFERENCES sharing_policy(id),
 approval_reference text NOT NULL CHECK (char_length(btrim(approval_reference)) BETWEEN 8 AND 160),
 created_principal text NOT NULL CHECK (created_principal LIKE 'ops:%'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (original_policy_id<>receipt_policy_id)
);
REVOKE UPDATE,DELETE,TRUNCATE ON sharing_receipt_policy_change FROM PUBLIC,CURRENT_USER;
CREATE TRIGGER sharing_receipt_policy_immutable BEFORE UPDATE OR DELETE ON sharing_receipt_policy_change
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

CREATE FUNCTION guard_sharing_receipt_policy_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 PERFORM order_id FROM sharing_profit_order WHERE order_id=NEW.order_id FOR UPDATE;
 IF NOT EXISTS (
  SELECT 1 FROM commission_order_snapshot s
  JOIN commerce_order o ON o.id=s.order_id
  JOIN sharing_profit_order w ON w.order_id=o.id
  JOIN commission_payment_inbox pay ON pay.order_id=o.id AND pay.state='applied'
  JOIN sharing_policy prior ON prior.id=s.sharing_policy_id
  JOIN sharing_policy replacement ON replacement.id=NEW.receipt_policy_id
  WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce'
   AND s.referrer_member_id<>s.buyer_member_id AND o.status='paid' AND o.member_id=s.buyer_member_id
   AND prior.id=NEW.original_policy_id AND prior.release_days=7 AND prior.enabled
   AND s.basis_points=3000 AND prior.basis_points=s.basis_points
   AND replacement.version>prior.version AND replacement.release_days=0 AND replacement.enabled
   AND replacement.created_principal=NEW.created_principal AND replacement.created_by IS NULL
   AND (replacement.attribution_days,replacement.priority,replacement.self_purchase,replacement.basis_points)
    IS NOT DISTINCT FROM (prior.attribution_days,prior.priority,prior.self_purchase,prior.basis_points)
   AND replacement.version=(SELECT max(version) FROM sharing_policy)
   AND pay.verified_paid_at<replacement.created_at
   AND pay.verified_paid_at+make_interval(days=>w.freeze_days)>clock_timestamp()
   AND w.channel='profit_sharing' AND w.agreement_version='V2.0.4' AND w.state='waiting'
   AND w.lease IS NULL AND w.submissions=0 AND NOT w.query_only AND w.member_id IS NULL
   AND w.out_order_no IS NULL AND w.started_at IS NULL AND w.provider_order_id IS NULL
   AND NOT EXISTS(SELECT FROM sharing_profit_event e WHERE e.order_id=s.order_id AND e.event<>'AWAITING_RELEASE')
   AND NOT EXISTS(SELECT FROM commerce_shipment h WHERE h.order_id=s.order_id)
   AND NOT EXISTS(SELECT FROM commerce_shipping_sync y WHERE y.order_id=s.order_id)
   AND NOT EXISTS(SELECT FROM commission_refund_intent r WHERE r.order_id=s.order_id)
   AND NOT EXISTS(SELECT FROM commerce_aftersale_case c WHERE c.order_id=s.order_id)
   AND NOT EXISTS(SELECT FROM sharing_order_transfer t WHERE t.order_id=s.order_id)
   AND NOT EXISTS(SELECT FROM sharing_order_reassignment x WHERE x.order_id=s.order_id)
   AND EXISTS(SELECT FROM commission_ledger_entry a WHERE a.order_id=s.order_id AND a.kind='accrual'
              AND a.referrer_member_id=s.referrer_member_id AND a.amount_cents>0)
   AND NOT EXISTS(SELECT FROM commission_ledger_entry l WHERE l.order_id=s.order_id AND l.kind<>'accrual')
 ) THEN RAISE EXCEPTION 'SHARING_RECEIPT_POLICY_NOT_ELIGIBLE' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_receipt_policy_guard BEFORE INSERT ON sharing_receipt_policy_change
 FOR EACH ROW EXECUTE FUNCTION guard_sharing_receipt_policy_change();

CREATE OR REPLACE VIEW effective_commission_order_snapshot AS
 SELECT s.order_id,s.buyer_member_id,COALESCE(t.to_officer_id,e.to_officer_id,s.referrer_member_id) AS referrer_member_id,
  s.referral_code_id,s.rate_rule_id,s.basis_points,s.cash_merchandise_cents,s.source_kind,s.created_at,
  s.program,COALESCE(timing.receipt_policy_id,s.sharing_policy_id) AS sharing_policy_id,
  CASE WHEN t.order_id IS NULL AND x.order_id IS NULL THEN s.sharing_visit_id END AS sharing_visit_id,
  COALESCE(t.relation_event_id,x.relation_event_id,s.sharing_relation_event_id) AS sharing_relation_event_id,
  CASE WHEN t.order_id IS NOT NULL THEN t.application_version
       ELSE COALESCE(x.application_version,s.sharing_v2_application_version) END AS sharing_v2_application_version,
  CASE WHEN t.order_id IS NULL AND x.order_id IS NULL THEN s.sharing_v2_intent_id END AS sharing_v2_intent_id
 FROM commission_order_snapshot s LEFT JOIN sharing_order_reassignment x ON x.order_id=s.order_id
 LEFT JOIN sharing_receipt_policy_change timing ON timing.order_id=s.order_id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id
 LEFT JOIN sharing_latest_order_transfer t ON t.order_id=s.order_id;

-- migrate:down
DO $$ BEGIN
 IF EXISTS (SELECT FROM sharing_receipt_policy_change) THEN
  RAISE EXCEPTION 'SHARING_RECEIPT_POLICY_EVIDENCE_REQUIRED';
 END IF;
END $$;
CREATE OR REPLACE VIEW effective_commission_order_snapshot AS
 SELECT s.order_id,s.buyer_member_id,COALESCE(t.to_officer_id,e.to_officer_id,s.referrer_member_id) AS referrer_member_id,
  s.referral_code_id,s.rate_rule_id,s.basis_points,s.cash_merchandise_cents,s.source_kind,s.created_at,
  s.program,s.sharing_policy_id,
  CASE WHEN t.order_id IS NULL AND x.order_id IS NULL THEN s.sharing_visit_id END AS sharing_visit_id,
  COALESCE(t.relation_event_id,x.relation_event_id,s.sharing_relation_event_id) AS sharing_relation_event_id,
  CASE WHEN t.order_id IS NOT NULL THEN t.application_version
       ELSE COALESCE(x.application_version,s.sharing_v2_application_version) END AS sharing_v2_application_version,
  CASE WHEN t.order_id IS NULL AND x.order_id IS NULL THEN s.sharing_v2_intent_id END AS sharing_v2_intent_id
 FROM commission_order_snapshot s LEFT JOIN sharing_order_reassignment x ON x.order_id=s.order_id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id
 LEFT JOIN sharing_latest_order_transfer t ON t.order_id=s.order_id;

DROP TABLE sharing_receipt_policy_change;
DROP FUNCTION guard_sharing_receipt_policy_change();
