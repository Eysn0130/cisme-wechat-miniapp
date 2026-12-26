-- Load in a dedicated operations connection, after the effective-owner release.
-- The approved input set stays outside source control. Call once per exact
-- order inside a single SERIALIZABLE transaction. Never expose this as an RPC.
CREATE OR REPLACE FUNCTION pg_temp.reassign_sharing_order(
 order_key uuid, buyer uuid, original uuid, recipient uuid, expected_event uuid,
 expected_intent uuid, accrual uuid, amount bigint, approval text
) RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
 previous sharing_customer_relation%ROWTYPE;
 selected sharing_v2_referral_intent%ROWTYPE;
 decision sharing_relation_event%ROWTYPE;
 prior sharing_order_reassignment%ROWTYPE;
 application integer;
 policy uuid;
BEGIN
 IF current_setting('transaction_isolation')<>'serializable' OR
    num_nulls(order_key,buyer,original,recipient,expected_event,accrual,amount,approval)>0
    OR amount<=0 OR original=recipient OR buyer IN (original,recipient)
 THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_INPUT_REQUIRED'; END IF;

 PERFORM pg_advisory_xact_lock(hashtextextended('sharing-finance',0));
 PERFORM pg_advisory_xact_lock(hashtextextended('sharing-relation:'||buyer,0));
 PERFORM id FROM commerce_order WHERE id=order_key AND member_id=buyer FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_ORDER_CHANGED'; END IF;
 SELECT * INTO prior FROM sharing_order_reassignment WHERE order_id=order_key;
 IF FOUND THEN
   IF prior.approval_ref=approval AND prior.accrual_id=accrual AND EXISTS(
      SELECT 1 FROM sharing_relation_event e JOIN commission_ledger_entry a ON a.id=accrual
       JOIN sharing_relation_event old ON old.id=expected_event AND old.buyer_id=e.buyer_id AND old.version=e.version-1
       WHERE e.id=prior.relation_event_id AND e.from_officer_id=original AND e.to_officer_id=recipient
        AND a.amount_cents=amount AND e.buyer_id=buyer)
   THEN RETURN false; END IF;
   RAISE EXCEPTION 'SHARING_REASSIGNMENT_ALREADY_RECORDED';
 END IF;

 -- Only the first correction may use this maintenance path. Later transfers
 -- must follow the effective owner and the current net ledger.
 IF EXISTS(SELECT 1 FROM sharing_order_transfer WHERE order_id=order_key)
 THEN RAISE EXCEPTION 'SHARING_ORDER_ALREADY_TRANSFERRED'; END IF;

 SELECT s.sharing_policy_id INTO STRICT policy FROM commission_order_snapshot s
  JOIN commission_ledger_entry l ON l.order_id=s.order_id AND l.id=accrual AND l.kind='accrual'
  WHERE s.order_id=order_key AND s.buyer_member_id=buyer AND s.referrer_member_id=original
    AND l.referrer_member_id=original AND l.amount_cents=amount;
 SELECT * INTO STRICT previous FROM sharing_customer_relation WHERE buyer_id=buyer
  AND officer_id=original AND removed_at IS NULL AND effective_at<=statement_timestamp()
  AND (expires_at IS NULL OR expires_at>statement_timestamp()) FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.id=expected_event AND e.buyer_id=buyer
   AND e.to_officer_id=original AND e.version=previous.version AND e.source=previous.source
   AND e.visit_id IS NOT DISTINCT FROM previous.visit_id)
   OR EXISTS(SELECT 1 FROM sharing_relation_event WHERE buyer_id=buyer AND version>previous.version)
   OR EXISTS(SELECT 1 FROM commercial_referral_relation WHERE referred_member_id=buyer)
 THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_RELATION_CHANGED'; END IF;
 SELECT * INTO selected FROM sharing_v2_referral_intent WHERE buyer_id=buyer AND state='pending' FOR UPDATE;
 IF selected.id IS DISTINCT FROM expected_intent
    OR (selected.id IS NOT NULL AND (selected.source<>'member_choice' OR selected.officer_id<>recipient))
 THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_CHOICE_CHANGED'; END IF;
 SELECT v2_application_version INTO STRICT application FROM sharing_officer
  WHERE member_id=recipient AND state='active' AND v2_application_version IS NOT NULL FOR SHARE;
 IF EXISTS(WITH RECURSIVE chain(id) AS (
    SELECT recipient UNION SELECT r.officer_id FROM chain c JOIN sharing_customer_relation r ON r.buyer_id=c.id
     WHERE r.removed_at IS NULL AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
   ) SELECT 1 FROM chain WHERE id=buyer)
 THEN RAISE EXCEPTION 'SHARING_REASSIGNMENT_CYCLE'; END IF;

 -- Do not backdate the decision, copy another officer's visit, promote an
 -- unreleased protection or rewrite either officer's own customer relationship.
 INSERT INTO sharing_relation_event(buyer_id,version,from_officer_id,to_officer_id,source)
 VALUES(buyer,previous.version+1,original,recipient,'operations_confirmed') RETURNING * INTO decision;
 UPDATE sharing_customer_relation SET officer_id=recipient,source=decision.source,visit_id=NULL,
  effective_at=decision.occurred_at,expires_at=NULL,version=decision.version,policy_id=policy,
  control_version=control_version+1 WHERE buyer_id=buyer;
 IF selected.id IS NOT NULL THEN
  UPDATE sharing_v2_referral_intent SET state='bound' WHERE id=selected.id;
 END IF;
 INSERT INTO sharing_order_reassignment(order_id,accrual_id,relation_event_id,application_version,approval_ref)
 VALUES(order_key,accrual,decision.id,application,approval);
 INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
 VALUES('ops:sharing-direct-correction','sharing.order_attribution.reassigned','commerce_order',order_key,
  'OWNER_CONFIRMED_DIRECT_REFERRAL',
  jsonb_build_object('officerId',original,'relationEventId',expected_event,'controlVersion',previous.control_version,
    'policyId',previous.policy_id,'effectiveAt',previous.effective_at,'expiresAt',previous.expires_at,
    'paidProtection',previous.paid_protection,'pendingIntentId',selected.id),
  jsonb_build_object('officerId',recipient,'relationEventId',decision.id,'accrualId',accrual,
    'amountCents',amount,'applicationVersion',application,'approvalRef',approval,'dbOperator',session_user),
  approval||':'||order_key);
 RETURN true;
END $$;
