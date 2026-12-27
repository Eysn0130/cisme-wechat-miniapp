-- migrate:up
-- V2.0.4 applies prospectively. Keep every older signed document byte-for-byte.
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4'));

CREATE TABLE sharing_profit_consent (
 member_id uuid NOT NULL REFERENCES sharing_officer(member_id),
 agreement_version text NOT NULL CHECK(agreement_version='V2.0.4'),
 agreement_digest text NOT NULL,
 effective_on date NOT NULL,
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(member_id,agreement_version,effective_on),
 FOREIGN KEY(agreement_version,agreement_digest,effective_on)
   REFERENCES sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on)
);
CREATE TRIGGER sharing_profit_consent_immutable BEFORE UPDATE OR DELETE ON sharing_profit_consent
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

-- One route from checkout through final settlement. No retrofit after dispatch.
CREATE TABLE sharing_profit_order (
 order_id uuid PRIMARY KEY REFERENCES commission_order_snapshot(order_id),
 id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 effective_on date NOT NULL,
 freeze_days integer NOT NULL CHECK(freeze_days BETWEEN 1 AND 30),
 state text NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','processing','paid','review','closed','expired')),
 next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 submissions integer NOT NULL DEFAULT 0 CHECK(submissions BETWEEN 0 AND 3),
 lease uuid, issue text, query_only boolean NOT NULL DEFAULT false,
 member_id uuid REFERENCES sharing_officer(member_id),
 payment_id uuid UNIQUE REFERENCES commission_payment_inbox(id),
 receiver_sealed text, out_order_no text UNIQUE CHECK(out_order_no ~ '^[A-Za-z0-9_-]{1,64}$'),
 basis_cents bigint CHECK(basis_cents BETWEEN 0 AND 9900000000),
 gross_cents bigint, tax_cents bigint, offset_cents bigint, net_cents bigint,
 offset_plan jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(offset_plan)='array'),
 started_at timestamptz, provider_order_id text UNIQUE, detail_id text UNIQUE,
 paid_at timestamptz, result_sha256 text CHECK(result_sha256 ~ '^[0-9a-f]{64}$'),
 CHECK((state NOT IN ('processing','paid','closed') AND started_at IS NULL AND member_id IS NULL
     AND payment_id IS NULL AND out_order_no IS NULL AND basis_cents IS NULL AND gross_cents IS NULL
     AND net_cents IS NULL AND offset_cents IS NULL AND tax_cents IS NULL AND receiver_sealed IS NULL)
   OR (state IN ('processing','paid','closed','review') AND started_at IS NOT NULL AND member_id IS NOT NULL
     AND out_order_no IS NOT NULL AND payment_id IS NOT NULL AND basis_cents IS NOT NULL
     AND gross_cents IS NOT NULL AND net_cents IS NOT NULL AND offset_cents IS NOT NULL AND tax_cents IS NOT NULL
     AND gross_cents=(basis_cents*30+50)/100 AND tax_cents=gross_cents-(basis_cents*27+50)/100
     AND offset_cents>=0 AND net_cents=gross_cents-tax_cents-offset_cents AND net_cents>=0
     AND (net_cents>0)=(receiver_sealed IS NOT NULL))),
 CHECK((state='paid')=(paid_at IS NOT NULL)),
 CHECK(state NOT IN ('paid','closed') OR (result_sha256 IS NOT NULL
   AND (provider_order_id IS NOT NULL OR (state='closed' AND basis_cents=0 AND submissions=0))
   AND ((state='paid' AND net_cents>0 AND detail_id IS NOT NULL) OR (state='closed' AND net_cents=0))))
);
CREATE UNIQUE INDEX sharing_one_profit_in_flight ON sharing_profit_order(member_id) WHERE state='processing' AND NOT query_only;
CREATE INDEX sharing_profit_next ON sharing_profit_order(next_at,order_id) WHERE state IN ('waiting','processing');
-- Aggregate daily checks only. Do not store the downloaded file or recipient details.
CREATE TABLE sharing_profit_bill (
 bill_date date PRIMARY KEY,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','matched','mismatch','unavailable')),
 attempts integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT clock_timestamp(), lease uuid,
 local_count integer, provider_count integer, mismatches integer,
 source_sha256 text CHECK(source_sha256 ~ '^[0-9a-f]{64}$'), checked_at timestamptz
);
CREATE TABLE sharing_profit_event (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 order_id uuid NOT NULL REFERENCES sharing_profit_order(order_id), occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 event text NOT NULL, evidence_sha256 text CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE TRIGGER sharing_profit_history BEFORE UPDATE OR DELETE ON sharing_profit_event
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();
CREATE FUNCTION guard_profit_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.state<>'waiting' OR NOT EXISTS(
    SELECT 1 FROM commission_order_snapshot s JOIN commerce_payment_attempt a ON a.order_id=s.order_id
    JOIN commerce_order o ON o.id=s.order_id
    WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce'
      AND s.basis_points=3000 AND s.buyer_member_id<>s.referrer_member_id
      AND a.state='prepared' AND a.first_dispatch_started_at IS NULL AND o.status='pending_payment'
      AND NOT EXISTS(SELECT 1 FROM sharing_settlement_allocation WHERE order_id=s.order_id) FOR UPDATE OF o,a)
   THEN RAISE EXCEPTION 'SHARING_ROUTE_INVALID'; END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='DELETE' OR (OLD.state NOT IN ('waiting','processing') AND NOT (
     OLD.state='review' AND OLD.started_at IS NULL AND OLD.submissions=0 AND OLD.issue='QUERY_ONLY'
     AND NEW.state='waiting' AND NEW.submissions=0 AND NEW.started_at IS NULL))

   OR (NEW.id,NEW.order_id,NEW.effective_on,NEW.freeze_days) IS DISTINCT FROM (OLD.id,OLD.order_id,OLD.effective_on,OLD.freeze_days)
   OR (OLD.state='waiting' AND NEW.state IN ('paid','closed'))
   OR (OLD.state='processing' AND (NEW.state IN ('waiting','expired') OR NEW.submissions<OLD.submissions OR (OLD.query_only AND NOT NEW.query_only)
     OR (OLD.provider_order_id IS NOT NULL AND NEW.provider_order_id IS DISTINCT FROM OLD.provider_order_id)
     OR (NEW.payment_id,NEW.member_id,NEW.out_order_no,NEW.receiver_sealed,NEW.basis_cents,NEW.net_cents,NEW.offset_plan,NEW.started_at)
     IS DISTINCT FROM (OLD.payment_id,OLD.member_id,OLD.out_order_no,OLD.receiver_sealed,OLD.basis_cents,OLD.net_cents,OLD.offset_plan,OLD.started_at)))
 THEN RAISE EXCEPTION 'SHARING_PROFIT_LOCKED'; END IF;
 IF OLD.state='waiting' AND NEW.state='processing' AND (
   NEW.offset_cents<>(SELECT COALESCE(sum((j->>'amountCents')::bigint),0) FROM jsonb_array_elements(NEW.offset_plan) j)
   OR NOT EXISTS(SELECT 1 FROM effective_commission_order_snapshot s
     JOIN commission_payment_inbox p ON p.order_id=s.order_id AND p.id=NEW.payment_id AND p.state='applied'
     WHERE s.order_id=NEW.order_id AND s.referrer_member_id=NEW.member_id
     AND (NEW.gross_cents=0 OR (EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.order_id=s.order_id
       AND e.kind='release' AND e.amount_cents>=NEW.gross_cents)
       AND EXISTS(SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=s.referrer_member_id AND c.effective_on=NEW.effective_on)))
     AND NEW.gross_cents=(SELECT COALESCE(sum(e.amount_cents),0) FROM commission_ledger_entry e
       WHERE e.order_id=s.order_id AND e.kind IN ('accrual','refund_reversal'))))
 THEN RAISE EXCEPTION 'SHARING_PROFIT_SOURCE_CHANGED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_profit_guard BEFORE INSERT OR UPDATE OR DELETE ON sharing_profit_order
 FOR EACH ROW EXECUTE FUNCTION guard_profit_order();

