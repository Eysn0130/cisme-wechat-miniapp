import {createHash} from "node:crypto";
import type pg from "pg";
import type {AppConfig} from "@cisme/config";
import {DomainError} from "@cisme/domain";
import {requireActiveMemberWithClient,type AuthorityService} from "./authority.js";
import {readSnapshot,transaction,type DbClient} from "./db.js";
import type {FormalUgcService} from "./formalUgc.js";
import {finishPage,pageLimit,pageScope,readPageCursor} from "./keysetPage.js";
import {publishedPostAuthors} from "./memberProfile.js";
import type {UgcSafetyService} from "./ugcSafety.js";

type Vote="up"|"down"|null;
type Counts={up:number;down:number;vote:Vote};
type Review={id:string;author_member_id:string;body:string;created_at:Date;cursorAt:string}&Counts;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const codePattern=/^[a-z0-9][a-z0-9-]{2,63}$/;
const missing=()=>new DomainError("PRODUCT_REVIEW_NOT_FOUND","这条评价暂不可见",404);
const activeAuthor=(review:string)=>`EXISTS(SELECT 1 FROM member m WHERE m.id=${review}.author_member_id AND m.status='active')`;
const unblocked=(review:string,viewer:string)=>`NOT EXISTS(SELECT 1 FROM ugc_block_relation b WHERE
  (b.blocker_member_id=${viewer} AND b.blocked_member_id=${review}.author_member_id) OR
  (b.blocker_member_id=${review}.author_member_id AND b.blocked_member_id=${viewer}))`;
const visible=(review:string,viewer:string)=>`${review}.state='published' AND ${activeAuthor(review)} AND ${unblocked(review,viewer)}`;
const voteSummary=(review:string,viewer:string)=>`SELECT
  count(*) FILTER(WHERE v.vote='up')::int AS up,count(*) FILTER(WHERE v.vote='down')::int AS down,
  max(v.vote) FILTER(WHERE v.member_id=${viewer}) AS vote FROM product_review_vote v
  JOIN member voter ON voter.id=v.member_id AND voter.status='active' WHERE v.review_id=${review}`;

export class ProductReviewService{
  constructor(private pool:pg.Pool,private config:AppConfig,private gate:Pick<FormalUgcService,"publicEnabled"|"requirePublicGate">,
    private safety:Pick<UgcSafetyService,"checkCommentText">,private authority:AuthorityService){}

  private async product(client:DbClient,code:string,lock=false):Promise<string>{
    const product=codePattern.test(code)&&(await client.query<{id:string}>(`SELECT id FROM catalog_product
      WHERE code=$1 AND source_kind='admin' AND publication_status='published' AND qualification_status='eligible'${lock?" FOR SHARE":""}`,[code])).rows[0];
    if(!product)throw new DomainError("CATALOG_PRODUCT_NOT_FOUND","商品暂不可用",404);
    return product.id;
  }

  private async eligibleLine(client:DbClient,owner:string,product:string,lock=false){
    return (await client.query<{id:string}>(`SELECT l.id FROM commerce_order_line l
      JOIN commerce_order o ON o.id=l.order_id JOIN commerce_shipment s ON s.order_id=o.id
      WHERE l.product_id=$1 AND o.member_id=$2 AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
        AND s.receipt_confirmed_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM product_review r WHERE r.order_line_id=l.id)
      ORDER BY s.receipt_confirmed_at DESC,l.id DESC LIMIT 1${lock?" FOR SHARE OF o,s":""}`,[product,owner])).rows[0];
  }

