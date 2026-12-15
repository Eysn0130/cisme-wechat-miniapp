-- migrate:up
-- Keep reviewed allocations reserved throughout an external payment. Original
-- paid lines are unchanged; a cashless settlement carries no bank reference.
ALTER TABLE sharing_settlement_line
 ADD COLUMN offset_cents bigint NOT NULL DEFAULT 0 CHECK(offset_cents>=0 AND offset_cents<=gross_cents-COALESCE(tax_cents,0)),
 ADD COLUMN carry_cents bigint NOT NULL DEFAULT 0 CHECK(carry_cents>=0),
 ADD COLUMN offset_plan jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(offset_plan)='array'),
 ADD COLUMN payout_by uuid REFERENCES member(id),
 ADD COLUMN payout_started_at timestamptz,
 ADD COLUMN payout_unknown_at timestamptz,
 ADD COLUMN failure_by uuid REFERENCES member(id),
 ADD CONSTRAINT sharing_payout_lock CHECK(
   (payout_by IS NULL)=(payout_started_at IS NULL) AND
   (payout_unknown_at IS NULL OR payout_started_at IS NOT NULL) AND
   (failure_by IS NULL OR (state='voided' AND payout_by IS NOT NULL AND failure_by<>payout_by))),
 DROP CONSTRAINT sharing_settlement_line_check2,
 ADD CONSTRAINT sharing_paid_proof CHECK(state<>'paid' OR (paid_by IS NOT NULL AND paid_at IS NOT NULL
   AND ((gross_cents-tax_cents-offset_cents=0 AND payment_reference IS NULL)
    OR payment_reference IS NOT NULL)));
-- Replace only the derived expression. All source amounts are retained.
ALTER TABLE sharing_settlement_line DROP COLUMN net_cents;
ALTER TABLE sharing_settlement_line ADD COLUMN net_cents bigint GENERATED ALWAYS AS (gross_cents-tax_cents-offset_cents) STORED;
CREATE UNIQUE INDEX sharing_single_wire ON sharing_settlement_line(member_id)
 WHERE state='reviewed' AND payout_by IS NOT NULL;
CREATE UNIQUE INDEX sharing_unique_wire_ref ON sharing_settlement_line(upper(btrim(payment_reference)))
 WHERE payment_reference IS NOT NULL;

ALTER TABLE sharing_recovery
 ADD COLUMN receipt_parent uuid REFERENCES sharing_recovery(id),
 ADD COLUMN offset_line_id uuid REFERENCES sharing_settlement_line(id),
 ADD COLUMN offset_cents bigint NOT NULL DEFAULT 0,
 DROP CONSTRAINT sharing_recovery_check,
 ADD CONSTRAINT sharing_recovery_components CHECK(received_cents+tax_adjustment_cents+offset_cents=amount_cents AND
  ((offset_line_id IS NULL AND offset_cents=0) OR (offset_line_id IS NOT NULL AND offset_cents=amount_cents AND received_cents=0 AND tax_adjustment_cents=0))),
 ADD CONSTRAINT sharing_recovery_once UNIQUE(offset_line_id,order_id);
CREATE UNIQUE INDEX sharing_unique_receipt ON sharing_recovery(upper(btrim(reference)));
CREATE INDEX sharing_recovery_order ON sharing_recovery(order_id);

-- Allocate the original withheld tax deterministically, without losing pennies
-- on multi-order lines. Split refunds always use the cumulative target.
CREATE VIEW sharing_recovery_balance AS
WITH sources AS (
 SELECT a.line_id,a.order_id,a.amount_cents,l.member_id,l.gross_cents,l.tax_cents,l.paid_at,
 sum(a.amount_cents) OVER(PARTITION BY a.line_id ORDER BY a.order_id) AS running
 FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE l.state='paid'
), paid AS (
 SELECT order_id,member_id,min(paid_at) AS paid_at,sum(amount_cents) AS gross,
 sum(round(running*tax_cents/gross_cents)-round((running-amount_cents)*tax_cents/gross_cents)) AS withheld
 FROM sources GROUP BY order_id,member_id
), exposure AS (
 SELECT p.*,o.order_number,greatest(0,p.gross-e.earned) AS reversed,
   r.received,r.adjusted,r.deducted,e.first_refund
 FROM paid p JOIN commerce_order o ON o.id=p.order_id
 JOIN LATERAL (SELECT sum(amount_cents) AS earned,min(occurred_at) FILTER(WHERE kind='refund_reversal') AS first_refund
   FROM commission_ledger_entry WHERE order_id=p.order_id AND kind IN ('accrual','refund_reversal')) e ON true
 JOIN LATERAL (SELECT coalesce(sum(received_cents),0) AS received,coalesce(sum(tax_adjustment_cents),0) AS adjusted,
   coalesce(sum(offset_cents),0) AS deducted FROM sharing_recovery WHERE order_id=p.order_id) r ON true
), shares AS (
 SELECT *,round(reversed*withheld/gross) AS tax_share FROM exposure WHERE reversed>0
)
SELECT order_id,order_number,member_id,paid_at,first_refund,
 (reversed-received-adjusted-deducted)::bigint AS outstanding,
 (reversed-tax_share-received-deducted)::bigint AS cash_due,
 (tax_share-adjusted)::bigint AS tax_due FROM shares;

