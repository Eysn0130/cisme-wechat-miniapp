-- migrate:up
ALTER TABLE commerce_checkout_quote ADD COLUMN sharing_source jsonb;
ALTER TABLE commerce_checkout_quote ADD CONSTRAINT checkout_sharing_source_shape CHECK (
  sharing_source IS NULL OR (
    jsonb_typeof(sharing_source)='object' AND sharing_source ? 'shareId' AND sharing_source ? 'visitKey'
    AND jsonb_typeof(sharing_source->'shareId')='string' AND jsonb_typeof(sharing_source->'visitKey')='string'
    AND sharing_source->>'shareId' ~ '^[a-f0-9]{32}$'
    AND sharing_source->>'visitKey' ~ '^[A-Za-z0-9_-]{16,160}$'
  )
);
CREATE FUNCTION guard_checkout_sharing_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.sharing_source IS DISTINCT FROM NEW.sharing_source THEN
   RAISE EXCEPTION 'CHECKOUT_SHARING_SOURCE_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_sharing_source_immutable BEFORE UPDATE OF sharing_source ON commerce_checkout_quote
FOR EACH ROW EXECUTE FUNCTION guard_checkout_sharing_source();

ALTER TABLE sharing_customer_relation DROP CONSTRAINT sharing_customer_relation_source_check;
ALTER TABLE sharing_customer_relation ADD CONSTRAINT sharing_customer_relation_source_check
  CHECK (source IN ('first_touch','last_touch','member_choice','product_checkout'));

-- A paid automatic order may create a relationship once. Preserve later manual
-- choices, current relationships (including paused officers), and removals.
CREATE FUNCTION sharing_product_customer_available(buyer uuid, officer uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM sharing_customer_relation r WHERE r.buyer_id=buyer AND (
      (r.removed_at IS NULL AND r.effective_at<=statement_timestamp()
         AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp()))
      OR (r.removed_at IS NOT NULL AND r.officer_id=officer)
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM sharing_v2_referral_intent i
    WHERE i.buyer_id=buyer AND i.state='pending' AND i.source='member_choice'
  )
$$;

-- The quote only references the visit. Ownership, target, current qualification
-- and the order's own origin must match the recorded server-side visit.
CREATE FUNCTION sharing_product_checkout_visit(order_key uuid)
RETURNS TABLE(visit_id uuid,officer_id uuid,v2_application_version integer)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT v.id,l.officer_id,so.v2_application_version
  FROM commerce_order o
  JOIN commerce_checkout_quote q ON q.id=o.source_quote_id AND q.member_id=o.member_id
  JOIN sharing_visit v ON v.share_id=q.sharing_source->>'shareId' AND v.visit_key=q.sharing_source->>'visitKey'
  JOIN sharing_link l ON l.share_id=v.share_id
  JOIN sharing_officer so ON so.member_id=l.officer_id AND so.state='active'
  JOIN member m ON m.id=l.officer_id AND m.status='active'
  JOIN catalog_product p ON p.id=q.product_id AND p.code=l.product_code
  JOIN LATERAL (SELECT enabled,attribution_days FROM sharing_policy ORDER BY version DESC LIMIT 1) policy ON policy.enabled
  WHERE o.id=order_key AND o.status='pending_payment' AND o.transaction_source_kind='verified_commerce'
    AND v.visitor_id=o.member_id AND v.bound_at IS NOT NULL AND l.officer_id<>o.member_id
    AND p.publication_status='published' AND p.qualification_status='eligible'
    AND EXISTS (SELECT 1 FROM commerce_order_line ol WHERE ol.order_id=o.id AND ol.product_id=p.id AND ol.product_code=l.product_code)
    AND (policy.attribution_days IS NULL OR v.visited_at>statement_timestamp()-make_interval(days=>policy.attribution_days))
    AND (so.v2_application_version IS NULL OR sharing_v2_approval_at(so.member_id,so.v2_application_version)<=v.visited_at)
    AND sharing_product_customer_available(o.member_id,l.officer_id)
$$;

ALTER TABLE commission_order_snapshot DROP CONSTRAINT commission_program_shape;
ALTER TABLE commission_order_snapshot ADD CONSTRAINT commission_program_shape CHECK (
  (program='legacy' AND referral_code_id IS NOT NULL AND rate_rule_id IS NOT NULL AND buyer_member_id<>referrer_member_id
    AND sharing_policy_id IS NULL AND sharing_visit_id IS NULL AND sharing_relation_event_id IS NULL
    AND sharing_v2_application_version IS NULL AND sharing_v2_intent_id IS NULL)
  OR (program='sharing_officer' AND referral_code_id IS NULL AND rate_rule_id IS NULL AND sharing_policy_id IS NOT NULL
    AND (num_nonnulls(sharing_relation_event_id,sharing_v2_intent_id)=1
      OR (num_nonnulls(sharing_relation_event_id,sharing_v2_intent_id)=0
        AND sharing_visit_id IS NOT NULL AND source_kind='verified_commerce')))
);

