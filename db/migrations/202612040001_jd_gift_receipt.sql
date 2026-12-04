-- migrate:up
-- Both existing and future gifts use the actual signed delivery time.
ALTER TABLE activity_reward_claim
  ADD COLUMN jd_signed_at timestamptz,
  ADD COLUMN jd_next_check_at timestamptz;
ALTER TABLE member_points_redemption
  ADD COLUMN jd_signed_at timestamptz,
  ADD COLUMN jd_next_check_at timestamptz;
CREATE INDEX activity_reward_jd_due ON activity_reward_claim(jd_next_check_at NULLS FIRST,id)
  WHERE state='shipped' AND (carrier_code='JD' OR (carrier_code IS NULL AND carrier_name='京东快递'));
CREATE INDEX points_gift_jd_due ON member_points_redemption(jd_next_check_at NULLS FIRST,id)
  WHERE state='shipped' AND (carrier_code='JD' OR (carrier_code IS NULL AND carrier_name='京东快递'));

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM audit_log WHERE action='gift.auto_receive') THEN
    RAISE EXCEPTION 'Gift receipt evidence is in use';
  END IF;
END $$;
DROP INDEX points_gift_jd_due;
DROP INDEX activity_reward_jd_due;
ALTER TABLE member_points_redemption DROP COLUMN jd_next_check_at, DROP COLUMN jd_signed_at;
ALTER TABLE activity_reward_claim DROP COLUMN jd_next_check_at, DROP COLUMN jd_signed_at;