  async read(code:string,member:string|undefined,query:{limit?:unknown;cursor?:unknown}){
    const enabled=await this.gate.publicEnabled();
    const limit=pageLimit(query.limit,12,20);
    const scope=pageScope(["product-reviews",code,member??null]),cursor=readPageCursor(query.cursor,scope);
    return readSnapshot(this.pool,async client=>{
      const product=await this.product(client,code);
      if(!enabled)return {enabled:false,canReview:false,reviews:[],nextCursor:null};
      const rows=(await client.query<Review>(`SELECT r.id,r.author_member_id,r.body,r.created_at,r.created_at::text AS "cursorAt",v.*
        FROM product_review r CROSS JOIN LATERAL (${voteSummary("r.id","$2")}) v
        WHERE r.product_id=$1 AND ${visible("r","$2")}
        AND ($3::timestamptz IS NULL OR (r.created_at,r.id)<($3::timestamptz,$4::uuid))
        ORDER BY r.created_at DESC,r.id DESC LIMIT $5`,[product,member??null,cursor?.at??null,cursor?.id??null,limit+1])).rows;
      const page=finishPage(rows,limit,scope);
      const authors=await publishedPostAuthors(client,page.items.map(row=>row.author_member_id),this.config.env);
      const canReview=Boolean(member&&await this.eligibleLine(client,member,product));
      return {enabled:true,canReview,nextCursor:page.nextCursor,reviews:page.items.map(row=>({
        id:row.id,body:row.body,createdAt:row.created_at,isMine:row.author_member_id===member,
        author:authors[row.author_member_id]??{name:"CISME 会员",avatar:"",avatarRevision:null},
        up:row.up,down:row.down,vote:row.vote
      }))};
    });
  }

