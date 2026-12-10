-- Run with psql -X -f against a read-only database connection.
-- Compare every member, including memberships that have no points activity.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='10s';

WITH entries AS (
 SELECT member_id,count(*) AS count,sum(available_delta) AS available,sum(frozen_delta) AS frozen,
  sum(reserved_delta) AS reserved,sum(debt_delta) AS debt
 FROM points_entry GROUP BY member_id
), lots AS (
 SELECT g.member_id,count(*) AS count,sum(l.available_amount) AS available,sum(l.frozen_amount) AS frozen,
  sum(l.reserved_amount) AS reserved
 FROM points_grant g JOIN points_lot l ON l.grant_id=g.id GROUP BY g.member_id
), wallets AS (
 SELECT m.status,p.member_id IS NOT NULL AS projected,
  COALESCE(e.count,0)+COALESCE(l.count,0)>0 AS has_ledger,
  (COALESCE(p.available,0),COALESCE(p.frozen,0),COALESCE(p.reserved,0),COALESCE(p.debt,0))
  IS DISTINCT FROM (COALESCE(e.available,0),COALESCE(e.frozen,0),COALESCE(e.reserved,0),COALESCE(e.debt,0)) AS entry_gap,
  (COALESCE(p.available,0),COALESCE(p.frozen,0),COALESCE(p.reserved,0))
  IS DISTINCT FROM (COALESCE(l.available,0),COALESCE(l.frozen,0),COALESCE(l.reserved,0)) AS lot_gap,
  p.available>0 AND p.debt>0 AS unoffset_debt
 FROM member m LEFT JOIN points_projection p ON p.member_id=m.id
 LEFT JOIN entries e ON e.member_id=m.id LEFT JOIN lots l ON l.member_id=m.id
)
SELECT count(*) AS accounts,count(*) FILTER(WHERE status='active') AS active_accounts,
 count(*) FILTER(WHERE projected) AS wallets,
 count(*) FILTER(WHERE NOT projected AND has_ledger) AS missing_wallets,
 count(*) FILTER(WHERE entry_gap) AS projection_entry_gaps,
 count(*) FILTER(WHERE lot_gap) AS projection_lot_gaps,
 count(*) FILTER(WHERE unoffset_debt) AS unoffset_debt_wallets
FROM wallets;

SELECT count(*) AS grants,
 count(*) FILTER(WHERE l.grant_id IS NULL OR l.total<>g.amount) AS grant_lot_gaps,
 count(*) FILTER(WHERE g.source_type='order') AS sourced_order_grants
FROM points_grant g
LEFT JOIN (SELECT grant_id,sum(original_amount) AS total FROM points_lot GROUP BY grant_id) l ON l.grant_id=g.id;

SELECT count(*) AS paid_points_tender_orders,
 count(*) FILTER(WHERE COALESCE(a.total,0)<>o.points_spent OR NOT COALESCE(a.all_spent,false)) AS allocation_gaps
FROM commerce_order o
LEFT JOIN LATERAL (
 SELECT sum(amount) AS total,bool_and(state='spent') AS all_spent FROM member_points_allocation
 WHERE order_id=o.id
) a ON true
WHERE o.status='paid' AND o.points_spent>0;

SELECT count(*) AS gift_redemptions,
 count(*) FILTER(WHERE COALESCE(a.total,0)<>r.points_cost OR NOT COALESCE(a.return_matches,false)) AS allocation_gaps
FROM member_points_redemption r
LEFT JOIN LATERAL (
 SELECT sum(amount) AS total,bool_and(returned=(r.state IN ('cancelled','returned'))) AS return_matches
 FROM member_points_gift_allocation WHERE redemption_id=r.id
) a ON true;

SELECT kind,state,count(*) AS source_events,count(*) FILTER(WHERE last_error IS NOT NULL) AS with_error
FROM member_points_source_event
GROUP BY kind,state ORDER BY kind,state;

WITH questionnaire AS (
 SELECT p.member_id,(rule.rules->>'questionnaire')::int AS expected
 FROM member_care_profile p JOIN member m ON m.id=p.member_id AND m.status='active'
 JOIN LATERAL (
  SELECT rules FROM member_points_policy r WHERE r.approved_at IS NOT NULL AND r.starts_at<=p.completed_at
   AND (r.ends_at IS NULL OR r.ends_at>p.completed_at) AND (r.retired_at IS NULL OR r.retired_at>p.completed_at)
  ORDER BY r.starts_at DESC LIMIT 1
 ) rule ON true
 WHERE p.completed_at IS NOT NULL
)
SELECT count(*) FILTER(WHERE q.expected>0) AS eligible_questionnaires,
 count(*) FILTER(WHERE q.expected>0 AND g.amount IS DISTINCT FROM q.expected) AS questionnaire_grant_gaps,
 count(*) FILTER(WHERE q.expected>0 AND e.id IS NULL) AS questionnaire_event_gaps
FROM questionnaire q LEFT JOIN points_grant g ON g.member_id=q.member_id AND g.source_type='questionnaire'
 AND g.source_id=q.member_id::text AND g.component='base'
LEFT JOIN member_points_source_event e ON e.kind='questionnaire' AND e.source_id=q.member_id::text;

WITH attendance AS (
 SELECT a.member_id,a.care_day,(rule.rules->>'daily')::int AS expected
 FROM member_points_attendance a JOIN member m ON m.id=a.member_id AND m.status='active'
 JOIN LATERAL (
  SELECT rules FROM member_points_policy r WHERE r.approved_at IS NOT NULL AND r.starts_at<=a.qualified_at
   AND (r.ends_at IS NULL OR r.ends_at>a.qualified_at) AND (r.retired_at IS NULL OR r.retired_at>a.qualified_at)
  ORDER BY r.starts_at DESC LIMIT 1
 ) rule ON true
)
SELECT count(*) FILTER(WHERE a.expected>0) AS eligible_care_days,
 count(*) FILTER(WHERE a.expected>0 AND g.amount IS DISTINCT FROM a.expected) AS care_grant_gaps
FROM attendance a LEFT JOIN points_grant g ON g.member_id=a.member_id AND g.source_type='care_day'
 AND g.source_id=a.care_day::text AND g.component='daily';

SELECT count(*) AS first_purchase_discrepancies FROM member_points_first_purchase_discrepancy;
ROLLBACK;
