import type {AppEnvironment} from '@cisme/config';
import type {DbClient} from './db.js';
import {finishPage,pageLimit,pageScope,readPageCursor} from './keysetPage.js';
import {communityAuthors} from './memberProfile.js';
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
 const authors=await communityAuthors(client,buyerIds,env,true);
 return new Map(Object.entries(authors).map(([id,profile])=>[id,{
  nickname:profile.name,avatar:profile.avatar,avatarRevision:profile.avatarRevision,displayIdentity:profile.identityBadge??null
 }]));
}

export async function dashboardCustomers(client:DbClient,env:AppEnvironment,officer:string,query:{limit?:unknown;cursor?:unknown}){
 const scope=pageScope(['officer-customers',officer]),limit=pageLimit(query.limit),cursor=readPageCursor(query.cursor,scope);
 // A distinct key per officer. The reversible page cursor never carries a buyer's member ID.
 const result=await client.query<{id:string;buyer_id:string;effective_at:Date;cursor_at:string}>(`WITH customers AS (
  SELECT r.buyer_id,r.effective_at,
   overlay(overlay(left(encode(sha256(convert_to(r.officer_id::text||':customer:'||r.buyer_id::text,'UTF8')),'hex'),32)
    placing '5' from 13) placing '8' from 17)::uuid AS id
  ${currentCustomersSql}
 ) SELECT id,buyer_id,effective_at,effective_at::text AS cursor_at FROM customers
  WHERE ($2::timestamptz IS NULL OR (effective_at,id)<($2,$3::uuid))
  ORDER BY effective_at DESC,id DESC LIMIT $4`,[officer,cursor?.at??null,cursor?.id??null,limit+1]);
 const page=finishPage(result.rows.map(row=>({...row,cursorAt:row.cursor_at})),limit,scope);
 const profiles=await dashboardProfiles(client,env,page.items.map(row=>row.buyer_id));
 return {...page,items:page.items.map(row=>({id:row.id,effectiveAt:row.effective_at,profile:profiles.get(row.buyer_id)??null}))};
}

export function dashboardOrderFilters(month:unknown,fulfillment:unknown){
 if(month!==undefined&&(typeof month!=='string'||!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)))
  sharingFail('SHARING_ORDER_MONTH_INVALID','请选择有效月份',422);
 if(fulfillment!==undefined&&(typeof fulfillment!=='string'||!['unshipped','shipped','received'].includes(fulfillment)))
  sharingFail('SHARING_ORDER_STATUS_INVALID','请选择有效状态',422);
 return {month:month as string|undefined,fulfillment:fulfillment as string|undefined};
}
