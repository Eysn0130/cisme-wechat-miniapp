BEGIN;
-- Existing quotes, orders and grants retain the original immutable rules.
ALTER TABLE member_points_policy DROP CONSTRAINT member_points_approval_source_check,
 DROP CONSTRAINT member_points_approval_check,
 ADD CONSTRAINT member_points_approval_source_check CHECK(approval_source IN
 ('management_review','owner_instruction_20261110','owner_instruction_20261117','owner_instruction_20261204')),
 ADD CONSTRAINT member_points_approval_check CHECK((state='draft' AND approved_by IS NULL AND approved_at IS NULL AND created_by IS NOT NULL) OR
 (state<>'draft' AND approved_at IS NOT NULL AND length(btrim(approval_evidence))>=8 AND
 (approval_source='management_review' AND approved_by IS NOT NULL AND approved_by<>created_by OR
  approval_source<>'management_review' AND created_by IS NULL AND approved_by IS NULL)));

DO $$ DECLARE at timestamptz:=clock_timestamp(); old member_points_policy%ROWTYPE;
BEGIN
 SELECT * INTO STRICT old FROM member_points_policy WHERE state='active' FOR UPDATE;
 IF old.version<>'club-owner-20261117-v2' OR old.starts_at>=at OR old.ends_at IS NOT NULL OR old.monthly_budget IS NOT NULL THEN
  RAISE EXCEPTION 'REFERRAL_POINTS_POLICY_REQUIRES_REVIEW';
 END IF;
 UPDATE member_points_policy SET state='retired',retired_at=at WHERE version=old.version;
 INSERT INTO member_points_policy(version,rules,state,starts_at,approved_at,approval_source,approval_evidence)
 VALUES('club-owner-20261204-referral',old.rules || '{"inviteFriend":300,"inviteSponsor":200}'::jsonb,'active',at,at,
 'owner_instruction_20261204','2026-12-04 项目所有者确认采纳推荐下单积分核查方案。受邀新客户首购300分，推荐人200分，原有订单及积分按原快照处理。');
END $$;

CREATE TABLE member_points_first_purchase (
 member_id uuid PRIMARY KEY REFERENCES member(id), order_id uuid NOT NULL UNIQUE REFERENCES commerce_order(id),
 policy_version text NOT NULL REFERENCES member_points_policy(version), referrer_member_id uuid REFERENCES member(id),
 CHECK(referrer_member_id IS DISTINCT FROM member_id)
);
CREATE TRIGGER first_purchase_immutable BEFORE UPDATE OR DELETE ON member_points_first_purchase
 FOR EACH ROW EXECUTE FUNCTION commercial_evidence_immutable();
-- The ledger includes reversed grants. Conflicting historical firsts fail the unique key
-- and require review, rather than silently reassigning an existing member's assets.
INSERT INTO member_points_first_purchase(member_id,order_id,policy_version,referrer_member_id)
 SELECT o.member_id,o.id,o.points_policy_version,
  (array_agg(DISTINCT g.member_id) FILTER (WHERE g.component='invite_sponsor'))[1]
 FROM points_grant g JOIN commerce_order o ON o.id::text=g.source_id
 WHERE g.source_type='order' AND g.component IN ('first_order','invite_friend','invite_sponsor')
 GROUP BY o.id;

CREATE FUNCTION eligible_points_share(buyer uuid, ordered_at timestamptz, days integer)
RETURNS TABLE(sharer uuid,visit uuid) LANGUAGE sql STABLE AS $$
 SELECT l.member_id,v.id FROM share_visit v JOIN share_link l ON l.id=v.share_link_id
 JOIN member m ON m.id=l.member_id AND m.status='active'
 WHERE v.visitor_member_id=buyer AND l.member_id<>buyer AND l.state<>'revoked'
 AND v.first_seen_at BETWEEN ordered_at-days*interval '1 day' AND ordered_at
 ORDER BY min(v.first_seen_at) OVER(PARTITION BY COALESCE(v.capture_stream,v.id::text)),
 COALESCE(v.capture_stream,v.id::text),v.capture_order,v.id LIMIT 1
$$;

