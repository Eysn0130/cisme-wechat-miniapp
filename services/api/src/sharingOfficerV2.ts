import type pg from 'pg';
import {transaction,type DbClient} from './db.js';

export const sharingV2BasisPoints=3000;
const shanghaiOffset=8*3600_000;

export function sharingV2Period(at:Date){
 const local=new Date(at.getTime()+shanghaiOffset);
 if(local.getUTCDate()===31)local.setUTCMonth(local.getUTCMonth()+1,1);
 return local.toISOString().slice(0,7);
}

export function sharingV2Cutoff(period:string){
 const [year,month]=period.split('-').map(Number);
 const end=new Date(Date.UTC(year!,month!,0));
 return new Date(Date.UTC(year!,month!-1,Math.min(end.getUTCDate()+1,31))-shanghaiOffset);
}

export function sharingV2PaymentWindow(period:string){
 const [year,month]=period.split('-').map(Number);
 const next=new Date(Date.UTC(year!,month!,1)).toISOString().slice(0,7);
 return {start:next+'-10',end:next+'-15'};
}

export async function setSharingV2Intent(client:DbClient,buyer:string,officer:string){
 const pending=(await client.query(`SELECT id,officer_id,source FROM sharing_v2_referral_intent
  WHERE buyer_id=$1 AND state='pending' FOR UPDATE`,[buyer])).rows[0];
 if(pending?.officer_id===officer&&pending.source==='member_choice')return;
 // A historical link intent and a new confirmation have distinct evidence and order snapshots.
 if(pending)await client.query("UPDATE sharing_v2_referral_intent SET state='superseded' WHERE id=$1",[pending.id]);
 await client.query("INSERT INTO sharing_v2_referral_intent(buyer_id,officer_id,source) VALUES($1,$2,'member_choice')",[buyer,officer]);
}

export async function clearSharingV2Referrals(client:DbClient,officer:string){
 // The current projection is cleared. Immutable relation and order snapshots retain history.
 const removed=await client.query("DELETE FROM sharing_customer_relation WHERE officer_id=$1",[officer]);
 await client.query("UPDATE sharing_v2_referral_intent SET state='released' WHERE officer_id=$1 AND state='pending'",[officer]);
 return removed.rowCount??0;
}

export async function bindReleasedSharingCustomer(client:DbClient,orderId:string){
 const snapshot=(await client.query(`SELECT buyer_member_id,referrer_member_id,sharing_v2_intent_id,
   sharing_visit_id,sharing_policy_id,sharing_v2_application_version
   FROM commission_order_snapshot WHERE order_id=$1 AND program='sharing_officer'
     AND NOT EXISTS(SELECT 1 FROM sharing_order_attribution_repair WHERE order_id=$1)
     AND (sharing_v2_intent_id IS NOT NULL OR (sharing_relation_event_id IS NULL AND sharing_visit_id IS NOT NULL))`,[orderId])).rows[0];
 if(!snapshot)return;
 const buyer=snapshot.buyer_member_id;
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 const choice=snapshot.sharing_v2_intent_id
  ? (await client.query(`SELECT i.officer_id,i.visit_id,i.source,o.v2_application_version,p.attribution_days
    FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
    JOIN member m ON m.id=i.officer_id JOIN member buyer ON buyer.id=i.buyer_id
    JOIN sharing_policy p ON p.id=$2
    WHERE i.id=$1 AND i.state='pending' AND i.source='member_choice'
      AND o.state='active' AND m.status='active' AND buyer.status='active'
      AND o.v2_application_version IS NOT DISTINCT FROM $3::int
    FOR UPDATE OF i FOR SHARE OF o,m,buyer`,[snapshot.sharing_v2_intent_id,snapshot.sharing_policy_id,snapshot.sharing_v2_application_version])).rows[0]
  : (await client.query(`SELECT o.member_id AS officer_id,$4::uuid AS visit_id,'product_checkout' AS source,
      o.v2_application_version,p.attribution_days
    FROM sharing_officer o JOIN member m ON m.id=o.member_id JOIN member buyer ON buyer.id=$1
    JOIN sharing_policy p ON p.id=$3
    WHERE o.member_id=$2 AND o.state='active' AND m.status='active' AND buyer.status='active'
      AND o.v2_application_version IS NOT DISTINCT FROM $5::int
      AND sharing_product_customer_available(buyer.id,o.member_id)
    FOR SHARE OF o,m,buyer`,[buyer,snapshot.referrer_member_id,snapshot.sharing_policy_id,snapshot.sharing_visit_id,snapshot.sharing_v2_application_version])).rows[0];
 if(!choice)return;
 const prior=(await client.query("SELECT officer_id FROM sharing_customer_relation WHERE buyer_id=$1 FOR UPDATE",[buyer])).rows[0];
 const version=(await client.query(`SELECT COALESCE(max(version),0)+1 AS version FROM sharing_relation_event WHERE buyer_id=$1`,[buyer])).rows[0].version;
 await client.query(`INSERT INTO sharing_relation_event(buyer_id,version,from_officer_id,to_officer_id,visit_id,source)
  VALUES($1,$2,$3,$4,$5,$6)`,[buyer,version,prior?.officer_id??null,choice.officer_id,choice.visit_id,choice.source]);
 await client.query(`INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version)
  VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp()+make_interval(days=>$7),$5,$6)
  ON CONFLICT(buyer_id) DO UPDATE SET officer_id=$2,visit_id=$3,source=$4,effective_at=excluded.effective_at,expires_at=excluded.expires_at,policy_id=$5,version=$6,removed_at=NULL`,
 [buyer,choice.officer_id,choice.visit_id,choice.source,snapshot.sharing_policy_id,version,choice.v2_application_version?null:choice.attribution_days]);
 if(snapshot.sharing_v2_intent_id){
  await client.query("UPDATE sharing_v2_referral_intent SET state='bound' WHERE id=$1",[snapshot.sharing_v2_intent_id]);
 }
}

