import {readFile,writeFile} from 'node:fs/promises';
type Table={table:string;columns:Array<{name:string;type:string;nullable:boolean}>;foreignKeys:Array<{column:string;table:string;referencedColumn:string}>};
const input=process.argv[2];if(!input)throw new Error('EXPLICIT_SYNTHETIC_SCHEMA_METADATA_REQUIRED');
const schema=JSON.parse(await readFile(input,'utf8')) as {kind:string;migrationSetSha256:string;tables:Table[]};
if(schema.kind!=='synthetic-migrated-schema-only-NOT-personal-data-export')throw new Error('SCHEMA_METADATA_ONLY');
const tables=new Map(schema.tables.map(t=>[t.table,t]));
const allow:Record<string,string[]>={member:['id','display_name','created_at'],member_profile:['wechat_handle','updated_at'],daily_care_record:['id','completed_at','timezone','protocol_version','step_codes','self_assessment','care_day','version','updated_at']};
const special:Record<string,string>={
 commerce_courier_tracking:'The shipment links the buyer via the order. Keep only the latest bound carrier time, signed time and next check; no tracking number, contact, payment or settlement proof. The member order view projects the signed observation. Order-linked retention and legal holds apply.',
 member_points_first_purchase:'Buyer owns the order. Optional invitation beneficiary is a separate member. Preserve the one-time entitlement and immutable policy reference through refunds; do not export the other member identity or erase order-linked evidence independently.',
 daily_care_record:'Member-owned daily current projection, one live record per Asia/Shanghai day. Export only nondeleted, nonsuperseded, unsuppressed owner facts. Exclude member_id, operation keys, request hash and internal visibility markers. Versioned update and recoverable deletion do not create a cycle, qualification or reward. Exact record visibility markers replay after backup restore; account closure deletes unheld facts and isolates held facts until hold release.',
 daily_care_record_revision:'Owner-scoped care revisions and original100 source facts. Snapshot/source_fact JSON contain private care data and internal operation IDs/hashes; never raw-export. Portable owner history projects care fields only and excludes deleted/suppressed records and operations. Account closure cascades unheld revisions, suppresses held records and removes revisions when the hold releases. No permanent-retention trigger or separate user permission.',
 commerce_aftersale_case:'member_id/order_id identify buyer; claim_basis, return_destination, return_tracking, reason and exception_evidence_reference are private. exception_approved_by is a separate operator. The support_conversation_id links the existing customer service thread; it is not another claim. The case and refund, receipt, inspection and inventory facts remain distinct. Never raw-export reasons, evidence references or contacts across subjects.',
 commerce_aftersale_event:'case_id identifies buyer; actor_member_id is the customer or a separately authorized operator. Notes may contain third-party data. Immutable history is not a blanket retention approval.',
 commerce_aftersale_return_instruction:'case_id identifies buyer; issued_by is a separate operator. The recipient, phone, region and address may identify a third party. Each version is immutable and must be projected to the case owner only; do not export all versions as a general member profile or delete while return/dispute duties remain.',
 commerce_shipment_tracking_snapshot:'Resolve the buyer through the current shipment and order; parcel revision prevents corrected waybill reuse. Stores normalized event states and timestamps only, without raw provider remarks, addresses, phone numbers, waybills or platform credentials. Direct order-owner display only. Existing transaction retention and legal holds govern the snapshot.',
 commerce_shipment:'order_id identifies buyer; created_by_member_id is operator, not the buyer. Receipt fact is independent of carrier state and refund/commission eligibility.',
 commerce_shipment_line:'Resolve buyer through shipment/order; product quantities are immutable fulfillment evidence.',
 commerce_shipment_event:'Resolve buyer through shipment/order; actor_principal_id identifies operator or owner separately. No raw event export; preserve retention and legal holds.',
 commerce_shipping_sync:'order_id resolves the buyer via commerce_order; created_by_member_id is a separate operator actor. encrypted_parcel contains tracking and masked contact, never raw-export ciphertext. Shipping synchronization does not prove receipt or authorize deletion; apply object-specific retention and legal holds.',
 audit_log:'principal_id joins provider:id of wechat_identity or member:member.id; object_type/object_id and JSON snapshots are polymorphic and may include other people. Never export raw snapshots.',
 idempotency_operation:'principal_id joins canonical identity or member:member.id; operation/business_key are typed object references. Never export raw response_body, key or request_hash.',
 outbox_event:'aggregate_type/aggregate_id resolves through the event catalog; payload may contain several subjects. Never infer ownership from UUID alone or export raw payload.',
 legal_hold_binding:'object_type/object_id requires typed subject/object resolver; hold overrides erasure eligibility. No broad member cascade.',
 legal_hold:'approved_by/released_by are operator actors; bound subjects are indirect via legal_hold_binding. Not a public/legal-hold export.',
 commerce_trade_bill_row:'out_trade_no joins commerce_order.order_number; out_refund_no joins commission_refund_intent.out_refund_no; related_id is typed by batch bill_type, not a general UUID ownership predicate.',
 ugc_report:'reporter and reported subject are distinct; target_type/target_id resolves post/comment/member; never disclose reporter identity to reported author.',
 moderation_case:'target_type/target_id plus source_report_id; reporter, target author and operator have different field rights.',
 ugc_safety_callback_inbox:'trace_id joins ugc_safety_scan.trace_id or other typed scan records; callback payload is private security evidence, not a member export.',
 support_message:'conversation member is owner of conversation access; sender_principal_id may identify another person; attachments, order_snapshot and case-linked return_instruction_snapshot require independent projection and retention. An old valid address version must remain traceable for in-transit disputes.',
 privacy_request_member_reply:'privacy_request_id identifies the request owner, and member_id must match it. Reply body is private to that member and authorized privacy operators; it is not a production export or erasure permission. Immutable evidence requires an object-specific retention and backup rule.',
 privacy_request_operator_reply:'privacy_request_id identifies the owner. The response body is private to that member and authorized privacy operators; actor_principal_id identifies a separate operator. Historical snapshots carry only the last response known before this migration. Immutable evidence requires an object-specific retention and backup rule.',
 ugc_author_follow:'follower and followed are different subjects; each relationship must not imply exporting the other member profile.',
 commercial_referral_relation:'referred and referrer are different subjects; only approved own projection, never both member profiles.',
 sharing_order_transfer:'Restricted customer reassignment evidence. Project only the effective recipient’s own order and commission. Retain the actor, approval event and frozen ledger references for dispute resolution and transaction retention. Never expose other members, audit keys or internal identifiers.',
 sharing_order_reassignment:'Restricted correction evidence. Project only the effective officer’s own order and commission. Keep the checkout and payment facts, original ledger and approval reference for transaction retention and legal holds. Never export an internal approval reference or another member identity.',
 commission_order_snapshot:'buyer and referrer are distinct; financial retention and each subject projection are independent.',
 sharing_order_attribution_repair:'Resolve the buyer via the paid order, the separate sharing officer via the frozen visit and link, and the independent approver via approved_by. Restricted transaction evidence. Never raw-export the reason, visit, IDs, or approval actor. Transaction retention and legal holds apply.',
 sharing_confirmed_order:'Resolve the buyer and officer independently through the exact paid order and the operations-confirmed relation event. Reason and approval actor are restricted transaction evidence. The owner order view exposes fulfillment and review status, never the buyer identity or raw case evidence. Transaction retention and legal holds apply.',
 commission_payment_amount_evidence:'Resolve the buyer through the original signed payment inbox and order. Only the verified cash and coupon totals may enter the existing order and financial projections. Do not export the internal payment ID or evidence hash. Transaction retention and legal holds apply.'
};
function paths(name:string,seen=new Set<string>()):string[][]{
 // Only these direct parties own correction data. Following every order FK
 // through coupons and catalog administration can hide the actual recipient.
 if(name==='sharing_order_transfer')return [
  ['sharing_order_transfer.order_id -> commission_order_snapshot.order_id','commission_order_snapshot.buyer_member_id -> member.id','member.id'],
  ['sharing_order_transfer.actor_id -> member.id','member.id'],
  ['sharing_order_transfer.from_officer_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id'],
  ['sharing_order_transfer.to_officer_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id']
 ];
 if(name==='sharing_order_reassignment')return [
  ['sharing_order_reassignment.order_id -> commission_order_snapshot.order_id','commission_order_snapshot.buyer_member_id -> member.id','member.id'],
  ['sharing_order_reassignment.accrual_id -> commission_ledger_entry.id','commission_ledger_entry.referrer_member_id -> member.id','member.id'],
  ['sharing_order_reassignment.relation_event_id -> sharing_relation_event.id','sharing_relation_event.to_officer_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id']
 ];
 if(name==='member')return [['member.id']];
 if(seen.has(name)||seen.size>=8)return [];
 const next=new Set([...seen,name]);
 return (tables.get(name)?.foreignKeys??[]).flatMap(f=>paths(f.table,next).map(tail=>[`${name}.${f.column} -> ${f.table}.${f.referencedColumn}`,...tail])).slice(0,64);
}
// Preserve already reviewed owner-field and retention decisions. Schema metadata
// cannot revoke working exports or promote an unknown table into authorization.
const reviewed=JSON.parse(await readFile(process.argv[3]??'docs/privacy/subject-data-map.json','utf8')) as Record<string,any>;
if(reviewed.schemaVersion!==1||!Array.isArray(reviewed.tables))throw new Error('REVIEWED_MAP_BASELINE_REQUIRED');
const existing=new Map<string,Record<string,any>>(reviewed.tables.map((row:any)=>[row.table,row]));
if(existing.size!==reviewed.tables.length)throw new Error('DUPLICATE_REVIEWED_TABLE');
if([...existing.keys()].some(name=>!tables.has(name)))throw new Error('REVIEWED_TABLE_REMOVAL_REQUIRES_EXPLICIT_REVIEW');
const result={schemaVersion:1,migrationSetSha256:schema.migrationSetSha256,scope:'schema/subject review map; no personal rows read',
 fullMemberExportImplemented:false,productionErasureEnabled:false,retentionApproved:false,releaseReady:false,
 rules:{export:'Only existing synthetic member_profile_only archive fields are allowed. All other columns excluded; no SELECT * exporter.',
  subject:'FK paths are candidate relationships, not authorization. Actor, beneficiary, reporter and owner must remain distinct; polymorphic notes require typed resolver.',
  retention:'Transaction and transaction-linked support have a declared 36-month baseline. Ordinary support needs a finite, enabled category policy and a separate automatic purge gate. Every object remains subject to legal holds; no general account erasure is authorized.',
  identity:'Canonical principal uses wechat_identity.provider + colon + wechat_identity.id, or explicit member:member.id. OpenID is not a public subject key.'},
 tables:schema.tables.map(t=>({table:t.table,subjectPaths:paths(t.table),
  actorColumns:t.columns.filter(c=>/principal|created_by|updated_by|approved_by|requested_by|decided_by|reviewed_by/.test(c.name)).map(c=>c.name),
  specialHandling:special[t.table]??(paths(t.table).length?'Follow each distinct subject role; shared rows require field-specific projection.':'No FK path to member; examine operator text fields/config/reference purpose before deciding non-personal.'),
  exportFields:allow[t.table]??[],excludedFields:t.columns.map(c=>c.name).filter(name=>!(allow[t.table]??[]).includes(name)),
  syntheticErasureFields:t.table==='member_profile'?['wechat_handle']:[],productionErasure:['daily_care_record','daily_care_record_revision'].includes(t.table)?'ACCOUNT_CLOSURE_WITH_HOLD_SUPPRESSION':'DISABLED',
  retention:['support_conversation','support_message'].includes(t.table)
    ?'ORDINARY_SUPPORT_FINITE_POLICY_AND_AUTO_GATE; TRANSACTION_LINKED_EXCLUDED'
    :'POLICY_PENDING_NO_AUTOMATIC_DELETION',
  fullSubjectResolverStatus:special[t.table]?'TYPED_RESOLVER_REQUIRED':'RELATIONSHIPS_MAPPED_NOT_EXPORT_AUTHORIZATION'}))};
// New or changed tables are reviewed above. Keep unrelated approved
// projections/typed ownership and retain new unknown columns as excluded.
const changed=new Set(['daily_care_record','daily_care_record_revision','sharing_order_reassignment','sharing_order_transfer']);
result.tables=result.tables.map(row=>{
 const prior=existing.get(row.table);if(!prior||changed.has(row.table))return row;
 const columns=new Set(tables.get(row.table)!.columns.map(c=>c.name));
 const exportFields=(prior.exportFields??[]).filter((field:string)=>columns.has(field));
 return {...row,...prior,table:row.table,exportFields,
  excludedFields:[...columns].filter(field=>!exportFields.includes(field))};
});
const output={...reviewed,...result,productionErasureEnabled:reviewed.productionErasureEnabled,
 rules:reviewed.rules};
await writeFile('docs/privacy/subject-data-map.json',JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({tables:result.tables.length,withSubjectPaths:result.tables.filter(t=>t.subjectPaths.length).length,fullMemberExportImplemented:false}));
