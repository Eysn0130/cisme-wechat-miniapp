import { directPublicationIntentSql } from "./ugcDirectPublication.js";
import { requireActiveUploadOwner } from "./uploadAuthority.js";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { AppConfig } from "@cisme/config";
import { DomainError } from "@cisme/domain";
import { transaction, type DbClient } from "./db.js";
import { AuthorityService, requireActiveMemberWithClient } from "./authority.js";
import { communityAuthors, publishedPostAuthors } from "./memberProfile.js";
import { memberDisplayIdentities } from "./displayIdentity.js";
import { validateGatewayUpload, type ObjectStorage } from "./storage.js";
import { pendingReviewRevisionSql, reviewableRevisionSql } from "./ugcVisibility.js";
import { finishPage, pageLimit, pageScope, readPageCursor } from "./keysetPage.js";
import {featuredPostSql,featureCommunityPost} from './communityCuration.js';
import type { UgcSafetyService } from "./ugcSafety.js";

const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const keyPattern=/^[A-Za-z0-9._:-]{8,200}$/;
const mediaMimes=new Set(["image/jpeg","image/png","image/webp"]);
const chunkBytes=512*1024;
function member(value:string|undefined):string{if(!value)throw new DomainError("AUTH_REQUIRED","请先登录后继续",401);return value;}
function uuid(value:unknown):string{if(typeof value!=="string"||!uuidPattern.test(value))throw new DomainError("UGC_ID_INVALID","内容编号无效",422);return value;}
function key(value:unknown):string{if(typeof value!=="string"||!keyPattern.test(value))throw new DomainError("UGC_REQUEST_KEY_INVALID","提交编号无效",422);return value;}
function reason(value:unknown):string{const text=typeof value==="string"?value.trim():"";if(text.length<4||text.length>500)throw new DomainError("UGC_REVIEW_REASON_INVALID","请填写 4–500 字的处理依据",422);return text;}
function positiveVersion(value:unknown):number{if(!Number.isSafeInteger(value)||Number(value)<1)throw new DomainError("UGC_VERSION_INVALID","请刷新内容后重试",422);return Number(value);}
function cleanText(value:unknown,max:number,label:string):string|null{
  if(value==null||value==="")return null;
  if(typeof value!=="string")throw new DomainError("UGC_CONTENT_INVALID",`${label}格式无效`,422);
  const text=value.trim();if(!text)return null;
  if(Array.from(text).length>max||/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text))throw new DomainError("UGC_CONTENT_INVALID",`${label}超过长度或包含无效字符`,422);
  return text;
}
function mediaIds(value:unknown):string[]{
  if(!Array.isArray(value)||value.length>9)throw new DomainError("UGC_MEDIA_INVALID","最多选择 9 张图片",422);
  const ids=value.map(uuid);if(new Set(ids).size!==ids.length)throw new DomainError("UGC_MEDIA_INVALID","请移除重复图片",422);return ids;
}
type DraftInput={rewardKind?:unknown;experienceProductCode?:unknown;experienceDays?:unknown;title?:unknown;body?:unknown;mediaIds?:unknown;aiUsage?:unknown;rightsConfirmed?:unknown;publicConsentConfirmed?:unknown;expectedVersion?:unknown};
function ownWorkflowState(post:{state:string;published_revision:number|null;current_revision:number;moderation_state:string;direct_publication?:boolean}):string{
  if(post.state==="hidden"||post.state==="deleted")return post.state;
  if(post.current_revision!==post.published_revision){
    if(post.moderation_state==="approved")return "awaiting_publication";
    if(post.moderation_state==="pending")return post.direct_publication===true?"pending_review":"awaiting_publication";
    if(post.moderation_state==="rejected")return "rejected";
    return "draft";
  }
  return post.state;
}
const ownWorkflowStateSql=`CASE WHEN p.state IN ('hidden','deleted') THEN p.state
  WHEN p.current_revision IS DISTINCT FROM p.published_revision THEN
    CASE r.moderation_state WHEN 'approved' THEN 'awaiting_publication' WHEN 'pending' THEN
      CASE WHEN ${directPublicationIntentSql} THEN 'pending_review' ELSE 'awaiting_publication' END
      WHEN 'rejected' THEN 'rejected' ELSE 'draft' END
  ELSE p.state END`;

