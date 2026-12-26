-- migrate:up
-- The order PK keeps both channels mutually exclusive, including during cutover.
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4','V2.0.5'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4','V2.0.5'));


ALTER TABLE sharing_profit_consent DROP CONSTRAINT sharing_profit_consent_agreement_version_check,
 ADD CONSTRAINT sharing_profit_consent_agreement_version_check CHECK(agreement_version IN ('V2.0.4','V2.0.5'));
ALTER TABLE sharing_profit_order
 ADD COLUMN channel text NOT NULL DEFAULT 'profit_sharing' CHECK(channel IN ('profit_sharing','merchant_transfer')),
 ADD COLUMN agreement_version text NOT NULL DEFAULT 'V2.0.4' CHECK(agreement_version IN ('V2.0.4','V2.0.5')),
 ADD COLUMN transfer_state text CHECK(transfer_state IN ('ACCEPTED','PROCESSING','WAIT_USER_CONFIRM','TRANSFERING','SUCCESS','FAIL','CANCELING','CANCELLED')),
 ADD COLUMN package_sealed text,
 ADD COLUMN transfer_cutoff timestamptz,
 ADD COLUMN transfer_deadline timestamptz,
 ADD COLUMN transfer_finished_at timestamptz,
 ADD COLUMN transfer_notify_url text,
 ALTER COLUMN freeze_days DROP NOT NULL,
 DROP CONSTRAINT sharing_profit_order_check2,
 ADD CONSTRAINT sharing_payout_channel CHECK(
   (channel='profit_sharing' AND freeze_days IS NOT NULL
     AND num_nonnulls(transfer_state,package_sealed,transfer_cutoff,transfer_deadline,transfer_finished_at,transfer_notify_url)=0)
   OR (channel='merchant_transfer' AND freeze_days IS NULL AND agreement_version='V2.0.5' AND transfer_cutoff IS NOT NULL
     AND detail_id IS NULL AND transfer_notify_url IS NOT NULL
     AND transfer_notify_url ~ '^https://[a-zA-Z0-9.-]+/v1/payments/wechat/transfer-callback$'
     AND (out_order_no IS NULL OR out_order_no ~ '^OF[A-Za-z0-9]{30}$')
     AND (package_sealed IS NULL OR (state='processing' AND transfer_state IS NOT DISTINCT FROM 'WAIT_USER_CONFIRM'
       AND transfer_deadline IS NOT NULL AND provider_order_id IS NOT NULL))
     AND (state<>'paid' OR (transfer_state IS NOT DISTINCT FROM 'SUCCESS' AND transfer_finished_at IS NOT DISTINCT FROM paid_at))
     AND (state<>'closed' OR (provider_order_id IS NULL AND submissions=0))
     AND (net_cents IS NULL OR net_cents=0 OR net_cents BETWEEN 10 AND 20000))),
 ADD CONSTRAINT sharing_payout_final CHECK(state NOT IN ('paid','closed') OR (result_sha256 IS NOT NULL
    AND (provider_order_id IS NOT NULL OR (state='closed' AND (basis_cents=0 OR channel='merchant_transfer') AND submissions=0))
    AND ((state='paid' AND net_cents>0 AND (detail_id IS NOT NULL OR channel='merchant_transfer'))
      OR (state='closed' AND net_cents=0))));
-- A user may have several pending confirmations. Each reserves its own offsets
-- under the finance lock, without blocking time-limited new split payments.
DROP INDEX sharing_one_profit_in_flight;
CREATE UNIQUE INDEX sharing_one_profit_in_flight ON sharing_profit_order(member_id)
 WHERE state='processing' AND NOT query_only AND channel='profit_sharing';