CREATE FUNCTION guard_profit_conflict() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM sharing_profit_order WHERE order_id=NEW.order_id AND
    (TG_TABLE_NAME='sharing_settlement_allocation' OR state IN ('processing','paid','closed','review')))
 THEN RAISE EXCEPTION 'SHARING_PROFIT_CONFLICT'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER profit_excludes_wire BEFORE INSERT ON sharing_settlement_allocation FOR EACH ROW EXECUTE FUNCTION guard_profit_conflict();
CREATE TRIGGER profit_blocks_transfer BEFORE INSERT ON sharing_order_transfer FOR EACH ROW EXECUTE FUNCTION guard_profit_conflict();
CREATE TRIGGER profit_blocks_correction BEFORE INSERT ON sharing_order_reassignment FOR EACH ROW EXECUTE FUNCTION guard_profit_conflict();

-- A successful single-order disbursement uses the same recovery ledger as old monthly wires.
ALTER TABLE sharing_recovery ADD COLUMN offset_profit_id uuid REFERENCES sharing_profit_order(id),
 ALTER COLUMN actor_id DROP NOT NULL,
 DROP CONSTRAINT sharing_recovery_components,
 ADD CONSTRAINT sharing_recovery_components CHECK(received_cents+tax_adjustment_cents+offset_cents=amount_cents
  AND (actor_id IS NULL)=(offset_profit_id IS NOT NULL)
  AND ((offset_line_id IS NULL AND offset_profit_id IS NULL AND offset_cents=0)
    OR (num_nonnulls(offset_line_id,offset_profit_id)=1 AND offset_cents=amount_cents AND received_cents=0
      AND tax_adjustment_cents=0 AND receipt_parent IS NULL))),
 ADD CONSTRAINT sharing_profit_offset_once UNIQUE(offset_profit_id,order_id);
