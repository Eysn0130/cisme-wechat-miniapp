-- migrate:up
-- One owner-approved relation event can cover many orders. The same order can
-- follow a later event. Membership in the frozen ledger set, not a client or
-- transaction timestamp, determines which earlier entries change beneficiary.
CREATE TABLE sharing_order_transfer (
 order_id uuid NOT NULL REFERENCES commission_order_snapshot(order_id),
 relation_event_id uuid NOT NULL REFERENCES sharing_relation_event(id),
 actor_id uuid NOT NULL REFERENCES member(id),
 application_version integer CHECK (application_version>0),
 relation_version integer NOT NULL CHECK (relation_version>0),
 from_officer_id uuid NOT NULL REFERENCES sharing_officer(member_id),
 to_officer_id uuid NOT NULL REFERENCES sharing_officer(member_id),
 amount_cents bigint NOT NULL CHECK (amount_cents>0),
 ledger_ids uuid[] NOT NULL CHECK (cardinality(ledger_ids)>0),
 recorded_at timestamptz NOT NULL,
 PRIMARY KEY(order_id,relation_version),
 UNIQUE(order_id,relation_event_id),
 FOREIGN KEY(to_officer_id,application_version) REFERENCES sharing_v2_application(member_id,application_version),
 CHECK (from_officer_id<>to_officer_id)
);
REVOKE UPDATE,DELETE,TRUNCATE ON sharing_order_transfer FROM PUBLIC,CURRENT_USER;
CREATE INDEX sharing_transfer_event ON sharing_order_transfer(relation_event_id);
CREATE TRIGGER sharing_transfer_immutable BEFORE UPDATE OR DELETE ON sharing_order_transfer
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

-- With no transfer, use the previous operations decision, then the original
-- checkout. A legacy recipient has an explicitly NULL application version.
CREATE VIEW sharing_latest_order_transfer AS
 SELECT DISTINCT ON (order_id) * FROM sharing_order_transfer ORDER BY order_id,relation_version DESC;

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

CREATE OR REPLACE VIEW effective_commission_ledger_entry AS
 SELECT a.id,a.order_id,COALESCE(t.to_officer_id,e.to_officer_id,a.referrer_member_id) AS referrer_member_id,
  a.event_key,a.kind,a.amount_cents,a.reverse_of,a.source_fact_id,a.actor_principal_id,a.occurred_at
 FROM commission_ledger_entry a LEFT JOIN sharing_order_reassignment x ON x.accrual_id=a.id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id
 LEFT JOIN sharing_latest_order_transfer t ON t.order_id=a.order_id AND a.id=ANY(t.ledger_ids);

