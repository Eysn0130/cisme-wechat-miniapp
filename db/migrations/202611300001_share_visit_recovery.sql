-- migrate:up
-- Capture order is for the management source display only. Billing and
-- expiry still use the immutable server observation and order records.
ALTER TABLE sharing_visit
  ADD COLUMN capture_stream text,
  ADD COLUMN capture_order integer,
  ADD CONSTRAINT sharing_visit_capture_pair CHECK (
    (capture_stream IS NULL AND capture_order IS NULL)
    OR (capture_stream ~ '^[a-z0-9-]{16,64}$' AND capture_order > 0
      AND capture_stream IS NOT NULL AND capture_order IS NOT NULL)
  );

ALTER TABLE share_visit
  ADD COLUMN capture_stream text,
  ADD COLUMN capture_order integer,
  ADD COLUMN identity_pending boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT share_visit_capture_pair CHECK (
    (capture_stream IS NULL AND capture_order IS NULL)
    OR (capture_stream ~ '^[a-z0-9-]{16,64}$' AND capture_order > 0
      AND capture_stream IS NOT NULL AND capture_order IS NOT NULL)
  ),
  ADD CONSTRAINT share_visit_pending_owner CHECK (NOT identity_pending OR visitor_member_id IS NOT NULL);

CREATE INDEX share_visit_owner_observation ON share_visit(visitor_member_id,first_seen_at,id)
  WHERE visitor_member_id IS NOT NULL;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM sharing_visit WHERE capture_stream IS NOT NULL)
    OR EXISTS (SELECT 1 FROM share_visit WHERE capture_stream IS NOT NULL OR identity_pending)
  THEN RAISE EXCEPTION 'SHARE_CAPTURE_HISTORY_ROLLBACK_REQUIRES_PRESERVATION'; END IF;
END $$;
DROP INDEX share_visit_owner_observation;
ALTER TABLE share_visit DROP CONSTRAINT share_visit_pending_owner,
  DROP CONSTRAINT share_visit_capture_pair, DROP COLUMN identity_pending,
  DROP COLUMN capture_stream, DROP COLUMN capture_order;
ALTER TABLE sharing_visit DROP CONSTRAINT sharing_visit_capture_pair,
  DROP COLUMN capture_stream, DROP COLUMN capture_order;