  async create(code:string,member:string|undefined,operation:string,input:unknown){
    const body=typeof input==="string"?input.trim():"";
    if(!body||Array.from(body).length>300||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body))
      throw new DomainError("PRODUCT_REVIEW_BODY_INVALID","请输入 1 至 300 个字",422);
    if(!/^[A-Za-z0-9._:-]{8,200}$/.test(operation))throw new DomainError("PRODUCT_REVIEW_KEY_INVALID","请刷新后重新提交",422);
    const hash=createHash("sha256").update(body).digest("hex");
    const resolve=async(client:DbClient,owner:string,product:string)=>{
      const previous=(await client.query<{id:string;product_id:string;body_sha256:string}>(`SELECT id,product_id,body_sha256 FROM product_review
        WHERE author_member_id=$1 AND operation_key=$2`,[owner,operation])).rows[0];
      if(previous&&(previous.product_id!==product||previous.body_sha256!==hash))
        throw new DomainError("IDEMPOTENCY_CONFLICT","评价内容已变化，请重新提交",409);
      return previous;
    };
    const check=async(client:DbClient,write:boolean)=>{
      const owner=await requireActiveMemberWithClient(client,member);
      const product=await this.product(client,code,write);
      if(write)await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`product-review:${owner}`]);
      const previous=await resolve(client,owner,product);
      if(previous)return {owner,product,previous,line:null};
      const line=await this.eligibleLine(client,owner,product,write);
      if(!line)throw new DomainError("PRODUCT_REVIEW_RECEIPT_REQUIRED","确认收货后才能评价，每笔订单可评价一次",409);
      await this.gate.requirePublicGate(client);
      return {owner,product,previous:null,line:line.id};
    };
    const first=await transaction(this.pool,client=>check(client,false));
    if(first.previous)return {id:first.previous.id};
    const evidence=await this.safety.checkCommentText(first.owner,body);
    return transaction(this.pool,async client=>{
      const {owner,product,previous,line}=await check(client,true);
      if(previous)return {id:previous.id};
      const created=(await client.query<{id:string}>(`INSERT INTO product_review(product_id,author_member_id,order_line_id,operation_key,body_sha256,body,safety_result)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,[product,owner,line,operation,hash,body,evidence])).rows[0]!;
      return created;
    });
  }

  private async target(client:DbClient,code:string,id:string,owner:string){
    const product=await this.product(client,code,true);
    if(!uuid.test(id))throw missing();
    const review=(await client.query<{author_member_id:string}>(`SELECT r.author_member_id FROM product_review r
      WHERE r.id=$1 AND r.product_id=$2 AND ${visible("r","$3")} FOR UPDATE`,[id,product,owner])).rows[0];
    if(!review)throw missing();
    return review.author_member_id;
  }

  async vote(code:string,id:string,member:string|undefined,vote:unknown){
    if(vote!==null&&vote!=="up"&&vote!=="down")throw new DomainError("PRODUCT_REVIEW_VOTE_INVALID","请选择赞或踩",422);
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,member);
      if(await this.target(client,code,id,owner)===owner)throw new DomainError("PRODUCT_REVIEW_SELF_VOTE","不能给自己的评价投票",403);
      await this.gate.requirePublicGate(client);
      if(vote===null)await client.query("DELETE FROM product_review_vote WHERE review_id=$1 AND member_id=$2",[id,owner]);
      else await client.query(`INSERT INTO product_review_vote(review_id,member_id,vote) VALUES($1,$2,$3)
        ON CONFLICT(review_id,member_id) DO UPDATE SET vote=EXCLUDED.vote,updated_at=now() WHERE product_review_vote.vote<>EXCLUDED.vote`,[id,owner,vote]);
      return (await client.query<Counts>(voteSummary("$1","$2"),[id,owner])).rows[0]!;
    });
  }

  async report(code:string,id:string,member:string|undefined){
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,member);
      if(await this.target(client,code,id,owner)===owner)throw missing();
      await client.query("INSERT INTO product_review_report(review_id,member_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[id,owner]);
      return {reported:true};
    });
  }

  async remove(code:string,id:string,member:string|undefined){
    if(!uuid.test(id))throw missing();
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,member,"update");
      await client.query("LOCK TABLE legal_hold, legal_hold_binding IN SHARE MODE");
      const row=(await client.query(`SELECT r.state FROM product_review r JOIN catalog_product p ON p.id=r.product_id
        WHERE r.id=$1 AND r.author_member_id=$2 AND p.code=$3 FOR UPDATE OF r`,[id,owner,code])).rows[0];
      if(!row)throw missing();
      if(row.state!=="deleted"){
        await client.query(`UPDATE product_review r SET state='deleted',body=CASE WHEN EXISTS(
          SELECT 1 FROM legal_hold_binding b JOIN legal_hold h ON h.id=b.hold_id
          WHERE h.status='active' AND h.expires_at>now() AND
            (b.object_type='member' AND b.object_id=$2 OR b.object_type='product_review' AND b.object_id=r.id::text)
          ) THEN r.body ELSE NULL END WHERE r.id=$1`,[id,owner]);
        await client.query("UPDATE member SET privacy_erasure_revision=privacy_erasure_revision+1 WHERE id=$1",[owner]);
        await client.query("UPDATE privacy_export_artifact SET revoked_at=now() WHERE member_id=$1 AND revoked_at IS NULL",[owner]);
      }
      return {id};
    });
  }

  async queue(member:string|undefined,input:{limit?:unknown;cursor?:unknown}){
    const limit=pageLimit(input.limit,20,50),scope=pageScope(["product-review-reports"]),cursor=readPageCursor(input.cursor,scope);
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,member);
      await this.authority.requireWithClient(client,owner,"community.moderate");
      const rows=(await client.query<{id:string;cursorAt:string}>(`SELECT r.id,r.body,p.code AS product_code,r.created_at::text AS "cursorAt",
        (SELECT count(*)::int FROM product_review_report q WHERE q.review_id=r.id) AS reports
        FROM product_review r JOIN catalog_product p ON p.id=r.product_id WHERE r.state='published'
        AND EXISTS(SELECT 1 FROM product_review_report q WHERE q.review_id=r.id)
        AND ($1::timestamptz IS NULL OR (r.created_at,r.id)<($1::timestamptz,$2::uuid))
        ORDER BY r.created_at DESC,r.id DESC LIMIT $3`,[cursor?.at??null,cursor?.id??null,limit+1])).rows;
      return finishPage(rows,limit,scope);
    });
  }

  async hide(id:string,member:string|undefined){
    if(!uuid.test(id))throw missing();
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,member);
      await this.authority.requireWithClient(client,owner,"community.moderate");
      const row=(await client.query(`UPDATE product_review SET state='hidden' WHERE id=$1 AND state='published' RETURNING id`,[id])).rows[0];
      if(!row)throw missing();
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,trace_id)
        VALUES($1,'product_review.hide','product_review',$2,'EXPLICIT_MODERATION_ACTION',gen_random_uuid()::text)`,[`member:${owner}`,id]);
      return {id};
    });
  }
}
