-- migrate:up
-- Preserve existing signed snapshots. New applicants receive the clarification
-- on retained merchandise, not a retroactively modified agreement.
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2','V2.0.3'));

-- Also cover externally initiated refunds, which have no local request row.
CREATE FUNCTION guard_sharing_refund_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=NEW.order_id AND s.program='sharing_officer') THEN
   PERFORM id FROM commerce_order WHERE id=NEW.order_id FOR UPDATE;
   IF EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=NEW.order_id AND i.state IN ('prepared','abnormal'))
   THEN RAISE EXCEPTION 'SHARING_REFUND_UNRESOLVED' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_refund_hold BEFORE INSERT ON commission_ledger_entry
 FOR EACH ROW WHEN (NEW.kind IN ('release','settlement')) EXECUTE FUNCTION guard_sharing_refund_hold();

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_v2_agreement_document WHERE agreement_version='V2.0.3')
 THEN RAISE EXCEPTION 'SHARING_REFUND_RULES_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;
DROP TRIGGER sharing_refund_hold ON commission_ledger_entry;
DROP FUNCTION guard_sharing_refund_hold();
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2'));
