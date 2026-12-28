import {sharingFail as fail} from './sharingOfficerPolicy.js';

// The caller supplies the static verified-order projection. Parameters are the
// authenticated beneficiary, bank retirement flag and application clock.
// Project only the facts used here before materializing correlated lookups:
// membership, disputes and ledger entries must be evaluated once per order.
export function sharingWalletSql(verifiedOrders:string){
 return `WITH facts AS MATERIALIZED (
   SELECT order_id, to_char((ordered_at AT TIME ZONE 'UTC') + interval '8 hours','YYYY-MM') AS month_key,
     order_status, attribution_review_pending, disputed,
     CASE WHEN attribution_review_pending AND NOT disputed AND attribution_review_cash_cents IS NOT NULL
       THEN div(attribution_review_cash_cents::numeric * basis_points + 5000,10000) ELSE 0 END AS review_cents,
     cash_merchandise_cents::numeric AS cash, refunded::numeric AS refunded,
     accrued::numeric AS accrued, reversed::numeric AS reversed, released::numeric AS released,
     paid::numeric AS paid, held::numeric AS held, recovered::numeric AS recovered, cash_due, tax_due,
     profit_state, profit_channel, profit_basis, profit_gross, profit_net, transfer_state,
     transfer_confirmable, date_trunc('milliseconds',transfer_deadline) AS deadline
   FROM (${verifiedOrders}) verified
 ), amounts AS (
   SELECT *, accrued-reversed AS earned, greatest(0,cash-refunded) AS retained,
     greatest(0,least(accrued-reversed,released)-paid) AS before_hold
   FROM facts
 ), buckets AS (
   SELECT *, greatest(0,before_hold-held) AS available, greatest(0,held-before_hold) AS reserved_recovery,
     greatest(0,paid-earned) AS recovery,
     disputed IS TRUE OR profit_state IN ('review','expired') IS TRUE OR
       ($2::boolean AND profit_state IS NULL AND order_status='paid' AND NOT attribution_review_pending
         AND earned>paid+held) AS blocked
   FROM amounts
 ), receipts AS (
   SELECT coalesce(sum(tax_cents),0) AS tax, coalesce(sum(net_cents),0) AS net
   FROM (SELECT tax_cents,net_cents FROM sharing_settlement_line WHERE member_id=$1 AND state='paid'
     UNION ALL SELECT tax_cents,net_cents FROM sharing_profit_order WHERE member_id=$1 AND state IN ('paid','closed')) payments
 )
 SELECT count(*) AS "orderCount",
   coalesce(array_agg(DISTINCT month_key ORDER BY month_key DESC),ARRAY[]::text[]) AS "orderMonths",
   (array_agg(order_id ORDER BY deadline,order_id) FILTER (
     WHERE profit_state='processing' AND profit_channel='merchant_transfer' AND transfer_state='WAIT_USER_CONFIRM'
       AND transfer_confirmable IS TRUE AND disputed IS FALSE AND deadline>greatest(clock_timestamp(),$3::timestamptz)
       AND profit_basis=cash-refunded
       AND (CASE WHEN profit_gross IS NULL THEN div(retained*2700+5000,10000) ELSE profit_net END)>0
   ))[1] AS "awaitingTransferOrderId",
   min(CASE
     WHEN least(accrued,reversed,released,paid,held)<0
       OR greatest(accrued,reversed,released,paid,held)>${Number.MAX_SAFE_INTEGER} THEN 'amount'
     WHEN reversed>accrued OR released>accrued OR paid>released THEN 'invariant'
     WHEN held>released-paid THEN 'reservation'
     WHEN profit_state IS NOT NULL AND profit_gross IS NULL AND retained>9900000000 THEN 'basis'
   END) AS issue,
   coalesce(sum(review_cents),0) AS "attributionReviewCents",
   coalesce(sum(greatest(0,earned-released) + CASE WHEN blocked THEN available ELSE 0 END
     + held-reserved_recovery),0) AS "pendingCents",
   coalesce(sum(available) FILTER (WHERE NOT blocked),0) AS "availableCents",
   coalesce(sum(held),0) AS "paymentHeldCents", coalesce(sum(paid),0) AS "settledCents",
   coalesce(sum(CASE WHEN cash_due IS NULL THEN greatest(0,recovery-recovered)
     ELSE cash_due::numeric+coalesce(tax_due,0) END),0) AS "outstandingRecoveryCents",
   coalesce(sum(cash_due),0) AS "recoveryCashCents", coalesce(sum(tax_due),0) AS "recoveryTaxCents",
   coalesce(sum(cash),0) AS "paidMerchandiseCents", coalesce(sum(refunded),0) AS "refundedMerchandiseCents",
   coalesce(sum(recovery),0) AS "recoveryCents", coalesce(sum(reserved_recovery),0) AS "reservedRecoveryCents",
   coalesce(sum(earned),0) AS "netEarnedCents",
   (SELECT tax FROM receipts) AS "settledTaxCents", (SELECT net FROM receipts) AS "settledNetCents"
 FROM buckets`;
}

const invalidAmount=()=>fail('COMMISSION_LEDGER_AMOUNT_INVALID','佣金汇总金额超出范围');
export function sharingWalletResult(row:Record<string,unknown>){
 // Keep commissionBuckets' rejection paths. Never let an invalid order be
 // concealed by a second order with a compensating movement.
 switch(row.issue){
  case 'amount':return invalidAmount();
  case 'invariant':return fail('COMMISSION_LEDGER_INVARIANT','佣金分录不守恒，暂停结算并核对');
  case 'reservation':return fail('COMMISSION_HOLD_EXCEEDS_RELEASED','付款预占超过已释放金额');
  case 'basis':return fail('COMMISSION_AMOUNT_INVALID','分账商品实付金额无效',422);
 }
 const amount=(key:string)=>{
  const value=Number(row[key]);
  if(row[key]==null||!Number.isSafeInteger(value))return invalidAmount();
  return value;
 };
 return {
  metrics:{
   attributionReviewCents:amount('attributionReviewCents'),pendingCents:amount('pendingCents'),
   availableCents:amount('availableCents'),paymentHeldCents:amount('paymentHeldCents'),settledCents:amount('settledCents'),
   outstandingRecoveryCents:amount('outstandingRecoveryCents'),recoveryCashCents:amount('recoveryCashCents'),
   recoveryTaxCents:amount('recoveryTaxCents'),paidMerchandiseCents:amount('paidMerchandiseCents'),
   refundedMerchandiseCents:amount('refundedMerchandiseCents'),orderCount:amount('orderCount'),
   settledTaxCents:amount('settledTaxCents'),settledNetCents:amount('settledNetCents')
  },
  breakdown:{
   creditConvertedCents:0,recoveryCents:amount('recoveryCents'),
   reservedRecoveryCents:amount('reservedRecoveryCents'),netEarnedCents:amount('netEarnedCents')
  },
  orderMonths:row.orderMonths as string[],awaitingTransferOrderId:row.awaitingTransferOrderId as string|null
 };
}
