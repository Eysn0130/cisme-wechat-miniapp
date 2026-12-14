import type {AppEnvironment} from '@cisme/config';
import type {DbClient} from './db.js';
import {finishPage,pageLimit,pageScope,readPageCursor} from './keysetPage.js';
import {memberDisplayIdentities} from './displayIdentity.js';
import {memberCardNumberProjection} from './memberCard.js';
import {sharingFail} from './sharingOfficerPolicy.js';

const currentCustomersSql=`FROM sharing_customer_relation r JOIN member m ON m.id=r.buyer_id
 WHERE r.officer_id=$1::uuid AND m.status='active' AND m.registration_completed_at IS NOT NULL
 AND r.removed_at IS NULL AND r.effective_at<=transaction_timestamp()
 AND (r.expires_at IS NULL OR r.expires_at>transaction_timestamp())`;

export async function dashboardCustomerCount(client:DbClient,officer:string){
 const result=await client.query<{count:number}>(`SELECT count(*)::int AS count ${currentCustomersSql}`,[officer]);
 return result.rows[0]!.count;
}

export async function dashboardProfiles(client:DbClient,env:AppEnvironment,buyerIds:string[]){
 if(!buyerIds.length)return new Map<string,never>();
 // This is a relationship-scoped member identity, independent of community publishing.
 const result=await client.query<{id:string;nickname:string;avatar:string|null;revision:string|null;card:string|null}>(`
  SELECT m.id,m.display_name AS nickname,p.avatar_data_url AS avatar,p.avatar_revision AS revision,
   ${memberCardNumberProjection} AS card FROM member m LEFT JOIN member_profile p ON p.member_id=m.id
   LEFT JOIN member_card_number mc ON mc.member_id=m.id
   WHERE m.id=ANY($1::uuid[]) AND m.status='active' AND m.registration_completed_at IS NOT NULL`,[buyerIds]);
 const identities=await memberDisplayIdentities(client,env,result.rows.map(row=>row.id));
 return new Map(result.rows.map(row=>[row.id,{
  nickname:row.nickname,cardNumber:row.card,avatar:row.avatar??'',avatarRevision:row.revision,
  displayIdentity:identities.get(row.id)?.publicBadge??null
 }]));
}

const customerKeySql=`overlay(overlay(left(encode(sha256(convert_to(r.officer_id::text||':customer:'||r.buyer_id::text,'UTF8')),'hex'),32)
 placing '5' from 13) placing '8' from 17)::uuid`;
type PageQuery={limit?:unknown;cursor?:unknown};
export async function dashboardCustomers(client:DbClient,env:AppEnvironment,officer:string,query:PageQuery,ordersSql:string,appId:string|null){
 // Rank each current customer once, before pagination. Only the sort key uses
 // epoch for customers without paid orders. No synthetic date leaves the API.
 const scope=pageScope(['officer-customers-by-order',officer]),limit=pageLimit(query.limit),cursor=readPageCursor(query.cursor,scope);
 const result=await client.query<{id:string;buyer_id:string;effective_at:Date;cursor_at:string;login:Date|null;
  quantity:string|null;paid:string|null;refund:string|null;latest:Date|null;last_ordered:Date|null}>(`WITH customers AS (
  SELECT r.buyer_id,r.effective_at,${customerKeySql} AS id ${currentCustomersSql}
 ), totals AS (
  SELECT buyer_member_id,sum(quantity) AS quantity,sum(cash_merchandise_cents) AS paid,
   sum(refunded::bigint) AS refund,max(paid_at) AS latest,max(ordered_at) AS last_ordered
  FROM (${ordersSql}) paid_orders JOIN customers ON customers.buyer_id=paid_orders.buyer_member_id
  GROUP BY buyer_member_id
 ), ranked AS (
  SELECT c.*,t.*,COALESCE(t.last_ordered,'epoch'::timestamptz) AS sort_at
  FROM customers c LEFT JOIN totals t ON t.buyer_member_id=c.buyer_id
 ) SELECT id,buyer_id,effective_at,quantity,paid,refund,latest,last_ordered,sort_at::text AS cursor_at,
   (SELECT max(w.last_login_at) FROM wechat_identity w WHERE w.member_id=buyer_id AND w.adapter='wechat'
    AND w.provider='wechat_miniprogram' AND w.app_id=$5) AS login FROM ranked
  WHERE ($2::timestamptz IS NULL OR (sort_at,id)<($2,$3::uuid))
  ORDER BY sort_at DESC,id DESC LIMIT $4`,[officer,cursor?.at??null,cursor?.id??null,limit+1,appId??null]);
 const page=finishPage(result.rows.map(row=>({...row,cursorAt:row.cursor_at})),limit,scope);
 const profiles=await dashboardProfiles(client,env,page.items.map(row=>row.buyer_id));
 return {...page,items:page.items.map(row=>({
  id:row.id,effectiveAt:row.effective_at,profile:profiles.get(row.buyer_id)??null,lastLoginAt:row.login,
  quantity:Number(row.quantity??0),paidCents:Number(row.paid??0),refundCents:Number(row.refund??0),
  lastPaidAt:row.latest,lastOrderedAt:row.last_ordered
 }))};
}

