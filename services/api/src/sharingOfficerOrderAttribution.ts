import type pg from 'pg';
import {roundedCommissionCents} from './commissionPolicy.js';
import type {DbClient} from './db.js';
import {sharingFail as fail,sharingId as id,sharingText as text} from './sharingOfficerPolicy.js';

type PaidQuoteAttribution = {
  order_id:string;buyer_id:string;officer_id:string;visit_id:string;policy_id:string;
  application_version:number|null;basis_points:number;cash_merchandise_cents:string;discount_cents:string;payment_id:string;
};

/** Approval repairs only a paid order with its own verified, frozen product visit. */
export async function approveSharingOrderAttribution(client:DbClient,actor:string,input:Record<string,unknown>,traceId:string){
  const orderId=id(input.orderId).toLowerCase(),reason=text(input.reason,'补记依据',2,300);
  if(input.confirmed!==true)fail('SHARING_ORDER_ATTRIBUTION_CONFIRM_REQUIRED','请确认已核验该笔订单的推广归属',422);
  const order=(await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId])).rows[0];
  if(!order)fail('SHARING_ORDER_NOT_FOUND','订单不存在',404);
  const source=(await client.query<PaidQuoteAttribution>('SELECT * FROM sharing_paid_quote_attribution($1)',[orderId])).rows[0];
  if(!source)fail('SHARING_ORDER_ATTRIBUTION_PROOF_REQUIRED','找不到符合补记条件的原订单归属证据');
  if(actor===source.buyer_id||actor===source.officer_id)
    fail('SHARING_BENEFICIARY_REVIEW_FORBIDDEN','不能审批与本人有关的订单归属',403);

  await client.query(`INSERT INTO sharing_order_attribution_repair(order_id,sharing_visit_id,sharing_policy_id,approved_by,reason)
    VALUES($1,$2,$3,$4,$5)`,[orderId,source.visit_id,source.policy_id,actor,reason]);
  await client.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,program,source_kind,
    sharing_policy_id,sharing_visit_id,sharing_v2_application_version,basis_points,cash_merchandise_cents)
    VALUES($1,$2,$3,'sharing_officer','verified_commerce',$4,$5,$6,$7,$8)`,
  [orderId,source.buyer_id,source.officer_id,source.policy_id,source.visit_id,source.application_version,source.basis_points,source.cash_merchandise_cents]);

  const commission=roundedCommissionCents(BigInt(source.cash_merchandise_cents)-BigInt(source.discount_cents),BigInt(source.basis_points));
  if(commission>0n)await client.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,
    amount_cents,source_fact_id,actor_principal_id) VALUES($1,$2,$3,'accrual',$4,$5,$6)`,
  [orderId,source.officer_id,`sharing-attribution-repair:${orderId}`,commission.toString(),source.payment_id,`member:${actor}`]);
  await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,trace_id)
    VALUES($1,'sharing.order_attribution.approved','commerce_order',$2,'VERIFIED_PAID_QUOTE_ATTRIBUTION',$3)`,
  [`member:${actor}`,orderId,traceId]);
  return {orderId,recorded:true};
}

/** Independent read-back of orders explicitly marked as having locked their sharing attribution. */
export async function hasSharingOrderAttributionGap(pool:pg.Pool){
  const result=await pool.query<{gap:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM audit_log a JOIN commerce_order o ON o.id=a.object_id
    LEFT JOIN commission_order_snapshot s ON s.order_id=o.id
    LEFT JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
    LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=p.id
    LEFT JOIN commission_ledger_entry e ON e.order_id=o.id AND e.kind='accrual'
    WHERE a.action='commerce.order.create' AND a.after_state->>'sharingAttribution'='tracked'
      AND a.created_at>=statement_timestamp()-interval '7 days'
      AND (s.program IS DISTINCT FROM 'sharing_officer' OR (o.status='paid' AND (
        v.payment_inbox_id IS NULL OR ((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000>0
          AND (e.referrer_member_id IS DISTINCT FROM s.referrer_member_id OR
            e.amount_cents IS DISTINCT FROM ((s.cash_merchandise_cents-v.discount_cents)*s.basis_points+5000)/10000)
      )))
  ) AS gap`);
  return result.rows[0]?.gap===true;
}
