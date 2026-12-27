import {unverifiedWechatRefundSql,wechatComplaintSql} from './sharingOfficerV2.js';
import {randomUUID} from 'node:crypto';
import {CANONICAL_WECHAT_MINIPROGRAM_APP_ID,type AppConfig} from '@cisme/config';
import type {DbClient} from './db.js';
import {finishPage,pageLimit,pageScope,readPageCursor} from './keysetPage.js';
import {sharingCommandDigest} from './sharingOfficerCrypto.js';
import {customerAccess,customerDescendantsSql,customerSearch,lockOfficerHierarchy,preventCustomerCycle,sharingAdminCustomers} from './sharingOfficerCustomerAdmin.js';
import {dashboardCustomerCount} from './sharingOfficerDashboard.js';
import {sharingFail as fail,sharingId as id,sharingInt as int,sharingText as text} from './sharingOfficerPolicy.js';
import {sharingMemberCards} from './sharingOfficerReview.js';

type Input=Record<string,unknown>;
type Party={id:string;displayName:string;userCode:string};
type Officer=Party&{state:string;version:number;applicationVersion:number|null;cursorAt:string};
type Customer=Party&{version:number;controlVersion:number;effectiveAt:Date;expiresAt:Date|null;removedAt:null;restorable:boolean};
type Order={order_id:string;amount_cents:string;state:'transferable'|'paid'|'refunded'|'blocked';blocked_reason:string|null;ledger_ids:string[]};
const officerSql=`SELECT o.member_id AS id,m.display_name AS "displayName",n.user_code AS "userCode",o.state,o.version,
 o.v2_application_version AS "applicationVersion",o.updated_at::text AS "cursorAt"
 FROM sharing_officer o JOIN member m ON m.id=o.member_id JOIN member_card_number n ON n.member_id=m.id
 WHERE m.status='active' AND m.registration_completed_at IS NOT NULL`;
const eligibleSql=`o.state='active' AND (o.v2_application_version IS NULL
 OR sharing_v2_approval_at(o.member_id,o.v2_application_version)<=clock_timestamp())`;

function changed():never{fail('VERSION_CONFLICT','归属、资格或佣金已变化，请重新确认');}
function checkParties(actor:string,source:string,buyer:string,recipient?:string){
 if([source,buyer,recipient].includes(actor))fail('SHARING_SELF_REVIEW_FORBIDDEN','不能调整涉及本人的推荐归属',403);
 if(recipient===source)fail('SHARING_CUSTOMER_UNCHANGED','请选择另一位分享官',422);
 if(recipient===buyer)fail('SHARING_SELF_REFERRAL','客户不能归属本人',422);
}

async function officer(client:DbClient,memberId:string,recipient=false,lock=false){
 const result=await client.query<Officer>(`${officerSql} AND o.member_id=$1 AND ${recipient?eligibleSql:"o.state IN ('active','suspended')"}
  ${lock?'FOR SHARE OF o,m,n':''}`,[memberId]);
 return result.rows[0]??changed();
}

function officerCard({applicationVersion:_,cursorAt:__,...row}:Officer){return row;}

async function currentCustomer(client:DbClient,buyer:string,lock=false){
 const result=await client.query<Customer&{officerId:string;eventId:string}>(`SELECT r.buyer_id AS id,
   m.display_name AS "displayName",n.user_code AS "userCode",r.officer_id AS "officerId",e.id AS "eventId",
   r.version,r.control_version AS "controlVersion",r.effective_at AS "effectiveAt",r.expires_at AS "expiresAt",r.removed_at AS "removedAt",
   NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.buyer_id=r.buyer_id AND i.state='pending'
    AND i.source='member_choice' AND i.officer_id<>r.officer_id) AS restorable
  FROM sharing_customer_relation r JOIN member m ON m.id=r.buyer_id JOIN member_card_number n ON n.member_id=m.id
  JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version AND e.to_officer_id=r.officer_id
  WHERE r.buyer_id=$1 AND m.status='active' AND m.registration_completed_at IS NOT NULL AND r.removed_at IS NULL
   AND r.effective_at<=clock_timestamp() AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM sharing_relation_event later WHERE later.buyer_id=r.buyer_id AND later.version>r.version)
  ${lock?'FOR UPDATE OF r FOR SHARE OF m,n':''}`,[buyer]);
 if(!result.rows[0])return null;
 const {officerId,eventId,...customer}=result.rows[0];
 return {officerId,eventId,customer};
}

