CREATE TABLE commerce_shipment_tracking_snapshot (
  shipment_id uuid PRIMARY KEY REFERENCES commerce_shipment(id) ON DELETE RESTRICT,
  parcel_revision uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('wechat_logistics', 'jd_logistics')),
  observed_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL,
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array' AND jsonb_array_length(events) <= 200)
);

-- migrate:down
DROP TABLE commerce_shipment_tracking_snapshot;
