import type {AppConfig} from '@cisme/config';
import type {DbClient} from './db.js';
import {openSharingPayload} from './sharingOfficerCrypto.js';
export const sharingPortableSpecs=[
 {section:'sharingOfficer',collection:'qualification',single:true,sql:`SELECT referral_code,state,application_note,review_reason,created_at,updated_at FROM sharing_officer WHERE member_id=$1`},
 {section:'sharingOfficer',collection:'qualificationHistory',single:false,sql:`SELECT version,from_state,to_state,reason,occurred_at FROM sharing_officer_event WHERE member_id=$1 ORDER BY version`},
 {section:'sharingOfficer',collection:'agreementConfirmations',single:false,sql:`SELECT a.application_version,a.agreement_version,a.agreement_digest,a.effective_on,a.accepted_at,a.verified_at,a.verification_reference,d.body_snapshot AS document
  FROM sharing_v2_application a JOIN sharing_v2_agreement_document d USING(agreement_version,agreement_digest,effective_on)
  WHERE a.member_id=$1 ORDER BY a.application_version`},
 {section:'sharingOfficer',collection:'profitConfirmations',single:false,sql:`SELECT c.agreement_version,c.agreement_digest,c.effective_on,c.confirmed_at,d.body_snapshot AS document
  FROM sharing_profit_consent c JOIN sharing_v2_agreement_document d USING(agreement_version,agreement_digest,effective_on)
  WHERE c.member_id=$1 ORDER BY c.effective_on,c.agreement_version`},
 {section:'sharingOfficer',collection:'profitOrders',single:false,sql:`SELECT w.order_id,w.channel,w.agreement_version,w.effective_on,w.transfer_state,w.transfer_deadline,w.transfer_finished_at,
   CASE WHEN w.state='processing' AND w.query_only THEN 'review' ELSE w.state END AS state,w.gross_cents,w.tax_cents,w.offset_cents,w.net_cents,w.paid_at
  FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
  JOIN commission_payment_inbox p ON p.order_id=w.order_id AND p.state='applied'
  WHERE s.referrer_member_id=$1 AND s.program='sharing_officer' AND (w.member_id IS NULL OR w.member_id=$1)
  ORDER BY s.created_at,s.order_id`},
 {section:'sharingOfficer',collection:'monthlyAssessments',single:false,sql:`SELECT application_version,through_period,valid_order_counts,terminated,reviewed_at FROM sharing_v2_assessment WHERE member_id=$1
  UNION ALL SELECT NULL,a.through_period,a.valid_order_counts,a.terminated,a.reviewed_at FROM sharing_legacy_assessment a JOIN sharing_officer_event e ON e.id=a.approval_id WHERE e.member_id=$1 ORDER BY application_version,through_period`},
 {section:'sharingOfficer',collection:'referralIntents',single:false,sql:`SELECT i.source,i.state,i.created_at,o.referral_code AS to_code
  FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id WHERE i.buyer_id=$1 ORDER BY i.created_at,i.id`},
 {section:'sharingOfficer',collection:'customerRelation',single:true,sql:`SELECT o.referral_code,r.source,r.effective_at,r.expires_at,r.version,r.removed_at FROM sharing_customer_relation r JOIN sharing_officer o ON o.member_id=r.officer_id WHERE r.buyer_id=$1`},
 {section:'sharingOfficer',collection:'relationHistory',single:false,sql:`SELECT e.version,a.referral_code AS from_code,b.referral_code AS to_code,e.source,e.occurred_at FROM sharing_relation_event e LEFT JOIN sharing_officer a ON a.member_id=e.from_officer_id JOIN sharing_officer b ON b.member_id=e.to_officer_id WHERE e.buyer_id=$1 ORDER BY e.version`},
 {section:'sharingOfficer',collection:'links',single:false,sql:`SELECT share_id,product_code,created_at FROM sharing_link WHERE officer_id=$1 ORDER BY created_at,share_id`},
 {section:'sharingOfficer',collection:'visits',single:false,sql:`SELECT id,share_id,visited_at,bound_at FROM sharing_visit WHERE visitor_id=$1 ORDER BY visited_at,id`},
 {section:'sharingOfficer',collection:'orders',single:false,sql:`SELECT s.order_id,s.basis_points,s.cash_merchandise_cents,p.version AS policy_version,s.created_at FROM effective_commission_order_snapshot s JOIN sharing_policy p ON p.id=s.sharing_policy_id WHERE s.referrer_member_id=$1 AND s.program='sharing_officer' ORDER BY s.created_at,s.order_id`},
 {section:'sharingOfficer',collection:'refunds',single:false,sql:`SELECT i.id,i.order_id,i.state,i.eligible_merchandise_refund_cents,i.finalized_at FROM commission_refund_intent i JOIN effective_commission_order_snapshot s ON s.order_id=i.order_id WHERE s.referrer_member_id=$1 AND s.program='sharing_officer' ORDER BY i.created_at,i.id`},
 {section:'sharingOfficer',collection:'settlements',single:false,sql:`SELECT l.id,b.period,l.state,l.gross_cents,l.tax_cents,l.offset_cents,l.offset_plan,l.carry_cents,l.net_cents,l.tax_note,l.reviewed_at,l.paid_at,l.payment_reference,l.created_at FROM sharing_settlement_line l JOIN sharing_settlement_batch b ON b.id=l.batch_id WHERE l.member_id=$1 ORDER BY l.created_at,l.id`},
 {section:'sharingOfficer',collection:'allocations',single:false,sql:`SELECT a.line_id,a.order_id,a.amount_cents FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id WHERE l.member_id=$1 ORDER BY a.line_id,a.order_id`},
 {section:'sharingOfficer',collection:'recoveries',single:false,sql:`SELECT r.id,r.order_id,r.amount_cents,r.received_cents,r.offset_cents,r.offset_line_id,
  w.order_id AS offset_profit_order_id,r.tax_adjustment_cents,r.note,
  CASE WHEN r.offset_profit_id IS NULL THEN COALESCE((SELECT parent.reference FROM sharing_recovery parent WHERE parent.id=r.receipt_parent),r.reference) END AS reference,r.recorded_at
  FROM sharing_recovery r JOIN effective_commission_order_snapshot s ON s.order_id=r.order_id
  LEFT JOIN sharing_profit_order w ON w.id=r.offset_profit_id AND w.member_id=s.referrer_member_id
  WHERE s.referrer_member_id=$1 ORDER BY r.recorded_at,r.id`},
 {section:'sharingOfficer',collection:'payee',single:true,sql:`SELECT member_id,encrypted_payload,version,updated_at FROM sharing_payee WHERE member_id=$1`},
 {section:'sharingOfficer',collection:'reviewedPayee',single:false,sql:`SELECT member_id,payee_snapshot AS encrypted_payload,payee_version AS version,reviewed_at,id AS settlement_id FROM sharing_settlement_line WHERE member_id=$1 AND payee_snapshot IS NOT NULL ORDER BY created_at,id`},
] as const;
export function sharingPortableRow(config:AppConfig,collection:string,row:Record<string,unknown>){
 if(collection!=='payee'&&collection!=='reviewedPayee')return row;
 const {member_id,encrypted_payload,...safe}=row;
 return {...safe,...openSharingPayload(config,String(encrypted_payload),`sharing-payee:${member_id}`)};
}
export async function collectSharingPortableData(client:DbClient,config:AppConfig,memberId:string){
 const result:Record<string,unknown>={};for(const spec of sharingPortableSpecs){const rows=(await client.query(spec.sql,[memberId])).rows.map(r=>sharingPortableRow(config,spec.collection,r));result[spec.collection]=spec.single?rows[0]??null:rows;}return result;
}
/** Live payee details are optional; immutable reviewed payment evidence remains.
 * Pending/recoverable money and legal holds keep the minimum settlement data. */
export async function eraseOptionalSharingPayee(client:DbClient,memberId:string,cutoff:string){
 return client.query(`DELETE FROM sharing_payee p WHERE p.member_id=$1 AND p.updated_at<=$2::timestamptz
  AND NOT EXISTS(SELECT 1 FROM sharing_settlement_line l WHERE l.member_id=$1 AND l.state IN ('prepared','reviewed'))
  AND NOT EXISTS(SELECT 1 FROM effective_commission_order_snapshot s LEFT JOIN LATERAL(
   SELECT COALESCE(sum(amount_cents) FILTER(WHERE kind IN ('accrual','refund_reversal')),0) AS net,
    COALESCE(sum(amount_cents) FILTER(WHERE kind='settlement'),0) AS paid FROM commission_ledger_entry e WHERE e.order_id=s.order_id
  ) e ON true WHERE s.referrer_member_id=$1 AND s.program='sharing_officer'
    AND NOT EXISTS(SELECT 1 FROM sharing_profit_order w WHERE w.order_id=s.order_id)
    AND (e.net>e.paid OR e.paid-e.net>
    COALESCE((SELECT sum(r.amount_cents) FROM sharing_recovery r WHERE r.order_id=s.order_id),0)))`,[memberId,cutoff]);
}
