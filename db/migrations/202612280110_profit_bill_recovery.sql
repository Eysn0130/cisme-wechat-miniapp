-- migrate:up
-- Local denial is not a channel attempt. Keep an explicit, single-use
-- recheck request separate from provider retry counts and money commands.
ALTER TABLE sharing_profit_bill ADD COLUMN recheck_requested boolean NOT NULL DEFAULT false
 CHECK (NOT recheck_requested OR channel='profit_sharing');
CREATE INDEX sharing_profit_order_event_idx ON sharing_profit_event(order_id,event,id DESC)
 INCLUDE(evidence_sha256);
-- migrate:down
DO $$
BEGIN
 IF EXISTS (SELECT FROM sharing_profit_bill WHERE recheck_requested) THEN
  RAISE EXCEPTION 'PROFIT_BILL_RECHECK_PENDING';
 END IF;
END $$;
DROP INDEX sharing_profit_order_event_idx;
ALTER TABLE sharing_profit_bill DROP COLUMN recheck_requested;
