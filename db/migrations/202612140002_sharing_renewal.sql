-- migrate:up
-- Only relationships held at automatic termination are eligible for reinstatement.
CREATE TABLE sharing_performance_release (
 termination_id uuid NOT NULL REFERENCES sharing_officer_event(id),
 relation_id uuid NOT NULL REFERENCES sharing_relation_event(id),
 policy_id uuid NOT NULL REFERENCES sharing_policy(id),
 expires_at timestamptz,
 PRIMARY KEY(termination_id,relation_id)
);
CREATE TRIGGER sharing_performance_release_immutable BEFORE UPDATE OR DELETE ON sharing_performance_release
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();

-- Original approvals predate the agreement, so never invent a v2 application.
CREATE TABLE sharing_legacy_assessment (
 approval_id uuid NOT NULL REFERENCES sharing_officer_event(id),
 through_period text NOT NULL CHECK (through_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
 valid_order_counts integer[] NOT NULL CHECK (cardinality(valid_order_counts)=3),
 terminated boolean NOT NULL,
 reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(approval_id,through_period)
);
CREATE TRIGGER sharing_legacy_assessment_immutable BEFORE UPDATE OR DELETE ON sharing_legacy_assessment
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();
-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_performance_release) OR EXISTS(SELECT 1 FROM sharing_legacy_assessment)
 THEN RAISE EXCEPTION 'SHARING_RENEWAL_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;
DROP TABLE sharing_legacy_assessment;
DROP TABLE sharing_performance_release;