async function targets(client:DbClient,actor:string,source:string,buyer:string,search:string,input:Input){
 const key=pageScope(['sharing-customer-targets',actor,source,buyer,search]);
 const limit=pageLimit(input.limit),cursor=readPageCursor(input.cursor,key);
 const args:unknown[]=[buyer,source,actor,cursor?.at??null,cursor?.id??null,limit+1];
 const rows=await client.query<Officer>(`${customerDescendantsSql}
  ${officerSql} AND ${eligibleSql} AND o.member_id NOT IN ($2,$3)
   AND NOT EXISTS(SELECT 1 FROM descendants d WHERE d.id=o.member_id)
   AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.buyer_id=$1 AND i.state='pending'
    AND i.source='member_choice' AND i.officer_id<>o.member_id)
   AND ${customerSearch(search,args)}
   AND ($4::timestamptz IS NULL OR (o.updated_at,o.member_id)<($4,$5::uuid))
  ORDER BY o.updated_at DESC,o.member_id DESC LIMIT $6`,args);
 const page=finishPage(rows.rows,limit,key);
 return {...page,items:page.items.map(officerCard)};
}

function blockedMessage(reason:string|null){
 if(reason==='reserved')return '有佣金已进入结算或打款流程，请先完成或撤销结算';
 if(reason==='dispute')return '有订单正在售后、退款或申诉中，请处理完毕后重试';
 return '有订单的支付或佣金记录待核对，请先完成核对';
}

// Use the same evidence for preview and commit. A release changes the set of
// ledger entries even when the net amount and order count stay the same.
async function transferPlan(client:DbClient,config:AppConfig,actor:string,finance:boolean,source:Officer,
 relation:NonNullable<Awaited<ReturnType<typeof currentCustomer>>>,recipientId:string,lock=false){
 const buyer=relation.customer.id;
 const recipient=await officer(client,recipientId,true,lock);
 const intent=(await client.query(`SELECT id,officer_id,source FROM sharing_v2_referral_intent
  WHERE buyer_id=$1 AND state='pending' ${lock?'FOR UPDATE':''}`,[buyer])).rows[0];
 if(intent?.source==='member_choice'&&intent.officer_id!==recipient.id)
  fail('SHARING_CUSTOMER_REPLACEMENT_PENDING','会员已选择其他推荐人，不能覆盖本人的选择');
 await preventCustomerCycle(client,buyer,recipient.id);
 const policy=(await client.query('SELECT id,enabled,attribution_days FROM sharing_policy ORDER BY version DESC LIMIT 1')).rows[0];
 if(!policy?.enabled)fail('SHARING_UNAVAILABLE','当前暂不可更换推荐人',503);
 const {rows:orders}=await client.query<Order>(`SELECT s.order_id,s.amount_cents::text,
   CASE WHEN sp.state IN ('processing','review') OR h.unresolved THEN 'blocked' ELSE s.state END AS state,
   CASE WHEN sp.state IN ('processing','review') THEN 'reserved' WHEN h.unresolved THEN 'dispute' ELSE s.blocked_reason END AS blocked_reason,
   ARRAY(SELECT l.id FROM commission_ledger_entry l WHERE l.order_id=s.order_id ORDER BY l.id) AS ledger_ids
  FROM sharing_transfer_order_status s LEFT JOIN sharing_profit_order sp ON sp.order_id=s.order_id
  CROSS JOIN LATERAL (SELECT s.state='transferable' AND (${unverifiedWechatRefundSql('s')} OR ${wechatComplaintSql('s')}) AS unresolved) h
  WHERE s.buyer_id=$1 AND s.officer_id=$2 ORDER BY s.order_id`,[buyer,source.id]);
 const transferable=orders.filter(o=>o.state==='transferable'),blocked=orders.find(o=>o.state==='blocked');
 const needsFinance=Boolean(transferable.length||blocked);
 const blockedReason=needsFinance&&!finance?'有未完结佣金，需要结算审批权限':blocked?blockedMessage(blocked.blocked_reason):'';
 const ids=[source.id,buyer,recipient.id];
 const identities=(await client.query(`SELECT n.member_id,n.number,p.avatar_revision,so.state,so.version
   FROM member_card_number n LEFT JOIN member_profile p ON p.member_id=n.member_id
   LEFT JOIN sharing_officer so ON so.member_id=n.member_id
   WHERE n.member_id=ANY($1::uuid[]) AND ($2::boolean OR EXISTS(
    SELECT 1 FROM wechat_identity i WHERE i.member_id=n.member_id AND i.provider='wechat_miniprogram'
     AND i.app_id=$3)) ORDER BY n.member_id`,[ids,['development','test'].includes(config.env),CANONICAL_WECHAT_MINIPROGRAM_APP_ID])).rows;
 if(identities.length!==ids.length)changed();
 const token=sharingCommandDigest(config,{action:'transfer_customer',actor,source,relation,recipient,identities,policy,intent,orders,finance});
 const transferCents=finance?transferable.reduce((sum,row)=>sum+Number(row.amount_cents),0):0;
 if(!Number.isSafeInteger(transferCents)||transferCents<0)fail('SHARING_TRANSFER_BLOCKED','佣金金额异常，请先核对');
 const preview={transferCount:finance?transferable.length:0,transferCents,paidCount:finance?orders.filter(o=>o.state==='paid').length:0,blockedReason,token};
 return {recipient,policy,intent,transferable,needsFinance,preview};
}

