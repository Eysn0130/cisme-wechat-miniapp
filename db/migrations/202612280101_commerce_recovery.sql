-- migrate:up
-- Scheduling metadata only. Existing orders and refund intents keep their
-- original business state, dispatch evidence and retry eligibility.
ALTER TABLE commerce_order
  ADD COLUMN expiry_attempt_count integer NOT NULL DEFAULT 0 CHECK (expiry_attempt_count BETWEEN 0 AND 1000),
  ADD COLUMN expiry_retry_at timestamptz,
  ADD COLUMN expiry_last_error_code text CHECK (expiry_last_error_code ~ '^[A-Z0-9_]{3,80}$');

ALTER TABLE commission_refund_intent ADD COLUMN reconcile_lease_token uuid;

-- migrate:down
ALTER TABLE commission_refund_intent DROP COLUMN reconcile_lease_token;
ALTER TABLE commerce_order
  DROP COLUMN expiry_last_error_code,
  DROP COLUMN expiry_retry_at,
  DROP COLUMN expiry_attempt_count;