-- Shared by preview, commit and the insert guard. Recompute net commission
-- from retained cash, including channel discounts. Release is a status change,
-- never another earning. A paid order stays with the actual payee on refund.
CREATE VIEW sharing_transfer_order_status AS
WITH facts AS (
 SELECT s.order_id,s.buyer_member_id AS buyer_id,s.referrer_member_id AS officer_id,
  money.net AS amount_cents,
  CASE
   WHEN money.paid OR payouts.paid THEN 'paid'
   WHEN payouts.reserved THEN 'reserved'
   WHEN refunds.open OR EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w
      WHERE w.order_id=o.id AND w.in_complaint)
    OR EXISTS(SELECT 1 FROM commerce_aftersale_case c LEFT JOIN commission_refund_intent i ON i.request_id=c.refund_request_id
      WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected')
       AND NOT (c.state='refund_pending' AND COALESCE(i.state='succeeded',false)))
    OR EXISTS(SELECT 1 FROM commerce_refund_request r LEFT JOIN commission_refund_intent i ON i.request_id=r.id
      WHERE r.order_id=o.id AND (r.state='requested' OR r.state='approved' AND i.id IS NULL))
   THEN 'dispute'
   WHEN o.member_id<>s.buyer_member_id OR s.buyer_member_id=s.referrer_member_id
    OR o.transaction_source_kind<>'verified_commerce' OR o.status<>'paid' OR o.paid_at IS NULL
    OR p.id IS NULL OR v.payment_inbox_id IS NULL OR p.amount_cents<>o.total_cents-o.credit_tender_cents
    OR v.payer_total_cents+v.discount_cents<>p.amount_cents
    OR s.cash_merchandise_cents<>p.amount_cents-o.shipping_cents
    OR s.cash_merchandise_cents<v.discount_cents+refunds.cash
    OR a.amount_cents<>((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000
    OR money.net<>((s.cash_merchandise_cents-v.discount_cents-refunds.cash)*s.basis_points+5000)/10000
    OR money.invalid OR refunds.invalid OR money.released<money.net
    OR EXISTS(SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=o.id)
    OR EXISTS(SELECT 1 FROM commission_payment_inbox other WHERE other.order_id=o.id AND other.id<>p.id)
    OR EXISTS(SELECT 1 FROM sharing_recovery x WHERE x.order_id=o.id)
    OR EXISTS(SELECT 1 FROM sharing_confirmed_order c WHERE c.order_id=o.id AND c.approved_at IS NULL)
   THEN 'review'
   WHEN money.net=0 THEN 'refunded'
   ELSE 'transferable' END AS result
 FROM effective_commission_order_snapshot s
 JOIN commerce_order o ON o.id=s.order_id
 JOIN commission_ledger_entry a ON a.order_id=s.order_id AND a.kind='accrual'
 LEFT JOIN commission_payment_inbox p ON p.id=a.source_fact_id AND p.order_id=o.id AND p.state='applied'
 LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
 CROSS JOIN LATERAL (
   SELECT (sum(l.amount_cents) FILTER(WHERE l.kind IN ('accrual','refund_reversal')))::bigint AS net,
    max(l.amount_cents) FILTER (WHERE l.kind='release') AS released,
    bool_or(l.kind='settlement') AS paid,
    bool_or(l.referrer_member_id<>s.referrer_member_id OR l.kind NOT IN ('accrual','refund_reversal','release','settlement')
     OR (l.kind='refund_reversal' AND l.reverse_of<>a.id)
     OR (l.kind='release' AND (l.source_fact_id<>s.sharing_policy_id OR l.amount_cents>a.amount_cents))) AS invalid
   FROM effective_commission_ledger_entry l WHERE l.order_id=s.order_id
 ) money
 CROSS JOIN LATERAL (
   SELECT bool_or(line.state='paid') AS paid,bool_or(line.state IN ('prepared','reviewed')) AS reserved
   FROM sharing_settlement_allocation al JOIN sharing_settlement_line line ON line.id=al.line_id WHERE al.order_id=o.id
 ) payouts
 CROSS JOIN LATERAL (
   SELECT COALESCE(sum(CASE WHEN v.discount_cents>0 THEN cash.payer_refund_cents ELSE i.eligible_merchandise_refund_cents END)
       FILTER(WHERE i.state='succeeded'),0)::bigint AS cash,
    bool_or(i.state IN ('prepared','abnormal')) AS open,
    bool_or(i.state='succeeded' AND (i.payment_inbox_id<>p.id OR cash.payer_refund_cents IS NULL
     OR (i.execution_kind='wechat' AND NOT EXISTS(SELECT 1 FROM commission_refund_inbox f
        WHERE f.refund_intent_id=i.id AND f.state='applied' AND f.refund_status='SUCCESS')))) AS invalid
   FROM commission_refund_intent i LEFT JOIN commerce_refund_amount cash ON cash.refund_intent_id=i.id
   WHERE i.order_id=o.id
 ) refunds
 WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce'
 UNION ALL
 -- Do not transfer an estimate or silently leave a confirmed payment behind.
 -- An ordinary unpaid checkout keeps the source that was locked at creation.
 SELECT s.order_id,s.buyer_member_id,s.referrer_member_id,0::bigint,'review'
 FROM commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce'
   AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry a WHERE a.order_id=s.order_id AND a.kind='accrual')
   AND (o.status='paid' OR EXISTS(SELECT 1 FROM commission_payment_inbox p WHERE p.order_id=o.id))
   AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox p
    JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
    WHERE p.order_id=o.id AND p.state='applied' AND o.status='paid'
     AND s.cash_merchandise_cents>=v.discount_cents
     AND ((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000=0)
 UNION ALL
 SELECT c.order_id,e.buyer_id,e.to_officer_id,0::bigint,'review'
 FROM sharing_confirmed_order c JOIN sharing_relation_event e ON e.id=c.relation_event_id
 WHERE c.approved_at IS NULL AND NOT EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=c.order_id)
)
SELECT order_id,buyer_id,officer_id,amount_cents,
 CASE WHEN result IN ('dispute','reserved','review') THEN 'blocked' ELSE result END AS state,
 CASE WHEN result IN ('dispute','reserved','review') THEN result END AS blocked_reason
FROM facts;

CREATE FUNCTION guard_sharing_order_transfer() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
 decision sharing_relation_event%ROWTYPE;
 eligible sharing_transfer_order_status%ROWTYPE;
