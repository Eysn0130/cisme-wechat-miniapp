-- Run in the target database after migration. Never print OpenIDs, bank
-- details, request bodies or customer identifiers. Amounts are in CNY cents.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='15s';
-- This one-shot report expands several eligibility views. Avoid compiling
-- their expressions on every snapshot. Keep the setting local to the audit.
SET LOCAL jit = off;

SELECT version,enabled,basis_points,release_days FROM sharing_policy ORDER BY version DESC LIMIT 1;

-- Resolve existing reservations first. A bank profile does not settle
-- any unreserved historical balance (member legacyUnpaidGrossCents).
WITH legacy AS (
 SELECT s.order_id,o.order_number,COALESCE(sum(CASE WHEN e.kind='settlement' THEN -e.amount_cents
    WHEN e.kind IN ('accrual','refund_reversal') THEN e.amount_cents ELSE 0 END),0) AS owed
 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 JOIN commission_ledger_entry e ON e.order_id=s.order_id
 WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce' AND o.status='paid'
  AND NOT EXISTS(SELECT 1 FROM sharing_profit_order w WHERE w.order_id=s.order_id)
 GROUP BY s.order_id,o.order_number
)
SELECT right(l.order_number,8) AS order_suffix,owed AS historical_unpaid_gross_cents,
 owed>(SELECT COALESCE(sum(a.amount_cents),0) FROM sharing_settlement_allocation a
  JOIN sharing_settlement_line line ON line.id=a.line_id
  WHERE a.order_id=l.order_id AND line.state IN ('prepared','reviewed')) AS needs_separate_resolution
 FROM legacy l WHERE owed>0 ORDER BY 1;

-- Separate merchant transfers from original profit-sharing orders: only
-- the latter have a freeze window. Transfers use the provider confirmation
-- deadline. Unpaid transfers remain in all_historical below as well.
SELECT w.channel,w.state,w.issue,w.query_only,w.transfer_state,count(*) AS orders,
 count(*) FILTER(WHERE w.channel='profit_sharing' AND w.state='waiting'
  AND p.verified_paid_at+make_interval(days=>w.freeze_days)<=now()+interval '3 days') AS due_soon,
 count(*) FILTER(WHERE w.channel='profit_sharing' AND w.state IN ('waiting','processing','review')
  AND p.verified_paid_at+make_interval(days=>w.freeze_days)<=now()) AS window_elapsed,
 count(*) FILTER(WHERE w.channel='merchant_transfer' AND w.state='processing' AND w.transfer_state='WAIT_USER_CONFIRM'
  AND w.transfer_deadline>now() AND w.transfer_deadline<=now()+interval '6 hours') AS confirmation_due_soon,
 count(*) FILTER(WHERE w.channel='merchant_transfer' AND w.state='processing'
  AND w.transfer_deadline<=now()) AS confirmation_window_elapsed,
 sum(w.gross_cents) AS locked_gross,sum(w.tax_cents) AS locked_tax,sum(w.offset_cents) AS locked_offset,
 sum(w.net_cents) FILTER(WHERE w.state='paid') AS verified_wallet_cents
 FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
 GROUP BY w.channel,w.state,w.issue,w.query_only,w.transfer_state ORDER BY 1,2,3,4,5;

SELECT count(*) AS discrepancies FROM sharing_profit_order w
 JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
 WHERE s.program<>'sharing_officer' OR s.basis_points<>3000 OR (w.member_id IS NOT NULL AND s.referrer_member_id<>w.member_id)
 OR EXISTS(SELECT 1 FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id
    WHERE a.order_id=w.order_id AND l.state<>'voided')
 OR (w.channel='merchant_transfer' AND (w.agreement_version IS DISTINCT FROM 'V2.0.5'
    OR (w.state='paid' AND w.transfer_state IS DISTINCT FROM 'SUCCESS')
    OR (w.state IN ('paid','review') AND EXISTS(
      SELECT 1 FROM sharing_officer_transfer_notice n WHERE n.order_id=w.order_id
       AND n.state IS DISTINCT FROM w.transfer_state))
    OR (w.started_at IS NOT NULL AND w.gross_cents>0 AND NOT EXISTS(
      SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=w.member_id
       AND c.agreement_version=w.agreement_version AND c.effective_on=w.effective_on))))
 OR (w.state IN ('paid','closed') AND w.gross_cents>0) IS DISTINCT FROM
    EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.kind='settlement' AND e.order_id=w.order_id
      AND e.referrer_member_id=w.member_id AND e.source_fact_id=w.id AND e.amount_cents=w.gross_cents)
 OR COALESCE((SELECT sum(offset_cents) FROM sharing_recovery r WHERE r.offset_profit_id=w.id),0)
    <>CASE WHEN w.state IN ('paid','closed') THEN w.offset_cents ELSE 0 END;

