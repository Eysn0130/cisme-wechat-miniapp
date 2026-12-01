-- migrate:up
-- An operations-confirmed relationship is recorded at the time of correction.
-- The separate order case is visible before finance acts, but cannot accrue,
-- release or settle commission until the independent approval creates a snapshot.
ALTER TABLE sharing_customer_relation DROP CONSTRAINT sharing_customer_relation_source_check;
ALTER TABLE sharing_customer_relation ADD CONSTRAINT sharing_customer_relation_source_check
  CHECK (source IN ('first_touch','last_touch','member_choice','product_checkout','operations_confirmed'));

CREATE TABLE sharing_confirmed_order (
  order_id uuid PRIMARY KEY REFERENCES commerce_order(id),
  relation_event_id uuid NOT NULL REFERENCES sharing_relation_event(id),
  policy_id uuid NOT NULL REFERENCES sharing_policy(id),
  application_version integer,
  basis_points integer NOT NULL CHECK (basis_points BETWEEN 0 AND 10000),
  cash_merchandise_cents bigint NOT NULL CHECK (cash_merchandise_cents>0),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 300),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by uuid REFERENCES member(id),
  approved_at timestamptz,
  CHECK ((approved_at IS NULL)=(approved_by IS NULL))
);

CREATE FUNCTION sharing_confirmed_order_proof(order_key uuid, relation_key uuid)
RETURNS TABLE(buyer_id uuid, officer_id uuid, visit_id uuid, policy_id uuid, application_version integer,
  basis_points integer, cash_merchandise_cents bigint, discount_cents bigint, payment_id uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT o.member_id,e.to_officer_id,v.id,policy.id,application.application_version,
    CASE WHEN application.application_version IS NULL THEN policy.basis_points ELSE 3000 END,
    line.cash,amount.discount_cents,payment.id
  FROM commerce_order o
  JOIN commerce_checkout_quote q ON q.id=o.source_quote_id AND q.member_id=o.member_id
  JOIN sharing_relation_event e ON e.id=relation_key AND e.buyer_id=o.member_id AND e.source='operations_confirmed'
  JOIN sharing_visit v ON v.id=e.visit_id AND v.visitor_id=o.member_id
  JOIN sharing_link l ON l.share_id=v.share_id AND l.officer_id=e.to_officer_id
  JOIN member buyer ON buyer.id=o.member_id AND buyer.status='active'
  JOIN member officer ON officer.id=e.to_officer_id AND officer.status='active'
  JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
  JOIN commerce_verified_payment_amount amount ON amount.payment_inbox_id=payment.id
  JOIN LATERAL (
    SELECT sum(ol.line_total_cents-ol.credit_tender_cents)::bigint AS cash
    FROM commerce_order_line ol WHERE ol.order_id=o.id
    HAVING count(*)=1 AND bool_and(ol.product_id=q.product_id AND (l.product_code='' OR ol.product_code=l.product_code))
  ) line ON true
  JOIN LATERAL (
    SELECT p.* FROM sharing_policy p WHERE p.created_at<=o.created_at ORDER BY p.version DESC LIMIT 1
  ) policy ON policy.enabled
  JOIN LATERAL (
    SELECT h.to_state FROM sharing_officer_event h WHERE h.member_id=e.to_officer_id AND h.occurred_at<=o.created_at
    ORDER BY h.version DESC LIMIT 1
  ) historical_officer ON historical_officer.to_state='active'
  LEFT JOIN LATERAL (
    SELECT a.application_version FROM sharing_v2_application a WHERE a.member_id=e.to_officer_id
      AND a.accepted_at<=o.created_at ORDER BY a.application_version DESC LIMIT 1
  ) application ON true
  WHERE o.id=order_key AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
    AND o.paid_at IS NOT NULL AND q.sharing_source IS NULL AND e.to_officer_id<>o.member_id
    AND e.occurred_at>o.created_at AND v.visited_at<=q.created_at AND v.bound_at<=o.created_at
    AND line.cash=o.subtotal_cents-o.member_discount_cents-o.credit_tender_cents
    AND line.cash+o.shipping_cents=payment.amount_cents AND payment.amount_cents=o.total_cents
    AND line.cash>amount.discount_cents AND (amount.discount_cents=0 OR o.shipping_cents=0)
    AND (policy.attribution_days IS NULL OR v.visited_at>o.created_at-make_interval(days=>policy.attribution_days))
    AND (application.application_version IS NULL OR sharing_v2_approval_at(e.to_officer_id,application.application_version)<=v.visited_at)
    AND NOT EXISTS(SELECT 1 FROM sharing_visit other JOIN sharing_link target USING(share_id)
      WHERE other.visitor_id=o.member_id AND other.bound_at<=o.created_at AND other.visited_at<=o.created_at
        AND target.officer_id NOT IN(o.member_id,e.to_officer_id))
    AND NOT EXISTS(SELECT 1 FROM sharing_relation_event h WHERE h.buyer_id=o.member_id AND h.occurred_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i
      WHERE i.buyer_id=o.member_id AND i.source='member_choice' AND i.created_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation r WHERE r.referred_member_id=o.member_id AND r.confirmed_at<=o.created_at)
    AND NOT EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commission_refund_intent r WHERE r.order_id=o.id)
    AND NOT EXISTS(SELECT 1 FROM commerce_refund_request r WHERE r.order_id=o.id AND r.state IN ('requested','approved'))
    AND NOT EXISTS(SELECT 1 FROM commerce_aftersale_case c WHERE c.order_id=o.id AND c.state NOT IN ('cancelled','rejected'))
    AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=o.id AND w.in_complaint)
    AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation w WHERE w.order_id=o.id)