BEGIN
 -- The API also checks the configured canonical root and current environment.
 -- A card alone, or grants taken across different environments, never suffice.
 IF NOT EXISTS(SELECT 1 FROM member_card_number n JOIN member m ON m.id=n.member_id
   WHERE n.member_id=NEW.actor_id AND n.number=1 AND m.status='active' FOR SHARE OF m)
 OR NOT EXISTS(SELECT 1 FROM (
   SELECT environment,capability,expires_at FROM authority_grant WHERE member_id=NEW.actor_id AND revoked_at IS NULL
    AND environment<>'legacy_unspecified' AND capability IN ('member.manage','member.profile.read','commission.settlement.approve')
    ORDER BY capability,id FOR SHARE
  ) g WHERE g.expires_at IS NULL OR g.expires_at>clock_timestamp()
   GROUP BY g.environment HAVING count(DISTINCT g.capability)=3)
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_ACTOR_REQUIRED' USING ERRCODE='42501'; END IF;

 PERFORM pg_advisory_xact_lock(hashtextextended('sharing-finance',0));
 SELECT * INTO decision FROM sharing_relation_event WHERE id=NEW.relation_event_id;
 IF NOT FOUND OR decision.source<>'operations_confirmed' OR decision.visit_id IS NOT NULL
  OR decision.from_officer_id IS NULL OR decision.to_officer_id IN (decision.from_officer_id,decision.buyer_id)
  OR NEW.actor_id IN (decision.buyer_id,decision.from_officer_id,decision.to_officer_id)
  OR decision.occurred_at<transaction_timestamp() OR decision.occurred_at>clock_timestamp()
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_EVENT_INVALID' USING ERRCODE='23514'; END IF;
 PERFORM id FROM commerce_order WHERE id=NEW.order_id AND member_id=decision.buyer_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'SHARING_TRANSFER_ORDER_INELIGIBLE' USING ERRCODE='23514'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('sharing-relation:'||decision.buyer_id,0));
 IF NOT EXISTS(
    SELECT 1 FROM sharing_customer_relation r
    JOIN sharing_officer so ON so.member_id=r.officer_id AND so.state='active'
    JOIN member recipient ON recipient.id=so.member_id AND recipient.status='active'
    JOIN member buyer ON buyer.id=r.buyer_id AND buyer.status='active'
    WHERE r.buyer_id=decision.buyer_id AND r.version=decision.version AND r.officer_id=decision.to_officer_id
      AND r.source=decision.source AND r.visit_id IS NULL AND r.removed_at IS NULL
      AND r.effective_at=decision.occurred_at AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
      AND so.v2_application_version IS NOT DISTINCT FROM NEW.application_version
      AND (NEW.application_version IS NULL OR sharing_v2_approval_at(so.member_id,NEW.application_version)<=decision.occurred_at)
      AND EXISTS(SELECT 1 FROM sharing_relation_event prior WHERE prior.buyer_id=r.buyer_id
        AND prior.version=r.version-1 AND prior.to_officer_id=decision.from_officer_id)
      AND NOT EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=r.buyer_id AND e.version>r.version)
    FOR SHARE OF r,so,recipient,buyer)
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_RELATION_CHANGED' USING ERRCODE='23514'; END IF;

 IF EXISTS(WITH RECURSIVE edges AS (
   SELECT buyer_id,officer_id FROM sharing_customer_relation
    WHERE removed_at IS NULL AND effective_at<=clock_timestamp() AND (expires_at IS NULL OR expires_at>clock_timestamp())
   UNION ALL SELECT buyer_id,officer_id FROM sharing_v2_referral_intent WHERE source='member_choice' AND state='pending'
  ), chain(id) AS (
   SELECT decision.to_officer_id UNION SELECT r.officer_id FROM chain c JOIN edges r ON r.buyer_id=c.id
  ) SELECT 1 FROM chain WHERE id=decision.buyer_id)
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_CYCLE' USING ERRCODE='23514'; END IF;

 SELECT * INTO eligible FROM sharing_transfer_order_status WHERE order_id=NEW.order_id;
 IF NOT FOUND OR eligible.state<>'transferable' OR eligible.officer_id<>decision.from_officer_id
   OR eligible.buyer_id<>decision.buyer_id OR eligible.amount_cents<=0
   OR (NEW.amount_cents IS NOT NULL AND NEW.amount_cents<>eligible.amount_cents)
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_ORDER_INELIGIBLE' USING ERRCODE='23514'; END IF;

 NEW.relation_version:=decision.version;
 NEW.from_officer_id:=decision.from_officer_id;
 NEW.to_officer_id:=decision.to_officer_id;
 NEW.amount_cents:=eligible.amount_cents;
 NEW.recorded_at:=clock_timestamp();
 SELECT array_agg(l.id ORDER BY l.id) INTO NEW.ledger_ids FROM commission_ledger_entry l WHERE l.order_id=NEW.order_id;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_transfer_guard BEFORE INSERT ON sharing_order_transfer
 FOR EACH ROW EXECUTE FUNCTION guard_sharing_order_transfer();

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_order_transfer) THEN
   RAISE EXCEPTION 'SHARING_TRANSFER_REQUIRES_EVIDENCE_PRESERVATION';
 END IF;
END $$;
DROP TRIGGER sharing_transfer_guard ON sharing_order_transfer;
DROP FUNCTION guard_sharing_order_transfer();
DROP VIEW sharing_transfer_order_status;
CREATE OR REPLACE VIEW effective_commission_order_snapshot AS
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
CREATE OR REPLACE VIEW effective_commission_ledger_entry AS
 SELECT a.id,a.order_id,COALESCE(e.to_officer_id,a.referrer_member_id) AS referrer_member_id,
  a.event_key,a.kind,a.amount_cents,a.reverse_of,a.source_fact_id,a.actor_principal_id,a.occurred_at
 FROM commission_ledger_entry a LEFT JOIN sharing_order_reassignment x ON x.accrual_id=a.id
 LEFT JOIN sharing_relation_event e ON e.id=x.relation_event_id;

DROP VIEW sharing_latest_order_transfer;
DROP TABLE sharing_order_transfer;