-- Keep a conflicting signed notice visible even if a later query agrees
-- with the local ledger. Neither the notice nor this report settles a bill.
WITH conflicts AS (
 SELECT w.order_id,w.transfer_state,w.started_at,
   string_agg(DISTINCT n.state,',' ORDER BY n.state) AS conflicting_notices,
   min(n.received_at) AS first_conflict_at
 FROM sharing_profit_order w JOIN sharing_officer_transfer_notice n ON n.order_id=w.order_id
 WHERE w.channel='merchant_transfer' AND w.state IN ('paid','review') AND n.state IS DISTINCT FROM w.transfer_state
 GROUP BY w.order_id
)
SELECT right(o.order_number,8) AS order_suffix,c.transfer_state,c.conflicting_notices,c.first_conflict_at,
 last_check.event AS conflict_check,last_check.occurred_at AS conflict_checked_at,
 c.started_at+interval '30 days'<=now() AS query_window_elapsed
 FROM conflicts c JOIN commerce_order o ON o.id=c.order_id
 LEFT JOIN LATERAL (
   SELECT e.event,e.occurred_at FROM sharing_profit_event e WHERE e.order_id=c.order_id
     AND starts_with(e.event,'TRANSFER_CONFLICT_') ORDER BY e.id DESC LIMIT 1
 ) last_check ON true ORDER BY c.first_conflict_at;

-- Distinguish preflight rechecks, uncertain original requests and final
-- failures. Only the finance app can requeue a never-dispatched preflight.
SELECT right(o.order_number,8) AS order_suffix,w.channel,w.state,w.issue,w.submissions,w.query_only,
 w.started_at,w.next_at,right(w.out_order_no,8) AS out_order_no,
 CASE WHEN w.channel='merchant_transfer' THEN w.transfer_deadline
  ELSE p.verified_paid_at+make_interval(days=>w.freeze_days) END AS deadline
 FROM sharing_profit_order w JOIN commerce_order o ON o.id=w.order_id
 JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
 WHERE w.state IN ('review','expired') OR (w.state='processing' AND w.query_only) OR
  (w.channel='profit_sharing' AND w.state IN ('waiting','processing')
   AND p.verified_paid_at+make_interval(days=>w.freeze_days)<=now()+interval '3 days') OR
  (w.channel='merchant_transfer' AND w.state='processing' AND w.transfer_deadline<=now()+interval '6 hours')
 ORDER BY deadline;
SELECT channel,bill_date,state,local_count,provider_count,mismatches,attempts,checked_at
 FROM sharing_profit_bill WHERE state<>'matched' ORDER BY bill_date;

-- These cases lack approved order attribution. Report their count separately
-- from confirmed obligations and investigate with the attribution audit.
SELECT count(*) AS pending_attribution_orders FROM sharing_confirmed_order c
 WHERE c.approved_at IS NULL AND NOT EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=c.order_id);

