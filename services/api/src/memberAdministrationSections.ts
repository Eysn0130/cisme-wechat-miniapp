import type {Capability} from '@cisme/contracts';
import type {DbClient} from './db.js';
import type {MemberAdministration} from './memberAdministration.js';
import {userSections,userFail,userNumber,type UserScope} from './memberAdministrationPolicy.js';
import {pageLimit,pageScope,readPageCursor,finishPage} from './keysetPage.js';
import {openPointsNote} from './memberPointsClub.js';
import {careDayRewards} from './careUsageRewards.js';
import {bankPayoutRetired,sharingOrderProjection,sharingOrderView,officerView,officerPolicyView,currentSharingPolicySql,pendingSharingReferrer,sharingWalletTotals,verifiedSharingOrderSql} from './sharingOfficer.js';
import {sharingV2BasisPoints} from './sharingOfficerV2.js';
import {DeliveryAddressService} from './deliveryAddress.js';
type Row=Record<string,any>;
const names:Record<string,string>={net_run:'净润洗发水',net_xie:'净屑洗发水',essence:'护理精华'};
function required(value:boolean){if(!value)userFail('CAPABILITY_REQUIRED','当前账号没有此分类的查看权限',403);}
export async function memberAdministrationSection(service:MemberAdministration,c:DbClient,actor:string,target:string,section:string,input:Row,scope:UserScope,caps:Capability[],sharing:{assignedReferrerName:string|null;linkSourceName:string|null;directCount:number}|null){
 if(!userSections.includes(section as any))userFail('USER_SECTION_INVALID','资料分类无效');
 if(section==='profile')return {section,data:await service.profile(c,target,scope)};
 const permission:Record<string,boolean>={addresses:scope.contact,care:scope.care,points:scope.points,vouchers:scope.rewards||scope.points,orders:scope.orders,aftersales:scope.orders,sharing:scope.sharing,'sharing-orders':scope.commission,settlements:scope.commission,posts:true,comments:true,support:scope.support,privacy:scope.privacy,logs:true};required(permission[section]===true);
 if(section==='addresses'){
  const rows=await new DeliveryAddressService(service.pool,service.config).administrationAddresses(c,target);
  await service.audit(c,actor,target,'member.admin.contact.view',{reason:'用户管理查看地址',fields:rows.length?['address']:[],addressIds:rows.map(r=>r.id)});
  return {section,items:rows.map(r=>({id:r.id,kind:'address',title:({home:'家庭地址',company:'公司地址',other:'其他地址'} as Row)[r.label],isDefault:r.isDefault,occurredAt:r.updatedAt,body:[r.address.recipientName+' · '+r.address.phone,[r.address.province,r.address.city,r.address.district,r.address.detail].filter(Boolean).join(' ')].join('\n'),source:{kind:'address',id:r.id}})),nextCursor:null};
 }
 if(section==='sharing'){
  const officer=(await c.query(`SELECT o.*,a.agreement_version FROM sharing_officer o
   LEFT JOIN sharing_v2_application a ON a.member_id=o.member_id AND a.application_version=o.v2_application_version
   WHERE o.member_id=$1`,[target])).rows[0],policy=(await c.query(currentSharingPolicySql)).rows[0];
  const relation=(await c.query(`SELECT r.source,r.version,r.effective_at,r.expires_at,o.referral_code,o.state,m.display_name AS referrer_name
   FROM sharing_customer_relation r JOIN sharing_officer o ON o.member_id=r.officer_id
   LEFT JOIN member m ON m.id=o.member_id AND m.status<>'deleted'
   WHERE r.buyer_id=$1 AND r.removed_at IS NULL
    AND r.effective_at<=transaction_timestamp() AND (r.expires_at IS NULL OR r.expires_at>transaction_timestamp())`,[target])).rows[0];
  const pending=await pendingSharingReferrer(c,target,policy?.enabled===true);
  const wallet=scope.commission?await sharingWalletTotals(c,target,bankPayoutRetired(service.config)):null;
  return {section,data:{officer:officerView(officer),policy:officerPolicyView(officer?.v2_application_version&&policy?{...policy,basis_points:sharingV2BasisPoints}:policy,service.config.wechatProfitSharingEnabled,bankPayoutRetired(service.config),service.config.wechatOfficerTransfer?.enabled===true),relation:relation??null,
   pendingReferrer:pending?{code:pending.code,label:pending.label,eligible:pending.eligible}:null,
   assignedReferrerName:sharing?.assignedReferrerName??null,linkSourceName:sharing?.linkSourceName??null,
   customerCount:sharing?.directCount??0,orderCount:wallet?.metrics.orderCount??null,
   commission:wallet?{...wallet.breakdown,...wallet.metrics,taxCents:wallet.metrics.settledTaxCents,netCents:wallet.metrics.settledNetCents}:null,
   canManage:scope.manage,canFinance:scope.finance}};
 }
 const limit=pageLimit(input.limit),key=pageScope(['member-admin-section',actor,target,section,section==='sharing-orders'?'ordered':'created',scope,input.day??null]),cursor=readPageCursor(input.cursor,key);
 const args:unknown[]=[target,cursor?.at??null,cursor?.id??null,limit+1];let sql='',map:(r:Row)=>Row=(r)=>r;
 const bound="($2::timestamptz IS NULL OR (x.at,x.id)<($2,$3::uuid))";
 // Project merchandise only for orders already scoped by this section.
 const products=(order:string,claim=false)=>`(SELECT json_agg(json_build_object(
   'lineNumber',l.line_number,'productCode',l.product_code,'productName',l.product_name,
   'skuLabel',l.sku_label,'image',l.image_path,'quantity',${claim?"(claim.value->>'quantity')::int":"l.quantity"}) ORDER BY l.line_number)
   FROM commerce_order_line l
   ${claim?"JOIN LATERAL jsonb_array_elements(a.lines) AS claim(value) ON claim.value->>'lineId'=l.id::text":""}
   WHERE l.order_id=${order}) AS lines`;
 if(section==='sharing-orders'){
  sql=`SELECT x.*,${products('x.order_id')},x.ordered_cursor_at AS cursor_at FROM(${sharingOrderProjection} WHERE ${verifiedSharingOrderSql} AND s.referrer_member_id=$1)x WHERE ($2::timestamptz IS NULL OR (x.ordered_at,x.order_id)<($2,$3::uuid)) ORDER BY x.ordered_at DESC,x.order_id DESC LIMIT $4`;
  const rows=(await c.query(sql,args)).rows.map(r=>({...r,id:r.order_id,cursorAt:r.cursor_at}));const page=finishPage(rows,limit,key);
  return {section,items:page.items.map(r=>({
   kind:'sharing_order',...sharingOrderView(r,bankPayoutRetired(service.config)),lines:r.lines??[],title:r.product_name,number:r.order_number,occurredAt:r.ordered_at,
   source:scope.orders?{kind:'order',id:r.order_id}:null,promotionSource:{kind:'sharing_order',id:r.order_id}
  })),nextCursor:page.nextCursor,hasMore:page.hasMore};
 }
 if(section==='care'){
  const day=input.day==null?null:String(input.day);if(day!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day+'T00:00:00Z'))||new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day))userFail('CARE_USAGE_PAGE_INVALID','护理日期无效');args.push(day);
  sql=`SELECT x.* FROM(SELECT k.*,k.created_at AS at,k.created_at::text AS cursor_at,k.care_day::text AS day FROM member_points_checkin k WHERE k.member_id=$1 AND ($5::date IS NULL OR k.care_day=$5))x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'care',occurredAt:r.created_at,day:r.day,title:r.products.map((p:string)=>names[p]??p).join(' · '),products:r.products,note:openPointsNote(service.config,{id:r.id,member_id:r.member_id,note_encrypted:r.note_encrypted,key_version:r.key_version}),version:r.version,updatedAt:r.updated_at});
 }else if(section==='points'){
  sql=`SELECT x.* FROM(SELECT e.id,e.occurred_at AS at,e.occurred_at::text AS cursor_at,e.entry_type,e.available_delta,e.frozen_delta,e.reserved_delta,e.debt_delta,e.used_delta,e.expired_delta,
   t.reason,t.rule_version,g.source_type,g.source_id,g.component,g.expires_at,
   (SELECT o.id FROM commerce_order o WHERE o.member_id=$1 AND o.id::text=COALESCE(e.metadata->>'orderId',CASE WHEN g.source_type IN ('shopping','first_order') THEN g.source_id END)) AS order_id
   FROM points_entry e LEFT JOIN points_transaction t ON t.id=e.transaction_id LEFT JOIN points_grant g ON g.id=e.grant_id WHERE e.member_id=$1)x
   WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'points',title:r.reason||r.entry_type,state:r.entry_type,occurredAt:r.at,ruleVersion:r.rule_version,component:r.component,expiresAt:r.expires_at,
   changes:{available:userNumber(r.available_delta),frozen:userNumber(r.frozen_delta),reserved:userNumber(r.reserved_delta),debt:userNumber(r.debt_delta),used:userNumber(r.used_delta),expired:userNumber(r.expired_delta)},
   source:r.order_id&&scope.orders?{kind:'order',id:r.order_id}:r.source_type==='questionnaire'?{kind:'profile'}:['care_day','care_streak'].includes(r.source_type)&&/^\d{4}-\d{2}-\d{2}$/.test(r.source_id)&&scope.care?{kind:'care',day:r.source_id}:null});
 }else if(section==='vouchers'){
  sql=`SELECT x.* FROM(
   SELECT v.id,'travel_voucher'::text AS kind,a.title,v.issued_at AS at,v.issued_at::text AS cursor_at,CASE WHEN v.state='unused' AND v.expires_at<=now() THEN 'expired' ELSE v.state END AS state,v.expires_at,0::bigint AS amount,0::bigint AS threshold,v.claim_id AS linked_id,NULL::text AS number,NULL::jsonb AS detail
   FROM reward_voucher v JOIN reward_activity a ON a.id=v.activity_id WHERE ${scope.rewards?'true':'false'} AND v.member_id=$1
   UNION ALL SELECT p.id,'purchase_coupon','满198减20正装券',p.issued_at,p.issued_at::text,CASE WHEN p.state='available' AND p.expires_at<=now() THEN 'expired' ELSE p.state END,p.expires_at,p.discount_cents,p.threshold_cents,p.order_id,NULL,NULL
   FROM member_purchase_coupon p WHERE ${scope.rewards?'true':'false'} AND p.member_id=$1
   UNION ALL SELECT r.id,'points_gift',COALESCE(r.item_snapshot->>'name',r.item_snapshot->>'productName','积分兑换'),r.created_at,r.created_at::text,r.state,NULL,r.points_cost,0,r.id,NULL,jsonb_build_object('quantity',r.quantity)
   FROM member_points_redemption r WHERE ${scope.points?'true':'false'} AND r.member_id=$1
   UNION ALL SELECT a.id,'travel_claim',COALESCE(a.item_snapshot->>'name','旅行洗护套'),a.created_at,a.created_at::text,a.state,NULL,0,0,a.id,a.claim_number,jsonb_build_object('bundle',a.bundle_code)
   FROM activity_reward_claim a WHERE ${scope.rewards?'true':'false'} AND a.member_id=$1)x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:r.kind,title:r.title,state:r.state,occurredAt:r.at,expiresAt:r.expires_at,amount:userNumber(r.amount),threshold:userNumber(r.threshold),number:r.number,detail:r.detail,
   source:r.kind==='purchase_coupon'&&r.linked_id&&scope.orders?{kind:'order',id:r.linked_id}:r.kind==='travel_claim'&&caps.includes('commerce.fulfillment.manage')?{kind:'reward_claim',id:r.id}:r.kind==='travel_voucher'&&scope.manage&&caps.includes('commerce.product.manage')?{kind:'reward_voucher',id:r.id}:r.kind==='points_gift'&&caps.includes('commerce.fulfillment.manage')?{kind:'points_gift',id:r.id}:null});
 }else if(section==='orders'){
  sql=`SELECT x.* FROM(SELECT o.id,o.created_at AS at,o.created_at::text AS cursor_at,o.order_number,o.status,o.total_cents,o.points_spent,CASE WHEN o.points_spent>0 THEN GREATEST(0,o.member_discount_cents-o.coupon_discount_cents) ELSE 0 END AS points_discount_cents,o.coupon_discount_cents,
   o.paid_at,${products('o.id')},
   (SELECT sum(COALESCE(v.payer_total_cents,pay.amount_cents)) FROM commission_payment_inbox pay
    LEFT JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=pay.id WHERE pay.order_id=o.id AND pay.state='applied' AND o.status='paid') AS paid,
   (SELECT sum(ri.refund_cents) FROM commission_refund_intent ri WHERE ri.order_id=o.id AND ri.state='succeeded') AS gross_refund,
   (SELECT sum(COALESCE(a.payer_refund_cents,ri.payer_refund_cents)) FROM commission_refund_intent ri
    LEFT JOIN commerce_refund_amount a ON a.refund_intent_id=ri.id WHERE ri.order_id=o.id AND ri.state='succeeded') AS refunded,
   (SELECT string_agg(l.product_name,' · ' ORDER BY l.line_number) FROM commerce_order_line l WHERE l.order_id=o.id) AS title,
   ship.shipped_at,ship.receipt_confirmed_at FROM commerce_order o LEFT JOIN commerce_shipment ship ON ship.order_id=o.id
   WHERE o.member_id=$1 AND o.transaction_source_kind='verified_commerce')x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'order',title:r.title||'商品订单',lines:r.lines??[],number:r.order_number,occurredAt:r.at,paidAt:r.paid_at,verifiedPayment:r.paid!=null,state:r.gross_refund&&userNumber(r.gross_refund)>=userNumber(r.total_cents)?'refunded':r.status==='paid'?r.receipt_confirmed_at?'received':r.shipped_at?'shipped':'awaiting_dispatch':r.status,
   amountCents:userNumber(r.total_cents),paidCents:userNumber(r.paid),refundedCents:userNumber(r.refunded),pointsSpent:userNumber(r.points_spent),pointsDiscountCents:userNumber(r.points_discount_cents),couponDiscountCents:userNumber(r.coupon_discount_cents),source:{kind:'order',id:r.id}});
 }else if(section==='aftersales'){
  sql=`SELECT x.* FROM(SELECT a.id,a.created_at AS at,a.created_at::text AS cursor_at,a.order_id,a.kind,a.state,a.amount_cents,a.reason,o.order_number,${products('o.id',true)},ri.state AS refund_state
   FROM commerce_aftersale_case a JOIN commerce_order o ON o.id=a.order_id AND o.member_id=a.member_id
   LEFT JOIN commission_refund_intent ri ON ri.request_id=a.refund_request_id AND ri.order_id=o.id
   WHERE a.member_id=$1 AND o.transaction_source_kind='verified_commerce')x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'aftersale',lines:r.lines??[],title:r.kind==='return_refund'?'退货退款':'退款',number:r.order_number,state:r.refund_state==='succeeded'?'refunded':r.state,occurredAt:r.at,amountCents:userNumber(r.amount_cents),body:r.reason,source:{kind:'order',id:r.order_id}});
 }else if(section==='settlements'){
  sql=`SELECT x.* FROM(SELECT l.id,l.created_at AS at,l.created_at::text AS cursor_at,l.batch_id,b.period,CASE WHEN l.state='reviewed' AND l.payout_unknown_at IS NOT NULL THEN 'unknown' WHEN l.state='reviewed' AND l.payout_by IS NOT NULL THEN 'paying' ELSE l.state END AS state,l.offset_cents,l.gross_cents,l.tax_cents,l.net_cents,l.paid_at,l.payment_reference FROM sharing_settlement_line l JOIN sharing_settlement_batch b ON b.id=l.batch_id WHERE l.member_id=$1)x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'settlement',offsetCents:userNumber(r.offset_cents),title:r.period+' 月结',state:r.state,occurredAt:r.at,grossCents:userNumber(r.gross_cents),taxCents:r.tax_cents===null?null:userNumber(r.tax_cents),netCents:r.net_cents===null?null:userNumber(r.net_cents),paidAt:r.paid_at,paymentReference:scope.finance?r.payment_reference:undefined,source:scope.finance?{kind:'sharing_settlement',id:r.id,batchId:r.batch_id}:null});
 }else if(section==='posts'){
  sql=`SELECT x.* FROM(SELECT p.id,p.published_at AS at,p.published_at::text AS cursor_at,r.title,r.body,p.state FROM ugc_post p JOIN ugc_post_revision r ON r.post_id=p.id AND r.revision=p.published_revision WHERE p.author_member_id=$1 AND p.state='published' AND p.visibility='public')x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'post',title:r.title||'护理分享',body:r.body?.slice(0,160)??'',state:r.state,occurredAt:r.at,source:{kind:'post',id:r.id}});
 }else if(section==='comments'){
  sql=`SELECT x.* FROM(SELECT e.id,'editorial_comment'::text AS kind,e.created_at AS at,e.created_at::text AS cursor_at,e.body,e.state,e.article_id AS parent_id FROM editorial_comment e WHERE e.author_member_id=$1 AND e.state='published'
   UNION ALL SELECT u.id,'ugc_comment',u.created_at,u.created_at::text,u.body,u.state,u.post_id FROM ugc_comment u JOIN ugc_post p ON p.id=u.post_id WHERE u.author_member_id=$1 AND u.state='published' AND p.state='published' AND p.visibility='public')x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:r.kind,title:'公开评论',body:r.body,state:r.state,occurredAt:r.at,source:{kind:r.kind==='editorial_comment'?'editorial':'post',id:r.parent_id}});
 }else if(section==='support'){
  sql=`SELECT x.* FROM(SELECT sc.id,sc.created_at AS at,sc.created_at::text AS cursor_at,sc.status,sc.priority,sc.team_unread_count,sc.current_handler_principal_id,
   (SELECT sm.body FROM support_message sm WHERE sm.conversation_id=sc.id AND sm.sender_type='user' ORDER BY sm.sequence DESC LIMIT 1) AS preview FROM support_conversation sc WHERE sc.member_id=$1)x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'support',title:'客服会话',state:r.status,priority:r.priority,unread:userNumber(r.team_unread_count),body:r.preview?.slice(0,160)??'',occurredAt:r.at,source:{kind:'support',id:r.id}});
 }else if(section==='privacy'){
  sql=`SELECT x.* FROM(SELECT p.id,p.created_at AS at,p.created_at::text AS cursor_at,p.kind,p.scope_code,p.status,p.message,p.response,p.version FROM privacy_request p WHERE p.member_id=$1)x WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'privacy',title:({access:'查阅资料',export:'资料副本',correct:'更正资料',delete:'删除或注销',withdraw:'撤回授权'} as Row)[r.kind]||r.kind,state:r.status,body:r.message,reply:r.response,scopeCode:r.scope_code,occurredAt:r.at,source:{kind:'privacy',id:r.id}});
 }else if(section==='logs'){
  sql=`SELECT x.* FROM(SELECT a.id,a.created_at AS at,a.created_at::text AS cursor_at,a.action,a.reason_code,NULL::text AS care_day
   FROM audit_log a WHERE a.principal_id='member:'||$1::uuid::text
   AND a.action NOT LIKE 'member.admin.%' AND a.object_type<>'care_cycle'
   AND a.action !~ '^(catalog[.]|commission[.]|points_action[.]|tester_enrollment[.]|emergency_switch[.]|worker_failure[.]|support[.](assign|reply|purge)|sharing[.](admin[.]|policy|officer_state|review_line|begin_payment|mark_unknown|confirm_failure|record_payment|record_recovery|prepare_month|void_line|payee_read|settlement_export|customer[.]|customer_relation|transfer_customer|retry_profit|approve_order_attribution|order_attribution[.]))'
   AND (${scope.care?'true':'false'} OR (a.object_type NOT IN ('care_cycle','member_care_profile','member_points_checkin') AND a.action !~ '^(care_|care[.]|member[.]care)'))
   AND (${scope.orders?'true':'false'} OR a.action !~ '^(commerce[.]|order[.])')
   AND (${scope.support?'true':'false'} OR a.action NOT LIKE 'support.%')
   AND (a.object_type NOT IN ('commerce_order','order') OR EXISTS(SELECT 1 FROM commerce_order o WHERE o.id=a.object_id AND o.member_id=$1))
   AND (a.object_type<>'support_conversation' OR EXISTS(SELECT 1 FROM support_conversation sc WHERE sc.id=a.object_id AND sc.member_id=$1))
   UNION ALL SELECT overlay(overlay(md5('care-command:'||cmd.member_id::text||':'||cmd.operation_id) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid,cmd.created_at,cmd.created_at::text,'care.usage.save',NULL::text,k.care_day::text
   FROM member_points_command cmd JOIN member_points_checkin k ON k.id=cmd.source_id AND k.member_id=cmd.member_id
   WHERE ${scope.care?'true':'false'} AND cmd.member_id=$1 AND cmd.action='checkin')x
   WHERE ${bound} ORDER BY x.at DESC,x.id DESC LIMIT $4`;
  map=r=>({id:r.id,kind:'audit',title:r.action,occurredAt:r.at,reasonCode:/^[A-Z_]+$/.test(r.reason_code??'')?r.reason_code:null,...(r.care_day?{source:{kind:'care',day:r.care_day}}:{})});
 }

 const rows=(await c.query(sql,args)).rows,items=rows.slice(0,limit).map(map);
 if(section==='care'&&scope.points){const rewards=await careDayRewards(c,target,items.map(r=>r.day));for(const item of items)item.rewards=rewards.get(item.day);}
 const page=finishPage(rows.map(r=>({id:r.id,cursorAt:r.cursor_at})),limit,key);
 return {section,items,nextCursor:page.nextCursor,hasMore:page.hasMore};
}
