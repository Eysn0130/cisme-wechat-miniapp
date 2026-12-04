-- Only carrier observations. Customer receipt and payment settlement come from WeChat.
CREATE TABLE commerce_courier_tracking (
  shipment_id uuid PRIMARY KEY REFERENCES commerce_shipment(id) ON DELETE RESTRICT,
  next_check_at timestamptz,
  latest_event_at timestamptz,
  signed_at timestamptz CHECK (signed_at IS NULL OR (latest_event_at IS NOT NULL AND signed_at=latest_event_at))
);
CREATE INDEX commerce_courier_tracking_due ON commerce_courier_tracking(next_check_at,shipment_id)
  WHERE next_check_at IS NOT NULL;
CREATE FUNCTION schedule_commerce_courier_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME='commerce_shipment' THEN
    IF NEW.delivery_method<>'express' THEN RETURN NEW;END IF;
    target:=NEW.id;
  ELSE
    target:=NEW.shipment_id;
  END IF;
  INSERT INTO commerce_courier_tracking(shipment_id,next_check_at) VALUES(target,clock_timestamp())
  ON CONFLICT(shipment_id) DO UPDATE SET next_check_at=EXCLUDED.next_check_at,latest_event_at=NULL,signed_at=NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER commerce_courier_tracking_start AFTER INSERT ON commerce_shipment
  FOR EACH ROW EXECUTE FUNCTION schedule_commerce_courier_tracking();
CREATE TRIGGER commerce_courier_tracking_revision AFTER INSERT ON commerce_shipment_correction
  FOR EACH ROW EXECUTE FUNCTION schedule_commerce_courier_tracking();
INSERT INTO commerce_courier_tracking(shipment_id,next_check_at)
 SELECT id,clock_timestamp() FROM commerce_shipment WHERE delivery_method='express' AND receipt_confirmed_at IS NULL;
-- migrate:down
DO $$ BEGIN RAISE EXCEPTION 'COURIER_OBSERVATIONS_REQUIRE_FORWARD_RECOVERY'; END $$;