export async function dashboardPurchases(client:DbClient,officer:string,key:string,query:PageQuery,ordersSql:string){
 // Resolve the opaque key on every read, including pagination. A previous page is never authority.
 const customer=(await client.query<{buyer_id:string;version:number;control_version:number}>(`
  SELECT r.buyer_id,r.version,r.control_version ${currentCustomersSql} AND ${customerKeySql}=$2
  AND EXISTS(SELECT 1 FROM sharing_officer so WHERE so.member_id=r.officer_id AND so.state='active')`,[officer,key])).rows[0];
 if(!customer)sharingFail('SHARING_CUSTOMERS_UNAVAILABLE','客户归属已更新，请刷新列表',403);
 const scope=pageScope(['officer-purchases',officer,key,customer.version,customer.control_version]);
 const limit=pageLimit(query.limit),cursor=readPageCursor(query.cursor,scope);
 const rows=await client.query(`SELECT * FROM (${ordersSql} AND s.buyer_member_id=$2::uuid) paid_orders
  WHERE ($3::timestamptz IS NULL OR (ordered_at,order_id)<($3,$4::uuid))
  ORDER BY ordered_at DESC,order_id DESC LIMIT $5`,[officer,customer.buyer_id,cursor?.at??null,cursor?.id??null,limit+1]);
 const page=finishPage(rows.rows.map(r=>({id:r.order_id as string,cursorAt:r.ordered_cursor_at as string,row:r})),limit,scope);
 // Only the verified page can supply order IDs. Read every SKU from the order
 // snapshot, using the current public catalogue solely for navigation and cover.
 const details=await client.query<{order_id:string;line_number:number;product_name:string;sku_label:string;
  quantity:number;unit_price_cents:number;image:string|null;code:string|null}>(`
  SELECT l.order_id,l.line_number,l.product_name,l.sku_label,l.quantity,l.unit_price_cents,
   COALESCE(p.image_path,l.image_path) AS image,p.code
  FROM commerce_order_line l LEFT JOIN catalog_product p ON p.id=l.product_id
   AND p.publication_status='published' AND p.qualification_status='eligible'
  WHERE l.order_id=ANY($1::uuid[]) ORDER BY l.order_id,l.line_number`,[page.items.map(({id})=>id)]);
 const lines=new Map<string,typeof details.rows>();
 for(const line of details.rows){
  const group=lines.get(line.order_id)??[];
  group.push(line);lines.set(line.order_id,group);
 }
 return {...page,items:page.items.map(({id,row})=>({id,orderedAt:row.ordered_at,paidAt:row.paid_at,
  quantity:row.quantity,paidCents:Number(row.cash_merchandise_cents),refundCents:Number(row.refunded),
  lines:(lines.get(id)??[]).map(line=>({lineNumber:line.line_number,productName:line.product_name,
   productCode:line.code,productImage:line.image,skuLabel:line.sku_label,quantity:line.quantity,unitPriceCents:line.unit_price_cents}))
 }))};
}

export function dashboardOrderFilters(month:unknown,fulfillment:unknown){
 if(month!==undefined&&(typeof month!=='string'||!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)))
  sharingFail('SHARING_ORDER_MONTH_INVALID','请选择有效月份',422);
 if(fulfillment!==undefined&&(typeof fulfillment!=='string'||!['unshipped','shipped','received'].includes(fulfillment)))
  sharingFail('SHARING_ORDER_STATUS_INVALID','请选择有效状态',422);
 return {month:month as string|undefined,fulfillment:fulfillment as string|undefined};
}