CREATE OR REPLACE VIEW sharing_recovery_balance AS
WITH sources AS (
 SELECT a.line_id,a.order_id,a.amount_cents,l.member_id,l.gross_cents,l.tax_cents,l.paid_at,
 sum(a.amount_cents) OVER(PARTITION BY a.line_id ORDER BY a.order_id) AS running
 FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE l.state='paid'
), paid AS (
 SELECT order_id,member_id,min(paid_at) AS paid_at,sum(amount_cents) AS gross,
 sum(round(running*tax_cents/gross_cents)-round((running-amount_cents)*tax_cents/gross_cents)) AS withheld,NULL::numeric AS remaining_net
 FROM sources GROUP BY order_id,member_id
 UNION ALL
 -- Compute the new net entitlement on cumulative retained cash. A refund
 -- can change the rounded net and gross on different cent boundaries.
 SELECT w.order_id,w.member_id,COALESCE(w.paid_at,w.started_at),w.gross_cents,w.tax_cents,
   round(greatest(0,s.cash_merchandise_cents-v.discount_cents-refunded.cash)*27/100::numeric)
 FROM sharing_profit_order w JOIN commission_order_snapshot s ON s.order_id=w.order_id
 JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=w.payment_id
 CROSS JOIN LATERAL (SELECT COALESCE(sum(CASE WHEN v.discount_cents>0 THEN a.payer_refund_cents
       ELSE i.eligible_merchandise_refund_cents END),0) AS cash
   FROM commission_refund_intent i JOIN commerce_refund_amount a ON a.refund_intent_id=i.id
   WHERE i.order_id=w.order_id AND i.state='succeeded') refunded
 WHERE w.state IN ('paid','closed') AND w.gross_cents>0
), exposure AS (
 SELECT p.*,o.order_number,greatest(0,p.gross-e.earned) AS reversed,
   r.received,r.adjusted,r.deducted,e.first_refund
 FROM paid p JOIN commerce_order o ON o.id=p.order_id
 JOIN LATERAL (SELECT sum(amount_cents) AS earned,min(occurred_at) FILTER(WHERE kind='refund_reversal') AS first_refund
   FROM commission_ledger_entry WHERE order_id=p.order_id AND kind IN ('accrual','refund_reversal')) e ON true
 JOIN LATERAL (SELECT coalesce(sum(received_cents),0) AS received,coalesce(sum(tax_adjustment_cents),0) AS adjusted,
   coalesce(sum(offset_cents),0) AS deducted FROM sharing_recovery WHERE order_id=p.order_id) r ON true
), shares AS (
 SELECT *,CASE WHEN remaining_net IS NULL THEN reversed-round(reversed*withheld/gross)
    ELSE gross-withheld-remaining_net END AS cash_share FROM exposure
), balances AS (
 -- A rounding change can increase the retained reserve by one cent. Never
 -- charge it as tax or reduce the cash adjustment. Old receipts stay immutable.
 SELECT *,cash_share-received-deducted AS cash,
   CASE WHEN remaining_net IS NULL THEN reversed-cash_share-adjusted
     ELSE greatest(0,reversed-cash_share-adjusted) END AS tax
 FROM shares WHERE reversed>0 OR cash_share>0
)
SELECT order_id,order_number,member_id,paid_at,first_refund,
 (cash+tax)::bigint AS outstanding,cash::bigint AS cash_due,tax::bigint AS tax_due FROM balances;

CREATE OR REPLACE FUNCTION sharing_recovery_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b sharing_recovery_balance%ROWTYPE;
BEGIN
 PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
 SELECT * INTO b FROM sharing_recovery_balance WHERE order_id=NEW.order_id;
 IF NOT FOUND OR NEW.amount_cents>b.outstanding OR NEW.tax_adjustment_cents NOT BETWEEN 0 AND b.tax_due
   OR NEW.received_cents+NEW.offset_cents>b.cash_due OR b.member_id=NEW.actor_id
   OR (NEW.offset_profit_id IS NOT NULL AND NOT EXISTS(
     SELECT 1 FROM sharing_profit_order sp CROSS JOIN LATERAL jsonb_array_elements(sp.offset_plan) j
     WHERE sp.id=NEW.offset_profit_id AND sp.state IN ('paid','closed') AND sp.member_id=b.member_id
       AND j->>'orderId'=NEW.order_id::text AND (j->>'amountCents')::bigint=NEW.offset_cents))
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