// Called under the approving officer's row lock. A later choice, removal,
// reassignment, expiry or account closure must survive re-approval.
export async function restorePerformanceCustomers(client:DbClient,officer:string,actor:string,version:number){
 const prior=(await client.query(`SELECT id,version,system_assessment FROM sharing_officer_event
  WHERE member_id=$1 AND to_state='terminated' ORDER BY version DESC LIMIT 1`,[officer])).rows[0];
 if(!prior?.system_assessment)return;
 const candidates=(await client.query(`SELECT e.buyer_id,e.version,e.visit_id,e.source,a.policy_id,a.expires_at::text AS expires
  FROM sharing_performance_release a JOIN sharing_relation_event e ON e.id=a.relation_id
  WHERE a.termination_id=$1 AND e.to_officer_id=$2 AND e.buyer_id<>$2 ORDER BY e.buyer_id`,[prior.id,officer])).rows;
 let restored=0;
 for(const row of candidates){
  const buyer=row.buyer_id;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
  const inserted=await client.query(`WITH RECURSIVE chain(id) AS (
    SELECT $1::uuid UNION SELECT r.officer_id FROM chain c JOIN sharing_customer_relation r ON r.buyer_id=c.id
    WHERE r.removed_at IS NULL AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
   ), restored AS (
    INSERT INTO sharing_customer_relation(buyer_id,officer_id,visit_id,source,effective_at,expires_at,policy_id,version)
    SELECT $2,$1,$3,$4,clock_timestamp(),$5::timestamptz,$6,$7::int+1
    WHERE ($5::timestamptz IS NULL OR $5>clock_timestamp())
     AND EXISTS(SELECT 1 FROM member WHERE id=$2 AND status='active' AND registration_completed_at IS NOT NULL)
     AND NOT EXISTS(SELECT 1 FROM chain WHERE id=$2)
     AND NOT EXISTS(SELECT 1 FROM sharing_relation_event WHERE buyer_id=$2 AND version>$7)
     AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent WHERE buyer_id=$2 AND state='pending' AND source='member_choice')
     AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation WHERE referred_member_id=$2)
     ON CONFLICT(buyer_id) DO NOTHING RETURNING *
   ) INSERT INTO sharing_relation_event(buyer_id,version,to_officer_id,visit_id,source,occurred_at)
     SELECT buyer_id,version,officer_id,visit_id,source,effective_at FROM restored`,
   [officer,buyer,row.visit_id,row.source,row.expires,row.policy_id,row.version]);
  restored+=inserted.rowCount??0;
 }
 await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
   VALUES($1,'sharing.performance_reinstatement','sharing_officer',$2,$3,$4)`,
  [`member:${actor}`,officer,{terminationVersion:prior.version,version,restored,skipped:candidates.length-restored},`sharing-restore:${officer}:${version}`]);
}

export async function assessSharingV2Performance(pool:pg.Pool,limit=25,asOf?:Date){
 return transaction(pool,async client=>{
  const now=asOf??(await client.query<{at:Date}>('SELECT clock_timestamp() AS at')).rows[0]!.at;
  const [year,month]=sharingV2Period(now).split('-').map(Number);
  const periods=[3,2,1].map(offset=>new Date(Date.UTC(year!,month!-1-offset,1)).toISOString().slice(0,7));
  const through=periods[2]!;
  const selected=(await client.query(`SELECT o.member_id,o.version,o.v2_application_version,approval.id AS approval_id,
    COALESCE(sharing_v2_approval_at(o.member_id,o.v2_application_version),approval.occurred_at) AS approved_at
   FROM sharing_officer o
   LEFT JOIN LATERAL(SELECT id,occurred_at FROM sharing_officer_event h
    WHERE o.v2_application_version IS NULL AND h.member_id=o.member_id AND h.to_state='active'
      AND h.from_state='pending' ORDER BY h.version DESC LIMIT 1) approval ON true
   WHERE o.state='active' AND COALESCE(sharing_v2_approval_at(o.member_id,o.v2_application_version),approval.occurred_at)<$2
     AND NOT EXISTS(SELECT 1 FROM sharing_v2_assessment r WHERE r.member_id=o.member_id AND r.application_version=o.v2_application_version AND r.through_period=$1)
     AND NOT EXISTS(SELECT 1 FROM sharing_legacy_assessment r WHERE r.approval_id=approval.id AND r.through_period=$1)
   ORDER BY o.member_id LIMIT $3 FOR UPDATE OF o SKIP LOCKED`,[through,sharingV2Cutoff(periods[0]!),limit])).rows;
  let terminated=0;
  for(const officer of selected){
   const firstMonth=periods[0]!;
   const [firstYear,firstMonthNumber]=firstMonth.split('-').map(Number);
   const previousMonth=new Date(Date.UTC(firstYear!,firstMonthNumber!-2,1)).toISOString().slice(0,7);
   const releases=(await client.query<{occurred_at:Date}>(`SELECT l.occurred_at FROM commission_ledger_entry l
     JOIN commission_order_snapshot s ON s.order_id=l.order_id
     JOIN commerce_order o ON o.id=s.order_id
     JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
     JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
     WHERE l.kind='release' AND s.referrer_member_id=$1 AND l.referrer_member_id=$1
       AND s.sharing_v2_application_version IS NOT DISTINCT FROM $2::int
       AND s.program='sharing_officer' AND s.source_kind='verified_commerce' AND o.transaction_source_kind='verified_commerce'
       AND s.buyer_member_id=o.member_id AND o.member_id<>$1 AND o.paid_at IS NOT NULL
       AND amounts.payer_total_cents>o.shipping_cents AND s.created_at>=$5
       AND l.occurred_at >= $3 AND l.occurred_at < $4 AND o.status='paid'
       AND NOT EXISTS(SELECT 1 FROM commission_refund_intent r WHERE r.order_id=s.order_id AND r.state='succeeded')
       AND COALESCE((SELECT sum(amount_cents) FROM commission_ledger_entry n WHERE n.order_id=s.order_id AND n.kind IN ('accrual','refund_reversal')),0)>0`,
    [officer.member_id,officer.v2_application_version,sharingV2Cutoff(previousMonth),sharingV2Cutoff(through),officer.approved_at])).rows;
   const counts=periods.map(period=>releases.filter(row=>sharingV2Period(row.occurred_at)===period).length);
   const zero=counts.every(count=>count===0);
   if(officer.approval_id)await client.query(`INSERT INTO sharing_legacy_assessment(approval_id,through_period,valid_order_counts,terminated)
    VALUES($1,$2,$3,$4)`,[officer.approval_id,through,counts,zero]);
   else await client.query(`INSERT INTO sharing_v2_assessment(member_id,application_version,through_period,valid_order_counts,terminated)
    VALUES($1,$2,$3,$4,$5)`,[officer.member_id,officer.v2_application_version,through,counts,zero]);
   if(!zero)continue;
   const reason='连续三个月有效推荐业绩为零';
   const row=(await client.query(`UPDATE sharing_officer SET state='terminated',review_reason=$2,version=version+1,
    updated_at=clock_timestamp() WHERE member_id=$1 RETURNING version`,[officer.member_id,reason])).rows[0];
   const termination=(await client.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,system_assessment)
    VALUES($1,$2,'active','terminated',NULL,$3,true) RETURNING id`,[officer.member_id,row.version,reason])).rows[0];
   await client.query(`INSERT INTO sharing_performance_release(termination_id,relation_id,policy_id,expires_at)
    SELECT $1,e.id,r.policy_id,r.expires_at FROM sharing_customer_relation r
    JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version AND e.to_officer_id=r.officer_id
    WHERE r.officer_id=$2 AND r.removed_at IS NULL AND r.effective_at<=clock_timestamp()
     AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())`,[termination.id,officer.member_id]);
   const cleared=await clearSharingV2Referrals(client,officer.member_id);
   await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
    VALUES('worker:sharing-v2-performance','sharing.monthly_eligibility','sharing_officer',$1,$2,$3)`,
   [officer.member_id,{applicationVersion:officer.v2_application_version,periods,counts,cleared},`sharing-v2:${through}:${officer.member_id}`]);
   terminated++;
  }
  return terminated;
 },'SERIALIZABLE');
}