-- Historical cutover: one row per original order before any summation. The
-- existing suffix list is a locator only. Neither the transferability view
-- (which also includes unreleased accruals) nor the estimate authorizes pay.
WITH facts AS (
 SELECT s.order_id,s.referrer_member_id AS beneficiary,s.basis_points,o.status,o.total_cents-o.credit_tender_cents AS checkout,
  ship.shipped_at,ship.receipt_confirmed_at,policy.release_days,
  t.state AS source_state,
  CASE WHEN COALESCE((SELECT observed.flag FROM (
     SELECT r.in_complaint AS flag,r.observed_at AS at FROM commerce_wechat_receipt_observation r
       WHERE r.order_id=s.order_id AND r.observed_at IS NOT NULL AND r.in_complaint IS NOT NULL
     UNION ALL
     SELECT n.observation->>'inComplaint'='true',n.processed_at FROM wechat_trade_notice n
       WHERE n.order_id=s.order_id AND n.state='observed' AND n.processed_at IS NOT NULL
        AND n.observation->>'inComplaint' IN ('true','false')
   ) observed ORDER BY observed.at DESC,observed.flag DESC LIMIT 1),false)
    OR ((EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=s.order_id AND w.platform_order_state=5)
     OR s.order_id IN (SELECT n.order_id FROM wechat_trade_notice n WHERE n.state='observed'
       AND n.order_id IS NOT NULL AND n.observation->>'platformOrderState'='5'))
   AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox paid WHERE paid.order_id=s.order_id
     AND paid.state='applied' AND paid.amount_cents=(
       SELECT sum(r.refund_cents) FROM commission_refund_intent r
       WHERE r.order_id=paid.order_id AND r.payment_inbox_id=paid.id AND r.state='succeeded'))) THEN 'dispute' ELSE t.blocked_reason END AS blocked_reason,ledger.*,reservation.*,
  w.state AS merchant_state,w.transfer_state,w.query_only,
  reservation.monthly_held+CASE WHEN w.state='processing' THEN w.gross_cents ELSE 0 END AS held,
  s.cash_merchandise_cents-v.discount_cents-COALESCE(refund.cash,0) AS retained,
  p.id IS NOT NULL AS payment_seen,
  (p.receipts=1 AND p.state='applied' AND o.status='paid' AND o.paid_at IS NOT NULL
   AND o.member_id=s.buyer_member_id AND o.transaction_source_kind='verified_commerce'
   AND p.amount_cents=o.total_cents-o.credit_tender_cents AND s.cash_merchandise_cents=p.amount_cents-o.shipping_cents
   AND v.payer_total_cents+v.discount_cents=p.amount_cents AND a.state='paid' AND a.member_id=o.member_id
   AND a.app_id=p.app_id AND a.merchant_id=p.merchant_id AND a.amount_cents=p.amount_cents
   AND a.out_trade_no=o.order_number) IS TRUE AS payment_ok,
  EXISTS(SELECT 1 FROM sharing_payee b WHERE b.member_id=s.referrer_member_id) AS has_payee,
  EXISTS(SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=s.referrer_member_id
   AND c.agreement_version='V2.0.4' AND c.effective_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date) AS has_v204,
  EXISTS(SELECT 1 FROM sharing_profit_consent c WHERE c.member_id=s.referrer_member_id
   AND c.agreement_version='V2.0.5' AND c.effective_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date
   AND (w.order_id IS NULL OR c.effective_on=w.effective_on)) AS has_v205,
  (SELECT count(*)=1 AND bool_and(i.openid<>a.payer_openid)
   FROM wechat_identity i JOIN member m ON m.id=i.member_id
   WHERE i.member_id=s.referrer_member_id AND m.status='active' AND m.registration_completed_at IS NOT NULL
    AND i.provider='wechat_miniprogram' AND i.adapter='wechat' AND i.app_id=a.app_id) IS TRUE AS identity_ok
 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 JOIN sharing_policy policy ON policy.id=s.sharing_policy_id
 LEFT JOIN sharing_profit_order w ON w.order_id=s.order_id
 LEFT JOIN commerce_shipment ship ON ship.order_id=s.order_id
 LEFT JOIN commerce_payment_attempt a ON a.order_id=s.order_id
 LEFT JOIN LATERAL (SELECT i.id,i.app_id,i.merchant_id,i.amount_cents,i.state,count(*) OVER() AS receipts FROM commission_payment_inbox i
   WHERE i.order_id=s.order_id ORDER BY (i.state='applied') DESC,i.id LIMIT 1) p ON true
 LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
 LEFT JOIN sharing_transfer_order_status t ON t.order_id=s.order_id
 CROSS JOIN LATERAL (
  SELECT sum(CASE WHEN v.discount_cents>0 THEN cash.payer_refund_cents ELSE i.eligible_merchandise_refund_cents END) AS cash
  FROM commission_refund_intent i JOIN commerce_refund_amount cash ON cash.refund_intent_id=i.id
  WHERE i.order_id=s.order_id AND i.state='succeeded'
 ) refund
 CROSS JOIN LATERAL (
  SELECT count(*) FILTER(WHERE kind='accrual') AS accruals,
   COALESCE(sum(amount_cents) FILTER(WHERE kind IN ('accrual','refund_reversal')),0) AS earned,
   COALESCE(sum(amount_cents) FILTER(WHERE kind='release'),0) AS released,
   COALESCE(sum(amount_cents) FILTER(WHERE kind='settlement'),0) AS paid
  FROM effective_commission_ledger_entry e WHERE e.order_id=s.order_id
 ) ledger
 CROSS JOIN LATERAL (
  SELECT COALESCE(sum(al.amount_cents),0) AS monthly_held, bool_or(l.payout_by IS NOT NULL) AS sending,
   bool_or(l.payout_unknown_at IS NOT NULL) AS uncertain
  FROM sharing_settlement_allocation al JOIN sharing_settlement_line l ON l.id=al.line_id
  WHERE al.order_id=s.order_id AND l.state IN ('prepared','reviewed')
 ) reservation
 WHERE s.program='sharing_officer' AND s.source_kind='verified_commerce'
  AND (w.order_id IS NULL OR w.channel='merchant_transfer')
  AND (o.status IN ('paid','pending_payment') OR p.id IS NOT NULL OR ledger.accruals>0 OR reservation.monthly_held>0)
), amounts AS (
 SELECT *,greatest(0,earned-paid) AS owed,greatest(0,least(earned,released)-paid) AS released_unpaid,
  CASE
   WHEN status='pending_payment' AND NOT payment_seen AND accruals=0 THEN 'pending_payment'
   WHEN NOT payment_ok THEN 'payment_review'
   WHEN accruals=0 AND blocked_reason='review' THEN 'missing_accrual'
   WHEN uncertain THEN 'wire_unknown'
   WHEN sending THEN 'wire_in_flight'
   WHEN monthly_held>0 THEN 'monthly_reserved'
   WHEN merchant_state='processing' AND query_only THEN 'merchant_result_unknown'
   WHEN merchant_state='processing' AND transfer_state='WAIT_USER_CONFIRM' THEN 'merchant_awaiting_confirmation'
   WHEN merchant_state='processing' THEN 'merchant_in_flight'
   WHEN merchant_state IN ('review','expired') THEN 'merchant_review'
   WHEN blocked_reason='dispute' THEN 'disputed'
   WHEN blocked_reason='review' OR paid>released OR earned<0 OR (paid>0 AND paid<earned) THEN 'source_review'
   WHEN merchant_state IN ('paid','closed') THEN 'merchant_settled'
   WHEN paid>0 THEN 'settled'
   WHEN earned=0 THEN 'no_commission'
   WHEN source_state IS DISTINCT FROM 'transferable' THEN 'source_review'
   WHEN merchant_state='waiting' AND released>0 THEN 'merchant_waiting'
   WHEN released>0 THEN 'released'
   WHEN shipped_at IS NULL THEN 'awaiting_shipment'
   WHEN receipt_confirmed_at IS NULL THEN 'awaiting_receipt'
   WHEN receipt_confirmed_at+make_interval(days=>release_days)>now() THEN 'waiting_period'
   ELSE 'release_review' END AS stage
 FROM facts
), preview AS (
 -- Apply the hypothetical 27% only to verified, unreserved, unpaid sources
 -- with an original 30% entitlement. Round each order before summing. Keep
 -- other rates, disputed sources and old payments at their recorded amounts.
 SELECT *,CASE WHEN stage IN ('released','awaiting_shipment','awaiting_receipt','waiting_period')
   AND merchant_state IS NULL AND basis_points=3000 AND retained>=0 AND earned=round(retained*30/100::numeric)
   AND paid=0 AND held=0 THEN round(retained*27/100::numeric) END AS simulated_net
 FROM amounts
), exposure AS (
 -- Group only after rounding the retained amount on each original order.
 -- Never expose an identity or count these estimates as payable cash.
 SELECT preview.*,
  sum(simulated_net) OVER(PARTITION BY beneficiary,stage) AS stage_net,
  sum(simulated_net) OVER(PARTITION BY beneficiary) AS beneficiary_net
 FROM preview
)
-- Identity/payee/consent/rate flags overlap. Neither a signed agreement nor
-- an internal ledger release can add a missing WeChat profit-sharing flag.
SELECT COALESCE(stage,'all_historical') AS historical_stage,count(*) AS orders,
 COALESCE(sum(checkout) FILTER(WHERE stage='pending_payment'),0) AS pending_checkout_cents,
 COALESCE(sum(owed),0) AS unpaid_gross_cents,
 COALESCE(sum(greatest(0,owed-held)) FILTER(WHERE payment_ok),0) AS verified_unreserved_gross_cents,
 COALESCE(sum(owed-released_unpaid),0) AS unreleased_gross_cents,
 COALESCE(sum(least(held,released_unpaid)),0) AS reserved_gross_cents,
 COALESCE(sum(greatest(0,released_unpaid-held)),0) AS released_unreserved_gross_cents,
 COALESCE(sum(greatest(0,held-released_unpaid)),0) AS excess_reservation_cents,
 COALESCE(sum(owed) FILTER(WHERE NOT has_payee),0) AS no_legacy_payee_gross_cents,
 COALESCE(sum(owed) FILTER(WHERE NOT identity_ok),0) AS identity_review_gross_cents,
 COALESCE(sum(owed) FILTER(WHERE NOT has_v204),0) AS no_v204_record_gross_cents,
 COALESCE(sum(owed) FILTER(WHERE NOT has_v205),0) AS no_v205_record_gross_cents,
 count(merchant_state) AS merchant_transfer_orders,
 COALESCE(sum(owed) FILTER(WHERE merchant_state IS NOT NULL),0) AS merchant_transfer_unpaid_gross_cents,
 COALESCE(sum(owed) FILTER(WHERE merchant_state IS NULL),0) AS unrouted_unpaid_gross_cents,
 COALESCE(sum(owed) FILTER(WHERE basis_points<>3000),0) AS different_rate_gross_cents,
 count(simulated_net) AS simulated_orders,
 COALESCE(sum(owed) FILTER(WHERE simulated_net IS NOT NULL),0) AS simulated_gross_cents,
 COALESCE(sum(owed-simulated_net),0) AS simulated_reserve_cents,
 COALESCE(sum(simulated_net),0) AS simulated_net_before_offsets_cents,
 count(DISTINCT beneficiary) FILTER(WHERE simulated_net>0) AS simulated_beneficiaries,
 COALESCE(max(simulated_net),0) AS largest_simulated_order_cents,
 COALESCE(CASE WHEN grouping(stage)=1 THEN max(beneficiary_net) ELSE max(stage_net) END,0) AS largest_simulated_beneficiary_cents,
 count(*) FILTER(WHERE simulated_net>0 AND identity_ok AND stage='released'
   AND released_unpaid=owed AND receipt_confirmed_at+make_interval(days=>release_days)<=now()) AS matured_unrouted_orders
 FROM exposure GROUP BY ROLLUP(stage) ORDER BY stage NULLS LAST;