CREATE FUNCTION sharing_payout_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.payout_by IS NOT NULL AND (
  (NEW.payout_by,NEW.payout_started_at,NEW.tax_cents,NEW.reviewed_at,NEW.payee_version,NEW.payee_snapshot,NEW.offset_plan,NEW.offset_cents)
  IS DISTINCT FROM
  (OLD.payout_by,OLD.payout_started_at,OLD.tax_cents,OLD.reviewed_at,OLD.payee_version,OLD.payee_snapshot,OLD.offset_plan,OLD.offset_cents)
  OR (NEW.state='voided' AND (NEW.failure_by IS NULL OR OLD.payout_unknown_at IS NULL))
  OR (NEW.state='reviewed' AND (OLD.payout_unknown_at IS NOT NULL OR NEW.payout_unknown_at IS NULL)))
 THEN RAISE EXCEPTION 'SHARING_PAYMENT_IN_FLIGHT'; END IF;
 IF NEW.state='paid' AND (NEW.gross_cents-NEW.tax_cents-NEW.offset_cents>0 AND OLD.payout_by IS NULL
   OR NEW.offset_cents<>(SELECT coalesce(sum((j->>'amountCents')::bigint),0) FROM jsonb_array_elements(NEW.offset_plan) j))
 THEN RAISE EXCEPTION 'SHARING_PAYMENT_UNRESERVED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_wire_guard BEFORE UPDATE ON sharing_settlement_line FOR EACH ROW EXECUTE FUNCTION sharing_payout_transition();

CREATE FUNCTION sharing_recovery_limit() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER sharing_recovery_guard BEFORE INSERT ON sharing_recovery FOR EACH ROW EXECUTE FUNCTION sharing_recovery_limit();

CREATE OR REPLACE FUNCTION guard_sharing_refund_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer') THEN
   PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
   -- A transfer already committed outside the app must be recorded at its
   -- locked gross. This exception never releases funds or initiates a wire.
   IF NEW.kind='settlement' AND EXISTS(
     SELECT 1 FROM sharing_settlement_line l JOIN sharing_settlement_allocation a ON a.line_id=l.id
     WHERE l.id=NEW.source_fact_id AND l.member_id=NEW.referrer_member_id AND l.state='paid'
       AND l.payout_by IS NOT NULL AND l.payment_reference IS NOT NULL AND l.net_cents>0
       AND a.order_id=NEW.order_id AND a.amount_cents=NEW.amount_cents)
   THEN RETURN NEW; END IF;
   IF EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=NEW.order_id AND i.state IN ('prepared','abnormal'))
   THEN RAISE EXCEPTION 'SHARING_REFUND_UNRESOLVED' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_recovery WHERE receipt_parent IS NOT NULL) OR EXISTS(SELECT 1 FROM sharing_settlement_line WHERE payout_by IS NOT NULL OR offset_cents>0 OR state='paid' AND payment_reference IS NULL)
 THEN RAISE EXCEPTION 'SHARING_OFFSETS_PRESERVE_HISTORY'; END IF;
END $$;
CREATE OR REPLACE FUNCTION guard_sharing_refund_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer') THEN
   PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
   IF EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=NEW.order_id AND i.state IN ('prepared','abnormal'))
   THEN RAISE EXCEPTION 'SHARING_REFUND_UNRESOLVED' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER sharing_recovery_guard ON sharing_recovery;
DROP FUNCTION sharing_recovery_limit();
DROP TRIGGER sharing_wire_guard ON sharing_settlement_line;
DROP FUNCTION sharing_payout_transition();
DROP VIEW sharing_recovery_balance;
DROP INDEX sharing_unique_receipt;
DROP INDEX sharing_recovery_order;
ALTER TABLE sharing_recovery DROP CONSTRAINT sharing_recovery_components,DROP COLUMN receipt_parent,DROP COLUMN offset_line_id,DROP COLUMN offset_cents,
 ADD CONSTRAINT sharing_recovery_check CHECK(received_cents+tax_adjustment_cents=amount_cents);
DROP INDEX sharing_unique_wire_ref;
DROP INDEX sharing_single_wire;
ALTER TABLE sharing_settlement_line DROP CONSTRAINT sharing_paid_proof,DROP COLUMN net_cents,
 DROP COLUMN carry_cents,DROP COLUMN offset_plan,DROP COLUMN offset_cents,DROP COLUMN payout_by,DROP COLUMN payout_started_at,DROP COLUMN payout_unknown_at,DROP COLUMN failure_by,
 ADD CONSTRAINT sharing_settlement_line_check2 CHECK(state<>'paid' OR (paid_by IS NOT NULL AND paid_at IS NOT NULL AND payment_reference IS NOT NULL));
ALTER TABLE sharing_settlement_line ADD COLUMN net_cents bigint GENERATED ALWAYS AS (gross_cents-tax_cents) STORED;
