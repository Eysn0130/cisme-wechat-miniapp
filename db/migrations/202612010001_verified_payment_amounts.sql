-- Keep the original signed notification immutable. A complete signed callback
-- or original-order query can add the missing cash/discount breakdown.
CREATE TABLE commission_payment_amount_evidence (
  payment_inbox_id uuid PRIMARY KEY REFERENCES commission_payment_inbox(id) ON DELETE RESTRICT,
  payer_total_cents bigint NOT NULL CHECK (payer_total_cents BETWEEN 0 AND 9900000000),
  discount_cents bigint NOT NULL CHECK (discount_cents BETWEEN 0 AND 9900000000),
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION guard_payment_amount_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM commission_payment_inbox p
    WHERE p.id=NEW.payment_inbox_id AND p.state IN ('pending','exception')
      AND p.composition_status='unknown_or_discounted'
      AND p.amount_cents=NEW.payer_total_cents+NEW.discount_cents
      AND (p.payer_total_cents IS NULL OR p.payer_total_cents=NEW.payer_total_cents)
  ) THEN
    RAISE EXCEPTION 'PAYMENT_AMOUNT_EVIDENCE_MISMATCH' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_payment_amount_evidence_binding BEFORE INSERT ON commission_payment_amount_evidence
  FOR EACH ROW EXECUTE FUNCTION guard_payment_amount_evidence();
CREATE TRIGGER commission_payment_amount_evidence_immutable BEFORE UPDATE OR DELETE ON commission_payment_amount_evidence
  FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

CREATE VIEW commerce_verified_payment_amount AS
  SELECT p.id AS payment_inbox_id,COALESCE(e.payer_total_cents,p.payer_total_cents) AS payer_total_cents,
         COALESCE(e.discount_cents,0) AS discount_cents
  FROM commission_payment_inbox p LEFT JOIN commission_payment_amount_evidence e ON e.payment_inbox_id=p.id
  WHERE (p.composition_status='full_cash' AND p.payer_total_cents=p.amount_cents) OR e.payment_inbox_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_commission_payment_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR
    (NEW.notification_id,NEW.provider_transaction_id,NEW.order_id,NEW.app_id,NEW.merchant_id,
      NEW.amount_cents,NEW.currency,NEW.verified_paid_at,NEW.raw_sha256,NEW.received_at) IS DISTINCT FROM
    (OLD.notification_id,OLD.provider_transaction_id,OLD.order_id,OLD.app_id,OLD.merchant_id,
      OLD.amount_cents,OLD.currency,OLD.verified_paid_at,OLD.raw_sha256,OLD.received_at)
    OR OLD.state='applied' AND NEW IS DISTINCT FROM OLD
    OR OLD.state='exception' AND NOT (
      OLD.quarantined_at IS NOT NULL AND NEW.state='pending'
      OR OLD.exception_code='PAYMENT_COMPOSITION_UNSUPPORTED' AND (
        NEW.state='pending' AND EXISTS(SELECT 1 FROM commission_payment_amount_evidence e WHERE e.payment_inbox_id=OLD.id)
        OR NEW.state='exception' AND NEW.next_attempt_at>=OLD.next_attempt_at
          AND (to_jsonb(NEW)-'next_attempt_at')=(to_jsonb(OLD)-'next_attempt_at')
      )
    )
    OR OLD.state='pending' AND NEW.state NOT IN ('pending','applied','exception')
  THEN RAISE EXCEPTION 'PAYMENT_INBOX_FACT_IMMUTABLE' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;

-- The refund intent reserves the approved gross amount. The signed refund
-- result can return part of it as a coupon and zero or more cents in cash.
ALTER TABLE commission_refund_inbox DROP CONSTRAINT commission_refund_inbox_payer_refund_cents_check;
ALTER TABLE commission_refund_inbox ADD CONSTRAINT commission_refund_inbox_payer_refund_cents_check
  CHECK (payer_refund_cents BETWEEN 0 AND refund_cents);

CREATE VIEW commerce_refund_amount AS
  SELECT i.id AS refund_intent_id,i.refund_cents+COALESCE(c.cents,0) AS gross_cents,
    COALESCE(c.cents,0) AS credit_cents,
    COALESCE(f.payer_refund_cents,CASE WHEN v.discount_cents>0 AND i.execution_kind='wechat'
      THEN CASE WHEN i.refund_cents=p.amount_cents THEN v.payer_total_cents END ELSE i.payer_refund_cents END) AS payer_refund_cents
  FROM commission_refund_intent i JOIN commission_payment_inbox p ON p.id=i.payment_inbox_id
  LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
  LEFT JOIN commission_refund_inbox f ON f.refund_intent_id=i.id AND f.state='applied' AND f.refund_status='SUCCESS'
  LEFT JOIN LATERAL (SELECT sum(a.amount_cents) AS cents FROM commission_credit_refund_allocation a
    WHERE a.refund_intent_id=i.id) c ON true;

-- migrate:down
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM commission_payment_amount_evidence)
    OR EXISTS(SELECT 1 FROM commission_refund_inbox WHERE payer_refund_cents=0)
  THEN RAISE EXCEPTION 'VERIFIED_PAYMENT_AMOUNTS_ROLLBACK_REQUIRES_DATA_PRESERVATION'; END IF;
END $$;

ALTER TABLE commission_refund_inbox DROP CONSTRAINT commission_refund_inbox_payer_refund_cents_check;
ALTER TABLE commission_refund_inbox ADD CONSTRAINT commission_refund_inbox_payer_refund_cents_check
  CHECK (payer_refund_cents BETWEEN 1 AND 9900000000);
CREATE OR REPLACE FUNCTION guard_commission_payment_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR
    (NEW.notification_id,NEW.provider_transaction_id,NEW.order_id,NEW.app_id,NEW.merchant_id,
      NEW.amount_cents,NEW.currency,NEW.verified_paid_at,NEW.raw_sha256,NEW.received_at) IS DISTINCT FROM
    (OLD.notification_id,OLD.provider_transaction_id,OLD.order_id,OLD.app_id,OLD.merchant_id,
      OLD.amount_cents,OLD.currency,OLD.verified_paid_at,OLD.raw_sha256,OLD.received_at)
    OR OLD.state='applied' AND NEW IS DISTINCT FROM OLD
    OR OLD.state='exception' AND (OLD.quarantined_at IS NULL OR NEW.state<>'pending')
    OR OLD.state='pending' AND NEW.state NOT IN ('pending','applied','exception')
  THEN RAISE EXCEPTION 'PAYMENT_INBOX_FACT_IMMUTABLE' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;
DROP VIEW commerce_refund_amount;
DROP VIEW commerce_verified_payment_amount;
DROP TABLE commission_payment_amount_evidence;
DROP FUNCTION guard_payment_amount_evidence();
