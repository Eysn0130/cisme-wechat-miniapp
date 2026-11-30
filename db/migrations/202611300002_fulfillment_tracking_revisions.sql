-- migrate:up
ALTER TABLE activity_reward_claim ADD COLUMN carrier_code text CHECK(carrier_code ~ '^[A-Z0-9_]{2,32}$');
ALTER TABLE member_points_redemption ADD COLUMN carrier_code text CHECK(carrier_code ~ '^[A-Z0-9_]{2,32}$');

CREATE TABLE activity_reward_shipment_revision (
  claim_id uuid NOT NULL REFERENCES activity_reward_claim(id) ON DELETE RESTRICT,
  previous_version integer NOT NULL CHECK(previous_version > 0),
  previous_carrier_name text NOT NULL,
  previous_carrier_code text,
  previous_shipment_encrypted text NOT NULL,
  corrected_by uuid NOT NULL REFERENCES member(id),
  reason text NOT NULL CHECK(char_length(reason) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(claim_id,previous_version)
);
CREATE TRIGGER activity_reward_shipment_revision_immutable BEFORE UPDATE OR DELETE
  ON activity_reward_shipment_revision FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

CREATE TABLE commerce_shipment_correction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES commerce_shipment(id) ON DELETE RESTRICT,
  source_version integer NOT NULL CHECK(source_version > 0),
  corrected_by uuid NOT NULL REFERENCES member(id),
  carrier_name text NOT NULL CHECK(char_length(carrier_name) BETWEEN 1 AND 80),
  encrypted_parcel text NOT NULL,
  key_version text NOT NULL,
  evidence_reference text NOT NULL CHECK(char_length(evidence_reference) BETWEEN 8 AND 120),
  platform_order_state integer NOT NULL CHECK(platform_order_state BETWEEN 1 AND 6),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shipment_id,source_version)
);
CREATE TRIGGER commerce_shipment_correction_immutable BEFORE UPDATE OR DELETE
  ON commerce_shipment_correction FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM activity_reward_shipment_revision)
    OR EXISTS (SELECT 1 FROM commerce_shipment_correction)
    OR EXISTS (SELECT 1 FROM activity_reward_claim WHERE carrier_code IS NOT NULL)
    OR EXISTS (SELECT 1 FROM member_points_redemption WHERE carrier_code IS NOT NULL)
  THEN RAISE EXCEPTION 'FULFILLMENT_HISTORY_ROLLBACK_REQUIRES_PRESERVATION'; END IF;
END $$;
DROP TABLE commerce_shipment_correction,activity_reward_shipment_revision;
ALTER TABLE activity_reward_claim DROP COLUMN carrier_code;
ALTER TABLE member_points_redemption DROP COLUMN carrier_code;
