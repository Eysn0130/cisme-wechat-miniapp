import {shippingPayment} from './shippingPayment.js';
import {createHash,randomUUID} from 'node:crypto';
import type pg from 'pg';
import {DomainError} from '@cisme/domain';
import {transaction,type DbClient} from './db.js';
import type {WechatTradeAccountClient} from './wechatTradeAccount.js';
import type {WechatOrderShippingClient} from './wechatOrderShipping.js';

export const WECHAT_TRADE_EVENTS=new Set(['wxa_trade_controlled','trade_manage_remind_access_api','trade_manage_remind_shipping','trade_manage_order_settlement']);
const invalid=():never=>{throw new DomainError('WECHAT_TRADE_NOTICE_INVALID','微信交易通知无效',422);};
export function tradeNotice(value:unknown,appId:string){
  if(!value||typeof value!=='object'||Array.isArray(value))return invalid();
  const v=value as Record<string,unknown>;
  if(v.MsgType!=='event'||typeof v.Event!=='string'||!WECHAT_TRADE_EVENTS.has(v.Event)
    ||v.appid!==undefined&&v.appid!==appId||typeof v.CreateTime!=='number'||!Number.isSafeInteger(v.CreateTime)||v.CreateTime<1||v.CreateTime>Math.floor(Date.now()/1000)+300)return invalid();
  const payload:Record<string,string|number>={Event:v.Event,CreateTime:v.CreateTime};
  const orderEvent=['trade_manage_remind_shipping','trade_manage_order_settlement'].includes(v.Event);
  for(const name of ['transaction_id','merchant_id','merchant_trade_no'] as const){
    if(!orderEvent)continue;
    const field=v[name];if(typeof field!=='string'||!field||field.length>64||!/^[-A-Za-z0-9_*]+$/.test(field))return invalid();payload[name]=field;
  }
  if(orderEvent&&(!/^\d{6,20}$/.test(String(payload.merchant_id))||!/^CM[0-9]{8}[A-Z0-9]{12}$/.test(String(payload.merchant_trade_no))||v.sub_merchant_id!==undefined&&v.sub_merchant_id!==''))return invalid();
  for(const name of ['pay_time','shipped_time','estimated_settlement_time','confirm_receive_time','settlement_time','confirm_receive_method'] as const){
    if(v[name]===undefined)continue;const field=v[name];
    if(typeof field!=='number'||!Number.isSafeInteger(field)||field<0||field>4102444800)return invalid();payload[name]=field;
  }
  // Do not persist FromUserName, OpenID, arbitrary text or encrypted envelopes.
  return {type:v.Event,at:new Date(v.CreateTime*1000),payload,
    key:createHash('sha256').update(JSON.stringify([appId,payload])).digest('hex')};
}

