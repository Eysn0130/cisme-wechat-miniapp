-- Run in the target database after migration. Never print OpenIDs, bank
-- details, request bodies or customer identifiers. Amounts are in CNY cents.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='15s';

SELECT version,enabled,basis_points,release_days FROM sharing_policy ORDER BY version DESC LIMIT 1;

-- A missing historical payee cannot be solved by assigning a new payment
-- channel. Keep every source in the old payable population until reconciled.
WITH legacy AS (
 SELECT o.order_number,s.referrer_member_id,COALESCE(sum(CASE WHEN e.kind='settlement' THEN -e.amount_cents
    WHEN e.kind IN ('accrual','refund_reversal') THEN e.amount_cents ELSE 0 END),0) AS owed
 FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
 JOIN commission_ledger_entry e ON e.order_id=s.order_id
 WHERE s.program='sharing_officer' AND o.status='paid'
  AND NOT EXISTS(SELECT 1 FROM sharing_profit_order w WHERE w.order_id=s.order_id)
 GROUP BY o.order_number,s.referrer_member_id
)
SELECT right(l.order_number,8) AS order_suffix,owed AS historical_unpaid_gross_cents,
 p.member_id IS NULL AS needs_separate_resolution FROM legacy l
 LEFT JOIN sharing_payee p ON p.member_id=l.referrer_member_id WHERE owed>0 ORDER BY 1;

SELECT w.state,w.issue,w.query_only,count(*) AS orders,
 count(*) FILTER(WHERE w.state='waiting' AND p.verified_paid_at+make_interval(days=>w.freeze_days)<=now()+interval '3 days') AS due_soon,
 sum(w.gross_cents) AS locked_gross,sum(w.tax_cents) AS locked_tax,sum(w.offset_cents) AS locked_offset,
 sum(w.net_cents) FILTER(WHERE w.state='paid') AS verified_wallet_cents
 FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
 GROUP BY w.state,w.issue,w.query_only ORDER BY 1,2,3;

SELECT count(*) AS discrepancies FROM sharing_profit_order w
 JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
 WHERE s.program<>'sharing_officer' OR s.basis_points<>3000 OR (w.member_id IS NOT NULL AND s.referrer_member_id<>w.member_id)
 OR EXISTS(SELECT 1 FROM sharing_settlement_allocation a WHERE a.order_id=w.order_id)
 OR (w.state IN ('paid','closed') AND w.gross_cents>0) IS DISTINCT FROM
    EXISTS(SELECT 1 FROM commission_ledger_entry e WHERE e.kind='settlement' AND e.order_id=w.order_id
      AND e.referrer_member_id=w.member_id AND e.source_fact_id=w.id AND e.amount_cents=w.gross_cents)
 OR COALESCE((SELECT sum(offset_cents) FROM sharing_recovery r WHERE r.offset_profit_id=w.id),0)
    <>CASE WHEN w.state IN ('paid','closed') THEN w.offset_cents ELSE 0 END;

-- Distinguish preflight rechecks, uncertain original requests and final
-- failures. Only the finance app can requeue a never-dispatched preflight.
SELECT right(o.order_number,8) AS order_suffix,w.state,w.issue,w.submissions,w.query_only,
 w.started_at,w.next_at,w.out_order_no,p.verified_paid_at+make_interval(days=>w.freeze_days) AS deadline
 FROM sharing_profit_order w JOIN commerce_order o ON o.id=w.order_id
 JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
 WHERE w.state IN ('review','expired') OR w.query_only OR
  (w.state='waiting' AND p.verified_paid_at+make_interval(days=>w.freeze_days)<=now()+interval '3 days')
 ORDER BY deadline;
SELECT bill_date,state,local_count,provider_count,mismatches,attempts,checked_at
 FROM sharing_profit_bill WHERE state<>'matched' ORDER BY bill_date;
ROLLBACK;