CREATE FUNCTION sharing_profit_matches(f commission_ledger_entry) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM sharing_profit_order sp WHERE sp.order_id=f.order_id
    AND sp.id=f.source_fact_id AND sp.member_id=f.referrer_member_id AND sp.state IN ('paid','closed')
    AND sp.gross_cents=f.amount_cents AND f.actor_principal_id='worker:wechat-profit-sharing')
$$;
CREATE OR REPLACE FUNCTION guard_commission_settlement_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.kind<>'settlement' THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM commission_order_snapshot WHERE order_id=NEW.order_id AND program='sharing_officer') THEN
  IF sharing_profit_matches(NEW) AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry
     WHERE order_id=NEW.order_id AND kind='settlement') THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM sharing_settlement_line l JOIN sharing_settlement_allocation a ON a.line_id=l.id
   WHERE l.id=NEW.source_fact_id AND l.state='paid' AND l.member_id=NEW.referrer_member_id
    AND a.order_id=NEW.order_id AND a.amount_cents=NEW.amount_cents)
   OR EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=NEW.order_id AND source_fact_id=NEW.source_fact_id AND kind='settlement')
  THEN RAISE EXCEPTION 'SHARING_RECORDED_PAYMENT_REQUIRED' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM commission_transfer_fact f JOIN commission_settlement_request r ON r.id=f.request_id
   JOIN commission_settlement_allocation a ON a.request_id=r.id AND a.order_id=NEW.order_id
   WHERE f.id=NEW.source_fact_id AND f.state='SUCCESS' AND r.member_id=NEW.referrer_member_id AND a.amount_cents=NEW.amount_cents)
  THEN RAISE EXCEPTION 'SETTLEMENT_VERIFIED_TRANSFER_REQUIRED' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION guard_sharing_refund_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer') THEN
   PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
   IF NEW.kind='settlement' AND sharing_profit_matches(NEW) THEN RETURN NEW; END IF;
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
 IF EXISTS(SELECT 1 FROM sharing_profit_order) OR EXISTS(SELECT 1 FROM sharing_profit_bill) OR EXISTS(SELECT 1 FROM sharing_profit_consent)
    OR EXISTS(SELECT 1 FROM sharing_v2_agreement_document WHERE agreement_version='V2.0.4')
 THEN RAISE EXCEPTION 'SHARING_PROFIT_PRESERVE_HISTORY'; END IF;
END $$;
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
CREATE OR REPLACE FUNCTION guard_commission_settlement_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.kind<>'settlement' THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM commission_order_snapshot WHERE order_id=NEW.order_id AND program='sharing_officer') THEN
  IF NOT EXISTS(SELECT 1 FROM sharing_settlement_line l JOIN sharing_settlement_allocation a ON a.line_id=l.id
   WHERE l.id=NEW.source_fact_id AND l.state='paid' AND l.member_id=NEW.referrer_member_id
    AND a.order_id=NEW.order_id AND a.amount_cents=NEW.amount_cents)
   OR EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=NEW.order_id AND source_fact_id=NEW.source_fact_id AND kind='settlement')
  THEN RAISE EXCEPTION 'SHARING_RECORDED_PAYMENT_REQUIRED' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM commission_transfer_fact f JOIN commission_settlement_request r ON r.id=f.request_id
   JOIN commission_settlement_allocation a ON a.request_id=r.id AND a.order_id=NEW.order_id
   WHERE f.id=NEW.source_fact_id AND f.state='SUCCESS' AND r.member_id=NEW.referrer_member_id AND a.amount_cents=NEW.amount_cents)
  THEN RAISE EXCEPTION 'SETTLEMENT_VERIFIED_TRANSFER_REQUIRED' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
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
CREATE OR REPLACE VIEW sharing_recovery_balance AS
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


DROP FUNCTION sharing_profit_matches(commission_ledger_entry);
ALTER TABLE sharing_recovery DROP CONSTRAINT sharing_recovery_components,
 ALTER COLUMN actor_id SET NOT NULL, DROP COLUMN offset_profit_id,
 ADD CONSTRAINT sharing_recovery_components CHECK(received_cents+tax_adjustment_cents+offset_cents=amount_cents AND
  ((offset_line_id IS NULL AND offset_cents=0) OR (offset_line_id IS NOT NULL AND offset_cents=amount_cents AND received_cents=0 AND tax_adjustment_cents=0)));
DROP TRIGGER profit_excludes_wire ON sharing_settlement_allocation;
DROP TRIGGER profit_blocks_transfer ON sharing_order_transfer;
DROP TRIGGER profit_blocks_correction ON sharing_order_reassignment;
DROP FUNCTION guard_profit_conflict();
DROP TABLE sharing_profit_bill,sharing_profit_event,sharing_profit_order,sharing_profit_consent;
DROP FUNCTION guard_profit_order();
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3'));
