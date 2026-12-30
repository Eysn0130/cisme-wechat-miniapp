-- HuiCe report observations are carrier scans, never receipt or payment facts.
ALTER TABLE commerce_shipment_tracking_snapshot
  DROP CONSTRAINT commerce_shipment_tracking_snapshot_source_check,
  ADD CONSTRAINT commerce_shipment_tracking_snapshot_source_check
  CHECK (source IN ('wechat_logistics', 'jd_logistics', 'huice_logistics'));

-- migrate:down
-- Refuse to discard carrier observations on rollback.
ALTER TABLE commerce_shipment_tracking_snapshot
  DROP CONSTRAINT commerce_shipment_tracking_snapshot_source_check,
  ADD CONSTRAINT commerce_shipment_tracking_snapshot_source_check
  CHECK (source IN ('wechat_logistics', 'jd_logistics'));
