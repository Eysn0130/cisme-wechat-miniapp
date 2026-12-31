import {readFile,writeFile} from 'node:fs/promises';
type Table={table:string;columns:Array<{name:string;type:string;nullable:boolean}>;foreignKeys:Array<{column:string;table:string;referencedColumn:string}>};
const input=process.argv[2];if(!input)throw new Error('EXPLICIT_SYNTHETIC_SCHEMA_METADATA_REQUIRED');
const schema=JSON.parse(await readFile(input,'utf8')) as {kind:string;migrationSetSha256:string;tables:Table[]};
if(schema.kind!=='synthetic-migrated-schema-only-NOT-personal-data-export')throw new Error('SCHEMA_METADATA_ONLY');
const tables=new Map(schema.tables.map(t=>[t.table,t]));
const allow:Record<string,string[]>={member:['id','display_name','created_at'],member_profile:['wechat_handle','updated_at'],daily_care_record:['id','completed_at','timezone','protocol_version','step_codes','self_assessment','care_day','version','updated_at']};
allow.sharing_profit_consent=['agreement_version','agreement_digest','effective_on','confirmed_at'];
allow.sharing_profit_order=['order_id','channel','agreement_version','effective_on','transfer_state','transfer_deadline','transfer_finished_at','state','gross_cents','tax_cents','offset_cents','net_cents','paid_at'];
const special:Record<string,string>={
 sharing_officer_transfer_notice:'Restricted WeChat merchant transfer notification evidence for the original officer order. Store the signed event reference, state, receiving time and evidence digest. Only the verified order projection is visible to the beneficiary. No raw notices, confirmation packages, recipient identifiers or other members in exports. Financial retention and legal holds apply.',
 sharing_profit_consent:'Only the officer who confirmed can export the dated acceptance and matching agreement text. This consent is independent of qualification and never inferred from old applications. Preserve immutable evidence and legal holds.',
 sharing_profit_order:'Resolve the officer from the effective commission snapshot, including audited corrections. A locked recipient must match. Project verified order amounts, channel, agreement version, transfer status, confirmation deadline and completion time only to that officer. Query-only processing projects as review. Exclude the buyer, encrypted OpenID, sealed confirmation package, callback URL, cutover configuration, internal IDs, leases, offset plan, provider references and result digests. Financial retention and legal holds apply.',
 sharing_receipt_policy_change:'Restricted evidence of an expressly approved shorter wait before shipment. The checkout policy and original payment are immutable. No recipient change or payout authority.',
 sharing_profit_event:'Restricted worker events and evidence digests. Resolve subjects via the underlying split order. The member receives the projected result without raw events, provider data or audit metadata. Financial retention and legal holds apply.',
 sharing_profit_bill:'Restricted per-channel daily reconciliation totals, state and evidence digest. Merchant transfer movements retain a joint SHA-256 digest of both bill references, direction and integer cents. The API and member archives exclude these internal checks. No downloaded bill or recipient details are stored. Financial retention and legal holds apply.',
 sharing_payee:'Historical bank profile encrypted for its owner. WeChat settlement needs no bank profile. After cutover the member cannot submit or reveal a bank profile. Finance can reconcile previously locked payments without reopening bank profiles. Owner archives preserve the applicable historical record. Pending or recoverable legacy payments and legal holds can block optional erasure.',
 sharing_recovery:'Resolve the effective beneficiary via the original paid order. The finance operator is distinct from the beneficiary. An automatic WeChat offset has no human actor. Export the amount and same-owner source order, never the internal profit ID or reference. Preserve original cash, offset, tax and legal-hold evidence.',
 commerce_courier_tracking:'The shipment links the buyer via the order. Keep only the latest bound carrier time, signed time and next check; no tracking number, contact, payment or settlement proof. The member order view projects the signed observation. Order-linked retention and legal holds apply.',
 member_points_first_purchase:'Buyer owns the order. Optional invitation beneficiary is a separate member. Preserve the one-time entitlement and immutable policy reference through refunds; do not export the other member identity or erase order-linked evidence independently.',
 daily_care_record:'Member-owned daily current projection, one live record per Asia/Shanghai day. Export only nondeleted, nonsuperseded, unsuppressed owner facts. Exclude member_id, operation keys, request hash and internal visibility markers. Versioned update and recoverable deletion do not create a cycle, qualification or reward. Exact record visibility markers replay after backup restore; account closure deletes unheld facts and isolates held facts until hold release.',
 daily_care_record_revision:'Owner-scoped care revisions and original100 source facts. Snapshot/source_fact JSON contain private care data and internal operation IDs/hashes; never raw-export. Portable owner history projects care fields only and excludes deleted/suppressed records and operations. Account closure cascades unheld revisions, suppresses held records and removes revisions when the hold releases. No permanent-retention trigger or separate user permission.',
 commerce_aftersale_case:'member_id/order_id identify buyer; claim_basis, return_destination, return_tracking, reason and exception_evidence_reference are private. exception_approved_by is a separate operator. The support_conversation_id links the existing customer service thread; it is not another claim. The case and refund, receipt, inspection and inventory facts remain distinct. Never raw-export reasons, evidence references or contacts across subjects.',
 commerce_aftersale_event:'case_id identifies buyer; actor_member_id is the customer or a separately authorized operator. Notes may contain third-party data. Immutable history is not a blanket retention approval.',
 commerce_aftersale_return_instruction:'case_id identifies buyer; issued_by is a separate operator. The recipient, phone, region and address may identify a third party. Each version is immutable and must be projected to the case owner only; do not export all versions as a general member profile or delete while return/dispute duties remain.',
 commerce_shipment_tracking_snapshot:'Resolve the buyer through the current shipment and order. Keep normalized states and times. Kuaidi100 scan text, status and location may include contact details or pickup codes. Encrypt them for the specific shipment and parcel revision. Decrypt only for an authorized sync merging scans on the same parcel revision or for an active owner or authorized fulfillment detail view. Never include them in list responses, logs, public views or standalone exports. Existing transaction retention and legal holds govern the snapshot.',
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
 if(name==='sharing_profit_consent')return [
  ['sharing_profit_consent.member_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id']
 ];
 if(name==='sharing_profit_order')return [
  ['sharing_profit_order.member_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id'],
  ['sharing_profit_order.order_id -> commission_order_snapshot.order_id','commission_order_snapshot.buyer_member_id -> member.id','member.id'],
  ['sharing_profit_order.order_id -> commission_order_snapshot.order_id','commission_order_snapshot.referrer_member_id -> member.id','member.id']
 ];
 if(name==='sharing_receipt_policy_change'||name==='sharing_profit_event'||name==='sharing_officer_transfer_notice')
  return paths('sharing_profit_order').map(path=>[`${name}.order_id -> sharing_profit_order.order_id`,...path]);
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
const profitTables=new Set(['sharing_receipt_policy_change','sharing_officer_transfer_notice','sharing_profit_bill','sharing_profit_consent','sharing_profit_order','sharing_profit_event']);
const changed=new Set(['daily_care_record','daily_care_record_revision','sharing_order_reassignment','sharing_order_transfer']);
result.tables=result.tables.map(row=>{
 if(profitTables.has(row.table))return {...row,
  retention:'NECESSARY_QUALIFICATION_AND_FINANCIAL_EVIDENCE_WITH_LEGAL_HOLD; NO_AUTOMATIC_PURGE_POLICY_INFERRED',
  fullSubjectResolverStatus:allow[row.table]?'TYPED_OWNER_PROJECTION_IMPLEMENTED':'RESTRICTED_RECONCILIATION_EVIDENCE'};
 const prior=existing.get(row.table);if(!prior||changed.has(row.table))return row;
 const columns=new Set(tables.get(row.table)!.columns.map(c=>c.name));
 const exportFields=(prior.exportFields??[]).filter((field:string)=>columns.has(field));
 const update:Record<string,unknown>={};
 if(row.table==='sharing_payee'||row.table==='sharing_recovery')update.specialHandling=special[row.table];
 if(row.table==='sharing_recovery'){
  update.actorColumns=['actor_id'];
  const source='sharing_recovery.offset_profit_id -> sharing_profit_order.id';
  update.subjectPaths=[...prior.subjectPaths.filter((path:string[])=>path[0]!==source),
   [source,'sharing_profit_order.member_id -> sharing_officer.member_id','sharing_officer.member_id -> member.id','member.id']];
 }
 return {...row,...prior,...update,table:row.table,exportFields,
  excludedFields:[...columns].filter(field=>!exportFields.includes(field))};
});
const output={...reviewed,...result,productionErasureEnabled:reviewed.productionErasureEnabled,
 rules:reviewed.rules};
await writeFile('docs/privacy/subject-data-map.json',JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({tables:result.tables.length,withSubjectPaths:result.tables.filter(t=>t.subjectPaths.length).length,fullMemberExportImplemented:false}));
