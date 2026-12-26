import {collectSharingPortableData} from './sharingOfficerPrivacy.js';
import {memberCardPortableQuery} from './memberCard.js';
import {pointsPortableSpecs,pointsPortableRow} from './pointsPrivacy.js';
import {collectRewardPortableData} from './rewardPrivacy.js';
import { createDecipheriv } from 'node:crypto';
import type { AppConfig } from '@cisme/config';
import { DomainError } from '@cisme/domain';
import type { DbClient } from './db.js';
import { DeliveryAddressService } from './deliveryAddress.js';
import type { ObjectStorage } from './storage.js';
import { assertOperationActive } from './operationBudget.js';
import { returnPickupsPortableQuery, wechatReceiptPortableQuery } from './privacyPortableQueries.js';
import {careProfilePortableQuery,careProfilePortableRow} from './careOnboarding.js';

const maxCopyBytes=64*1024*1024;
type MediaRow={id:string;object_key:string;mime_type:string;size_bytes:string|null;kind:string};

export function openContact(config:AppConfig,memberId:string,row:{phone_encrypted:string;key_version:string}|undefined){
  if(!row)return null;
  if(!config.contacts.encryptionKey||row.key_version!==config.contacts.keyVersion)
    throw new DomainError('PRIVACY_EXPORT_CONTACT_KEY_UNAVAILABLE','手机号暂时无法安全读取',503);
  try{
    const bytes=Buffer.from(row.phone_encrypted,'base64');
    const decipher=createDecipheriv('aes-256-gcm',Buffer.from(config.contacts.encryptionKey,'hex'),bytes.subarray(0,12));
    decipher.setAAD(Buffer.from(memberId));
    decipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8');
  }catch{throw new DomainError('PRIVACY_EXPORT_CONTACT_UNREADABLE','手机号暂时无法安全读取',503);}
}

/** Fixed owner-scoped projections prevent future database columns or other
 * members' records from silently entering a private export. Internal keys,
 * security logs and other people's identities are intentionally excluded. */