CREATE OR REPLACE FUNCTION guard_sharing_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.program <> 'sharing_officer' THEN RETURN NEW; END IF;
 IF NEW.referrer_member_id=NEW.buyer_member_id
   OR NOT EXISTS(SELECT 1 FROM sharing_policy p WHERE p.id=NEW.sharing_policy_id
     AND (NEW.sharing_v2_application_version IS NOT NULL OR p.basis_points=NEW.basis_points))
   OR (NEW.sharing_v2_application_version IS NOT NULL AND (
     NEW.basis_points<>3000 OR NEW.source_kind<>'verified_commerce'
     OR sharing_v2_approval_at(NEW.referrer_member_id,NEW.sharing_v2_application_version) IS NULL
   ))
   OR NOT (
    EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.id=NEW.sharing_relation_event_id
      AND e.buyer_id=NEW.buyer_member_id AND e.to_officer_id=NEW.referrer_member_id AND e.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id)
    OR (NEW.source_kind='verified_commerce' AND EXISTS(
      SELECT 1 FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
      WHERE i.id=NEW.sharing_v2_intent_id AND i.state='pending' AND o.state='active'
        AND o.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
        AND i.buyer_id=NEW.buyer_member_id AND i.officer_id=NEW.referrer_member_id AND i.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id
    ))
    OR (NEW.source_kind='verified_commerce' AND NEW.sharing_relation_event_id IS NULL
      AND NEW.sharing_v2_intent_id IS NULL AND EXISTS(
        SELECT 1 FROM sharing_product_checkout_visit(NEW.order_id) v
        JOIN commerce_order o ON o.id=NEW.order_id
        WHERE v.visit_id=NEW.sharing_visit_id AND v.officer_id=NEW.referrer_member_id
          AND o.member_id=NEW.buyer_member_id
          AND v.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
      ))
   )
 THEN RAISE EXCEPTION 'SHARING_SNAPSHOT_SOURCE_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

-- migrate:down
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM commerce_checkout_quote WHERE sharing_source IS NOT NULL)
    OR EXISTS (SELECT 1 FROM sharing_relation_event WHERE source='product_checkout')
    OR EXISTS (SELECT 1 FROM commission_order_snapshot WHERE program='sharing_officer'
      AND sharing_relation_event_id IS NULL AND sharing_v2_intent_id IS NULL)
 THEN RAISE EXCEPTION 'SHARING_PRODUCT_CHECKOUT_ROLLBACK_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_sharing_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.program <> 'sharing_officer' THEN RETURN NEW; END IF;
 IF NEW.referrer_member_id=NEW.buyer_member_id
   OR NOT EXISTS(SELECT 1 FROM sharing_policy p WHERE p.id=NEW.sharing_policy_id
     AND (NEW.sharing_v2_application_version IS NOT NULL OR p.basis_points=NEW.basis_points))
   OR (NEW.sharing_v2_application_version IS NOT NULL AND (
     NEW.basis_points<>3000 OR NEW.source_kind<>'verified_commerce'
     OR sharing_v2_approval_at(NEW.referrer_member_id,NEW.sharing_v2_application_version) IS NULL
   ))
   OR NOT (
    EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.id=NEW.sharing_relation_event_id
      AND e.buyer_id=NEW.buyer_member_id AND e.to_officer_id=NEW.referrer_member_id AND e.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id)
    OR (NEW.source_kind='verified_commerce' AND EXISTS(
      SELECT 1 FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
      WHERE i.id=NEW.sharing_v2_intent_id AND i.state='pending' AND o.state='active'
        AND o.v2_application_version IS NOT DISTINCT FROM NEW.sharing_v2_application_version
        AND i.buyer_id=NEW.buyer_member_id AND i.officer_id=NEW.referrer_member_id AND i.visit_id IS NOT DISTINCT FROM NEW.sharing_visit_id
    ))
   )
 THEN RAISE EXCEPTION 'SHARING_SNAPSHOT_SOURCE_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

ALTER TABLE commission_order_snapshot DROP CONSTRAINT commission_program_shape;
ALTER TABLE commission_order_snapshot ADD CONSTRAINT commission_program_shape CHECK (
  (program='legacy' AND referral_code_id IS NOT NULL AND rate_rule_id IS NOT NULL AND buyer_member_id<>referrer_member_id
    AND sharing_policy_id IS NULL AND sharing_visit_id IS NULL AND sharing_relation_event_id IS NULL
    AND sharing_v2_application_version IS NULL AND sharing_v2_intent_id IS NULL)
  OR (program='sharing_officer' AND referral_code_id IS NULL AND rate_rule_id IS NULL AND sharing_policy_id IS NOT NULL
    AND (num_nonnulls(sharing_relation_event_id,sharing_v2_intent_id)=1))
);
ALTER TABLE sharing_customer_relation DROP CONSTRAINT sharing_customer_relation_source_check;
ALTER TABLE sharing_customer_relation ADD CONSTRAINT sharing_customer_relation_source_check
  CHECK (source IN ('first_touch','last_touch','member_choice'));
DROP FUNCTION sharing_product_checkout_visit(uuid);
DROP FUNCTION sharing_product_customer_available(uuid,uuid);
DROP TRIGGER checkout_sharing_source_immutable ON commerce_checkout_quote;
DROP FUNCTION guard_checkout_sharing_source();
ALTER TABLE commerce_checkout_quote DROP COLUMN sharing_source;
