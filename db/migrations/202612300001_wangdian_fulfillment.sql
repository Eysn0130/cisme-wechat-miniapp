-- Shared by the picking list, manual dispatch and the warehouse worker.
-- A deployment activates this singleton once, before any eligible order.
CREATE TABLE commerce_wdt_route (
  active boolean PRIMARY KEY DEFAULT true CHECK (active),
  scope text NOT NULL CHECK (scope ~ '^[a-f0-9]{64}$'),
  start_at timestamptz NOT NULL CHECK (isfinite(start_at))
);
-- A single owner for each whole-order dispatch. Never persist delivery plaintext here.
CREATE TABLE commerce_wdt_trade (
  order_id uuid PRIMARY KEY REFERENCES commerce_order(id),
  scope text NOT NULL CHECK (scope ~ '^[a-f0-9]{64}$'),
  actor_id uuid NOT NULL REFERENCES member(id),
  approval_reference text NOT NULL,
  expected jsonb NOT NULL CHECK (jsonb_typeof(expected->'order_list')='array'),
  state text NOT NULL CHECK (state IN ('sending','unknown','accepted','matched','conflict','cancelled','intercepted','shipped')),
  -- Queue rec_id or T-prefixed system trade_id for verified direct recovery.
  logistics_rec_id text CHECK (logistics_rec_id ~ '^T?[1-9][0-9]{0,19}$'),
  intercept_reference text,
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  aftersale_check_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(scope,logistics_rec_id),
  UNIQUE(scope,intercept_reference),
  CHECK ((state='shipped')=(logistics_rec_id IS NOT NULL)),
  CHECK ((state='intercepted')=(intercept_reference IS NOT NULL))
);
CREATE INDEX commerce_wdt_poll ON commerce_wdt_trade(scope,next_check_at);
CREATE TABLE commerce_wdt_review (
  order_id uuid PRIMARY KEY REFERENCES commerce_order(id),
  reason text NOT NULL,
  external_order boolean NOT NULL DEFAULT false,
  next_check_at timestamptz NOT NULL
);
CREATE TABLE commerce_wdt_aftersale (
  case_id uuid NOT NULL REFERENCES commerce_aftersale_case(id),
  case_version integer NOT NULL,
  erp_status integer NOT NULL CHECK (erp_status IN (1,2,3,4,5,7)),
  state text NOT NULL CHECK (state IN ('sending','unknown','accepted')),
  receipt text CHECK (receipt IN ('pending','partial','received','conflict')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(case_id,case_version,erp_status)
);

-- migrate:down
DO $$ BEGIN
  IF EXISTS(SELECT FROM commerce_wdt_route) OR EXISTS(SELECT FROM commerce_wdt_trade) OR EXISTS(SELECT FROM commerce_wdt_aftersale) OR EXISTS(SELECT FROM commerce_wdt_review) THEN
    RAISE EXCEPTION 'WDT_FULFILLMENT_HISTORY_REQUIRED';
  END IF;
END $$;
DROP TABLE commerce_wdt_aftersale;
DROP TABLE commerce_wdt_review;
DROP TABLE commerce_wdt_trade;
DROP TABLE commerce_wdt_route;
