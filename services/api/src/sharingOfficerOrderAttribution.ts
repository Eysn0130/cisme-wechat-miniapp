import type pg from 'pg';
import {roundedCommissionCents} from './commissionPolicy.js';
import type {DbClient} from './db.js';
import {sharingFail as fail,sharingId as id,sharingText as text} from './sharingOfficerPolicy.js';

type PaidQuoteAttribution = {
  buyer_id:string;officer_id:string;visit_id:string;policy_id:string;
  application_version:number|null;basis_points:number;cash_merchandise_cents:string;discount_cents:string;payment_id:string;
};

/** Approve the frozen quote or one separately recorded operations case. */
export async function approveSharingOrderAttribution(client:DbClient,actor:string,input:Record<string,unknown>,traceId:string){
  const orderId=id(input.orderId).toLowerCase(),reason=text(input.reason,'补记依据',2,300);
  if(input.confirmed!==true)fail('SHARING_ORDER_ATTRIBUTION_CONFIRM_REQUIRED','请确认已核验该笔订单的推广归属',422);
  const order=(await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId])).rows[0];
  if(!order)fail('SHARING_ORDER_NOT_FOUND','订单不存在',404);
  const staged=(await client.query<{relation_event_id:string;approved_at:Date|null}>(
    'SELECT relation_event_id,approved_at FROM sharing_confirmed_order WHERE order_id=$1',[orderId])).rows[0];
  if(staged?.approved_at)fail('SHARING_ORDER_ATTRIBUTION_ALREADY_APPROVED','该笔订单已经完成归属审核');
  const source=(await (staged
    ? client.query<PaidQuoteAttribution>('SELECT * FROM sharing_confirmed_order_proof($1,$2)',[orderId,staged.relation_event_id])
    : client.query<PaidQuoteAttribution>('SELECT * FROM sharing_paid_quote_attribution($1)',[orderId]))).rows[0];
  if(!source)fail('SHARING_ORDER_ATTRIBUTION_PROOF_REQUIRED','找不到符合补记条件的原订单归属证据');
  if(actor===source.buyer_id||actor===source.officer_id)
    fail('SHARING_BENEFICIARY_REVIEW_FORBIDDEN','不能审批与本人有关的订单归属',403);

  if(staged)await client.query('UPDATE sharing_confirmed_order SET approved_by=$2,approved_at=clock_timestamp() WHERE order_id=$1',[orderId,actor]);
  else await client.query(`INSERT INTO sharing_order_attribution_repair(order_id,sharing_visit_id,sharing_policy_id,approved_by,reason)
    VALUES($1,$2,$3,$4,$5)`,[orderId,source.visit_id,source.policy_id,actor,reason]);
  await client.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,program,source_kind,
    sharing_policy_id,sharing_visit_id,sharing_v2_application_version,basis_points,cash_merchandise_cents,sharing_relation_event_id)
    VALUES($1,$2,$3,'sharing_officer','verified_commerce',$4,$5,$6,$7,$8,$9)`,
  [orderId,source.buyer_id,source.officer_id,source.policy_id,source.visit_id,source.application_version,source.basis_points,source.cash_merchandise_cents,staged?.relation_event_id??null]);

  const commission=roundedCommissionCents(BigInt(source.cash_merchandise_cents)-BigInt(source.discount_cents),BigInt(source.basis_points));
  if(commission>0n)await client.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,
    amount_cents,source_fact_id,actor_principal_id) VALUES($1,$2,$3,'accrual',$4,$5,$6)`,
  [orderId,source.officer_id,`sharing-attribution-repair:${orderId}`,commission.toString(),source.payment_id,`member:${actor}`]);
  await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,trace_id,after_state)
    VALUES($1,'sharing.order_attribution.approved','commerce_order',$2,$3,$4,$5)`,
  [`member:${actor}`,orderId,staged?'OPERATIONS_CONFIRMED_RELATION':'VERIFIED_PAID_QUOTE_ATTRIBUTION',traceId,staged?{relationEventId:staged.relation_event_id,reason}:null]);
  return {orderId,recorded:true};
}

/** Check the recent checkout trail and the effective relationship references independently of writes. */
export async function hasSharingOrderAttributionGap(pool:pg.Pool){
  const result=await pool.query<{gap:boolean}>(`SELECT (EXISTS(
    SELECT 1 FROM audit_log a JOIN commerce_order o ON o.id=a.object_id
    LEFT JOIN effective_commission_order_snapshot s ON s.order_id=o.id
    LEFT JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
    LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
    LEFT JOIN effective_commission_ledger_entry e ON e.order_id=o.id AND e.kind='accrual'
    WHERE a.action='commerce.order.create' AND a.after_state->>'sharingAttribution'='tracked'
      AND a.created_at>=statement_timestamp()-interval '7 days'
      AND (s.program IS DISTINCT FROM 'sharing_officer' OR (o.status='paid' AND (
        v.payment_inbox_id IS NULL OR ((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000>0
          AND (e.referrer_member_id IS DISTINCT FROM s.referrer_member_id OR
            e.amount_cents IS DISTINCT FROM ((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000)
      )))
  ) OR EXISTS(
    SELECT 1 FROM sharing_customer_relation r
    LEFT JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version
    LEFT JOIN sharing_visit v ON v.id=r.visit_id LEFT JOIN sharing_link l ON l.share_id=v.share_id
    WHERE r.removed_at IS NULL AND r.effective_at<=statement_timestamp()
      AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
      AND (e.id IS NULL OR e.to_officer_id IS DISTINCT FROM r.officer_id OR e.visit_id IS DISTINCT FROM r.visit_id
        OR r.visit_id IS NOT NULL AND (v.visitor_id IS DISTINCT FROM r.buyer_id OR l.officer_id IS DISTINCT FROM r.officer_id))
  ) OR EXISTS(
    SELECT 1 FROM commerce_order o JOIN commerce_checkout_quote q ON q.id=o.source_quote_id
    WHERE o.status='paid' AND o.transaction_source_kind='verified_commerce' AND q.sharing_source IS NOT NULL
      AND o.paid_at>=statement_timestamp()-interval '7 days'
      AND NOT EXISTS(SELECT 1 FROM effective_commission_order_snapshot s WHERE s.order_id=o.id)
      AND EXISTS(SELECT 1 FROM sharing_paid_quote_attribution(o.id))
  ) OR EXISTS(
    -- A paid first checkout can lose its URL while switching pages during
    -- registration. Detect missing quotes even if no tracking flag was set.
    SELECT 1 FROM commerce_order o JOIN commerce_checkout_quote q ON q.id=o.source_quote_id AND q.member_id=o.member_id
    JOIN member m ON m.id=o.member_id JOIN sharing_visit v ON v.visitor_id=m.id
    JOIN sharing_link l ON l.share_id=v.share_id AND l.officer_id<>m.id
    JOIN catalog_product product ON product.id=q.product_id AND product.code=l.product_code
    JOIN commission_payment_inbox pay ON pay.order_id=o.id AND pay.state='applied'
    JOIN commerce_verified_payment_amount cash ON cash.payment_inbox_id=pay.id AND cash.payer_total_cents>o.shipping_cents
    WHERE o.status='paid' AND o.transaction_source_kind='verified_commerce'
      AND o.paid_at>=statement_timestamp()-interval '7 days' AND q.sharing_source IS NULL
      AND v.bound_at<=m.registration_completed_at AND m.registration_completed_at<=q.created_at
      AND v.visited_at<=v.bound_at AND v.capture_stream IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM commerce_order prior WHERE prior.member_id=o.member_id AND prior.status='paid' AND prior.created_at<o.created_at)
      AND NOT EXISTS(SELECT 1 FROM effective_commission_order_snapshot s WHERE s.order_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM sharing_confirmed_order c WHERE c.order_id=o.id)
  ) OR EXISTS(
    SELECT 1 FROM effective_commission_ledger_entry e JOIN effective_commission_order_snapshot s ON s.order_id=e.order_id
    JOIN commerce_order o ON o.id=s.order_id
    WHERE s.program='sharing_officer' AND e.kind IN ('accrual','refund_reversal','release','settlement')
      AND (e.referrer_member_id IS DISTINCT FROM s.referrer_member_id OR o.status<>'paid' OR o.paid_at IS NULL OR NOT EXISTS(
       SELECT 1 FROM commission_payment_inbox p JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=p.id
       WHERE p.order_id=o.id AND p.state='applied' AND a.payer_total_cents>o.shipping_cents))
  )) AS gap`);
  return result.rows[0]?.gap===true;
}