export class WechatTradeEvents {
 constructor(private pool:pg.Pool,private appId:string,private merchantId:string,
   private query?:Pick<WechatOrderShippingClient,'queryOrder'>,private account?:Pick<WechatTradeAccountClient,'read'>){}
 /** Caller must authenticate/decrypt the WeChat envelope before dispatch. */
 async receive(body:unknown){
  const event=tradeNotice(body,this.appId);
  await transaction(this.pool,async c=>{
   const inserted=await c.query(`INSERT INTO wechat_trade_notice(notice_key,app_id,event_type,event_created_at,payload,state,processed_at)
     VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $6='recorded' THEN clock_timestamp() ELSE NULL END) ON CONFLICT DO NOTHING`,
     [event.key,this.appId,event.type,event.at,event.payload,event.payload.merchant_trade_no?'pending':'recorded']);
   if(inserted.rowCount&&event.type==='wxa_trade_controlled')await c.query(`INSERT INTO wechat_trade_account_state(app_id,restricted_at) VALUES($1,clock_timestamp())
     ON CONFLICT(app_id) DO UPDATE SET restricted_at=GREATEST(wechat_trade_account_state.restricted_at,EXCLUDED.restricted_at)`,[this.appId]);
  });
  return 'success';
 }
 async refreshAccount(){
  if(!this.account)throw new DomainError('WECHAT_TRADE_NOT_CONFIGURED','微信交易接入状态暂不可核验',503);
  const r=await this.account.read();
  await this.pool.query(`INSERT INTO wechat_trade_account_state(app_id,managed,settlement_confirmed,checked_at,order_detail_path,path_verified,checks)
   VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(app_id) DO UPDATE SET
   managed=COALESCE($2,NULLIF(wechat_trade_account_state.managed,true)),
   settlement_confirmed=COALESCE($3,NULLIF(wechat_trade_account_state.settlement_confirmed,true)),
   checked_at=$4,order_detail_path=CASE WHEN $6 THEN $5 ELSE wechat_trade_account_state.order_detail_path END,path_verified=$6,checks=$7
   WHERE wechat_trade_account_state.checked_at IS NULL OR wechat_trade_account_state.checked_at<$4`,
   [this.appId,r.managed,r.settlementConfirmed,r.observedAt,r.orderDetailPath,r.pathVerified,JSON.stringify(r.checks)]);
  return {...r,...await this.restriction(true)};
 }
 async restriction(requireVerified=false){
  // A partial read must not renew an older positive result. Only the latest
  // complete pair of official checks can authorize a new formal payment.
  const row=(await this.pool.query(`SELECT managed,settlement_confirmed,restricted_at,restriction_cleared_at,
    checked_at BETWEEN statement_timestamp()-interval '30 minutes' AND statement_timestamp()+interval '30 seconds'
    AND checks @> '[{"operation":"is_trade_managed","verified":true,"httpStatus":200,"errcode":0},
                    {"operation":"is_trade_management_confirmation_completed","verified":true,"httpStatus":200,"errcode":0}]'::jsonb
    AS fresh_pair FROM wechat_trade_account_state WHERE app_id=$1`,[this.appId])).rows[0];
  const verified=row?.managed===true&&row.settlement_confirmed===true&&row.fresh_pair===true;
  const restricted=(requireVerified&&!verified)||Boolean(row&&(row.managed===false||row.settlement_confirmed===false||row.restricted_at&&(!row.restriction_cleared_at||row.restricted_at>row.restriction_cleared_at)));
  return {restricted,reason:restricted?'wechat_trade_management':null};
 }
 async requirePaymentsAllowed(requireVerified=false){if((await this.restriction(requireVerified)).restricted)throw new DomainError('WECHAT_TRADE_RESTRICTED','微信支付暂不可用，已有订单仍可查询和申请售后',503);}
 /** Explicit operator acknowledgement is required; both status booleans alone
  * are not evidence that every WeChat payment restriction has been lifted. */
 async clearControl(actor:string,reference:unknown,authorizeWithClient:(client:DbClient)=>Promise<void>){
  if(typeof reference!=='string'||reference.trim().length<8||reference.length>200)throw new DomainError('PLATFORM_CLEARANCE_REQUIRED','请填写微信解除限制的处理单号',422);
  const startedAt=(await this.pool.query<{at:string}>('SELECT clock_timestamp()::text AS at')).rows[0]!.at;
  const observed=await this.refreshAccount();
  if(observed.managed!==true||observed.settlementConfirmed!==true)throw new DomainError('WECHAT_TRADE_NOT_READY','请先完成微信交易结算管理确认',409);
  await transaction(this.pool,async c=>{
   await authorizeWithClient(c);
   // A control notification received during the read cannot be cleared.
   const changed=await c.query(`UPDATE wechat_trade_account_state SET restriction_cleared_at=clock_timestamp()
     WHERE app_id=$1 AND checked_at=$2 AND (restricted_at IS NULL OR restricted_at<$3)`,[this.appId,observed.observedAt,startedAt]);
   if(!changed.rowCount)throw new DomainError('WECHAT_TRADE_STATE_CHANGED','微信交易状态已变化，请重新核验',409);
   await c.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
     VALUES($1,'commerce.wechat_trade.clearance_recorded','wechat_app',NULL,$2,$3)`,[actor,{appId:this.appId,reference},randomUUID()]);
  });
  return this.restriction();
 }
 async runCycle(limit=4){
  if(!Number.isSafeInteger(limit)||limit<1||limit>10)throw Error('WECHAT_TRADE_QUERY_LIMIT_INVALID');
  if(!this.query)return {processed:0};let processed=0;
  for(let i=0;i<limit;i++){
   const lease=randomUUID();const row=(await this.pool.query(`UPDATE wechat_trade_notice SET lease_token=$2,lease_until=clock_timestamp()+interval '90 seconds'
     WHERE notice_key=(SELECT notice_key FROM wechat_trade_notice WHERE app_id=$1 AND state='pending' AND next_attempt_at<=clock_timestamp()
      AND (lease_until IS NULL OR lease_until<clock_timestamp()) ORDER BY next_attempt_at,notice_key FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,[this.appId,lease])).rows[0];
   if(!row)break;
   let orderId:string|null=null;
   try{
    const p=row.payload;
    if(p.merchant_id!==this.merchantId)throw Error('PAYMENT_NOT_MATCHED');
    const paid=await shippingPayment(this.pool,{orderNumber:p.merchant_trade_no,transactionId:p.transaction_id},this.appId,this.merchantId);
    if(!paid)throw Error('PAYMENT_NOT_MATCHED');
    orderId=paid.orderId;
    const {binding}=paid;
    // Sequence the actual get_order reads, not notification creation times.
    // Keep PostgreSQL precision across concurrent API and worker processes.
    const started=(await this.pool.query('SELECT clock_timestamp()::text AS at')).rows[0].at as string;
    const observed=await this.query.queryOrder(binding);
    const recorded=await transaction(this.pool,async c=>{
     await c.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[paid.orderId]);
     const current=await shippingPayment(c,{orderId:paid.orderId},this.appId,this.merchantId);
     if(!current||current.owner!==paid.owner||current.paymentInboxId!==paid.paymentInboxId||
        JSON.stringify(current.binding)!==JSON.stringify(binding))throw Error('PAYMENT_BINDING_CHANGED');
     const receipt=(await c.query(`SELECT w.shipment_id,w.query_started_at>$3::timestamptz AS newer_query,
        w.observed_at>$3::timestamptz AND (w.query_started_at IS NULL OR w.query_started_at>$3::timestamptz) AS newer_result
       FROM commerce_wechat_receipt_observation w JOIN commerce_shipment s ON s.id=w.shipment_id AND s.order_id=w.order_id
       WHERE w.order_id=$1 AND w.payment_inbox_id=$2 FOR UPDATE OF w`,[orderId,paid.paymentInboxId,started])).rows[0];
     const superseded=receipt?.newer_result||(await c.query(`SELECT 1 FROM wechat_trade_notice
       WHERE order_id=$1 AND state='observed' AND observation ? 'inComplaint'
        AND COALESCE((observation->>'queryStartedAt')::timestamptz,processed_at)>$2::timestamptz LIMIT 1`,
       [orderId,started])).rowCount;
     // Only a current observation participates in the latest complaint check.
     // Retain refund evidence even when a later read has already completed.
     const fact=superseded
       ?{platformOrderState:observed.platformOrderState,superseded:true,supersededInComplaint:observed.inComplaint}
       :observed;
     const updated=await c.query(`UPDATE wechat_trade_notice SET order_id=$3,state='observed',observation=$4,processed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL
       WHERE notice_key=$1 AND lease_token=$2 RETURNING processed_at::text AS at`,
       [row.notice_key,lease,orderId,{...fact,queryStartedAt:started,observedAt:new Date().toISOString()}]);
     if(!updated.rowCount)return false;
     if(superseded||!receipt)return true;
     if(receipt.newer_query){
       // A newer owner query may still fail. Keep its ID intact and ensure
       // that a completed watch can follow up this independent complaint.
       if(observed.inComplaint)await c.query(`UPDATE commerce_wechat_receipt_observation SET
         watch_state='active',watch_next_attempt_at=clock_timestamp()+interval '5 minutes'
         WHERE order_id=$1 AND watch_state='complete' AND platform_order_state IS DISTINCT FROM 5`,[orderId]);
       return true;
     }
     // Rotate the receipt query ID to fence older replies. Never grant receipt
     // from a notice, clear manual review, or overwrite an observed refund.
     await c.query(`UPDATE commerce_wechat_receipt_observation SET
       query_id=$2,query_started_at=$3,observed_at=$4,version=version+1,
       platform_order_state=$5,in_complaint=$6,watch_lease_token=NULL,watch_lease_until=NULL,
       watch_state=CASE WHEN watch_state='manual_review' THEN 'manual_review' WHEN $5=5 THEN 'complete' ELSE 'active' END,
       watch_next_attempt_at=CASE WHEN watch_state='manual_review' OR $5=5 THEN NULL ELSE clock_timestamp() END
       WHERE order_id=$1 AND (platform_order_state IS DISTINCT FROM 5 OR $5=5)`,
      [orderId,lease,started,updated.rows[0].at,observed.platformOrderState,observed.inComplaint]);
     return true;
    });
    if(recorded)processed++;
   }catch{
    await this.pool.query(`UPDATE wechat_trade_notice SET order_id=$3,attempts=attempts+1,state=CASE WHEN attempts>=11 THEN 'manual_review' ELSE 'pending' END,
      next_attempt_at=clock_timestamp()+interval '30 minutes',lease_token=NULL,lease_until=NULL WHERE notice_key=$1 AND lease_token=$2`,[row.notice_key,lease,orderId]);
   }
  }
  return {processed};
 }
}