CREATE TABLE sharing_officer_transfer_notice (
 notification_id text PRIMARY KEY,
 order_id uuid NOT NULL REFERENCES sharing_profit_order(order_id),
 provider_bill_no text NOT NULL, state text NOT NULL CHECK(state IN ('SUCCESS','FAIL','CANCELLED')),
 raw_sha256 text NOT NULL CHECK(raw_sha256 ~ '^[a-f0-9]{64}$'),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX sharing_officer_transfer_notice_order ON sharing_officer_transfer_notice(order_id);
CREATE TRIGGER sharing_officer_transfer_history BEFORE UPDATE OR DELETE ON sharing_officer_transfer_notice
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();
ALTER TABLE sharing_profit_bill ADD COLUMN channel text NOT NULL DEFAULT 'profit_sharing'
 CHECK(channel IN ('profit_sharing','merchant_transfer')), ADD COLUMN transfer_movements jsonb,
 DROP CONSTRAINT sharing_profit_bill_pkey, ADD PRIMARY KEY(channel,bill_date);

CREATE OR REPLACE FUNCTION guard_profit_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.channel='merchant_transfer' THEN
   IF NEW.state<>'waiting' OR NEW.transfer_cutoff>clock_timestamp() OR NOT EXISTS(
    SELECT 1 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
    JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.member_id=o.member_id
    JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
    JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
    WHERE s.order_id=NEW.order_id AND s.program='sharing_officer' AND s.source_kind='verified_commerce'
      AND s.basis_points=3000 AND s.buyer_member_id<>s.referrer_member_id AND o.member_id=s.buyer_member_id
      AND o.created_at<NEW.transfer_cutoff AND a.first_dispatch_started_at<NEW.transfer_cutoff
      AND o.status='paid' AND o.paid_at IS NOT NULL AND a.state='paid' AND a.prepay_id IS NOT NULL
      AND a.out_trade_no=o.order_number AND a.app_id=p.app_id AND a.merchant_id=p.merchant_id
      AND a.amount_cents=p.amount_cents AND p.amount_cents=o.total_cents-o.credit_tender_cents
      AND v.payer_total_cents+v.discount_cents=p.amount_cents AND s.cash_merchandise_cents=p.amount_cents-o.shipping_cents
      AND NOT EXISTS(SELECT 1 FROM sharing_settlement_allocation x JOIN sharing_settlement_line l ON x.line_id=l.id
        WHERE x.order_id=s.order_id AND l.state<>'voided')
      AND NOT EXISTS(SELECT 1 FROM sharing_recovery WHERE order_id=s.order_id)
      AND NOT EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=s.order_id AND kind='settlement')
      AND (SELECT sum(amount_cents) FROM commission_ledger_entry WHERE order_id=s.order_id AND kind IN ('accrual','refund_reversal'))>0
      FOR UPDATE OF o,a)
   THEN RAISE EXCEPTION 'SHARING_HISTORICAL_SOURCE_INVALID'; END IF;
   RETURN NEW;
  END IF;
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
     OLD.channel='profit_sharing' AND OLD.state='review' AND OLD.started_at IS NULL AND OLD.submissions=0 AND OLD.issue='QUERY_ONLY'
     AND NEW.state='waiting' AND NEW.submissions=0 AND NEW.started_at IS NULL))

   OR (NEW.channel,NEW.agreement_version,NEW.transfer_cutoff,NEW.transfer_notify_url)
      IS DISTINCT FROM (OLD.channel,OLD.agreement_version,OLD.transfer_cutoff,OLD.transfer_notify_url)
   OR (OLD.transfer_deadline IS NOT NULL AND NEW.transfer_deadline IS DISTINCT FROM OLD.transfer_deadline)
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
       AND EXISTS(SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=s.referrer_member_id AND
        ((c.effective_on=NEW.effective_on AND c.agreement_version=NEW.agreement_version)
         OR (NEW.agreement_version='V2.0.4' AND c.agreement_version='V2.0.5' AND c.effective_on>=NEW.effective_on)))))
     AND NEW.gross_cents=(SELECT COALESCE(sum(e.amount_cents),0) FROM commission_ledger_entry e
       WHERE e.order_id=s.order_id AND e.kind IN ('accrual','refund_reversal'))))
 THEN RAISE EXCEPTION 'SHARING_PROFIT_SOURCE_CHANGED'; END IF;
 RETURN NEW;
END $$;

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT FROM sharing_profit_order WHERE channel='merchant_transfer' OR agreement_version='V2.0.5')
    OR EXISTS(SELECT FROM sharing_v2_agreement_document WHERE agreement_version='V2.0.5')
    OR EXISTS(SELECT FROM sharing_profit_bill WHERE channel='merchant_transfer')
    OR EXISTS(SELECT FROM sharing_officer_transfer_notice)
 THEN RAISE EXCEPTION 'SHARING_TRANSFER_HISTORY_EXISTS'; END IF;
END $$;
DROP TABLE sharing_officer_transfer_notice;
ALTER TABLE sharing_profit_bill DROP CONSTRAINT sharing_profit_bill_pkey,DROP COLUMN channel,DROP COLUMN transfer_movements, ADD PRIMARY KEY(bill_date);
DROP INDEX sharing_one_profit_in_flight;
CREATE UNIQUE INDEX sharing_one_profit_in_flight ON sharing_profit_order(member_id) WHERE state='processing' AND NOT query_only;
ALTER TABLE sharing_profit_order DROP CONSTRAINT sharing_payout_final,DROP CONSTRAINT sharing_payout_channel,
 ALTER COLUMN freeze_days SET NOT NULL,DROP COLUMN channel,DROP COLUMN agreement_version,DROP COLUMN transfer_state,
 DROP COLUMN package_sealed,DROP COLUMN transfer_cutoff,DROP COLUMN transfer_deadline,DROP COLUMN transfer_finished_at,
 DROP COLUMN transfer_notify_url, ADD CONSTRAINT sharing_profit_order_check2 CHECK(state NOT IN ('paid','closed') OR (result_sha256 IS NOT NULL
   AND (provider_order_id IS NOT NULL OR (state='closed' AND basis_cents=0 AND submissions=0))
   AND ((state='paid' AND net_cents>0 AND detail_id IS NOT NULL) OR (state='closed' AND net_cents=0))));
ALTER TABLE sharing_profit_consent DROP CONSTRAINT sharing_profit_consent_agreement_version_check,
 ADD CONSTRAINT sharing_profit_consent_agreement_version_check CHECK(agreement_version='V2.0.4');
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3','V2.0.4'));

CREATE OR REPLACE FUNCTION guard_profit_order() RETURNS trigger LANGUAGE plpgsql AS $$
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
