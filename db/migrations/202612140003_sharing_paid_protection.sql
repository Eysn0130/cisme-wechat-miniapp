-- migrate:up
-- Existing rows are established relationships. Only payment-created rows may
-- disappear when their last unreleased purchase is fully reversed.
ALTER TABLE sharing_customer_relation ADD COLUMN paid_protection boolean NOT NULL DEFAULT false;
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1','V2.0.2'));
-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_customer_relation WHERE paid_protection)
    OR EXISTS(SELECT 1 FROM sharing_v2_agreement_document WHERE agreement_version='V2.0.2')
 THEN RAISE EXCEPTION 'SHARING_PAID_PROTECTION_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;
ALTER TABLE sharing_customer_relation DROP COLUMN paid_protection;
ALTER TABLE sharing_v2_agreement_document DROP CONSTRAINT sharing_v2_agreement_document_agreement_version_check;
ALTER TABLE sharing_v2_agreement_document ADD CONSTRAINT sharing_v2_agreement_document_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1'));
ALTER TABLE sharing_v2_application DROP CONSTRAINT sharing_v2_application_agreement_version_check;
ALTER TABLE sharing_v2_application ADD CONSTRAINT sharing_v2_application_agreement_version_check
 CHECK (agreement_version IN ('V2.0','V2.0.1'));