export class FormalUgcService{
  constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly storage:ObjectStorage,private readonly authority:AuthorityService){}

  async publicEnabled():Promise<boolean>{
    if(!this.config.ugcGoLiveGate)return false;
    const result=await this.pool.query(`SELECT 1 FROM emergency_switch s WHERE s.key='community' AND s.enabled
      AND EXISTS(SELECT 1 FROM ugc_go_live_approval a WHERE a.revoked_at IS NULL AND a.signed_at<=now() AND a.expires_at>now())`);
    return Boolean(result.rowCount);
  }
  private async requirePublicGate(client:DbClient){
    if(!this.config.ugcGoLiveGate)throw new DomainError("UGC_GO_LIVE_GATE_CLOSED","社区公开发布尚未开放，可先保存草稿",503);
    // Acquire content/authority locks first, then the switch and one approval.
    // Gate changes can complete while a writer is waiting for its post; once
    // validated, these share locks serialize revocation until this write ends.
    const enabled=(await client.query("SELECT enabled FROM emergency_switch WHERE key='community' FOR SHARE")).rows[0]?.enabled;
    const approval=enabled?(await client.query<{expires_at:Date}>(`SELECT expires_at FROM ugc_go_live_approval
      WHERE revoked_at IS NULL AND signed_at<=clock_timestamp() AND expires_at>clock_timestamp()
      ORDER BY expires_at DESC,id LIMIT 1 FOR SHARE`)).rows[0]:null;
    const current=approval&&(await client.query<{valid:boolean}>("SELECT $1::timestamptz>clock_timestamp() AS valid",[approval.expires_at])).rows[0]?.valid;
    if(!current)throw new DomainError("UGC_GO_LIVE_GATE_CLOSED","社区公开发布尚未开放，可先保存草稿",503);
  }

  async createDraft(memberId:string|undefined,requestKey:unknown){
    const owner=member(memberId),clientKey=key(requestKey);
    return transaction(this.pool,async client=>{
      const account=await client.query("SELECT 1 FROM member WHERE id=$1 AND status='active' FOR SHARE",[owner]);
      if(!account.rowCount)throw new DomainError("MEMBER_NOT_ACTIVE","账号暂不可发布",403);
      const existing=(await client.query("SELECT id FROM ugc_post WHERE author_member_id=$1 AND client_request_key=$2",[owner,clientKey])).rows[0];
      if(existing)return this.readOwnWithClient(client,owner,existing.id);
      const id=randomUUID();
      const inserted=await client.query(`INSERT INTO ugc_post(id,author_member_id,client_request_key) VALUES($1,$2,$3)
        ON CONFLICT(author_member_id,client_request_key) DO NOTHING RETURNING id`,[id,owner,clientKey]);
      if(!inserted.rowCount){
        const replay=(await client.query("SELECT id FROM ugc_post WHERE author_member_id=$1 AND client_request_key=$2",[owner,clientKey])).rows[0];
        return this.readOwnWithClient(client,owner,replay.id);
      }
      await client.query(`INSERT INTO ugc_post_revision(post_id,revision,created_by_member_id,title,body,ai_usage,rights_confirmed,public_consent_confirmed)
        VALUES($1,1,$2,NULL,NULL,'unknown',false,false)`,[id,owner]);
      return this.readOwnWithClient(client,owner,id);
    });
  }

  async saveDraft(memberId:string|undefined,postId:string,input:DraftInput){
    const owner=member(memberId),id=uuid(postId),expected=positiveVersion(input.expectedVersion);
    const title=cleanText(input.title,120,"标题"),body=cleanText(input.body,5000,"正文"),images=mediaIds(input.mediaIds??[]);
    // Older clients may still supply this immutable revision metadata. The
    // consumer editor no longer collects an AI declaration; omission must not
    // become a fabricated 'none' choice or erase a previously stored value.
    if(input.aiUsage!==undefined&&!["none","assisted","generated","unknown"].includes(String(input.aiUsage)))
      throw new DomainError("UGC_METADATA_INVALID","内容元数据无效，请刷新后重试",422);
    if((input.rightsConfirmed!==undefined&&typeof input.rightsConfirmed!=="boolean")
      ||(input.publicConsentConfirmed!==undefined&&typeof input.publicConsentConfirmed!=="boolean"))
      throw new DomainError("UGC_METADATA_INVALID","内容元数据无效，请刷新后重试",422);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 AND author_member_id=$2 FOR UPDATE",[id,owner])).rows[0];
      if(!post)throw new DomainError("UGC_POST_NOT_FOUND","草稿不存在或不属于当前账号",404);
      if(!["draft","rejected","published","pending_review"].includes(post.state))throw new DomainError("UGC_POST_LOCKED","当前内容不能编辑",409);
      if(post.version!==expected)throw new DomainError("UGC_VERSION_CONFLICT","草稿已更新，请重新加载后核对",409);
      const current=(await client.query("SELECT moderation_state,ai_usage,reward_kind,experience_product_code,experience_days FROM ugc_post_revision WHERE post_id=$1 AND revision=$2",[id,post.current_revision])).rows[0];
      const aiUsage=input.aiUsage??current?.ai_usage??"unknown";
      const rewardKind=input.rewardKind??current?.reward_kind??'original',productCode=input.experienceProductCode===undefined?current?.experience_product_code:input.experienceProductCode,days=input.experienceDays===undefined?current?.experience_days:input.experienceDays;
      if(!['original','experience'].includes(String(rewardKind))||productCode!=null&&(typeof productCode!=='string'||!/^[a-z0-9][a-z0-9-]{2,63}$/.test(productCode))||days!=null&&(!Number.isInteger(days)||Number(days)<1||Number(days)>36500))throw new DomainError('UGC_EXPERIENCE_INVALID','请核对关联商品和使用天数',422);
      if(productCode&&!(await client.query('SELECT 1 FROM catalog_product WHERE code=$1 AND qualification_status=\'eligible\'',[productCode])).rowCount)throw new DomainError('UGC_EXPERIENCE_PRODUCT_INVALID','关联商品暂不可用',422);
      if(images.length){const owned=await client.query(`SELECT id FROM ugc_media_asset WHERE id=ANY($1::uuid[]) AND owner_member_id=$2
        AND source_post_id=$3 AND state IN ('uploaded','scanning','approved')
        AND (bound_post_id IS NULL OR bound_post_id=$3) FOR UPDATE`,[images,owner,id]);
        if(owned.rowCount!==images.length)throw new DomainError("UGC_MEDIA_NOT_READY","有图片尚未上传完成或不属于这篇内容",409);}
      const revision=post.current_revision+1;
      await client.query(`INSERT INTO ugc_post_revision(post_id,revision,created_by_member_id,title,body,ai_usage,rights_confirmed,public_consent_confirmed,reward_kind,experience_product_code,experience_days)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[id,revision,owner,title,body,aiUsage,input.rightsConfirmed??false,input.publicConsentConfirmed??false,rewardKind,rewardKind==='experience'?productCode??null:null,rewardKind==='experience'?days??null:null]);
      for(let position=0;position<images.length;position+=1)await client.query(`INSERT INTO ugc_post_media(post_id,revision,media_asset_id,position)
        VALUES($1,$2,$3,$4)`,[id,revision,images[position],position]);
      await client.query(`UPDATE ugc_post SET current_revision=$2,version=version+1,
        state=CASE WHEN published_revision IS NOT NULL AND state='published' THEN 'published' ELSE 'draft' END,
        visibility=CASE WHEN published_revision IS NOT NULL AND state='published' THEN 'public' ELSE 'private' END,
        updated_at=now() WHERE id=$1`,[id,revision]);
      return this.readOwnWithClient(client,owner,id);
    });
  }

  async submit(memberId:string|undefined,postId:string,expectedVersion:unknown){
    const owner=member(memberId),id=uuid(postId),expected=positiveVersion(expectedVersion);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 AND author_member_id=$2 FOR UPDATE",[id,owner])).rows[0];
      if(!post)throw new DomainError("UGC_POST_NOT_FOUND","草稿不存在或不属于当前账号",404);
      if(!["draft","published"].includes(post.state)||post.version!==expected||post.current_revision===post.published_revision)
        throw new DomainError("UGC_VERSION_CONFLICT","草稿或发布状态已变化，请刷新后重试",409);
      const revision=(await client.query(`SELECT moderation_state,title,body,rights_confirmed,public_consent_confirmed
        FROM ugc_post_revision WHERE post_id=$1 AND revision=$2`,[id,post.current_revision])).rows[0];
      if(revision?.moderation_state!=="unreviewed")throw new DomainError("UGC_VERSION_CONFLICT","当前版本正在发布，请刷新后重试",409);
      const media=await client.query(`SELECT a.state,a.owner_member_id,a.source_post_id,a.bound_post_id FROM ugc_post_media b JOIN ugc_media_asset a ON a.id=b.media_asset_id
        WHERE b.post_id=$1 AND b.revision=$2 FOR SHARE OF a`,[id,post.current_revision]);
      if(!revision.body?.trim()&&!media.rowCount)throw new DomainError("UGC_CONTENT_REQUIRED","请填写正文或添加至少一张图片",422);
      if((media.rowCount??0)>9)throw new DomainError("UGC_MEDIA_INVALID","最多选择 9 张图片",422);
      if(media.rows.some(row=>row.owner_member_id!==owner||row.source_post_id!==id||row.bound_post_id!==id))
        throw new DomainError("UGC_MEDIA_NOT_READY","有图片不属于这篇内容，请重新核对",409);
      if(media.rows.some(row=>!["uploaded","scanning","approved"].includes(row.state)))throw new DomainError("UGC_MEDIA_NOT_READY","图片尚未完成上传，请稍后重试",409);
      await this.requirePublicGate(client);
      // The authenticated submit action records this version's public intent.
      // Append a new snapshot instead of rewriting immutable draft/history
      // declarations or inventing a rights confirmation.
      const submittedRevision=post.current_revision+1;
      await client.query(`INSERT INTO ugc_post_revision(post_id,revision,created_by_member_id,title,body,content_warning,
        ai_usage,rights_confirmed,public_consent_confirmed,moderation_state,reward_kind,experience_product_code,experience_days)
        SELECT post_id,$2,created_by_member_id,title,body,content_warning,ai_usage,rights_confirmed,true,'pending',reward_kind,experience_product_code,experience_days
        FROM ugc_post_revision WHERE post_id=$1 AND revision=$3`,[id,submittedRevision,post.current_revision]);
      await client.query(`INSERT INTO ugc_post_media(post_id,revision,media_asset_id,position,alt_text)
        SELECT post_id,$2,media_asset_id,position,alt_text FROM ugc_post_media WHERE post_id=$1 AND revision=$3`,
        [id,submittedRevision,post.current_revision]);
      await client.query(`UPDATE ugc_post SET state=CASE WHEN published_revision IS NULL THEN 'pending_review' ELSE 'published' END,
        current_revision=$2,version=version+1,updated_at=now() WHERE id=$1`,[id,submittedRevision]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
        VALUES($1,'ugc.post_submitted','ugc_post',$2,'USER_SUBMITTED',$3,gen_random_uuid()::text)`,[`member:${owner}`,id,
        {revision:submittedRevision,sourceRevision:post.current_revision,newRevision:submittedRevision,
          publicConsentConfirmed:true,publicConsentSource:"publish_action",directPublication:true}]);
      return this.readOwnWithClient(client,owner,id);
    });
  }

  async authorizeMedia(memberId:string|undefined,postId:string,input:{mimeType?:unknown;maxBytes?:unknown;baseUrl:string}){
    if(this.config.objectStorage.driver==="s3")
      throw new DomainError("UGC_DIRECT_UPLOAD_UNSAFE","当前图片存储尚不能保证上传后不可覆盖，请稍后重试",503);
    const owner=member(memberId),id=uuid(postId),mimeType=input.mimeType,size=Number(input.maxBytes);
    if(typeof mimeType!=="string"||!mediaMimes.has(mimeType)||!Number.isInteger(size)||size<1||size>10*1024*1024)
      throw new DomainError("UGC_MEDIA_INVALID","请选择小于 10MB 的 JPG、PNG 或 WEBP 图片",422);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const post=(await client.query("SELECT state FROM ugc_post WHERE id=$1 AND author_member_id=$2 FOR SHARE",[id,owner])).rows[0];
      if(!post||!["draft","rejected","published"].includes(post.state))throw new DomainError("UGC_POST_LOCKED","当前内容不能添加图片",409);
      const switchRow=await client.query("SELECT 1 FROM emergency_switch WHERE key='uploads' AND enabled");
      if(!switchRow.rowCount)throw new DomainError("UPLOADS_PAUSED","图片上传暂时不可用，请稍后重试",503);
      const mediaId=randomUUID(),objectKey=`ugc/${owner}/${id}/${mediaId}`;
      await client.query(`INSERT INTO ugc_media_asset(id,owner_member_id,source_post_id,kind,object_key,mime_type,authorization_expires_at,authorized_max_bytes)
        VALUES($1,$2,$3,'image',$4,$5,$6,$7)`,[mediaId,owner,id,objectKey,mimeType,new Date(Date.now()+10*60_000),size]);
      return this.storage.authorize({mediaId,objectKey,mimeType,maxBytes:size,baseUrl:input.baseUrl,now:new Date()});
    });
  }

  async ownsAuthorizedUpload(mediaId:string):Promise<{id:string;object_key:string}|null>{
    const result=await this.pool.query<{id:string;object_key:string}>("SELECT id,object_key FROM ugc_media_asset WHERE id=$1 AND state='authorized' AND authorization_expires_at>now()",[uuid(mediaId)]);
    return result.rows[0]??null;
  }
  private async lockUploadSource(client:DbClient,mediaId:string){
    // Same post -> asset lock order as completeMedia/submit. A deleted or
    // submitted source revokes an unused capability even before its expiry.
    const post=(await client.query(`SELECT p.state FROM ugc_post p JOIN ugc_media_asset a
      ON a.source_post_id=p.id AND a.owner_member_id=p.author_member_id
      WHERE a.id=$1 FOR SHARE OF p`,[mediaId])).rows[0];
    if(!post||!["draft","rejected","published"].includes(post.state))
      throw new DomainError("UGC_POST_LOCKED","当前内容不能继续上传图片",409);
    const uploads=await client.query("SELECT 1 FROM emergency_switch WHERE key='uploads' AND enabled FOR SHARE");
    if(!uploads.rowCount)throw new DomainError("UPLOADS_PAUSED","图片上传暂时不可用，请稍后重试",503);
  }
  async gatewayUpload(mediaId:string,input:{token:string;bytes:Uint8Array;mimeType:string}){
    const id=uuid(mediaId);
    if(!this.storage.writeGatewayObject)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片上传入口不可用",404);
    return transaction(this.pool,async client=>{
      await this.lockUploadSource(client,id);
      // Hold the same asset lock used by completeMedia. Once a checksum is
      // finalized, even a still-valid gateway token cannot overwrite bytes.
      const row=(await client.query(`SELECT id,object_key,state,authorization_expires_at,owner_member_id FROM ugc_media_asset
        WHERE id=$1 FOR UPDATE`,[id])).rows[0];
      if(!row||row.state!=="authorized"||new Date(row.authorization_expires_at)<=new Date())
        throw new DomainError("UGC_MEDIA_NOT_FOUND","图片上传授权不存在或已过期",404);
      await requireActiveUploadOwner(client,row.owner_member_id);
      const stored=await this.storage.writeGatewayObject!({token:input.token,mediaId:id,objectKey:row.object_key,
        bytes:input.bytes,mimeType:input.mimeType,now:new Date()});
      return {mediaId:id,bytes:stored.bytes,uploaded:true};
    });
  }
  async chunkMedia(mediaId:string,input:{token?:unknown;index?:unknown;totalBytes?:unknown;base64?:unknown}){
    const id=uuid(mediaId),token=input.token,base64=input.base64,total=Number(input.totalBytes),index=Number(input.index);
    if(typeof token!=="string"||typeof base64!=="string"||base64.length>699052||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64))
      throw new DomainError("UGC_CHUNK_INVALID","图片分块格式无效",422);
    const bytes=Buffer.from(base64,"base64"),count=Math.ceil(total/chunkBytes);
    if(!Number.isSafeInteger(total)||total<1||total>10*1024*1024||!Number.isSafeInteger(index)||index<0||index>=count||
      bytes.length!==(index===count-1?total-index*chunkBytes:chunkBytes))
      throw new DomainError("UGC_CHUNK_INVALID","图片分块大小或顺序无效",422);
    return transaction(this.pool,async client=>{
      await this.lockUploadSource(client,id);
      const asset=(await client.query("SELECT * FROM ugc_media_asset WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!asset||asset.state!=="authorized"||new Date(asset.authorization_expires_at)<=new Date())
        throw new DomainError("UGC_MEDIA_EXPIRED","图片上传授权已过期",409);
      await requireActiveUploadOwner(client,asset.owner_member_id);
      const claims=validateGatewayUpload({token,mediaId:id,objectKey:asset.object_key,mimeType:asset.mime_type,
        bytes:new Uint8Array(1),now:new Date()},this.config.objectStorage.uploadTokenSecret);
      if(total>claims.maxBytes||total>asset.authorized_max_bytes)throw new DomainError("UGC_MEDIA_MISMATCH","图片超出授权大小",422);
      const hash=createHash("sha256").update(token).digest("hex");
      if(index===0)await client.query("DELETE FROM ugc_upload_chunk WHERE media_id=$1 AND (token_hash<>$2 OR expires_at<=now())",[id,hash]);
      else {const previous=await client.query(`SELECT 1 FROM ugc_upload_chunk WHERE media_id=$1 AND chunk_index=$2
        AND token_hash=$3 AND total_bytes=$4 AND expires_at>now()`,[id,index-1,hash,total]);
        if(!previous.rowCount)throw new DomainError("UGC_CHUNK_ORDER_INVALID","请按顺序重试上传",409);}
      const existing=(await client.query("SELECT bytes,total_bytes,token_hash FROM ugc_upload_chunk WHERE media_id=$1 AND chunk_index=$2",[id,index])).rows[0];
      if(existing&&(!existing.bytes.equals(bytes)||existing.total_bytes!==total||existing.token_hash!==hash))
        throw new DomainError("UGC_CHUNK_CONFLICT","重试的图片内容发生变化，请重新选择",409);
      await client.query(`INSERT INTO ugc_upload_chunk(media_id,chunk_index,token_hash,total_bytes,bytes,expires_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[id,index,hash,total,bytes,new Date(claims.expires)]);
      return {received:index,count};
    });
  }
  async finishMedia(mediaId:string,token:unknown){
    const id=uuid(mediaId);
    if(typeof token!=="string")throw new DomainError("UGC_UPLOAD_TOKEN_INVALID","缺少图片上传授权",401);
    const hash=createHash("sha256").update(token).digest("hex");
    const chunks=await this.pool.query(`SELECT chunk_index,total_bytes,bytes FROM ugc_upload_chunk
      WHERE media_id=$1 AND token_hash=$2 AND expires_at>now() ORDER BY chunk_index`,[id,hash]);
    const total=chunks.rows[0]?.total_bytes,count=Math.ceil(total/chunkBytes);
    if(!total||chunks.rows.length!==count||chunks.rows.some((row,index)=>row.chunk_index!==index||row.total_bytes!==total))
      throw new DomainError("UGC_UPLOAD_INCOMPLETE","图片尚未完整上传",409);
    const bytes=Buffer.concat(chunks.rows.map(row=>row.bytes));
    if(bytes.length!==total)throw new DomainError("UGC_UPLOAD_INCOMPLETE","图片大小不一致",409);
    const asset=await this.pool.query("SELECT mime_type FROM ugc_media_asset WHERE id=$1 AND state='authorized'",[id]);
    if(!asset.rowCount)throw new DomainError("UGC_MEDIA_EXPIRED","图片上传授权已失效",409);
    return this.gatewayUpload(id,{token,bytes,mimeType:asset.rows[0].mime_type});
  }
  async completeMedia(memberId:string|undefined,postId:string,mediaId:string){
    const owner=member(memberId),id=uuid(postId),assetId=uuid(mediaId);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const post=await client.query("SELECT 1 FROM ugc_post WHERE id=$1 AND author_member_id=$2 AND state IN ('draft','rejected','published') FOR SHARE",[id,owner]);
      if(!post.rowCount)throw new DomainError("UGC_POST_LOCKED","当前内容不能完成图片上传",409);
      const asset=(await client.query(`SELECT * FROM ugc_media_asset WHERE id=$1 AND owner_member_id=$2
        AND source_post_id=$3 AND (bound_post_id IS NULL OR bound_post_id=$3) FOR UPDATE`,[assetId,owner,id])).rows[0];
      if(!asset)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片不存在或不属于当前内容",404);
      if(["uploaded","scanning","approved"].includes(asset.state))return {id:assetId,state:asset.state};
      if(asset.state!=="authorized"||new Date(asset.authorization_expires_at)<=new Date())throw new DomainError("UGC_MEDIA_EXPIRED","图片上传授权已过期，请重新选择",409);
      const stored=await this.storage.verify(asset.object_key);
      if(stored.bytes<1||stored.bytes>asset.authorized_max_bytes||stored.detectedMime!==asset.mime_type)
        throw new DomainError("UGC_MEDIA_MISMATCH","图片大小或格式与选择时不同，请重新上传",422);
      const sha256=Buffer.from(stored.checksumBase64,"base64").toString("hex");
      await client.query(`UPDATE ugc_media_asset SET state='uploaded',size_bytes=$2,sha256=$3,uploaded_at=now(),updated_at=now()
        WHERE id=$1`,[assetId,stored.bytes,sha256]);
      return {id:assetId,state:"uploaded"};
    });
  }

  private async readOwnWithClient(client:DbClient,owner:string,id:string){
    const post=(await client.query(`SELECT p.id,p.state,p.visibility,p.current_revision,p.published_revision,p.version,p.updated_at,r.title,r.body,r.ai_usage,
      r.rights_confirmed,r.public_consent_confirmed,r.moderation_state,r.reward_kind,r.experience_product_code,r.experience_days,
      ${directPublicationIntentSql} AS direct_publication
      FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.current_revision
      WHERE p.id=$1 AND p.author_member_id=$2`,[id,owner])).rows[0];
    if(!post)throw new DomainError("UGC_POST_NOT_FOUND","内容不存在或不属于当前账号",404);
    const media=await client.query(`SELECT a.id,a.state,b.position FROM ugc_post_media b JOIN ugc_media_asset a ON a.id=b.media_asset_id
      WHERE b.post_id=$1 AND b.revision=$2 ORDER BY b.position`,[id,post.current_revision]);
    const review=await client.query(`SELECT decision,reason,created_at FROM ugc_post_review_action
      WHERE post_id=$1 AND revision=$2 ORDER BY created_at DESC LIMIT 1`,[id,post.current_revision]);
    const hidden=post.state==="hidden"?(await client.query(`SELECT reason,created_at FROM ugc_post_review_action
      WHERE post_id=$1 AND decision='hide' ORDER BY created_at DESC LIMIT 1`,[id])).rows[0]:null;
    const hiddenPublished=post.state==="hidden"?(await client.query(`SELECT title,body FROM ugc_post_revision
      WHERE post_id=$1 AND revision=$2`,[id,post.published_revision])).rows[0]:null;
    const appeal=post.state==="hidden"?(await client.query(`SELECT id,state,reason,decision_code,decision_reason,created_at,decided_at
      FROM ugc_post_appeal WHERE post_id=$1 AND post_version=$2`,[id,post.version])).rows[0]:null;
    const workflowState=ownWorkflowState(post);
    return {id:post.id,ownerId:owner,state:workflowState,directPublication:post.direct_publication===true,publicVersionActive:post.state==="published"&&Boolean(post.published_revision),
      visibility:post.visibility,revision:post.current_revision,publishedRevision:post.published_revision,version:post.version,
      title:post.title??"",body:post.body??"",rewardKind:post.reward_kind,experienceProductCode:post.experience_product_code,experienceDays:post.experience_days,aiUsage:post.ai_usage,rightsConfirmed:post.rights_confirmed,
      publicConsentConfirmed:post.public_consent_confirmed,moderationState:post.moderation_state,revisionState:post.moderation_state,updatedAt:post.updated_at,
      media:media.rows.map(row=>({id:row.id,state:row.state,position:row.position})),
      reviewNote:post.direct_publication===true&&post.moderation_state==="rejected"?"内容安全检查未通过或未完成，请修改后重新发布。":review.rows[0]?.reason??null,reviewedAt:review.rows[0]?.created_at??null,
      hiddenReason:hidden?.reason??null,hiddenAt:hidden?.created_at??null,
      hiddenPublished:hiddenPublished?{title:hiddenPublished.title??"",body:hiddenPublished.body??""}:null,
      appeal:appeal?{id:appeal.id,state:appeal.state,reason:appeal.reason,decisionCode:appeal.decision_code,
        decisionReason:appeal.decision_reason,createdAt:appeal.created_at,decidedAt:appeal.decided_at}:null};
  }
  async readOwn(memberId:string|undefined,postId:string){const owner=member(memberId),id=uuid(postId);
    return transaction(this.pool,client=>this.readOwnWithClient(client,owner,id),"REPEATABLE READ");}
  async myPosts(memberId:string|undefined,input:{limit?:unknown;cursor?:unknown;state?:unknown}={}){const owner=member(memberId);
    const state=input.state??"all";
    if(typeof state!=="string"||!["all","draft","pending_review","awaiting_publication","rejected","published","hidden"].includes(state))
      throw new DomainError("UGC_POST_STATE_INVALID","请选择有效的投稿状态",422);
    const limit=pageLimit(input.limit,30,50),scope=pageScope(["my-ugc",owner,state]),cursor=readPageCursor(input.cursor,scope);
    const result=await this.pool.query(`SELECT p.id,p.state,p.published_revision,p.current_revision,p.version,p.updated_at,p.updated_at::text AS cursor_at,r.title,r.body,r.moderation_state,
      ${directPublicationIntentSql} AS direct_publication,
      (SELECT count(*)::int FROM ugc_post_media b WHERE b.post_id=p.id AND b.revision=p.current_revision) AS image_count
      FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.current_revision
      WHERE p.author_member_id=$1 AND p.state<>'deleted'
        AND ($5='all' OR (${ownWorkflowStateSql})=$5)
        AND ($2::timestamptz IS NULL OR (p.updated_at,p.id)<($2::timestamptz,$3::uuid))
      ORDER BY p.updated_at DESC,p.id DESC LIMIT $4`,[owner,cursor?.at??null,cursor?.id??null,limit+1,state]);
    const page=finishPage(result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,state:ownWorkflowState(row),
      revision:row.current_revision,publishedRevision:row.published_revision,moderationState:row.moderation_state,revisionState:row.moderation_state,
      publicVersionActive:row.state==="published"&&Boolean(row.published_revision),version:row.version,updatedAt:row.updated_at,
      title:row.title||row.body?.slice(0,30)||"图片护理故事",imageCount:row.image_count})),limit,scope);
    const total=(await this.pool.query(`SELECT count(*)::int AS total FROM ugc_post p
      JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.current_revision
      WHERE p.author_member_id=$1 AND p.state<>'deleted' AND ($2='all' OR (${ownWorkflowStateSql})=$2)`,[owner,state])).rows[0]?.total??0;
    return {...page,items:page.items.map(({cursorAt:_,...item})=>item),matchingTotal:total};}

  async feed(memberId:string|undefined,input:{q?:unknown;authorId?:unknown;limit?:unknown;cursor?:unknown;following?:unknown;channel?:unknown}={}){
    if(!await this.publicEnabled())return {items:[],total:0,nextCursor:null,publicEnabled:false};
    if(input.channel!==undefined&&input.channel!=='recommend')throw new DomainError('UGC_CHANNEL_INVALID','内容分类无效',422);
    const followingOnly=input.following===true||input.following==="1";
    if(followingOnly&&!memberId)throw new DomainError("AUTH_REQUIRED","请先登录查看关注内容",401);
    const q=typeof input.q==="string"?input.q.trim().slice(0,80):"";
    const authorId=input.authorId?uuid(input.authorId):null;
    const limit=Number.isInteger(Number(input.limit))?Math.max(1,Math.min(30,Number(input.limit))):20;
    let cursorAt:Date|null=null,cursorId:string|null=null;
    if(input.cursor!==undefined){
      if(typeof input.cursor!=="string"||input.cursor.length>300)throw new DomainError("UGC_CURSOR_INVALID","请重新加载社区内容",422);
      try{
        const value=JSON.parse(Buffer.from(input.cursor,"base64url").toString("utf8")) as {at?:string;id?:string};
        if(!value.at||!value.id||!uuidPattern.test(value.id)||!Number.isFinite(Date.parse(value.at)))throw new Error("invalid");
        cursorAt=new Date(value.at);cursorId=value.id;
      }catch{throw new DomainError("UGC_CURSOR_INVALID","请重新加载社区内容",422);}
    }
    const result=await this.pool.query(`SELECT p.id,p.author_member_id,p.published_at,r.title,r.body,r.ai_usage,
      (SELECT b.media_asset_id FROM ugc_post_media b WHERE b.post_id=p.id AND b.revision=p.published_revision ORDER BY b.position LIMIT 1) AS cover_id,
      (SELECT count(*)::int FROM ugc_post_reaction x WHERE x.post_id=p.id AND x.kind='like') AS like_count
      FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision
      JOIN member author ON author.id=p.author_member_id AND author.status='active'
      LEFT JOIN member_profile profile ON profile.member_id=author.id
      WHERE p.state='published' AND p.visibility='public' AND ($1='' OR r.title ILIKE '%'||$1||'%' OR r.body ILIKE '%'||$1||'%'
        OR (profile.community_visible AND profile.public_status='approved' AND author.display_name ILIKE '%'||$1||'%'))
        AND ($2::uuid IS NULL OR p.author_member_id=$2)
        AND ($3::uuid IS NULL OR NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE b.blocker_member_id=$3 AND b.blocked_member_id=p.author_member_id))
        AND ($5::timestamptz IS NULL OR (p.published_at,p.id)<($5::timestamptz,$6::uuid))
        AND (NOT $7::boolean OR EXISTS(SELECT 1 FROM ugc_author_follow f
          WHERE f.follower_member_id=$3 AND f.followed_member_id=p.author_member_id))
        AND (NOT $8::boolean OR NOT COALESCE(${featuredPostSql},false))
      ORDER BY p.published_at DESC,p.id DESC LIMIT $4`,[q,authorId,memberId??null,limit+1,cursorAt,cursorId,followingOnly,input.channel==='recommend']);
    const page=result.rows.slice(0,limit),last=page[page.length-1],hasMore=result.rows.length>limit;
    const authors=await publishedPostAuthors(this.pool,page.map(row=>row.author_member_id),this.config.env);
    return {items:page.map(row=>({id:row.id,authorId:row.author_member_id,author:authors[row.author_member_id]?.name??"CISME 会员",
      avatar:authors[row.author_member_id]?.avatar??"",avatarRevision:authors[row.author_member_id]?.avatarRevision??null,identityBadge:authors[row.author_member_id]?.identityBadge,title:row.title||row.body?.slice(0,40)||"图片护理故事",
      excerpt:row.body?.slice(0,100)||"",aiUsage:row.ai_usage,coverId:row.cover_id,likeCount:row.like_count,publishedAt:row.published_at})),
      total:page.length,nextCursor:hasMore&&last?Buffer.from(JSON.stringify({at:new Date(last.published_at).toISOString(),id:last.id})).toString("base64url"):null,
      publicEnabled:true};
  }

  async publicAuthor(memberId:string|undefined,authorId:string){
    if(!await this.publicEnabled())throw new DomainError("UGC_AUTHOR_NOT_FOUND","作者暂不可见",404);
    const id=uuid(authorId);
    const result=await this.pool.query(`SELECT a.id,
      (SELECT count(*)::int FROM ugc_post p WHERE p.author_member_id=a.id AND p.state='published'
        AND p.visibility='public') AS post_count,
      ($2::uuid IS NOT NULL AND (EXISTS(SELECT 1 FROM ugc_author_follow f
        WHERE f.follower_member_id=$2 AND f.followed_member_id=a.id)
        OR EXISTS(SELECT 1 FROM community_follow f WHERE f.member_id=$2 AND f.author_id=a.id::text))) AS following
      FROM member a WHERE a.id=$1 AND a.status='active'
        AND EXISTS(SELECT 1 FROM ugc_post p WHERE p.author_member_id=a.id
          AND p.state='published' AND p.visibility='public')
        AND ($2::uuid IS NULL OR NOT EXISTS(SELECT 1 FROM ugc_block_relation b
          WHERE b.blocker_member_id=$2 AND b.blocked_member_id=a.id))`,[id,memberId??null]);
    const row=result.rows[0];
    if(!row)throw new DomainError("UGC_AUTHOR_NOT_FOUND","作者暂不可见",404);
    const publicNames=await publishedPostAuthors(this.pool,[id]);
    return {id,name:publicNames[id]?.name??"CISME 会员",avatar:publicNames[id]?.avatar??"",
      postCount:row.post_count,following:row.following===true,isMine:memberId===id};
  }

  async publicPost(memberId:string|undefined,postId:string){
    if(!await this.publicEnabled())throw new DomainError("UGC_POST_NOT_FOUND","护理故事暂不可见",404);
    const id=uuid(postId);
    const post=(await this.pool.query(`SELECT p.id,p.author_member_id,p.published_at,p.published_revision,p.version,r.title,r.body,r.ai_usage
      FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision
      JOIN member author ON author.id=p.author_member_id AND author.status='active'
      WHERE p.id=$1 AND p.state='published' AND p.visibility='public'
        AND ($2::uuid IS NULL OR NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id))`,[id,memberId??null])).rows[0];
    if(!post)throw new DomainError("UGC_POST_NOT_FOUND","护理故事已下架或不可见",404);
    const [media,reactions,comments,authors,follow]=await Promise.all([
      this.pool.query(`SELECT b.media_asset_id AS id,b.position FROM ugc_post_media b JOIN ugc_media_asset a ON a.id=b.media_asset_id
        WHERE b.post_id=$1 AND b.revision=$2 AND a.state='approved' ORDER BY b.position`,[id,post.published_revision]),
      this.pool.query(`SELECT kind,count(*)::int AS count,bool_or(member_id=$2) AS mine FROM ugc_post_reaction WHERE post_id=$1 GROUP BY kind`,[id,memberId??null]),
      memberId?this.publicComments(memberId,id,{limit:30}):Promise.resolve({items:[],matchingTotal:0,nextCursor:null}),
      publishedPostAuthors(this.pool,[post.author_member_id],this.config.env),
      memberId?this.pool.query(`SELECT (EXISTS(SELECT 1 FROM ugc_author_follow
        WHERE follower_member_id=$1 AND followed_member_id=$2)
        OR EXISTS(SELECT 1 FROM community_follow WHERE member_id=$1 AND author_id=$2::text)) AS following`,[memberId,post.author_member_id])
        :Promise.resolve({rows:[{following:false}]})
    ]);
    return {id,version:post.version,authorId:post.author_member_id,author:authors[post.author_member_id]?.name??"CISME 会员",
      avatar:authors[post.author_member_id]?.avatar??"",avatarRevision:authors[post.author_member_id]?.avatarRevision??null,identityBadge:authors[post.author_member_id]?.identityBadge,title:post.title??"",body:post.body??"",rewardKind:post.reward_kind,experienceProductCode:post.experience_product_code,experienceDays:post.experience_days,aiUsage:post.ai_usage,
      publishedAt:post.published_at,isMine:memberId===post.author_member_id,following:follow.rows[0]?.following===true,media:media.rows,
      likeCount:reactions.rows.find(row=>row.kind==="like")?.count??0,saveCount:reactions.rows.find(row=>row.kind==="save")?.count??0,
      liked:reactions.rows.find(row=>row.kind==="like")?.mine??false,saved:reactions.rows.find(row=>row.kind==="save")?.mine??false,
      comments:comments.items,commentsTotal:comments.matchingTotal,commentsNextCursor:comments.nextCursor};
  }

  async publicComments(memberId:string|undefined,postId:string,input:{limit?:unknown;cursor?:unknown;reader?:unknown}={}){
    if(!memberId)throw new DomainError("AUTH_REQUIRED","登录后查看评论",401);
    if(!await this.publicEnabled())throw new DomainError("UGC_POST_NOT_FOUND","护理故事暂不可见",404);
    const reader=input.reader==="1"||input.reader===true;
    const id=uuid(postId),limit=pageLimit(input.limit,30,50),scope=pageScope(reader?["ugc-comments",id,memberId??"guest","reader"]:["ugc-comments",id,memberId??"guest"]),
      cursor=readPageCursor(input.cursor,scope);
    const visible=(await this.pool.query(`SELECT 1 FROM ugc_post p JOIN member author ON author.id=p.author_member_id AND author.status='active'
      WHERE p.id=$1 AND p.state='published' AND p.visibility='public'
        AND ($2::uuid IS NULL OR NOT EXISTS(SELECT 1 FROM ugc_block_relation b
          WHERE b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id))`,[id,memberId??null])).rowCount;
    if(!visible)throw new DomainError("UGC_POST_NOT_FOUND","护理故事已下架或不可见",404);
    const condition=`c.post_id=$1 AND (c.state='published'${reader?" OR (c.author_member_id=$2 AND c.state IN ('pending_review','rejected'))":""}) AND commenter.status='active'
      AND ($2::uuid IS NULL OR NOT EXISTS(SELECT 1 FROM ugc_block_relation b
        WHERE b.blocker_member_id=$2 AND b.blocked_member_id=c.author_member_id))
      AND (c.parent_id IS NULL OR EXISTS(SELECT 1 FROM ugc_comment parent WHERE parent.id=c.parent_id AND parent.state='published'))`;
    const result=await this.pool.query(`SELECT c.id,c.body,c.state,c.version,c.created_at,c.created_at::text AS cursor_at,c.author_member_id,c.parent_id,c.reply_to_id,
      (SELECT count(*)::int FROM ugc_comment_like l WHERE l.comment_id=c.id) AS like_count,
      EXISTS(SELECT 1 FROM ugc_comment_like l WHERE l.comment_id=c.id AND l.member_id=$2) AS liked
      FROM ugc_comment c JOIN member commenter ON commenter.id=c.author_member_id
      WHERE ${condition} AND ($3::timestamptz IS NULL OR (c.created_at,c.id)>($3::timestamptz,$4::uuid))
      ORDER BY c.created_at,c.id LIMIT $5`,[id,memberId??null,cursor?.at??null,cursor?.id??null,limit+1]);
    const total=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_comment c JOIN member commenter ON commenter.id=c.author_member_id
      WHERE ${condition}`,[id,memberId??null])).rows[0]?.n??0;
    const authors=await publishedPostAuthors(this.pool,result.rows.map(row=>row.author_member_id),this.config.env);
    const page=finishPage(result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,body:row.body,state:row.state,version:row.version,createdAt:row.created_at,
      authorId:row.author_member_id,author:authors[row.author_member_id]?.name??"CISME 会员",avatar:authors[row.author_member_id]?.avatar??"",
      avatarRevision:authors[row.author_member_id]?.avatarRevision??null,identityBadge:authors[row.author_member_id]?.identityBadge,isMine:memberId===row.author_member_id,
      likeCount:row.like_count,liked:row.liked===true,parentId:row.parent_id,replyToId:row.reply_to_id})),limit,scope);
    return {...page,items:page.items.map(({cursorAt:_,...item})=>item),matchingTotal:total};
  }

  async myActivity(memberId:string|undefined,section:string,input:{limit?:unknown;cursor?:unknown;postId?:unknown}={}){
    const owner=member(memberId);
    if(!["comments","saves","reports","blocks","appeals"].includes(section))
      throw new DomainError("UGC_ACTIVITY_SECTION_INVALID","内容分类无效",422);
    const postFilter=section==="comments"&&input.postId!=null?uuid(input.postId):null;
    const limit=pageLimit(input.limit,30,50),scope=pageScope(["ugc-activity",owner,section,postFilter??""]);
    const cursor=readPageCursor(input.cursor,scope),publicEnabled=await this.publicEnabled();
    let rows:Array<Record<string,unknown>>=[],matchingTotal=0;
    if(section==="comments"){
      const condition=`c.author_member_id=$1 AND ($2::uuid IS NULL OR c.post_id=$2)`;
      const result=await this.pool.query(`SELECT c.id,c.post_id,c.body,c.state,c.parent_id,c.reply_to_id,c.created_at,
        c.created_at::text AS cursor_at,CASE WHEN $6::boolean AND p.state='published' AND p.visibility='public'
          AND author.status='active' THEN COALESCE(r.title,'图片护理故事') ELSE NULL END AS post_title
        FROM ugc_comment c LEFT JOIN ugc_post p ON p.id=c.post_id
        LEFT JOIN member author ON author.id=p.author_member_id
        LEFT JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision
        WHERE ${condition} AND ($3::timestamptz IS NULL OR (c.created_at,c.id)<($3::timestamptz,$4::uuid))
        ORDER BY c.created_at DESC,c.id DESC LIMIT $5`,[owner,postFilter,cursor?.at??null,cursor?.id??null,limit+1,publicEnabled]);
      rows=result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,postId:row.post_id,postTitle:row.post_title,
        body:row.body,state:row.state,parentId:row.parent_id,replyToId:row.reply_to_id,createdAt:row.created_at}));
      matchingTotal=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_comment c WHERE ${condition}`,
        [owner,postFilter])).rows[0]?.n??0;
    }else if(section==="saves"){
      const result=await this.pool.query(`SELECT reaction.post_id AS id,reaction.created_at,reaction.created_at::text AS cursor_at,
        CASE WHEN $4::boolean AND post.state='published' AND post.visibility='public' AND author.status='active'
          AND NOT EXISTS(SELECT 1 FROM ugc_block_relation block WHERE block.blocker_member_id=$1
            AND block.blocked_member_id=post.author_member_id)
          THEN COALESCE(revision.title,'图片护理故事') ELSE NULL END AS title
        FROM ugc_post_reaction reaction JOIN ugc_post post ON post.id=reaction.post_id
        LEFT JOIN member author ON author.id=post.author_member_id
        LEFT JOIN ugc_post_revision revision ON revision.post_id=post.id AND revision.revision=post.published_revision
        WHERE reaction.member_id=$1 AND reaction.kind='save'
          AND ($2::timestamptz IS NULL OR (reaction.created_at,reaction.post_id)<($2::timestamptz,$3::uuid))
        ORDER BY reaction.created_at DESC,reaction.post_id DESC LIMIT $5`,
        [owner,cursor?.at??null,cursor?.id??null,publicEnabled,limit+1]);
      rows=result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,postId:row.id,title:row.title,
        available:row.title!==null,createdAt:row.created_at}));
      matchingTotal=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_post_reaction
        WHERE member_id=$1 AND kind='save'`,[owner])).rows[0]?.n??0;
    }else if(section==="reports"){
      const result=await this.pool.query(`SELECT id,target_type,target_id,category,description,state,decision_code,
        decision_reason,created_at,decided_at,created_at::text AS cursor_at FROM ugc_report
        WHERE reporter_member_id=$1 AND ($2::timestamptz IS NULL OR (created_at,id)<($2::timestamptz,$3::uuid))
        ORDER BY created_at DESC,id DESC LIMIT $4`,[owner,cursor?.at??null,cursor?.id??null,limit+1]);
      rows=result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,targetType:row.target_type,targetId:row.target_id,
        category:row.category,description:row.description,state:row.state,decisionCode:row.decision_code,
        decisionReason:row.decision_reason,createdAt:row.created_at,decidedAt:row.decided_at}));
      matchingTotal=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_report WHERE reporter_member_id=$1`,
        [owner])).rows[0]?.n??0;
    }else if(section==="appeals"){
      const result=await this.pool.query(`SELECT a.id,a.post_id,a.reason,a.state,a.decision_code,a.decision_reason,a.created_at,
        a.decided_at,a.created_at::text AS cursor_at,p.state='deleted' AS post_deleted
        FROM ugc_post_appeal a JOIN ugc_post p ON p.id=a.post_id WHERE a.author_member_id=$1
          AND ($2::timestamptz IS NULL OR (a.created_at,a.id)<($2::timestamptz,$3::uuid))
        ORDER BY a.created_at DESC,a.id DESC LIMIT $4`,[owner,cursor?.at??null,cursor?.id??null,limit+1]);
      rows=result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,postId:row.post_id,reason:row.reason,
        state:row.state,decisionCode:row.decision_code,decisionReason:row.decision_reason,
        createdAt:row.created_at,decidedAt:row.decided_at,postDeleted:row.post_deleted}));
      matchingTotal=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_post_appeal WHERE author_member_id=$1`,
        [owner])).rows[0]?.n??0;
    }else{
      const result=await this.pool.query(`SELECT blocked_member_id AS id,created_at,created_at::text AS cursor_at
        FROM ugc_block_relation WHERE blocker_member_id=$1
          AND ($2::timestamptz IS NULL OR (created_at,blocked_member_id)<($2::timestamptz,$3::uuid))
        ORDER BY created_at DESC,blocked_member_id DESC LIMIT $4`,[owner,cursor?.at??null,cursor?.id??null,limit+1]);
      const names=await communityAuthors(this.pool,result.rows.map(row=>row.id));
      rows=result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,memberId:row.id,
        displayName:names[row.id]?.name??"已屏蔽用户",createdAt:row.created_at}));
      matchingTotal=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_block_relation
        WHERE blocker_member_id=$1`,[owner])).rows[0]?.n??0;
    }
    const page=finishPage(rows as Array<{id:string;cursorAt:string}>,limit,scope);
    return {...page,items:page.items.map(({cursorAt:_,...item})=>item),matchingTotal,section};
  }

  async publicMedia(mediaId:string,variant:"thumbnail"|"detail"="detail"){
    if(!await this.publicEnabled())throw new DomainError("UGC_MEDIA_NOT_FOUND","图片暂不可见",404);
    const id=uuid(mediaId);
    const row=(await this.pool.query(`SELECT a.public_object_key,a.thumbnail_object_key FROM ugc_media_asset a JOIN ugc_post_media b ON b.media_asset_id=a.id
      JOIN ugc_post p ON p.id=b.post_id AND p.published_revision=b.revision
      JOIN member author ON author.id=p.author_member_id AND author.status='active'
      WHERE a.id=$1 AND a.state='approved' AND p.state='published' AND p.visibility='public'`,[id])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片已撤回或不可见",404);
    return this.storage.read(variant==="thumbnail"?row.thumbnail_object_key:row.public_object_key);
  }

  async ownMedia(memberId:string|undefined,mediaId:string){
    const owner=member(memberId),id=uuid(mediaId);
    const row=(await this.pool.query(`SELECT object_key FROM ugc_media_asset WHERE id=$1 AND owner_member_id=$2
      AND state IN ('uploaded','scanning','approved')`,[id,owner])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片不存在或不属于当前账号",404);
    return this.storage.read(row.object_key);
  }

  async ownMediaPreviewUrl(memberId:string|undefined,mediaId:string,baseUrl:string){
    const owner=member(memberId),id=uuid(mediaId);
    const row=(await this.pool.query(`SELECT 1 FROM ugc_media_asset a WHERE a.id=$1 AND a.owner_member_id=$2
      AND a.state IN ('uploaded','scanning','approved')
      AND EXISTS(SELECT 1 FROM ugc_post_media b JOIN ugc_post p ON p.id=b.post_id
        WHERE b.media_asset_id=a.id AND p.author_member_id=$2 AND p.current_revision=b.revision
          AND p.state<>'deleted')`,[id,owner])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片不存在或不属于当前账号",404);
    const expires=Date.now()+5*60_000;
    const signature=createHmac("sha256",this.config.sessionSecret).update(`ugc-own-preview:${owner}:${id}:${expires}`).digest("base64url");
    return {url:`${baseUrl}/v1/ugc/own-preview/${owner}/${id}?token=${expires}.${signature}`,expiresAt:new Date(expires).toISOString()};
  }

  async ownPostMediaPreviewUrl(memberId:string|undefined,postId:string,mediaId:string,baseUrl:string){
    const owner=member(memberId),post=uuid(postId),id=uuid(mediaId);
    const row=(await this.pool.query(`SELECT 1 FROM ugc_media_asset a JOIN ugc_post p ON p.id=a.source_post_id
      WHERE a.id=$1 AND a.owner_member_id=$2 AND a.source_post_id=$3 AND p.author_member_id=$2
        AND p.state<>'deleted' AND a.state IN ('uploaded','scanning','approved')`,[id,owner,post])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片不存在或不属于这篇内容",404);
    const expires=Date.now()+5*60_000;
    const signature=createHmac("sha256",this.config.sessionSecret)
      .update(`ugc-own-post-preview:${owner}:${post}:${id}:${expires}`).digest("base64url");
    return {url:`${baseUrl}/v1/ugc/own-preview/${owner}/${id}?token=${expires}.${post}.${signature}`,
      expiresAt:new Date(expires).toISOString()};
  }

  async ownMediaPreview(ownerId:string,mediaId:string,token:unknown){
    const owner=uuid(ownerId),id=uuid(mediaId),parts=typeof token==="string"?token.split("."):[];
    const expires=Number(parts[0]);
    if(![2,3].includes(parts.length)||!Number.isSafeInteger(expires)||expires<Date.now()||expires>Date.now()+5*60_000)
      throw new DomainError("UGC_PREVIEW_EXPIRED","草稿图片预览已过期",403);
    const sourcePost=parts.length===3?uuid(parts[1]):null;
    const expected=createHmac("sha256",this.config.sessionSecret)
      .update(sourcePost?`ugc-own-post-preview:${owner}:${sourcePost}:${id}:${expires}`:`ugc-own-preview:${owner}:${id}:${expires}`)
      .digest("base64url");
    const supplied=Buffer.from(parts.at(-1)??""),expectedBytes=Buffer.from(expected);
    if(supplied.length!==expectedBytes.length||!timingSafeEqual(supplied,expectedBytes))
      throw new DomainError("UGC_PREVIEW_INVALID","草稿图片预览无效",403);
    const row=sourcePost
      ?(await this.pool.query(`SELECT a.object_key FROM ugc_media_asset a JOIN ugc_post p ON p.id=a.source_post_id
        WHERE a.id=$1 AND a.owner_member_id=$2 AND EXISTS(SELECT 1 FROM member m WHERE m.id=$2 AND m.status='active') AND a.source_post_id=$3 AND p.author_member_id=$2
          AND p.state<>'deleted' AND a.state IN ('uploaded','scanning','approved')`,[id,owner,sourcePost])).rows[0]
      :(await this.pool.query(`SELECT a.object_key FROM ugc_media_asset a WHERE a.id=$1 AND a.owner_member_id=$2 AND EXISTS(SELECT 1 FROM member m WHERE m.id=$2 AND m.status='active')
        AND a.state IN ('uploaded','scanning','approved')
        AND EXISTS(SELECT 1 FROM ugc_post_media b JOIN ugc_post p ON p.id=b.post_id
          WHERE b.media_asset_id=a.id AND p.author_member_id=$2 AND p.current_revision=b.revision
            AND p.state<>'deleted')`,[id,owner])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片已撤回",404);
    return this.storage.read(row.object_key);
  }

  async reviewQueue(memberId:string|undefined){
    await this.authority.require(memberId,"community.moderate");
    return {items:[] as any[]};
  }

  async reviewCandidate(memberId:string|undefined,postId:string){
    await this.authority.require(memberId,"community.moderate");
    const id=uuid(postId);
    const post=(await this.pool.query(`SELECT p.id,p.author_member_id,p.state,p.current_revision,p.published_revision,p.version,p.updated_at,
      r.title,r.body,r.ai_usage,r.rights_confirmed,r.public_consent_confirmed,r.moderation_state
      FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.current_revision
      WHERE p.id=$1 AND ${reviewableRevisionSql}`,[id])).rows[0];
    if(!post)throw new DomainError("UGC_POST_NOT_FOUND","内容不存在",404);
    const [media,approval]=await Promise.all([
      this.pool.query(`SELECT a.id,a.state,a.scan_result->>'verdict' AS scan_verdict,
        a.scan_result->>'provider' AS scan_provider,b.position FROM ugc_post_media b JOIN ugc_media_asset a ON a.id=b.media_asset_id
        WHERE b.post_id=$1 AND b.revision=$2 ORDER BY b.position`,[id,post.current_revision]),
      this.pool.query(`SELECT reviewer_member_id,decision,reason,created_at FROM ugc_post_review_action
        WHERE post_id=$1 AND revision=$2 ORDER BY created_at DESC LIMIT 1`,[id,post.current_revision])]);
    return {id:post.id,authorId:post.author_member_id,state:post.state,revision:post.current_revision,
      publishedRevision:post.published_revision,version:post.version,
      title:post.title??"",body:post.body??"",rewardKind:post.reward_kind,experienceProductCode:post.experience_product_code,experienceDays:post.experience_days,aiUsage:post.ai_usage,rightsConfirmed:post.rights_confirmed,
      publicConsentConfirmed:post.public_consent_confirmed,moderationState:post.moderation_state,
      media:media.rows.map(row=>({id:row.id,state:row.state,scanVerdict:row.scan_verdict,scanProvider:row.scan_provider,position:row.position})),
      lastAction:approval.rows[0]??null};
  }
  async reviewPreviewUrl(memberId:string|undefined,mediaId:string,baseUrl:string){
    const reviewer=await this.authority.require(memberId,"community.moderate");
    const id=uuid(mediaId);
    const row=(await this.pool.query(`SELECT a.object_key,b.post_id,b.revision FROM ugc_media_asset a
      JOIN ugc_post_media b ON b.media_asset_id=a.id JOIN ugc_post p ON p.id=b.post_id
      JOIN ugc_post_revision r ON r.post_id=b.post_id AND r.revision=b.revision
      WHERE a.id=$1 AND a.state IN ('uploaded','scanning','approved','rejected') AND ${reviewableRevisionSql}
      ORDER BY b.revision DESC LIMIT 1`,[id])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","审核图片不存在",404);
    const expires=Date.now()+5*60_000;
    const claims=`${reviewer}.${row.post_id}.${row.revision}.${expires}`;
    const signature=createHmac("sha256",this.config.sessionSecret).update(`ugc-review-preview:${id}:${claims}`).digest("base64url");
    return {url:`${baseUrl}/v1/ugc/review-preview/${id}?token=${claims}.${signature}`,expiresAt:new Date(expires).toISOString()};
  }
  async reviewMediaPreview(mediaId:string,token:unknown){
    const id=uuid(mediaId),parts=typeof token==="string"?token.split("."):[];
    const reviewer=parts[0],postId=parts[1],revision=Number(parts[2]),expires=Number(parts[3]);
    if(parts.length!==5||!uuidPattern.test(reviewer??"")||!uuidPattern.test(postId??"")||
      !Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(expires)||expires<Date.now()||expires>Date.now()+5*60_000)
      throw new DomainError("UGC_PREVIEW_EXPIRED","审核图片预览已过期",403);
    const claims=`${reviewer}.${postId}.${revision}.${expires}`;
    const expected=createHmac("sha256",this.config.sessionSecret).update(`ugc-review-preview:${id}:${claims}`).digest("base64url");
    const supplied=Buffer.from(parts[4]??""),expectedBytes=Buffer.from(expected);
    if(supplied.length!==expectedBytes.length||!timingSafeEqual(supplied,expectedBytes))
      throw new DomainError("UGC_PREVIEW_INVALID","审核图片预览无效",403);
    await this.authority.require(reviewer,"community.moderate");
    const row=(await this.pool.query(`SELECT a.object_key FROM ugc_media_asset a
      JOIN ugc_post_media b ON b.media_asset_id=a.id JOIN ugc_post p ON p.id=b.post_id
      JOIN ugc_post_revision r ON r.post_id=b.post_id AND r.revision=b.revision
      WHERE a.id=$1 AND b.post_id=$2 AND b.revision=$3 AND a.state IN ('uploaded','scanning','approved','rejected')
        AND ${reviewableRevisionSql}`,[id,postId,revision])).rows[0];
    if(!row)throw new DomainError("UGC_MEDIA_NOT_FOUND","审核图片不存在",404);
    return this.storage.read(row.object_key);
  }

  async reviewMedia(memberId:string|undefined,mediaId:string,input:{decision?:unknown;reason?:unknown;ruleVersion?:unknown}){
    throw new DomainError("UGC_MANUAL_REVIEW_REMOVED","社区帖子已改为直接发布。",410);
  }

  async reviewPost(memberId:string|undefined,postId:string,input:{decision?:unknown;reason?:unknown;ruleVersion?:unknown;expectedVersion?:unknown}){
    throw new DomainError("UGC_MANUAL_REVIEW_REMOVED","社区帖子已改为直接发布。",410);
  }

  async publish(memberId:string|undefined,postId:string,expectedVersion:unknown){
    throw new DomainError("UGC_MANUAL_REVIEW_REMOVED","社区帖子已改为直接发布。",410);
  }

  async deleteOwn(memberId:string|undefined,postId:string,expectedVersion:unknown){
    const owner=member(memberId),id=uuid(postId),expected=positiveVersion(expectedVersion);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 AND author_member_id=$2 FOR UPDATE",[id,owner])).rows[0];
      if(!post)throw new DomainError("UGC_POST_NOT_FOUND","内容不存在或不属于当前账号",404);
      if(post.state==="deleted")return {id,state:"deleted",version:post.version};
      if(post.version!==expected)throw new DomainError("UGC_VERSION_CONFLICT","内容已变化，请刷新后重试",409);
      await client.query(`UPDATE ugc_post SET state='deleted',visibility='private',deleted_at=now(),version=version+1,updated_at=now() WHERE id=$1`,[id]);
      return {id,state:"deleted",version:post.version+1};
    });
  }

  async react(memberId:string|undefined,postId:string,input:{kind?:unknown;active?:unknown}){
    const owner=member(memberId),id=uuid(postId),kind=input.kind;
    if(kind!=="like"&&kind!=="save"||typeof input.active!=="boolean")throw new DomainError("UGC_REACTION_INVALID","操作无效",422);
    return transaction(this.pool,async client=>{
      if(input.active){
        const post=await client.query(`SELECT 1 FROM ugc_post p JOIN member author ON author.id=p.author_member_id
          AND author.status='active' WHERE p.id=$1 AND p.state='published' AND p.visibility='public'
          AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
            (b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id) OR
            (b.blocker_member_id=p.author_member_id AND b.blocked_member_id=$2)) FOR SHARE OF p`,[id,owner]);
        if(!post.rowCount)throw new DomainError("UGC_POST_NOT_FOUND","内容已下架",404);
        await this.requirePublicGate(client);
        await client.query(`INSERT INTO ugc_post_reaction(post_id,member_id,kind) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[id,owner,kind]);
      }else await client.query("DELETE FROM ugc_post_reaction WHERE post_id=$1 AND member_id=$2 AND kind=$3",[id,owner,kind]);
      const count=await client.query("SELECT count(*)::int AS value FROM ugc_post_reaction WHERE post_id=$1 AND kind=$2",[id,kind]);
      return {kind,active:input.active,count:count.rows[0].value};
    });
  }

  async likeComment(memberId:string|undefined,postId:string,commentId:string,active:unknown){
    const owner=member(memberId),id=uuid(postId),comment=uuid(commentId);
    if(typeof active!=="boolean")throw new DomainError("UGC_REACTION_INVALID","点赞操作无效",422);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const target=await client.query(`SELECT c.id FROM ugc_comment c JOIN ugc_post p ON p.id=c.post_id
        JOIN member author ON author.id=p.author_member_id AND author.status='active'
        JOIN member commenter ON commenter.id=c.author_member_id AND commenter.status='active'
        WHERE p.id=$1 AND c.id=$2 AND p.state='published' AND p.visibility='public' AND c.state='published'
          AND (c.parent_id IS NULL OR EXISTS(SELECT 1 FROM ugc_comment parent WHERE parent.id=c.parent_id AND parent.state='published'))
          AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
            (b.blocker_member_id=$3 AND b.blocked_member_id IN(p.author_member_id,c.author_member_id)) OR
            (b.blocked_member_id=$3 AND b.blocker_member_id IN(p.author_member_id,c.author_member_id)))
        FOR SHARE OF p,c`,[id,comment,owner]);
      if(!target.rowCount)throw new DomainError("UGC_COMMENT_NOT_FOUND","评论暂不可见",404);
      await this.requirePublicGate(client);
      if(active)await client.query('INSERT INTO ugc_comment_like(comment_id,member_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[comment,owner]);
      else await client.query('DELETE FROM ugc_comment_like WHERE comment_id=$1 AND member_id=$2',[comment,owner]);
      const count=(await client.query('SELECT count(*)::int AS n FROM ugc_comment_like WHERE comment_id=$1',[comment])).rows[0].n;
      return {id:comment,liked:active,likeCount:count};
    });
  }

  async follow(memberId:string|undefined,authorId:string,active:unknown){
    const owner=member(memberId),author=uuid(authorId);
    if(owner===author||typeof active!=="boolean")throw new DomainError("UGC_FOLLOW_INVALID","关注操作无效",422);
    return transaction(this.pool,async client=>{
      await this.requirePublicGate(client);
      if(active){
        const visible=await client.query(`SELECT 1 FROM member a WHERE a.id=$1 AND a.status='active'
          AND EXISTS(SELECT 1 FROM ugc_post p WHERE p.author_member_id=a.id AND p.state='published' AND p.visibility='public')
          AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
            (b.blocker_member_id=$2 AND b.blocked_member_id=$1)
            OR (b.blocker_member_id=$1 AND b.blocked_member_id=$2))`,[author,owner]);
        if(!visible.rowCount)throw new DomainError("UGC_AUTHOR_NOT_FOUND","作者暂不可关注",404);
        await client.query(`INSERT INTO ugc_author_follow(follower_member_id,followed_member_id)
          VALUES($1,$2) ON CONFLICT DO NOTHING`,[owner,author]);
      }else{
        await client.query(`DELETE FROM ugc_author_follow WHERE follower_member_id=$1 AND followed_member_id=$2`,[owner,author]);
        await client.query(`DELETE FROM community_follow WHERE member_id=$1 AND author_id=$2::text`,[owner,author]);
      }
      return {authorId:author,following:active};
    });
  }

  private async requireCommentWrite(client:DbClient, postId:string, owner:string, targets:string[]) {
    const post=await client.query(`SELECT 1 FROM ugc_post p JOIN member author ON author.id=p.author_member_id
      AND author.status='active' WHERE p.id=$1 AND p.state='published' AND p.visibility='public'
      AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
        (b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id) OR
        (b.blocker_member_id=p.author_member_id AND b.blocked_member_id=$2)) FOR SHARE OF p`,[postId,owner]);
    if(!post.rowCount)throw new DomainError("UGC_POST_NOT_FOUND","内容已下架",404);
    const replies=targets.length?(await client.query<{id:string;author_member_id:string}>(`
      SELECT c.id,c.author_member_id FROM ugc_comment c JOIN member m ON m.id=c.author_member_id AND m.status='active'
      WHERE c.id=ANY($3::uuid[]) AND c.post_id=$1 AND c.state='published'
      AND (c.parent_id IS NULL OR EXISTS(SELECT 1 FROM ugc_comment root WHERE root.id=c.parent_id AND root.state='published'))
      AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
        (b.blocker_member_id=$2 AND b.blocked_member_id=c.author_member_id) OR
        (b.blocker_member_id=c.author_member_id AND b.blocked_member_id=$2))
      ORDER BY c.id FOR SHARE OF c,m`,[postId,owner,targets])).rows:[];
    if(replies.length!==targets.length)throw new DomainError("UGC_COMMENT_PARENT_INVALID","回复对象已不可见",409);
    await this.requirePublicGate(client);
    return replies;
  }

  async comment(memberId:string|undefined,postId:string,operationKey:unknown,input:{body?:unknown;parentId?:unknown;replyToId?:unknown},
    safety:Pick<UgcSafetyService,"checkCommentText">){
    const owner=member(memberId),id=uuid(postId),op=key(operationKey),body=cleanText(input.body,1000,"评论");
    if(!body)throw new DomainError("UGC_COMMENT_EMPTY","请输入评论内容",422);
    const parentId=input.parentId?uuid(input.parentId):null,replyToId=input.replyToId?uuid(input.replyToId):null;
    const targets=[...new Set([parentId,replyToId].filter((value):value is string=>value!==null))];
    const replay=async (client:DbClient)=>{
      const previous=(await client.query(`SELECT id,state,version,post_id,body,parent_id,reply_to_id FROM ugc_comment
        WHERE author_member_id=$1 AND operation_id=$2`,[owner,op])).rows[0];
      if(!previous)return null;
      if(previous.post_id!==id||previous.parent_id!==parentId||previous.reply_to_id!==replyToId
        ||(previous.state!=="deleted"&&previous.body!==body))
        throw new DomainError("UGC_COMMENT_RETRY_CONFLICT","评论内容已变化，请重新发送",409);
      return {id:previous.id,state:previous.state,version:previous.version,replayed:true};
    };
    const previous=await transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const existing=await replay(client);
      if(!existing)await this.requireCommentWrite(client,id,owner,targets);
      return existing;
    });
    if(previous)return previous;

    // Keep the provider request outside the transaction. Recheck the live
    // visibility and actor before committing the exact text checked by WeChat.
    const evidence=await safety.checkCommentText(owner,body);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const existing=await replay(client);
      if(existing)return existing;
      const replies=await this.requireCommentWrite(client,id,owner,targets);
      const created=(await client.query<{id:string;state:string;version:number;created_at:Date}>(`
        INSERT INTO ugc_comment(post_id,author_member_id,parent_id,reply_to_id,body,operation_id,state,was_public)
        VALUES($1,$2,$3,$4,$5,$6,'published',true)
        ON CONFLICT(author_member_id,operation_id) DO NOTHING RETURNING id,state,version,created_at`,
        [id,owner,parentId,replyToId,body,op])).rows[0];
      if(!created){
        const concurrent=await replay(client);
        if(!concurrent)throw new DomainError("UGC_COMMENT_RETRY_CONFLICT","请核对这次评论后重试",409);
        return concurrent;
      }
      const fingerprint=createHash("sha256").update(body).digest("hex");
      await client.query(`INSERT INTO ugc_comment_safety_scan(comment_id,body_sha256,provider,state,result)
        VALUES($1,$2,'wechat_v2','safe',$3)`,[created.id,fingerprint,evidence]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
        VALUES($1,'ugc.comment_auto_published','ugc_comment',$2,'CURRENT_SAFE_PUBLIC_INTENT',$3,gen_random_uuid()::text)`,
        [`member:${owner}`,created.id,{postId:id,version:created.version}]);
      const replyAuthor=replies.find(reply=>reply.id===replyToId)?.author_member_id;
      const authors=await publishedPostAuthors(client,replyAuthor?[owner,replyAuthor]:[owner],this.config.env,new Set([owner]));
      return {id:created.id,state:created.state,version:created.version,replayed:false,authors,
        comment:{id:created.id,version:created.version,body,status:"published",authorId:owner,
          authorName:authors[owner]?.name??"CISME 会员",isMine:true,parentId,replyToId,replyRootId:parentId??created.id,
          replyToName:replyAuthor?authors[replyAuthor]?.name??"CISME 会员":null,createdAt:created.created_at,likeCount:0,liked:false}};
    });
  }

  async deleteComment(memberId:string|undefined,postId:string,commentId:string){
    const owner=member(memberId),id=uuid(postId),comment=uuid(commentId);
    return transaction(this.pool,async client=>{
      const row=(await client.query("SELECT * FROM ugc_comment WHERE id=$1 AND post_id=$2 AND author_member_id=$3 FOR UPDATE",[comment,id,owner])).rows[0];
      if(!row)throw new DomainError("UGC_COMMENT_NOT_FOUND","评论不存在或不属于当前账号",404);
      if(row.state==="deleted")return {id:comment,state:"deleted"};
      await client.query("UPDATE ugc_comment SET state='deleted',body=NULL,deleted_at=now(),version=version+1,updated_at=now() WHERE id=$1",[comment]);
      return {id:comment,state:"deleted"};
    });
  }

  async reviewComment(memberId:string|undefined,commentId:string,input:{decision?:unknown;reason?:unknown}){
    const reviewer=member(memberId),id=uuid(commentId),decision=input.decision,why=reason(input.reason);
    if(decision!=="approve"&&decision!=="reject")throw new DomainError("UGC_REVIEW_INVALID","请选择通过或退回",422);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,reviewer,"community.moderate");
      const comment=(await client.query("SELECT * FROM ugc_comment WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!comment)throw new DomainError("UGC_COMMENT_NOT_FOUND","评论不存在",404);
      if(comment.author_member_id===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能审核自己的评论",403);
      if(comment.state!=="pending_review")throw new DomainError("UGC_REVIEW_CONFLICT","评论审核状态已变化",409);
      if(decision==="approve"){
        const author=await client.query("SELECT 1 FROM member WHERE id=$1 AND status='active' FOR SHARE",[comment.author_member_id]);
        if(!author.rowCount)throw new DomainError("UGC_AUTHOR_INACTIVE","评论作者账号状态已变化，当前评论不能公开",409);
        if(this.config.env!=="test"){
          const fingerprint=createHash("sha256").update(comment.body).digest("hex");
          const latest=(await client.query<{body_sha256:string;provider:string;state:string}>(
            `SELECT body_sha256,provider,state FROM ugc_comment_safety_scan WHERE comment_id=$1
             ORDER BY created_at DESC,id DESC LIMIT 1`,[id])).rows[0];
          if(latest?.body_sha256!==fingerprint||latest.provider!=="wechat_v2"||latest.state!=="safe")
            throw new DomainError("UGC_TEXT_SCAN_REQUIRED","评论最近一次安全检测尚未通过",409);
        }
        const post=await client.query(`SELECT p.id FROM ugc_post p JOIN member author ON author.id=p.author_member_id AND author.status='active'
          WHERE p.id=$1 AND p.state='published' AND p.visibility='public' FOR SHARE OF p,author`,[comment.post_id]);
        if(!post.rowCount)throw new DomainError("UGC_POST_NOT_FOUND","内容已下架，评论不能公开",409);
        if(comment.parent_id){const parent=await client.query(`SELECT parent.id FROM ugc_comment parent
          JOIN member author ON author.id=parent.author_member_id AND author.status='active'
          WHERE parent.id=$1 AND parent.post_id=$2 AND parent.state='published' FOR SHARE OF parent,author`,[comment.parent_id,comment.post_id]);
          if(!parent.rowCount)throw new DomainError("UGC_COMMENT_PARENT_INVALID","上级评论已不可见",409);}
        if(comment.reply_to_id){const reply=await client.query(`SELECT reply.id FROM ugc_comment reply
          JOIN member author ON author.id=reply.author_member_id AND author.status='active'
          WHERE reply.id=$1 AND reply.post_id=$2 AND reply.state='published' FOR SHARE OF reply,author`,[comment.reply_to_id,comment.post_id]);
          if(!reply.rowCount)throw new DomainError("UGC_COMMENT_PARENT_INVALID","回复对象已不可见",409);}
        await this.requirePublicGate(client);
      }
      await client.query(`UPDATE ugc_comment SET state=$2,was_public=$3,version=version+1,updated_at=now() WHERE id=$1`,
        [id,decision==="approve"?"published":"rejected",decision==="approve"]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
        VALUES($1,'ugc.comment_review','ugc_comment',$2,$3,$4,$5)`,[`member:${reviewer}`,id,why,{decision},randomUUID()]);
      return {id,state:decision==="approve"?"published":"rejected"};
    });
  }

  async managementPosts(memberId:string|undefined,input:{state?:unknown;q?:unknown;cursor?:unknown;limit?:unknown}={}){
    const state=input.state??'recommend',q=typeof input.q==='string'?input.q.trim().slice(0,80):'';
    if(!['recommend','featured','hidden'].includes(String(state)))throw new DomainError('UGC_CHANNEL_INVALID','内容分类无效',422);
    const limit=pageLimit(input.limit,20,30),scope=pageScope(['management-posts',memberId,state,q]),cursor=readPageCursor(input.cursor,scope);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,memberId,'community.moderate');
      // Only the last public revision is manageable here. New private drafts
      // and unsubmitted edits never enter this operational list or its detail.
      const condition=`p.published_revision IS NOT NULL AND p.state IN ('published','hidden')
        AND CASE WHEN $1='hidden' THEN p.state='hidden' ELSE p.state='published' AND p.visibility='public'
          AND COALESCE(${featuredPostSql},false)=($1='featured') END
        AND ($2='' OR r.title ILIKE '%'||$2||'%' OR r.body ILIKE '%'||$2||'%' OR m.display_name ILIKE '%'||$2||'%')`;
      const rows=(await client.query(`SELECT p.id,p.version,p.published_revision,p.published_at,p.published_at::text AS cursor_at,
        p.state,r.title,r.body,p.author_member_id,m.display_name,profile.avatar_data_url,profile.avatar_revision,
        COALESCE(${featuredPostSql},false) AS featured,
        CASE WHEN p.state='published' AND m.status='active' THEN (SELECT b.media_asset_id FROM ugc_post_media b
          JOIN ugc_media_asset a ON a.id=b.media_asset_id AND a.state='approved'
          WHERE b.post_id=p.id AND b.revision=p.published_revision ORDER BY b.position LIMIT 1) END AS cover_id,
        (SELECT count(*)::int FROM ugc_post_reaction x WHERE x.post_id=p.id AND x.kind='like') AS like_count,
        (SELECT count(*)::int FROM ugc_comment x WHERE x.post_id=p.id AND x.state='published') AS comment_count
        FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision
        JOIN member m ON m.id=p.author_member_id LEFT JOIN member_profile profile ON profile.member_id=m.id
        WHERE ${condition} AND ($3::timestamptz IS NULL OR (p.published_at,p.id)<($3::timestamptz,$4::uuid))
        ORDER BY p.published_at DESC,p.id DESC LIMIT $5`,[state,q,cursor?.at??null,cursor?.id??null,limit+1])).rows;
      const total=(await client.query(`SELECT count(*)::int AS n FROM ugc_post p
        JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision JOIN member m ON m.id=p.author_member_id
        WHERE ${condition}`,[state,q])).rows[0]!.n;
      const page=finishPage(rows.map(r=>({id:r.id,cursorAt:r.cursor_at,title:r.title??'',body:r.body??'',version:r.version,
        revision:r.published_revision,publishedAt:r.published_at,state:r.state,placement:r.state==='hidden'?'hidden':r.featured?'featured':'recommend',
        authorId:r.author_member_id,author:r.display_name||'CISME 会员',avatar:r.avatar_data_url||'',avatarRevision:r.avatar_revision,
        coverId:r.cover_id,likeCount:r.like_count,commentCount:r.comment_count})),limit,scope);
      const identities=await memberDisplayIdentities(client,this.config.env,[...new Set<string>(page.items.map(row=>row.authorId))]);
      return {...page,items:page.items.map(({cursorAt:_,...row})=>({...row,identityBadge:identities.get(row.authorId)?.publicBadge})),matchingTotal:total};
    });
  }

  async managePlacement(memberId:string|undefined,postId:string,input:{placement?:unknown;expectedVersion?:unknown}){
    const id=uuid(postId),expected=positiveVersion(input.expectedVersion);
    if(input.placement!=='featured'&&input.placement!=='recommend')throw new DomainError('UGC_CHANNEL_INVALID','内容分类无效',422);
    return transaction(this.pool,async client=>{
      const actor=await this.authority.requireWithClient(client,memberId,'community.moderate');
      if(input.placement==='featured'){
        await client.query('SELECT id FROM ugc_post WHERE id=$1 FOR UPDATE',[id]);
        await this.requirePublicGate(client);
        return featureCommunityPost(client,actor,id,'管理员精选公开帖子',expected);
      }
      const post=(await client.query(`SELECT * FROM ugc_post WHERE id=$1 FOR UPDATE`,[id])).rows[0];
      if(!post||post.state!=='published'||post.visibility!=='public')throw new DomainError('UGC_POST_NOT_FOUND','帖子当前不可公开展示',409);
      if(!post.featured_at||post.featured_revision!==post.published_revision)return {id,placement:'recommend',version:post.version,replayed:true};
      if(post.version!==expected)throw new DomainError('UGC_VERSION_CONFLICT','帖子已变化，请刷新后重试',409);
      await client.query(`UPDATE ugc_post SET featured_revision=NULL,featured_at=NULL,featured_by=NULL,version=version+1,updated_at=now() WHERE id=$1`,[id]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'ugc.post_unfeatured','ugc_post',$2,'ADMIN_RETURN_TO_RECOMMEND',$3,$4,gen_random_uuid()::text)`,
        [`member:${actor}`,id,{revision:post.published_revision,version:post.version},{version:post.version+1}]);
      return {id,placement:'recommend',version:post.version+1,replayed:false};
    });
  }

  async deleteManagedPost(memberId:string|undefined,postId:string,expectedVersion:unknown){
    const id=uuid(postId),expected=positiveVersion(expectedVersion);
    return transaction(this.pool,async client=>{
      const actor=await this.authority.requireWithClient(client,memberId,'community.moderate');
      const post=(await client.query(`SELECT * FROM ugc_post WHERE id=$1 AND published_revision IS NOT NULL FOR UPDATE`,[id])).rows[0];
      if(!post)throw new DomainError('UGC_POST_NOT_FOUND','帖子不存在',404);
      if(post.state==='deleted')return {id,state:'deleted',version:post.version,replayed:true};
      if(!['published','hidden'].includes(post.state)||post.version!==expected)throw new DomainError('UGC_VERSION_CONFLICT','帖子已变化，请刷新后重试',409);
      await client.query(`UPDATE ugc_post SET state='deleted',visibility='private',deleted_at=now(),version=version+1,updated_at=now() WHERE id=$1`,[id]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'ugc.post_deleted','ugc_post',$2,'ADMIN_REMOVED_PUBLIC_POST',$3,$4,gen_random_uuid()::text)`,
        [`member:${actor}`,id,{state:post.state,revision:post.published_revision,version:post.version},{state:'deleted',version:post.version+1}]);
      return {id,state:'deleted',version:post.version+1,replayed:false};
    });
  }

  async hidePost(memberId:string|undefined,postId:string,input:{reason?:unknown;expectedVersion?:unknown}){
    const reviewer=member(memberId),id=uuid(postId),why=reason(input.reason),expected=positiveVersion(input.expectedVersion);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,reviewer,"community.moderate");
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!post)throw new DomainError("UGC_POST_NOT_FOUND","内容不存在",404);
      if(post.author_member_id===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能下架自己的内容",403);
      if(post.state!=="published"||post.version!==expected)throw new DomainError("UGC_REVIEW_CONFLICT","内容已变化，请刷新后重试",409);
      await client.query("UPDATE ugc_post SET state='hidden',visibility='private',version=version+1,updated_at=now() WHERE id=$1",[id]);
      await client.query(`INSERT INTO ugc_post_review_action(post_id,revision,reviewer_member_id,decision,reason,rule_version,evidence)
        VALUES($1,$2,$3,'hide',$4,'UGC-R1',$5)`,[id,post.published_revision,reviewer,why,{hiddenAt:new Date().toISOString()}]);
      return {id,state:"hidden",version:post.version+1};
    });
  }

  async deleteOwnMedia(memberId:string|undefined,mediaId:string){
    const owner=member(memberId),id=uuid(mediaId);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      const asset=(await client.query("SELECT * FROM ugc_media_asset WHERE id=$1 AND owner_member_id=$2 FOR UPDATE",[id,owner])).rows[0];
      if(!asset)throw new DomainError("UGC_MEDIA_NOT_FOUND","图片不存在或不属于当前账号",404);
      if(asset.state==="deleted")return {id,state:"deleted"};
      const referenced=await client.query("SELECT 1 FROM ugc_post_media WHERE media_asset_id=$1 LIMIT 1",[id]);
      if(referenced.rowCount)throw new DomainError("UGC_MEDIA_IN_USE","图片仍被内容版本引用，无法删除",409);
      await client.query("UPDATE ugc_media_asset SET state='deleted',deleted_at=now(),updated_at=now() WHERE id=$1",[id]);
      await client.query("DELETE FROM ugc_upload_chunk WHERE media_id=$1",[id]);
      return {id,state:"deleted"};
    });
  }

  async report(memberId:string|undefined,targetType:unknown,targetId:unknown,input:{category?:unknown;description?:unknown}){
    const reporter=member(memberId),id=uuid(targetId),type=targetType;
    if(!["post","comment","member"].includes(String(type)))throw new DomainError("UGC_REPORT_INVALID","举报对象无效",422);
    if(!["spam","harassment","unsafe_advice","illegal","intellectual_property","privacy","other"].includes(String(input.category)))
      throw new DomainError("UGC_REPORT_INVALID","请选择举报原因",422);
    const description=cleanText(input.description,1000,"补充说明");
    return transaction(this.pool,async client=>{
      await this.requirePublicGate(client);
      const target=type==="post"?await client.query(`SELECT p.published_revision AS revision FROM ugc_post p JOIN member author ON author.id=p.author_member_id
        WHERE p.id=$1 AND p.state='published' AND p.visibility='public' AND author.status='active'
          AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id)`,[id,reporter])
        :type==="comment"?await client.query(`SELECT c.version AS revision FROM ugc_comment c JOIN ugc_post p ON p.id=c.post_id
          JOIN member author ON author.id=p.author_member_id
          WHERE c.id=$1 AND c.state='published' AND p.state='published' AND p.visibility='public' AND author.status='active'
            AND NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE b.blocker_member_id=$2 AND b.blocked_member_id=p.author_member_id)`,[id,reporter])
        :await client.query(`SELECT 1 FROM member m WHERE m.id=$1 AND m.status='active' AND
          EXISTS(SELECT 1 FROM ugc_post p WHERE p.author_member_id=m.id AND p.state='published' AND p.visibility='public')`,[id]);
      if(!target.rowCount)throw new DomainError("UGC_REPORT_INVALID","举报对象不存在",404);
      const created=await client.query(`INSERT INTO ugc_report(reporter_member_id,target_type,target_id,category,description,reported_revision)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (reporter_member_id,target_type,target_id,category)
        WHERE state IN ('received','triaged') DO UPDATE SET updated_at=ugc_report.updated_at RETURNING id,state`,
        [reporter,type,id,input.category,description,target.rows[0]?.revision??null]);
      await client.query(`INSERT INTO moderation_case(source_report_id,target_type,target_id,severity,policy_version)
        VALUES($1,$2,$3,'medium','UGC-R1') ON CONFLICT (target_type,target_id)
        WHERE state IN ('open','reviewing','appealed') DO NOTHING`,[created.rows[0].id,type,id]);
      return created.rows[0];
    });
  }

  async reportQueue(memberId:string|undefined,input:{limit?:unknown;cursor?:unknown}={}){
    await this.authority.require(memberId,"community.moderate");
    const limit=pageLimit(input.limit,30,50),scope=pageScope(["ugc-report-queue"]),cursor=readPageCursor(input.cursor,scope);
    const result=await this.pool.query(`SELECT r.id,r.target_type,r.target_id,r.category,r.description,r.state,r.version,
      r.reported_revision,
      r.created_at,r.created_at::text AS cursor_at,r.reporter_member_id,
      CASE WHEN r.target_type='post' THEN p.id WHEN r.target_type='comment' THEN c.post_id ELSE NULL END AS post_id,
      CASE WHEN r.target_type='post' THEN p.version WHEN r.target_type='comment' THEN c.version ELSE NULL END AS target_version,
      CASE WHEN r.target_type='post' AND p.state='published' THEN COALESCE(revision.title,revision.body,'图片护理故事')
        WHEN r.target_type='comment' THEN c.body ELSE NULL END AS target_summary
      FROM ugc_report r LEFT JOIN ugc_post p ON r.target_type='post' AND p.id=r.target_id
      LEFT JOIN ugc_post_revision revision ON revision.post_id=p.id AND revision.revision=r.reported_revision
      LEFT JOIN ugc_comment c ON r.target_type='comment' AND c.id=r.target_id
      WHERE r.state IN ('received','triaged') AND r.reporter_member_id<>$4::uuid
        AND CASE r.target_type WHEN 'post' THEN p.author_member_id<>$4::uuid
          WHEN 'comment' THEN c.author_member_id<>$4::uuid
          WHEN 'member' THEN r.target_id<>$4::uuid ELSE false END
        AND ($1::timestamptz IS NULL OR (r.created_at,r.id)<($1::timestamptz,$2::uuid))
      ORDER BY r.created_at DESC,r.id DESC LIMIT $3`,[cursor?.at??null,cursor?.id??null,limit+1,memberId]);
    const page=finishPage(result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,targetType:row.target_type,
      targetId:row.target_id,category:row.category,description:row.description,state:row.state,
      version:row.version,createdAt:row.created_at,reporterId:row.reporter_member_id,
      reportedRevision:row.reported_revision,
      postId:row.post_id,targetVersion:row.target_version,targetSummary:row.target_summary})),limit,scope);
    const total=(await this.pool.query(`SELECT count(*)::int AS n FROM ugc_report r
      LEFT JOIN ugc_post p ON r.target_type='post' AND p.id=r.target_id
      LEFT JOIN ugc_comment c ON r.target_type='comment' AND c.id=r.target_id
      WHERE r.state IN ('received','triaged') AND r.reporter_member_id<>$1::uuid
        AND CASE r.target_type WHEN 'post' THEN p.author_member_id<>$1::uuid
          WHEN 'comment' THEN c.author_member_id<>$1::uuid
          WHEN 'member' THEN r.target_id<>$1::uuid ELSE false END`,[memberId])).rows[0]?.n??0;
    return {...page,items:page.items.map(({cursorAt:_,...item})=>item),matchingTotal:total};
  }

  async decideReport(memberId:string|undefined,reportId:string,input:{decision?:unknown;reason?:unknown;expectedVersion?:unknown;expectedTargetVersion?:unknown}){
    const reviewer=member(memberId),id=uuid(reportId),decision=input.decision,why=reason(input.reason),
      expected=positiveVersion(input.expectedVersion);
    if(!["hide_post","remove_comment","dismiss"].includes(String(decision)))
      throw new DomainError("UGC_REPORT_DECISION_INVALID","请选择处理方式",422);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,reviewer,"community.moderate");
      const report=(await client.query("SELECT * FROM ugc_report WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!report)throw new DomainError("UGC_REPORT_NOT_FOUND","举报不存在",404);
      if(!["received","triaged"].includes(report.state)||report.version!==expected)
        throw new DomainError("UGC_REPORT_CHANGED","举报已由他人处理，请刷新",409);
      if(report.reporter_member_id===reviewer)throw new DomainError("UGC_REPORT_SELF_DECISION_FORBIDDEN","不能处理自己的举报",403);
      const targetOwner=report.target_type==="post"?(await client.query<{author_member_id:string}>(
        "SELECT author_member_id FROM ugc_post WHERE id=$1",[report.target_id])).rows[0]?.author_member_id
        :report.target_type==="comment"?(await client.query<{author_member_id:string}>(
          "SELECT author_member_id FROM ugc_comment WHERE id=$1",[report.target_id])).rows[0]?.author_member_id
          :report.target_id;
      if(targetOwner===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能处理针对自己的举报",403);
      if(report.target_type==="post"){
        const current=(await client.query<{published_revision:number}>(
          "SELECT published_revision FROM ugc_post WHERE id=$1",[report.target_id])).rows[0];
        if(!report.reported_revision||!current||
          decision!=="dismiss"&&current.published_revision!==report.reported_revision)
          throw new DomainError("UGC_REPORT_TARGET_CHANGED","举报所指公开版本已变化，请先核对原版本",409);
      }
      if(decision==="hide_post"){
        if(report.target_type!=="post")throw new DomainError("UGC_REPORT_DECISION_INVALID","此处理方式只适用于帖子",422);
        const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 FOR UPDATE",[report.target_id])).rows[0];
        if(!post||post.state!=="published"||post.visibility!=="public"||post.version!==positiveVersion(input.expectedTargetVersion))
          throw new DomainError("UGC_REPORT_TARGET_CHANGED","帖子已不公开，请重新核对",409);
        if(post.author_member_id===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能处理自己的内容",403);
        await client.query("UPDATE ugc_post SET state='hidden',visibility='private',version=version+1,updated_at=now() WHERE id=$1",
          [report.target_id]);
        await client.query(`INSERT INTO ugc_post_review_action(post_id,revision,reviewer_member_id,decision,reason,rule_version,evidence)
          VALUES($1,$2,$3,'hide',$4,'UGC-R1',$5)`,[report.target_id,post.published_revision,reviewer,why,
            {reportId:id,source:"report_decision"}]);
      }else if(decision==="remove_comment"){
        if(report.target_type!=="comment")throw new DomainError("UGC_REPORT_DECISION_INVALID","此处理方式只适用于评论",422);
        const comment=(await client.query("SELECT * FROM ugc_comment WHERE id=$1 FOR UPDATE",[report.target_id])).rows[0];
        if(!comment||comment.state!=="published"||comment.version!==positiveVersion(input.expectedTargetVersion))
          throw new DomainError("UGC_REPORT_TARGET_CHANGED","评论已变化，请重新核对",409);
        if(comment.author_member_id===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能处理自己的评论",403);
        await client.query("UPDATE ugc_comment SET state='deleted',body=NULL,deleted_at=now(),version=version+1,updated_at=now() WHERE id=$1",
          [report.target_id]);
      }
      const finalState=decision==="dismiss"?"rejected":"resolved";
      await client.query(`UPDATE ugc_report SET state=$2,decision_code=$3,decision_reason=$4,
        decided_by_member_id=$5,decided_at=now(),version=version+1,updated_at=now() WHERE id=$1`,
        [id,finalState,decision,why,reviewer]);
      const otherOpen=(await client.query(`SELECT 1 FROM ugc_report WHERE target_type=$1 AND target_id=$2
        AND state IN ('received','triaged') LIMIT 1`,[report.target_type,report.target_id])).rowCount;
      if(!otherOpen)await client.query(`UPDATE moderation_case SET state='resolved',decision_code=$3,
        resolved_at=now(),version=version+1,updated_at=now()
        WHERE target_type=$1 AND target_id=$2 AND state IN ('open','reviewing','appealed')`,
        [report.target_type,report.target_id,decision]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'ugc.report_decision','ugc_report',$2,$3,$4,$5,$6)`,[`member:${reviewer}`,id,why,
          {state:report.state,version:report.version},{state:finalState,decision},randomUUID()]);
      return {id,state:finalState,decisionCode:decision,version:expected+1};
    });
  }

  async submitAppeal(memberId:string|undefined,postId:string,input:{reason?:unknown;expectedVersion?:unknown}){
    const author=member(memberId),id=uuid(postId),expected=positiveVersion(input.expectedVersion),
      appealReason=cleanText(input.reason,1000,"申诉理由")??"";
    if(appealReason.length<4)throw new DomainError("UGC_APPEAL_REASON_REQUIRED","请填写至少4字的申诉理由",422);
    return transaction(this.pool,async client=>{
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 AND author_member_id=$2 FOR UPDATE",[id,author])).rows[0];
      if(!post)throw new DomainError("UGC_POST_NOT_FOUND","内容不存在或不属于当前账号",404);
      if(post.state!=="hidden"||post.version!==expected||!post.published_revision)
        throw new DomainError("UGC_APPEAL_TARGET_CHANGED","下架状态已变化，请刷新后核对",409);
      const prior=(await client.query(`SELECT id,state,reason,version FROM ugc_post_appeal
        WHERE post_id=$1 AND post_version=$2`,[id,post.version])).rows[0];
      if(prior){if(prior.reason!==appealReason)throw new DomainError("UGC_APPEAL_ALREADY_EXISTS","这次下架已有申诉，请查看原记录",409);
        return {id:prior.id,state:prior.state,version:prior.version,alreadyCreated:true};}
      const result=(await client.query(`INSERT INTO ugc_post_appeal(post_id,author_member_id,post_version,published_revision,reason)
        VALUES($1,$2,$3,$4,$5) RETURNING id,state,version`,[id,author,post.version,post.published_revision,appealReason])).rows[0];
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
        VALUES($1,'ugc.content_appeal_submitted','ugc_post_appeal',$2,'AUTHOR_APPEAL',$3,$4)`,
        [`member:${author}`,result.id,{postId:id,postVersion:post.version},randomUUID()]);
      return {...result,alreadyCreated:false};
    });
  }

  async appealQueue(memberId:string|undefined,input:{limit?:unknown;cursor?:unknown}={}){
    await this.authority.require(memberId,"community.moderate");
    const limit=pageLimit(input.limit,30,50),scope=pageScope(["ugc-appeal-queue"]),cursor=readPageCursor(input.cursor,scope);
    const result=await this.pool.query(`SELECT a.id,a.post_id,a.author_member_id,a.post_version,a.published_revision,
      a.reason,a.state,a.version,a.created_at,a.created_at::text AS cursor_at,
      p.state AS post_state,p.version AS current_post_version,r.title,r.body,
      hidden.reason AS hidden_reason,hidden.reviewer_member_id AS hidden_by_member_id,
      hide_report.reporter_member_id AS hide_reporter_member_id
      FROM ugc_post_appeal a JOIN ugc_post p ON p.id=a.post_id
      JOIN ugc_post_revision r ON r.post_id=a.post_id AND r.revision=a.published_revision
      LEFT JOIN LATERAL(SELECT reason,reviewer_member_id,evidence FROM ugc_post_review_action
        WHERE post_id=a.post_id AND decision='hide' ORDER BY created_at DESC LIMIT 1) hidden ON true
      LEFT JOIN ugc_report hide_report ON hide_report.id=(hidden.evidence->>'reportId')::uuid
      WHERE a.state='received' AND p.state='hidden' AND p.version=a.post_version AND p.published_revision=a.published_revision
        AND a.author_member_id<>$4::uuid
        AND hidden.reviewer_member_id IS DISTINCT FROM $4::uuid
        AND hide_report.reporter_member_id IS DISTINCT FROM $4::uuid
        AND ($1::timestamptz IS NULL OR (a.created_at,a.id)<($1::timestamptz,$2::uuid))
      ORDER BY a.created_at DESC,a.id DESC LIMIT $3`,[cursor?.at??null,cursor?.id??null,limit+1,memberId]);
    const page=finishPage(result.rows.map(row=>({id:row.id,cursorAt:row.cursor_at,postId:row.post_id,
      authorId:row.author_member_id,postVersion:row.post_version,publishedRevision:row.published_revision,
      reason:row.reason,state:row.state,version:row.version,createdAt:row.created_at,
      postState:row.post_state,currentPostVersion:row.current_post_version,title:row.title,body:row.body,
      hiddenReason:row.hidden_reason,hiddenByMemberId:row.hidden_by_member_id,
      hideReporterMemberId:row.hide_reporter_member_id})),limit,scope);
    const total=(await this.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM ugc_post_appeal a JOIN ugc_post p ON p.id=a.post_id
      LEFT JOIN LATERAL(SELECT reviewer_member_id,evidence FROM ugc_post_review_action
        WHERE post_id=a.post_id AND decision='hide' ORDER BY created_at DESC LIMIT 1) hidden ON true
      LEFT JOIN ugc_report hide_report ON hide_report.id=(hidden.evidence->>'reportId')::uuid
      WHERE a.state='received' AND p.state='hidden' AND p.version=a.post_version AND p.published_revision=a.published_revision
        AND a.author_member_id<>$1::uuid
        AND hidden.reviewer_member_id IS DISTINCT FROM $1::uuid
        AND hide_report.reporter_member_id IS DISTINCT FROM $1::uuid`,[memberId])).rows[0]?.n??0;
    return {...page,items:page.items.map(({cursorAt:_,...item})=>item),matchingTotal:total};
  }

  async decideAppeal(memberId:string|undefined,appealId:string,input:{decision?:unknown;reason?:unknown;expectedVersion?:unknown}){
    const reviewer=member(memberId),id=uuid(appealId),decision=input.decision,why=reason(input.reason),
      expected=positiveVersion(input.expectedVersion);
    if(decision!=="restore"&&decision!=="uphold")throw new DomainError("UGC_APPEAL_DECISION_INVALID","请选择申诉处理方式",422);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,reviewer,"community.moderate");
      const appeal=(await client.query("SELECT * FROM ugc_post_appeal WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!appeal)throw new DomainError("UGC_APPEAL_NOT_FOUND","申诉不存在",404);
      if(appeal.state!=="received"||appeal.version!==expected)
        throw new DomainError("UGC_APPEAL_CHANGED","申诉已由他人处理，请刷新",409);
      if(appeal.author_member_id===reviewer)throw new DomainError("UGC_SELF_REVIEW_FORBIDDEN","不能处理自己的申诉",403);
      const post=(await client.query("SELECT * FROM ugc_post WHERE id=$1 FOR UPDATE",[appeal.post_id])).rows[0];
      if(!post||post.state!=="hidden"||post.version!==appeal.post_version||post.published_revision!==appeal.published_revision)
        throw new DomainError("UGC_APPEAL_TARGET_CHANGED","内容状态已变化，请重新核对",409);
      const hidden=(await client.query(`SELECT reviewer_member_id,evidence FROM ugc_post_review_action
        WHERE post_id=$1 AND decision='hide' ORDER BY created_at DESC LIMIT 1`,[appeal.post_id])).rows[0];
      const hideReporter=hidden?.evidence?.reportId?(await client.query("SELECT reporter_member_id FROM ugc_report WHERE id=$1",
        [hidden.evidence.reportId])).rows[0]?.reporter_member_id:null;
      if(hidden?.reviewer_member_id===reviewer||hideReporter===reviewer)
        throw new DomainError("UGC_APPEAL_INDEPENDENT_REVIEW_REQUIRED","下架处理人及该次举报人不能复核申诉",403);
      if(decision==="restore"){
        await this.requirePublicGate(client);
        await client.query(`UPDATE ugc_post SET state='published',visibility='public',version=version+1,updated_at=now()
          WHERE id=$1`,[appeal.post_id]);
      }
      const state=decision==="restore"?"resolved":"rejected";
      await client.query(`UPDATE ugc_post_appeal SET state=$2,decision_code=$3,decision_reason=$4,
        decided_by_member_id=$5,decided_at=now(),version=version+1,updated_at=now() WHERE id=$1`,
        [id,state,decision,why,reviewer]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'ugc.content_appeal_decided','ugc_post_appeal',$2,$3,$4,$5,$6)`,[`member:${reviewer}`,id,why,
          {state:appeal.state,postVersion:appeal.post_version},{state,decision,postId:appeal.post_id},randomUUID()]);
      return {id,state,decisionCode:decision,version:expected+1,postId:appeal.post_id};
    });
  }

  async block(memberId:string|undefined,blockedId:string,active:unknown){
    const owner=member(memberId),blocked=uuid(blockedId);
    if(owner===blocked||typeof active!=="boolean")throw new DomainError("UGC_BLOCK_INVALID","屏蔽操作无效",422);
    await transaction(this.pool,async client=>{
      if(active){
        await client.query(`INSERT INTO ugc_block_relation(blocker_member_id,blocked_member_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,[owner,blocked]);
        await client.query(`DELETE FROM ugc_author_follow WHERE follower_member_id=$1 AND followed_member_id=$2`,[owner,blocked]);
      }else await client.query("DELETE FROM ugc_block_relation WHERE blocker_member_id=$1 AND blocked_member_id=$2",[owner,blocked]);
    });
    return {memberId:blocked,blocked:active};
  }
}