-- Each monthly line can cover several orders. Count its payment once.
SELECT CASE WHEN payout_unknown_at IS NOT NULL THEN 'unknown' WHEN payout_by IS NOT NULL THEN 'paying'
  ELSE state END AS legacy_line_state,count(*) AS lines,sum(gross_cents) AS gross_cents,
 sum(tax_cents) AS reviewed_tax_cents,sum(offset_cents) AS planned_offset_cents,
 sum(net_cents) AS reviewed_net_cents
 FROM sharing_settlement_line WHERE state IN ('prepared','reviewed') GROUP BY 1 ORDER BY 1;

-- Recovery exposure belongs to the original payee. Do not subtract these
-- totals from the estimates: an in-flight payout may already hold an offset.
WITH offsets AS (
 SELECT member_id,jsonb_array_elements(offset_plan) AS item FROM sharing_profit_order WHERE state='processing'
 UNION ALL
 SELECT member_id,jsonb_array_elements(offset_plan) FROM sharing_settlement_line WHERE state='reviewed' AND payout_by IS NOT NULL
), reserved AS (
 SELECT member_id,item->>'orderId' AS source,sum((item->>'amountCents')::bigint) AS cents
 FROM offsets GROUP BY 1,2
)
SELECT CASE WHEN w.order_id IS NULL THEN 'historical' WHEN w.channel='merchant_transfer' THEN 'merchant_transfer' ELSE 'wechat_profit' END AS recovery_route,
 count(*) AS source_orders,sum(b.cash_due) AS outstanding_cash_cents,sum(b.tax_due) AS outstanding_tax_cents,
 sum(COALESCE(r.cents,0)) AS cash_reserved_cents,
 count(*) FILTER(WHERE b.cash_due<COALESCE(r.cents,0) OR b.tax_due<0 OR b.cash_due+b.tax_due<>b.outstanding) AS recovery_gaps
 FROM sharing_recovery_balance b LEFT JOIN sharing_profit_order w ON w.order_id=b.order_id
 LEFT JOIN reserved r ON r.member_id=b.member_id AND r.source=b.order_id::text
 WHERE b.outstanding<>0 OR r.cents IS NOT NULL GROUP BY 1 ORDER BY 1;
ROLLBACK;
