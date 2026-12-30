-- Worker-only observations. Never mark a delivery, receipt, refund or settlement.
ALTER TABLE commerce_shipment_tracking_snapshot
  DROP CONSTRAINT commerce_shipment_tracking_snapshot_source_check,
  ADD CONSTRAINT commerce_shipment_tracking_snapshot_source_check
  CHECK (source IN ('wechat_logistics','jd_logistics','huice_logistics','kuaidi100'));

-- A changed key or policy cannot mint a second allowance for an active interval.
-- A unit is consumed BEFORE transport, including ambiguous timeouts and crashes.
CREATE TABLE commerce_kuaidi100_budget (
  approval_reference text PRIMARY KEY CHECK (approval_reference ~ '^[A-Za-z0-9._:-]{8,120}$'),
  profile_hmac text NOT NULL CHECK (profile_hmac ~ '^[a-f0-9]{64}$'),
  starts_at timestamptz NOT NULL CHECK (isfinite(starts_at)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at>starts_at),
  max_queries integer NOT NULL CHECK (max_queries>0),
  used_queries integer NOT NULL DEFAULT 0 CHECK (used_queries BETWEEN 0 AND max_queries),
  lease_id uuid,
  lease_until timestamptz,
  stopped_reason text CHECK (stopped_reason IN ('config','quota','limited','invalid','interrupted')),
  CHECK ((lease_id IS NULL)=(lease_until IS NULL)),
  EXCLUDE USING gist (tstzrange(starts_at,expires_at,'[)') WITH &&)
);

-- The keyed equality tag is used only to exclude duplicate waybills inside
-- the approved scope. Neither a tracking number nor a provider document is stored.
CREATE TABLE commerce_kuaidi100_watch (
  shipment_id uuid PRIMARY KEY REFERENCES commerce_shipment(id) ON DELETE RESTRICT,
  parcel_revision uuid NOT NULL,
  binding_hmac text CHECK (binding_hmac ~ '^[a-f0-9]{64}$'),
  next_check_at timestamptz,
  first_check_at timestamptz,
  empty_count integer NOT NULL DEFAULT 0 CHECK (empty_count BETWEEN 0 AND 4),
  CHECK (binding_hmac IS NOT NULL OR next_check_at IS NULL)
);
CREATE INDEX commerce_kuaidi100_equal ON commerce_kuaidi100_watch(binding_hmac)
  WHERE binding_hmac IS NOT NULL;

-- migrate:down
DO $$ BEGIN
  IF EXISTS(SELECT FROM commerce_kuaidi100_watch)
     OR EXISTS(SELECT FROM commerce_kuaidi100_budget)
     OR EXISTS(SELECT FROM commerce_shipment_tracking_snapshot WHERE source='kuaidi100')
  THEN RAISE EXCEPTION 'KUAIDI100_OBSERVATIONS_REQUIRE_PRESERVATION'; END IF;
END $$;
DROP TABLE commerce_kuaidi100_watch;
DROP TABLE commerce_kuaidi100_budget;
ALTER TABLE commerce_shipment_tracking_snapshot
  DROP CONSTRAINT commerce_shipment_tracking_snapshot_source_check,
  ADD CONSTRAINT commerce_shipment_tracking_snapshot_source_check
  CHECK (source IN ('wechat_logistics','jd_logistics','huice_logistics'));