$$;

CREATE FUNCTION guard_sharing_confirmed_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_IMMUTABLE' USING ERRCODE='55000';
  END IF;
  IF TG_OP='UPDATE' AND (OLD.approved_at IS NOT NULL OR NEW.approved_at IS NULL OR
    (to_jsonb(NEW)-'approved_by'-'approved_at') IS DISTINCT FROM (to_jsonb(OLD)-'approved_by'-'approved_at')) THEN
    RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_IMMUTABLE' USING ERRCODE='55000';
  END IF;
  IF (TG_OP='INSERT' AND NEW.approved_by IS NOT NULL) OR NOT EXISTS(
    SELECT 1 FROM sharing_confirmed_order_proof(NEW.order_id,NEW.relation_event_id) p
    WHERE p.policy_id=NEW.policy_id AND p.application_version IS NOT DISTINCT FROM NEW.application_version
      AND p.basis_points=NEW.basis_points AND p.cash_merchandise_cents=NEW.cash_merchandise_cents
      AND (NEW.approved_by IS NULL OR NEW.approved_by NOT IN(p.buyer_id,p.officer_id))
  ) THEN
    RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_REQUIRES_PROOF' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sharing_confirmed_order_guard BEFORE INSERT OR UPDATE OR DELETE ON sharing_confirmed_order
  FOR EACH ROW EXECUTE FUNCTION guard_sharing_confirmed_order();

CREATE FUNCTION guard_sharing_confirmed_order_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM sharing_confirmed_order c WHERE c.order_id=NEW.order_id AND
    (c.approved_at IS NULL OR
     (NEW.program,NEW.sharing_policy_id,NEW.sharing_relation_event_id,NEW.basis_points,NEW.cash_merchandise_cents,NEW.sharing_v2_application_version)
     IS DISTINCT FROM ('sharing_officer'::text,c.policy_id,c.relation_event_id,c.basis_points,c.cash_merchandise_cents,c.application_version))
  ) THEN RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_REQUIRES_APPROVAL' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sharing_confirmed_order_snapshot_guard BEFORE INSERT ON commission_order_snapshot
  FOR EACH ROW EXECUTE FUNCTION guard_sharing_confirmed_order_snapshot();