export async function collectMemberPortableData(client:DbClient,config:AppConfig,
  addresses:DeliveryAddressService,memberId:string){
  const member=(await client.query<{id:string;display_name:string;status:string;created_at:Date;registration_completed_at:Date|null}>(
    'SELECT id,display_name,status,created_at,registration_completed_at FROM member WHERE id=$1',[memberId])).rows[0];
  if(!member||!['active','deleted'].includes(member.status))
    throw new DomainError('PRIVACY_EXPORT_MEMBER_MISSING','申请账号不可用',409);
  const contact=(await client.query<{phone_encrypted:string;key_version:string}>(
    'SELECT phone_encrypted,key_version FROM member_contact WHERE member_id=$1',[memberId])).rows[0];
  const addressRows=await addresses.exportOwned(client,memberId);
  const careProfile=(await client.query(careProfilePortableQuery,[memberId])).rows[0];
  const pointsClub:Record<string,unknown>={};
  for(const spec of pointsPortableSpecs){const rows=(await client.query(spec.sql,[memberId])).rows.map(r=>pointsPortableRow(config,addresses,spec.collection,r));pointsClub[spec.collection]=spec.single?rows[0]??null:rows;}
  const sections:Record<string,unknown>={
    sharingOfficer:await collectSharingPortableData(client,config,memberId),
    activityRewards:await collectRewardPortableData(client,config,addresses,memberId),
    pointsClub,
    account:{id:member.id,displayName:member.display_name,createdAt:member.created_at,
      membershipCard:(await client.query(memberCardPortableQuery,[memberId])).rows[0]??null,
      identity:(await client.query(`SELECT provider,app_id,openid,unionid,created_at,last_login_at FROM wechat_identity
        WHERE member_id=$1`,[memberId])).rows,
      profile:(await client.query(`SELECT wechat_handle,avatar_data_url,public_status,community_bio,community_bio_revision,completed_at,updated_at
        FROM member_profile WHERE member_id=$1`,[memberId])).rows[0]??null,
      phone:openContact(config,memberId,contact),addresses:addressRows,
      careProfile:careProfile?careProfilePortableRow(config,careProfile):null,
      careProfileChoices:(await client.query(`SELECT choice,purpose,text_version,text_snapshot,decided_at
        FROM member_care_consent_event WHERE member_id=$1 ORDER BY decided_at,id`,[memberId])).rows},
    care:{cycles:(await client.query(`SELECT id,phase,started_on,timezone,protocol_version,created_at,updated_at
        FROM care_cycle WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      dailyRecords:(await client.query(`SELECT id,care_day,version,completed_at,updated_at,timezone,protocol_version,step_codes,self_assessment
        FROM daily_care_record WHERE member_id=$1 AND suppressed_at IS NULL AND deleted_at IS NULL AND superseded_by IS NULL ORDER BY completed_at,id`,[memberId])).rows,
      dailyRecordHistory:(await client.query(`SELECT r.record_id,r.version,r.action,jsonb_build_object(
        'id',r.snapshot->'id','source',r.snapshot->'source','completedAt',r.snapshot->'completedAt',
        'timezone',r.snapshot->'timezone','protocolVersion',r.snapshot->'protocolVersion','stepCodes',r.snapshot->'stepCodes',
        'selfAssessment',r.snapshot->'selfAssessment','careDay',r.snapshot->'careDay','version',r.snapshot->'version',
        'updatedAt',r.snapshot->'updatedAt','deleted',r.snapshot->'deleted') AS record,r.recorded_at
        FROM daily_care_record_revision r JOIN daily_care_record d ON d.id=r.record_id AND d.member_id=r.member_id
        WHERE d.member_id=$1 AND d.suppressed_at IS NULL AND d.deleted_at IS NULL AND (d.superseded_by IS NULL OR EXISTS(
          SELECT 1 FROM daily_care_record head WHERE head.id=d.superseded_by AND head.member_id=d.member_id
            AND head.suppressed_at IS NULL AND head.deleted_at IS NULL AND head.superseded_by IS NULL))
        ORDER BY r.record_id,r.version`,[memberId])).rows,
      qualifications:(await client.query(`SELECT id,source,external_ref,occurred_at,created_at
        FROM qualification_fact WHERE member_id=$1 ORDER BY occurred_at,id`,[memberId])).rows,
      pauses:(await client.query(`SELECT p.cycle_id,p.reason_code,p.paused_at,p.paused_on,
        p.ended_at,p.ended_on,p.end_action,p.duration_days FROM care_cycle_pause p
        JOIN care_cycle c ON c.id=p.cycle_id WHERE c.member_id=$1
        ORDER BY p.paused_at,p.id`,[memberId])).rows,
      records:(await client.query(`SELECT r.id,r.cycle_id,r.milestone,r.due_on,r.completed_at,r.protocol_version,r.self_assessment
        FROM care_record r JOIN care_cycle c ON c.id=r.cycle_id WHERE c.member_id=$1
        ORDER BY r.completed_at,r.id`,[memberId])).rows,
      steps:(await client.query(`SELECT s.record_id,s.step_code,s.sequence,s.completed_at,s.protocol_version
        FROM care_record_step s JOIN care_record r ON r.id=s.record_id
        JOIN care_cycle c ON c.id=r.cycle_id WHERE c.member_id=$1
        ORDER BY s.record_id,s.sequence`,[memberId])).rows},
    participation:{submissions:(await client.query(`SELECT id,status,post_url,platform_account,disclosure,
        license_payload,submitted_at,created_at,updated_at FROM submission
        WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      decisions:(await client.query(`SELECT d.id,d.cycle_id,d.eligible,d.reason_code,d.decided_at
        FROM eligibility_decision d JOIN care_cycle c ON c.id=d.cycle_id
        WHERE c.member_id=$1 ORDER BY d.decided_at,d.id`,[memberId])).rows,
      tasks:(await client.query(`SELECT id,state,expires_at FROM eligibility_task
        WHERE member_id=$1 ORDER BY expires_at,id`,[memberId])).rows,
      claims:(await client.query(`SELECT id,task_id,submission_id,claimed_at FROM task_claim
        WHERE member_id=$1 ORDER BY claimed_at,id`,[memberId])).rows,
      appeals:(await client.query(`SELECT id,review_case_id,reason,status,created_at FROM appeal
        WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      rewards:(await client.query(`SELECT id,submission_id,amount,state,created_at FROM reward_claim
        WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      points:(await client.query(`SELECT id,grant_id,lot_id,entry_type,frozen_delta,
        available_delta,debt_delta,reserved_delta,used_delta,expired_delta,occurred_at FROM points_entry
        WHERE member_id=$1 ORDER BY occurred_at,id`,[memberId])).rows,
      pointBalance:(await client.query(`SELECT frozen,available,debt,reserved,updated_at FROM points_projection
        WHERE member_id=$1`,[memberId])).rows[0]??null,
      consentGrants:(await client.query(`SELECT submission_id,purpose,granted_at FROM consent_grant
        WHERE member_id=$1 ORDER BY granted_at,id`,[memberId])).rows,
      revocations:(await client.query(`SELECT r.consent_grant_id,r.reason,r.requested_at,r.processed_at
        FROM revocation_request r JOIN consent_grant g ON g.id=r.consent_grant_id
        WHERE g.member_id=$1 ORDER BY r.requested_at,r.id`,[memberId])).rows},
    commerce:{orders:(await client.query(`SELECT id,order_number,status,subtotal_cents,member_discount_cents,
        shipping_cents,total_cents,credit_tender_cents,points_spent,points_policy_version,shopping_points_multiplier,coupon_id,coupon_discount_cents,created_at,updated_at
        FROM commerce_order WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      lines:(await client.query(`SELECT l.order_id,l.line_number,l.product_name,l.sku_label,l.quantity,
        l.unit_price_cents,l.line_discount_cents,l.line_total_cents,l.credit_tender_cents
        FROM commerce_order_line l JOIN commerce_order o ON o.id=l.order_id
        WHERE o.member_id=$1 ORDER BY l.order_id,l.line_number`,[memberId])).rows,
      productReviews:(await client.query(`SELECT id,product_id,order_line_id,body,state,created_at
        FROM product_review WHERE author_member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      productReviewVotes:(await client.query(`SELECT review_id,vote,updated_at
        FROM product_review_vote WHERE member_id=$1 ORDER BY updated_at,review_id`,[memberId])).rows,
      productReviewReports:(await client.query(`SELECT review_id,created_at
        FROM product_review_report WHERE member_id=$1 ORDER BY created_at,review_id`,[memberId])).rows,
      aftersales:(await client.query(`SELECT id,order_id,kind,state,claim_basis,reason,lines,amount_cents,
        return_carrier,return_tracking,quality_result,created_at,updated_at
        FROM commerce_aftersale_case WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      refunds:(await client.query(`SELECT r.id,r.order_id,r.amount_cents,r.reason,r.state,r.created_at,r.decided_at
        FROM commerce_refund_request r JOIN commerce_order o ON o.id=r.order_id
        WHERE o.member_id=$1 ORDER BY r.created_at,r.id`,[memberId])).rows,
      paymentAttempts:(await client.query(`SELECT id,order_id,out_trade_no,amount_cents,currency,state,
        created_at,updated_at FROM commerce_payment_attempt WHERE member_id=$1
        ORDER BY created_at,id`,[memberId])).rows,
      shipments:(await client.query(`SELECT s.id,s.order_id,s.carrier_name,s.logistics_state,
        s.shipped_at,s.delivered_at,s.receipt_confirmed_at FROM commerce_shipment s
        JOIN commerce_order o ON o.id=s.order_id WHERE o.member_id=$1
        ORDER BY s.shipped_at,s.id`,[memberId])).rows,
      shipmentCorrections:(await client.query(`SELECT c.shipment_id,c.carrier_name,c.verified_at
        FROM commerce_shipment_correction c JOIN commerce_shipment s ON s.id=c.shipment_id
        JOIN commerce_order o ON o.id=s.order_id WHERE o.member_id=$1 ORDER BY c.verified_at,c.id`,[memberId])).rows,
      shipmentEvents:(await client.query(`SELECT e.shipment_id,e.event_type,e.occurred_at
        FROM commerce_shipment_event e JOIN commerce_shipment s ON s.id=e.shipment_id
        JOIN commerce_order o ON o.id=s.order_id WHERE o.member_id=$1
        ORDER BY e.occurred_at,e.id`,[memberId])).rows,
      wechatReceiptObservations:(await client.query(wechatReceiptPortableQuery,[memberId])).rows,
      aftersaleEvents:(await client.query(`SELECT e.case_id,e.action,e.note,e.from_state,e.to_state,
        e.created_at FROM commerce_aftersale_event e
        JOIN commerce_aftersale_case c ON c.id=e.case_id WHERE c.member_id=$1
        ORDER BY e.created_at,e.id`,[memberId])).rows,
      returnPickups:(await client.query(returnPickupsPortableQuery,[memberId])).rows,
      returnInstructions:(await client.query(`SELECT i.case_id,i.version,i.recipient_name,i.phone,
        i.region,i.address,i.freight_payer,i.instructions,i.issued_at
        FROM commerce_aftersale_return_instruction i
        JOIN commerce_aftersale_case c ON c.id=i.case_id WHERE c.member_id=$1
        ORDER BY i.case_id,i.version`,[memberId])).rows},
    support:{messages:(await client.query(`SELECT m.id,m.sequence,m.sender_type,m.body,m.content_type,
        m.attachment_refs,m.linked_order_id,m.order_snapshot,m.linked_case_id,
        m.return_instruction_snapshot,m.created_at
        FROM support_message m JOIN support_conversation c ON c.id=m.conversation_id
        WHERE c.member_id=$1 ORDER BY m.sequence,m.id`,[memberId])).rows},
    community:{posts:(await client.query(`SELECT id,state,visibility,published_at,created_at,updated_at
        FROM ugc_post WHERE author_member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      revisions:(await client.query(`SELECT r.post_id,r.revision,r.title,r.body,r.content_warning,r.created_at
        FROM ugc_post_revision r JOIN ugc_post p ON p.id=r.post_id
        WHERE p.author_member_id=$1 ORDER BY r.post_id,r.revision`,[memberId])).rows,
      comments:(await client.query(`SELECT id,post_id,parent_id,reply_to_id,body,state,created_at,updated_at
        FROM ugc_comment WHERE author_member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      reactions:(await client.query(`SELECT post_id,kind,created_at FROM ugc_post_reaction
        WHERE member_id=$1 ORDER BY created_at,post_id,kind`,[memberId])).rows,
      commentLikes:(await client.query(`SELECT comment_id,created_at FROM ugc_comment_like
        WHERE member_id=$1 ORDER BY created_at,comment_id`,[memberId])).rows,
      follows:(await client.query(`SELECT created_at FROM ugc_author_follow
        WHERE follower_member_id=$1 ORDER BY created_at,followed_member_id`,[memberId])).rows,
      blocks:(await client.query(`SELECT created_at FROM ugc_block_relation
        WHERE blocker_member_id=$1 ORDER BY created_at,blocked_member_id`,[memberId])).rows,
      reports:(await client.query(`SELECT id,target_type,target_id,category,description,state,
        created_at,updated_at FROM ugc_report WHERE reporter_member_id=$1
        ORDER BY created_at,id`,[memberId])).rows},
    editorial:{articles:(await client.query(`SELECT id,external_ref,author_display_name,publisher_id,title,excerpt,body,
        source_url,authorization_ref,media,content_sha256,status,version,published_at,created_at,updated_at
        FROM editorial_article WHERE author_member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      publicationEvidence:(await client.query(`SELECT r.article_id,r.version,r.content_sha256,r.action,
        r.authorization_sha256,r.rights_sha256,r.created_at FROM editorial_article_revision r JOIN editorial_article a ON a.id=r.article_id
        WHERE a.author_member_id=$1 OR r.actor_member_id=$1 ORDER BY r.article_id,r.version`,[memberId])).rows,
      reactions:(await client.query(`SELECT post_id,kind,created_at FROM community_reaction
        WHERE member_id=$1 AND post_id LIKE 'editorial:%' ORDER BY created_at,post_id,kind`,[memberId])).rows,
      follows:(await client.query(`SELECT author_id,created_at FROM community_follow
        WHERE member_id=$1 ORDER BY created_at,author_id`,[memberId])).rows,
      comments:(await client.query(`SELECT id,article_id,parent_id,reply_to_id,body,state,version,created_at,updated_at
        FROM editorial_comment WHERE author_member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      commentLikes:(await client.query(`SELECT comment_id,created_at FROM editorial_comment_like
        WHERE member_id=$1 ORDER BY created_at,comment_id`,[memberId])).rows,
      commentReports:(await client.query(`SELECT id,comment_id,category,description,state,created_at,updated_at
        FROM editorial_comment_report WHERE reporter_member_id=$1 ORDER BY created_at,id`,[memberId])).rows},
    membership:{state:(await client.query(`SELECT state,effective_at,expires_at,updated_at
        FROM commercial_membership WHERE member_id=$1`,[memberId])).rows[0]??null,
      referralCode:(await client.query(`SELECT code,state,created_at,disabled_at
        FROM commercial_referral_code WHERE member_id=$1`,[memberId])).rows[0]??null,
      referralReceived:(await client.query(`SELECT confirmed_at FROM commercial_referral_relation
        WHERE referred_member_id=$1`,[memberId])).rows[0]??null,
      referralSent:(await client.query(`SELECT confirmed_at FROM commercial_referral_relation
        WHERE referrer_member_id=$1 ORDER BY confirmed_at`,[memberId])).rows,
      shares:(await client.query(`SELECT id,share_id,target_type,target_ref,state,created_at,expires_at
        FROM share_link WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      commission:(await client.query(`SELECT id,kind,amount_cents,occurred_at
        FROM effective_commission_ledger_entry WHERE referrer_member_id=$1 ORDER BY occurred_at,id`,[memberId])).rows,
      settlementRequests:(await client.query(`SELECT id,amount_cents,state,created_at,decided_at,finalized_at
        FROM commission_settlement_request WHERE member_id=$1 ORDER BY created_at,id`,[memberId])).rows,
      creditConversions:(await client.query(`SELECT id,gross_cents,withholding_cents,credit_cents,
        state,created_at,cancelled_at FROM commission_credit_conversion WHERE member_id=$1
        ORDER BY created_at,id`,[memberId])).rows,
      shoppingCredit:(await client.query(`SELECT e.id,e.kind,e.amount_cents,e.purchase_order_id,e.occurred_at
        FROM commission_credit_entry e JOIN commission_credit_source s ON s.id=e.source_id
        JOIN commission_credit_conversion c ON c.id=s.conversion_id
        WHERE c.member_id=$1 ORDER BY e.occurred_at,e.id`,[memberId])).rows},
    rights:{requests:(await client.query(`SELECT id,kind,message,scope_code,target_ref,status,response,
        resolution_code,created_at,completed_at FROM privacy_request WHERE member_id=$1
        ORDER BY created_at,id`,[memberId])).rows,
      consents:(await client.query(`SELECT purpose_code,document_type,document_version,scope,
        status,granted_at,withdrawn_at FROM consent_receipt WHERE member_id=$1
        ORDER BY granted_at,id`,[memberId])).rows,
      memberReplies:(await client.query(`SELECT r.privacy_request_id,r.body,r.created_at
        FROM privacy_request_member_reply r JOIN privacy_request p ON p.id=r.privacy_request_id
        WHERE p.member_id=$1 ORDER BY r.created_at,r.id`,[memberId])).rows,
      operatorReplies:(await client.query(`SELECT r.privacy_request_id,r.body,r.created_at
        FROM privacy_request_operator_reply r JOIN privacy_request p ON p.id=r.privacy_request_id
        WHERE p.member_id=$1 ORDER BY r.created_at,r.id`,[memberId])).rows}
  };
  const orderAddresses=(await client.query<{order_id:string;encrypted_payload:string;payload_hmac:string;key_version:string}>(
    `SELECT a.order_id,a.encrypted_payload,a.payload_hmac,a.key_version FROM commerce_order_address a
      JOIN commerce_order o ON o.id=a.order_id WHERE o.member_id=$1 ORDER BY a.order_id`,[memberId])).rows;
  (sections.commerce as Record<string,unknown>).deliveryAddresses=orderAddresses.map(row=>({orderId:row.order_id,
    address:addresses.openOrderSnapshot(memberId,row.order_id,row.encrypted_payload,row.payload_hmac,row.key_version)}));
  const uploaded=(await client.query<MediaRow>(`SELECT m.id::text,m.object_key,m.mime_type,m.size_bytes,'member_upload' AS kind
    FROM media_object m WHERE m.upload_state='uploaded' AND m.deleted_at IS NULL AND (
      EXISTS(SELECT 1 FROM submission s WHERE s.id=m.submission_id AND s.member_id=$1)
      OR EXISTS(SELECT 1 FROM support_conversation c WHERE c.id=m.support_conversation_id AND c.member_id=$1))
    UNION ALL SELECT id::text,object_key,mime_type,size_bytes,'community_upload' AS kind
      FROM ugc_media_asset WHERE owner_member_id=$1 AND state IN ('uploaded','scanning','approved','rejected')
    UNION ALL SELECT a.id::text||':'||(asset.value->>'sha256'),asset.value->>'objectKey',COALESCE(asset.value->>'mimeType','image/webp'),
      (asset.value->>'bytes')::bigint,'editorial_derived'
      FROM editorial_article a CROSS JOIN LATERAL jsonb_array_elements(a.media) m(value)
      CROSS JOIN LATERAL (SELECT m.value UNION ALL SELECT m.value->'poster' WHERE m.value->>'mediaType'='video') asset(value)
      WHERE a.author_member_id=$1
    ORDER BY id`,[memberId])).rows;
  const uploadedIds=new Set(uploaded.map(row=>row.id));
  const referenced=new Set<string>();
  for(const row of (sections.support as {messages:Array<{attachment_refs:unknown}>}).messages){
    if(Array.isArray(row.attachment_refs))for(const id of row.attachment_refs)
      if(typeof id==='string')referenced.add(id);
  }
  // A historical attachment reference may outlive its object row. Do not
  // report the subject copy complete merely because the media query omitted it.
  const missingMedia=[...referenced].filter(id=>!uploadedIds.has(id)).map(id=>({id,kind:'member_upload',
    mimeType:'application/octet-stream',reason:'stored_copy_unavailable'}));
  return {sections,uploaded,missingMedia};
}

/** Object storage calls happen after the short database snapshot has closed.
 * An unavailable owned asset is reported explicitly and never makes the rest
 * of the subject's readable information disappear. */
export async function materializeMemberPortableData(snapshot:Awaited<ReturnType<typeof collectMemberPortableData>>,
  storage:ObjectStorage){
  const {sections,uploaded,missingMedia}=snapshot;
  const media:Array<{id:string;kind:string;mimeType:string;base64:string}>=[];
  const unavailableMedia:Array<{id:string;kind:string;mimeType:string;reason:string}>=[...missingMedia];
  let mediaBytes=0;
  for(const row of uploaded){
    assertOperationActive();
    if(row.mime_type==='video/mp4'){
      unavailableMedia.push({id:row.id,kind:row.kind,mimeType:row.mime_type,reason:'video_requires_separate_copy'});
      continue;
    }
    const remaining=maxCopyBytes/2-mediaBytes;
    if(remaining<=0||(row.size_bytes!==null&&Number(row.size_bytes)>remaining)){
      unavailableMedia.push({id:row.id,kind:row.kind,mimeType:row.mime_type,reason:'inline_copy_size_limit'});continue;
    }
    try{
      const source=await storage.read(row.object_key,remaining);
      if(source.bytes.byteLength>remaining){
        unavailableMedia.push({id:row.id,kind:row.kind,mimeType:row.mime_type,reason:'inline_copy_size_limit'});continue;
      }
      mediaBytes+=source.bytes.byteLength;
      media.push({id:row.id,kind:row.kind,mimeType:source.mimeType,base64:Buffer.from(source.bytes).toString('base64')});
    }catch(error){
      unavailableMedia.push({id:row.id,kind:row.kind,mimeType:row.mime_type,
        reason:error instanceof DomainError&&error.code==='STORAGE_READ_LIMIT_EXCEEDED'
          ?'inline_copy_size_limit':'stored_copy_unavailable'});
    }
  }
  sections.media=media;
  const bytes=Buffer.from(JSON.stringify({schema:'cisme.member.portable.v1',generatedAt:new Date().toISOString(),sections,
    unavailableMedia}),'utf8');
  if(bytes.length>maxCopyBytes)throw new DomainError('PRIVACY_EXPORT_TOO_LARGE','数据副本超出单次下载上限',409);
  return {bytes,complete:unavailableMedia.length===0,sectionNames:Object.keys(sections),unavailableMedia};
}