export async function sharingCustomerOptions(client:DbClient,config:AppConfig,actor:string,input:Input){
 const {points,...scope}=await customerAccess(client,config,actor);
 if(!scope.customers)fail('CAPABILITY_REQUIRED','没有客户归属查看权限',403);
 if(!input||typeof input!=='object'||Array.isArray(input))fail('SHARING_INPUT_INVALID','请求内容无效',422);
 if(Object.keys(input).some(k=>!['section','memberId','buyerId','recipientId','customerFilter','search','cursor','limit'].includes(k)))
  fail('SHARING_INPUT_INVALID','请求内容无效',422);
 if(input.limit!==undefined)int(input.limit,'每页数量',1,50);
 const section=text(input.section,'分类');
 if(!['customers','current','targets','preview'].includes(section))fail('SHARING_FILTER_INVALID','分类无效',422);
 const edit=section==='targets'||section==='preview';
 if(edit&&!scope.adjustCustomers)fail('CAPABILITY_REQUIRED','仅最高管理员可调整客户归属',403);
 const search=input.search===undefined?'':text(input.search,'搜索内容',0,80);
 const buyer=section==='customers'?null:id(input.buyerId).toLowerCase();
 const requested=section==='current'?null:id(input.memberId).toLowerCase();
 const recipientId=section==='preview'?id(input.recipientId).toLowerCase():undefined;
 if(edit)checkParties(actor,requested!,buyer!,recipientId);
 const relation=buyer?await currentCustomer(client,buyer):null;
 const base={memberId:actor,scope};
 if(edit&&relation?.officerId!==requested)changed();
 const sourceId=requested??relation?.officerId;
 const filter=section==='customers'?text(input.customerFilter??'retained','分类'):undefined;
 await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,after_state,trace_id)
  VALUES($1,'sharing.admin.customers.read','member',$2,'SHARING_RELATION_CONTROL',$3,$4)`,
  [`member:${actor}`,sourceId??buyer,{section,filter,points,searchUsed:Boolean(search)},randomUUID()]);
 if(!sourceId)return {...base,officer:null,customer:null};
 const source=await officer(client,sourceId);
 const page=section==='customers'?await sharingAdminCustomers(client,actor,sourceId,filter!,pageLimit(input.limit),input.cursor,search)
  :section==='targets'?await targets(client,actor,sourceId,buyer!,search,input):null;
 const plan=recipientId?await transferPlan(client,config,actor,scope.finance,source,relation!,recipientId):null;
 const ids=[sourceId,...(buyer?[buyer]:[]),...(recipientId?[recipientId]:[]),...(page?.items.map(r=>r.id)??[])];
 const cards=await sharingMemberCards(client,ids,{profile:true,points},config.env);
 const decorate=<T extends {id:string}>(row:T)=>({...row,...cards.get(row.id)});
 if(!cards.has(sourceId)||buyer&&!cards.has(buyer)||recipientId&&!cards.has(recipientId))changed();
 return {...base,officer:decorate(officerCard(source)),
  ...(section==='customers'?{customerCount:await dashboardCustomerCount(client,sourceId)}:{}),
  ...(page?{...page,items:page.items.filter(row=>cards.has(row.id)).map(decorate)}:{}),
  ...(relation?{customer:decorate(relation.customer)}:{}),
  ...(plan?{recipient:decorate(officerCard(plan.recipient)),preview:plan.preview}:{})};
}

export async function transferSharingCustomer(client:DbClient,config:AppConfig,actor:string,input:Input){
 const sourceId=id(input.memberId).toLowerCase(),buyer=id(input.buyerId).toLowerCase(),recipientId=id(input.recipientId).toLowerCase();
 checkParties(actor,sourceId,buyer,recipientId);
 const allowed=['memberId','buyerId','recipientId','expectedVersion','expectedControlVersion','expectedOfficerVersion',
  'expectedRecipientVersion','previewToken','confirmed','reason'];
 if(Object.keys(input).some(k=>!allowed.includes(k)))fail('SHARING_INPUT_INVALID','不能指定订单或金额，请按完整预览确认',422);
 const reason=text(input.reason,'调整依据',2);
 if(input.confirmed!==true)fail('SHARING_CUSTOMER_CONFIRM_REQUIRED','请再次确认推荐归属调整',422);
 const token=text(input.previewToken,'归属预览',64,64);
 const version=int(input.expectedVersion,'推荐关系版本',1,2_000_000_000),control=int(input.expectedControlVersion,'管理版本',1,2_000_000_000);
 const sourceVersion=int(input.expectedOfficerVersion,'分享官版本',1,2_000_000_000);
 const recipientVersion=int(input.expectedRecipientVersion,'新分享官版本',1,2_000_000_000);
 // Payment and release workers lock orders before the buyer relation. Read
 // fresh facts after waiting, then hold both kinds of lock through commit.
 await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
 await client.query('SELECT id FROM commerce_order WHERE member_id=$1 ORDER BY id FOR UPDATE',[buyer]);
 await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`sharing-relation:${buyer}`]);
 await lockOfficerHierarchy(client,buyer);
 const {adjustCustomers,finance}=await customerAccess(client,config,actor);
 if(!adjustCustomers)fail('CAPABILITY_REQUIRED','仅最高管理员可调整客户归属',403);
 const relation=await currentCustomer(client,buyer,true);
 if(!relation||relation.officerId!==sourceId||relation.customer.version!==version||relation.customer.controlVersion!==control)changed();
 const source=await officer(client,sourceId,false,true);
 if(source.version!==sourceVersion)changed();
 const {recipient,policy,intent,transferable,preview,needsFinance}=await transferPlan(client,config,actor,finance,source,relation,recipientId,true);
 if(recipient.version!==recipientVersion)changed();
 if(needsFinance&&!finance)fail('CAPABILITY_REQUIRED','调整未完结佣金需要结算审批权限',403);
 if(preview.blockedReason)fail('SHARING_TRANSFER_BLOCKED',preview.blockedReason);
 if(preview.token!==token)changed();
 const event=(await client.query(`INSERT INTO sharing_relation_event(buyer_id,version,from_officer_id,to_officer_id,visit_id,source)
  VALUES($1,$2,$3,$4,NULL,'operations_confirmed') RETURNING id`,[buyer,version+1,sourceId,recipientId])).rows[0];
 // The administrator explicitly confirmed this relation. A later reversal of
 // an older qualifying purchase must not delete it as provisional protection.
 const updated=(await client.query(`UPDATE sharing_customer_relation r SET officer_id=e.to_officer_id,visit_id=NULL,source=e.source,
   effective_at=e.occurred_at,expires_at=e.occurred_at+make_interval(days=>$2),policy_id=$3,version=e.version,
   control_version=r.control_version+1,paid_protection=false
  FROM sharing_relation_event e WHERE e.id=$1 AND r.buyer_id=e.buyer_id AND r.officer_id=e.from_officer_id
   AND r.version=$4 AND r.control_version=$5 AND r.removed_at IS NULL AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
  RETURNING r.version,r.control_version`,[event.id,recipient.applicationVersion?null:policy.attribution_days,policy.id,version,control])).rows[0];
 if(!updated)changed();
 if(intent)await client.query(`UPDATE sharing_v2_referral_intent SET state=CASE WHEN officer_id=$2 THEN 'bound' ELSE 'released' END
  WHERE id=$1 AND state='pending'`,[intent.id,recipientId]);
 if(transferable.length){
  try{
   const facts=await client.query(`INSERT INTO sharing_order_transfer(order_id,relation_event_id,actor_id,application_version,amount_cents)
    SELECT t.order_id,$1,$2,$3,t.cents FROM unnest($4::uuid[],$5::bigint[]) AS t(order_id,cents)`,
    [event.id,actor,recipient.applicationVersion,transferable.map(row=>row.order_id),transferable.map(row=>row.amount_cents)]);
   if(facts.rowCount!==transferable.length)changed();
  }catch(error){
   if(error instanceof Error){
    if(error.message==='SHARING_TRANSFER_ACTOR_REQUIRED')fail('CAPABILITY_REQUIRED','调整佣金的权限已变化',403);
    if(error.message==='SHARING_TRANSFER_CYCLE')fail('SHARING_REFERRAL_CYCLE','不能形成循环推荐关系');
    if(['SHARING_TRANSFER_RELATION_CHANGED','SHARING_TRANSFER_ORDER_INELIGIBLE'].includes(error.message))changed();
   }
   throw error;
  }
 }
 const {transferCount,transferCents,paidCount}=preview;
 const result={transferred:true,version:updated.version,controlVersion:updated.control_version,transferCount,transferCents,paidCount};
 await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
  VALUES($1,'sharing.customer.transfer','member',$2,'SHARING_CUSTOMER_CONTROL',$3,$4,$5)`,
  [`member:${actor}`,buyer,{officerId:sourceId,version,controlVersion:control,relationEventId:relation.eventId},
   {...result,officerId:recipientId,relationEventId:event.id,reason},randomUUID()]);
 return result;
}