-- Restricted to the deployment/maintenance role. This records the actual
-- correction time. It attributes exactly one order and does not impersonate
-- a member, a financial approver, or a historical checkout.
CREATE FUNCTION register_sharing_confirmed_order(order_key uuid, officer_key uuid, confirmation text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
  purchase commerce_order%ROWTYPE;
  prior_officer uuid;
  evidence_visit uuid;
  event_key uuid;
  event_version integer;
  proof record;
  relationship_policy sharing_policy%ROWTYPE;
  owner_application integer;
BEGIN
  SELECT * INTO STRICT purchase FROM commerce_order WHERE id=order_key FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('sharing-relation:'||purchase.member_id,0));
  SELECT e.to_officer_id INTO prior_officer FROM sharing_confirmed_order c
    JOIN sharing_relation_event e ON e.id=c.relation_event_id WHERE c.order_id=order_key;
  IF FOUND THEN
    IF prior_officer=officer_key THEN RETURN false; END IF;
    RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_CONFLICT';
  END IF;
  IF confirmation IS NULL OR char_length(btrim(confirmation)) NOT BETWEEN 2 AND 300
    OR purchase.member_id=officer_key OR
    EXISTS(SELECT 1 FROM sharing_customer_relation r WHERE r.buyer_id=purchase.member_id)
    OR EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=purchase.member_id)
    OR EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.buyer_id=purchase.member_id AND i.source='member_choice' AND i.state='pending')
    OR EXISTS(SELECT 1 FROM commercial_referral_relation r WHERE r.referred_member_id=purchase.member_id)
  THEN RAISE EXCEPTION 'SHARING_CONFIRMED_RELATION_CONFLICT'; END IF;

  -- The normal relation guard has one row per buyer. Also reject a new loop,
  -- including one involving the officer's own current referrer.
  IF EXISTS(
    WITH RECURSIVE chain(member_id) AS (
      SELECT officer_key
      UNION
      SELECT r.officer_id FROM chain c JOIN sharing_customer_relation r ON r.buyer_id=c.member_id
      WHERE r.removed_at IS NULL AND r.effective_at<=clock_timestamp() AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
    ) SELECT 1 FROM chain WHERE member_id=purchase.member_id
  ) THEN RAISE EXCEPTION 'SHARING_CONFIRMED_RELATION_CYCLE'; END IF;
  SELECT o.v2_application_version INTO STRICT owner_application FROM sharing_officer o JOIN member m ON m.id=o.member_id
    WHERE o.member_id=officer_key AND o.state='active' AND m.status='active' FOR SHARE OF o,m;
  IF owner_application IS NOT NULL AND sharing_v2_approval_at(officer_key,owner_application) IS NULL
  THEN RAISE EXCEPTION 'SHARING_CONFIRMED_OFFICER_INELIGIBLE'; END IF;
  PERFORM 1 FROM member m WHERE m.id=purchase.member_id AND m.status='active'
    AND m.registration_completed_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SHARING_CONFIRMED_BUYER_INELIGIBLE'; END IF;
  SELECT * INTO STRICT relationship_policy FROM sharing_policy ORDER BY version DESC LIMIT 1;
  IF NOT relationship_policy.enabled THEN RAISE EXCEPTION 'SHARING_CONFIRMED_POLICY_DISABLED'; END IF;
  SELECT v.id INTO STRICT evidence_visit FROM sharing_visit v JOIN sharing_link l USING(share_id)
    JOIN commerce_checkout_quote q ON q.id=purchase.source_quote_id
    JOIN catalog_product p ON p.id=q.product_id
    WHERE l.officer_id=officer_key AND v.visitor_id=purchase.member_id AND v.visited_at<=q.created_at
      AND v.bound_at<=purchase.created_at AND (l.product_code='' OR l.product_code=p.code)
    ORDER BY v.visited_at,v.id LIMIT 1;
  SELECT COALESCE(max(version),0)+1 INTO event_version FROM sharing_relation_event WHERE buyer_id=purchase.member_id;
  INSERT INTO sharing_relation_event(buyer_id,version,to_officer_id,visit_id,source)
    VALUES(purchase.member_id,event_version,officer_key,evidence_visit,'operations_confirmed') RETURNING id INTO event_key;
  SELECT * INTO STRICT proof FROM sharing_confirmed_order_proof(order_key,event_key);

  INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version)
    VALUES(purchase.member_id,officer_key,evidence_visit,'operations_confirmed',clock_timestamp(),
      CASE WHEN owner_application IS NULL THEN clock_timestamp()+make_interval(days=>relationship_policy.attribution_days) END,
      relationship_policy.id,event_version);
  INSERT INTO sharing_confirmed_order(order_id,relation_event_id,policy_id,application_version,basis_points,cash_merchandise_cents,reason)
    VALUES(order_key,event_key,proof.policy_id,proof.application_version,proof.basis_points,proof.cash_merchandise_cents,btrim(confirmation));
  INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
    VALUES('ops:sharing-confirmed-order','sharing.order_attribution.registered','commerce_order',order_key,
      'OPERATIONS_CONFIRMED_RELATION',jsonb_build_object('relationEventId',event_key,'reason',btrim(confirmation)),
      'sharing-confirmed-order:'||order_key);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION register_sharing_confirmed_order(uuid,uuid,text) FROM PUBLIC;

-- migrate:down
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM sharing_confirmed_order)
    OR EXISTS(SELECT 1 FROM sharing_customer_relation WHERE source='operations_confirmed')
  THEN RAISE EXCEPTION 'SHARING_CONFIRMED_ORDER_ROLLBACK_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;
DROP FUNCTION register_sharing_confirmed_order(uuid,uuid,text);
DROP TRIGGER sharing_confirmed_order_snapshot_guard ON commission_order_snapshot;
DROP FUNCTION guard_sharing_confirmed_order_snapshot();
DROP TABLE sharing_confirmed_order;
DROP FUNCTION guard_sharing_confirmed_order();
DROP FUNCTION sharing_confirmed_order_proof(uuid,uuid);
ALTER TABLE sharing_customer_relation DROP CONSTRAINT sharing_customer_relation_source_check;
ALTER TABLE sharing_customer_relation ADD CONSTRAINT sharing_customer_relation_source_check
  CHECK (source IN ('first_touch','last_touch','member_choice','product_checkout'));
