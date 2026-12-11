CREATE TABLE commerce_aftersale_jd_pickup (
  id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES commerce_aftersale_case(id) ON DELETE RESTRICT,
  instruction_version integer NOT NULL CHECK (instruction_version>0),
  channel_binding text NOT NULL CHECK (channel_binding ~ '^[0-9a-f]{64}$'),
  request_key text NOT NULL CHECK (request_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  offer_digest text NOT NULL CHECK (offer_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('creating','uncertain','rejected','booked','canceling','cancel_pending','canceled','collected','delivered')),
  order_code text CHECK (order_code ~ '^[A-Za-z0-9-]{6,64}$'),
  waybill_code text CHECK (waybill_code ~ '^[A-Za-z0-9-]{6,64}$'),
  provider_status text CHECK (provider_status ~ '^[0-9]{3}$'),
  slot_start timestamptz NOT NULL,
  slot_end timestamptz NOT NULL CHECK (slot_end>slot_start),
  checked_at timestamptz,
  next_check_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(case_id,request_key),
  UNIQUE(case_id,offer_digest),
  UNIQUE(channel_binding,order_code),
  UNIQUE(channel_binding,waybill_code),
  FOREIGN KEY(case_id,instruction_version) REFERENCES commerce_aftersale_return_instruction(case_id,version) ON DELETE RESTRICT,
  CHECK ((order_code IS NULL)=(waybill_code IS NULL)),
  CHECK (state NOT IN ('booked','canceled','collected','delivered') OR order_code IS NOT NULL)
);

CREATE UNIQUE INDEX commerce_aftersale_jd_one_parcel
  ON commerce_aftersale_jd_pickup(case_id) WHERE state NOT IN ('canceled','rejected');
CREATE INDEX commerce_aftersale_jd_due
  ON commerce_aftersale_jd_pickup(channel_binding,next_check_at) WHERE next_check_at IS NOT NULL;

ALTER TABLE commerce_aftersale_event DROP CONSTRAINT commerce_aftersale_event_action_check;
ALTER TABLE commerce_aftersale_event ADD CONSTRAINT commerce_aftersale_event_action_check CHECK (action IN
  ('request','cancel','provide_info','request_info','reject','approve_return','send_return_instruction',
   'approve_refund_without_return','report_old_route','ship_return','receive_return','inspect_return',
   'request_refund','reopen_refund','resolve_old_route','jd_pickup_handoff'));

-- migrate:down
DO $$ BEGIN IF EXISTS(SELECT 1 FROM commerce_aftersale_jd_pickup)
  THEN RAISE EXCEPTION 'AFTERSALE_JD_PICKUP_ROLLBACK_REQUIRES_PRESERVATION'; END IF; END $$;
ALTER TABLE commerce_aftersale_event DROP CONSTRAINT commerce_aftersale_event_action_check;
ALTER TABLE commerce_aftersale_event ADD CONSTRAINT commerce_aftersale_event_action_check CHECK (action IN
  ('request','cancel','provide_info','request_info','reject','approve_return','send_return_instruction',
   'approve_refund_without_return','report_old_route','ship_return','receive_return','inspect_return',
   'request_refund','reopen_refund','resolve_old_route'));
DROP TABLE commerce_aftersale_jd_pickup;
