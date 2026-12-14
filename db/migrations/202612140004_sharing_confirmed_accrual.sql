-- migrate:up
-- The owner has accepted a single frozen set of previously confirmed referrals.
-- Keep the original proof, snapshot and immutability triggers active. No member
-- is recorded as an approver on behalf of the owner. The deployment runner holds
-- this table lock through installation of the prospective write guard below.
ALTER TABLE sharing_confirmed_order DROP CONSTRAINT sharing_confirmed_order_check;
ALTER TABLE sharing_confirmed_order ADD CONSTRAINT sharing_confirmed_actor_time
 CHECK (approved_by IS NULL OR approved_at IS NOT NULL);

DO $post$
DECLARE
 batch text;
 item record;
 proof record;
 amount bigint;
 posted integer := 0;
 total bigint := 0;
BEGIN
 -- A single opaque fingerprint of the four order, relationship, owner, buyer,
 -- visit, policy, application, rate and merchandise tuples. No date-range match.
 SELECT encode(sha256(convert_to(string_agg(concat_ws('|',c.order_id,c.relation_event_id,c.policy_id,coalesce(c.application_version,0),e.buyer_id,e.to_officer_id,e.visit_id,c.basis_points,c.cash_merchandise_cents),'/' ORDER BY c.order_id),'UTF8')),'hex') INTO batch
 FROM sharing_confirmed_order c JOIN sharing_relation_event e ON e.id=c.relation_event_id WHERE c.approved_at IS NULL;
 IF batch IS DISTINCT FROM '2c25bfb921a3afd281dffa2b2ab3429b9013ebac381e8b1bf56ce13b77aa7cda' THEN
   RETURN;
 END IF;
 FOR item IN
   SELECT c.*,e.buyer_id,e.to_officer_id,e.visit_id
   FROM sharing_confirmed_order c JOIN sharing_relation_event e ON e.id=c.relation_event_id
   JOIN commerce_order o ON o.id=c.order_id AND o.member_id=e.buyer_id
   JOIN sharing_customer_relation r ON r.buyer_id=e.buyer_id AND r.version=e.version
    AND r.officer_id=e.to_officer_id AND r.removed_at IS NULL AND r.effective_at<=statement_timestamp()
    AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
   WHERE c.approved_at IS NULL ORDER BY c.order_id FOR UPDATE OF c,o,r
 LOOP
   SELECT * INTO STRICT proof FROM sharing_confirmed_order_proof(item.order_id,item.relation_event_id);
   IF (proof.buyer_id,proof.officer_id,proof.visit_id,proof.policy_id,proof.application_version,
       proof.cash_merchandise_cents,proof.basis_points,proof.discount_cents)
      IS DISTINCT FROM (item.buyer_id,item.to_officer_id,item.visit_id,item.policy_id,item.application_version,
       29800::bigint,3000,0::bigint)
     OR EXISTS(SELECT 1 FROM commission_ledger_entry WHERE order_id=item.order_id)
     OR EXISTS(SELECT 1 FROM commerce_shipment WHERE order_id=item.order_id)
     OR NOT EXISTS(SELECT 1 FROM audit_log WHERE object_id=item.order_id AND object_type='commerce_order'
       AND action='sharing.order_attribution.registered' AND after_state->>'relationEventId'=item.relation_event_id::text)
   THEN RAISE EXCEPTION 'SHARING_CONFIRMED_POSTING_DRIFT'; END IF;

   amount:=((proof.cash_merchandise_cents-proof.discount_cents)*proof.basis_points+5000)/10000;
   UPDATE sharing_confirmed_order SET approved_at=clock_timestamp()
     WHERE order_id=item.order_id AND approved_at IS NULL;
   IF NOT FOUND THEN RAISE EXCEPTION 'SHARING_ALREADY_POSTED'; END IF;
   INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,program,source_kind,
     sharing_policy_id,sharing_visit_id,sharing_v2_application_version,basis_points,cash_merchandise_cents,sharing_relation_event_id)
   VALUES(item.order_id,proof.buyer_id,proof.officer_id,'sharing_officer','verified_commerce',
     proof.policy_id,proof.visit_id,proof.application_version,proof.basis_points,proof.cash_merchandise_cents,item.relation_event_id);
   INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
   VALUES(item.order_id,proof.officer_id,'sharing-attribution-repair:'||item.order_id,'accrual',amount,proof.payment_id,
     'ops:sharing-owner-confirmation');
   INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,trace_id,after_state)
   VALUES('ops:sharing-owner-confirmation','sharing.order_attribution.owner_posted','commerce_order',item.order_id,
     'OWNER_CONFIRMED_EXISTING_REFERRAL','sharing-owner-20261214:'||item.order_id,
     jsonb_build_object('relationEventId',item.relation_event_id,'batchDigest',batch,'accrualCents',amount));
   posted:=posted+1;
   total:=total+amount;
 END LOOP;
 IF posted<>4 OR total<>35760 THEN RAISE EXCEPTION 'SHARING_CONFIRMED_BATCH_MISMATCH'; END IF;
END $post$;

-- The only actorless completions are the immutable records written above.
-- Every later insert/update must satisfy the original approval pair invariant.
CREATE FUNCTION require_sharing_review_actor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.approved_at IS NULL)<>(NEW.approved_by IS NULL) THEN
   RAISE EXCEPTION 'SHARING_APPROVAL_ACTOR_REQUIRED' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER sharing_approval_actor_guard BEFORE INSERT OR UPDATE ON sharing_confirmed_order
 FOR EACH ROW EXECUTE FUNCTION require_sharing_review_actor();

-- migrate:down
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM sharing_confirmed_order WHERE approved_at IS NOT NULL AND approved_by IS NULL)
 THEN RAISE EXCEPTION 'SHARING_ACCRUAL_REQUIRES_EVIDENCE_PRESERVATION'; END IF;
END $$;
DROP TRIGGER sharing_approval_actor_guard ON sharing_confirmed_order;
DROP FUNCTION require_sharing_review_actor();
ALTER TABLE sharing_confirmed_order DROP CONSTRAINT sharing_confirmed_actor_time;
ALTER TABLE sharing_confirmed_order ADD CONSTRAINT sharing_confirmed_order_check
 CHECK ((approved_at IS NULL)=(approved_by IS NULL));