CREATE OR REPLACE FUNCTION snapshot_order_points_share() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rule jsonb;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF (NEW.points_share_referrer,NEW.points_share_visit_id) IS DISTINCT FROM (OLD.points_share_referrer,OLD.points_share_visit_id) THEN RAISE EXCEPTION 'ORDER_POINTS_SHARE_IMMUTABLE';END IF;
  RETURN NEW;
 END IF;
 SELECT rules INTO rule FROM member_points_policy WHERE version=NEW.points_policy_version AND approved_at IS NOT NULL;
 NEW.points_share_referrer:=NULL;NEW.points_share_visit_id:=NULL;
 IF rule->>'taskVersion'='2' AND (rule->>'shareOrder')::integer>0 THEN
  SELECT sharer,visit INTO NEW.points_share_referrer,NEW.points_share_visit_id
  FROM eligible_points_share(NEW.member_id,NEW.created_at,(rule->>'shareOrderWindowDays')::integer);
 END IF;
 RETURN NEW;
END $$;

-- Only pre-order server observations can recover a genuinely missing ordinary share.
-- Never replace an existing snapshot. One event per evidence/order pair allows safe retries.
CREATE FUNCTION queue_late_points_share() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO member_points_source_event(kind,source_id,member_id,occurred_at,payload)
 SELECT 'order_share_recovery',o.id::text||':'||NEW.id::text,o.member_id,clock_timestamp(),jsonb_build_object('orderId',o.id)
 FROM commerce_order o JOIN member_points_policy p ON p.version=o.points_policy_version
 WHERE o.member_id=NEW.visitor_member_id AND o.transaction_source_kind='verified_commerce'
 AND o.status IN ('paid','pending_payment') AND o.points_share_referrer IS NULL
 AND p.starts_at >= (SELECT starts_at FROM member_points_policy WHERE version='club-owner-20261204-referral')
 AND (p.rules->>'shareOrder')::integer>0 AND NEW.first_seen_at BETWEEN
 o.created_at-(p.rules->>'shareOrderWindowDays')::integer*interval '1 day' AND o.created_at
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER recover_points_share AFTER UPDATE OF visitor_member_id ON share_visit FOR EACH ROW
 WHEN (OLD.visitor_member_id IS NULL AND NEW.visitor_member_id IS NOT NULL) EXECUTE FUNCTION queue_late_points_share();

-- Read-only reconciliation: an earlier provider fact received after an award is visible
-- to operators without granting a second first purchase or changing historical ledgers.
CREATE VIEW member_points_first_purchase_discrepancy AS
 SELECT c.member_id,c.order_id AS awarded_order_id,o.id AS earlier_order_id,
  'earlier_payment'::text AS reason FROM member_points_first_purchase c
 JOIN commission_payment_inbox chosen ON chosen.order_id=c.order_id AND chosen.state='applied'
 JOIN commerce_order o ON o.member_id=c.member_id AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
 JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
 JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=p.id
 WHERE a.payer_total_cents>o.shipping_cents AND (p.verified_paid_at,o.id)<(chosen.verified_paid_at,c.order_id)
 UNION ALL
 SELECT c.member_id,c.order_id,NULL::uuid,'late_invitation' FROM member_points_first_purchase c
 JOIN commission_payment_inbox p ON p.order_id=c.order_id AND p.state='applied'
 JOIN member_points_referral r ON r.member_id=c.member_id
 JOIN share_attribution sa ON sa.id=r.share_attribution_id
 JOIN share_visit sv ON sv.id=sa.share_visit_id
 JOIN member m ON m.id=c.member_id
 JOIN member sponsor ON sponsor.id=r.referrer_member_id AND sponsor.status='active'
 WHERE c.referrer_member_id IS NULL AND sv.first_seen_at<=m.registration_completed_at AND m.registration_completed_at<=p.verified_paid_at
 AND r.created_at>p.verified_paid_at;
COMMIT;
-- migrate:down
DO $$ BEGIN RAISE EXCEPTION 'REFERRAL_POINTS_ROLLBACK_REQUIRES_ASSET_PRESERVATION'; END $$;
