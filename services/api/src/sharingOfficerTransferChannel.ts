import {createHash} from 'node:crypto';
import type {AppConfig} from '@cisme/config';
import {DomainError} from '@cisme/domain';
import type pg from 'pg';
import {transaction,type DbClient} from './db.js';
import {decodeTransferNotification} from './wechatPayV3.js';
import {assertOfficerTransferNotification,officerBillNumber,type OfficerTransferBinding,type WechatOfficerTransferClient} from './wechatOfficerTransferProtocol.js';
import {openSharingPayload} from './sharingOfficerCrypto.js';
import {verifiedSharingOrderSql} from './sharingOfficer.js';
import {retainedCashSql,sharingDisputeSql} from './sharingOfficerV2.js';

type Profile={appId:string;merchantId:string};
export type TransferGateway={
 channel:WechatOfficerTransferClient;notifyUrl:string;authorize:()=>void;
};
type Reserved={id:string;out_order_no:string|null;receiver_sealed:string|null;net_cents:string|null;
 provider_order_id:string|null;transfer_notify_url:string|null};

function unavailable():never{
 throw new DomainError('SHARING_TRANSFER_UNAVAILABLE','当前没有可确认的收款，请刷新订单',409);
}
export function transferBinding(config:AppConfig,profile:Profile,w:Reserved):OfficerTransferBinding{
 if(!w.out_order_no||!officerBillNumber.test(w.out_order_no)||!w.receiver_sealed||!w.transfer_notify_url)unavailable();
 const payeeOpenid=openSharingPayload(config,w.receiver_sealed,'profit:'+w.id).openid;
 if(!payeeOpenid)unavailable();
 return {appId:profile.appId,merchantId:profile.merchantId,outBillNo:w.out_order_no,
  payeeOpenid,amountCents:Number(w.net_cents),notifyUrl:w.transfer_notify_url,providerBillNo:w.provider_order_id};
}

// Match the original, unmarked prepayment. Late callbacks for a pre-cutover
// prepayment remain eligible. Neither a failed split nor a failed wire can
// silently turn into a second payment channel.
export async function stageHistoricalTransfers(pool:pg.Pool,config:AppConfig,profile:Profile,gateway:TransferGateway){
 const rules=config.wechatOfficerTransfer;
 if(!rules?.enabled||!config.wechatProfitSharing)return 0;
 const date=config.wechatProfitSharing.effectiveOn;
 gateway.authorize();
 return transaction(pool,async c=>{
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
  const inserted=await c.query(`WITH source AS (
   SELECT s.order_id FROM effective_commission_order_snapshot s
    JOIN commerce_order o ON o.id=s.order_id
    JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
    JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
    JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.member_id=o.member_id AND a.state='paid'
   WHERE ${verifiedSharingOrderSql} AND s.basis_points=3000 AND s.referrer_member_id<>s.buyer_member_id
    AND payment.app_id=$1 AND payment.merchant_id=$2 AND a.out_trade_no=o.order_number
    AND a.app_id=payment.app_id AND a.merchant_id=payment.merchant_id AND a.amount_cents=payment.amount_cents
    AND a.prepay_id IS NOT NULL AND a.first_dispatch_started_at<$3 AND o.created_at<$3
    AND s.cash_merchandise_cents=payment.amount_cents-o.shipping_cents AND ${retainedCashSql}>0
    AND NOT EXISTS(SELECT FROM sharing_profit_order w WHERE w.order_id=s.order_id)
    AND NOT EXISTS(SELECT FROM sharing_settlement_allocation x JOIN sharing_settlement_line l ON x.line_id=l.id
      WHERE x.order_id=s.order_id AND l.state<>'voided')
    AND NOT EXISTS(SELECT FROM sharing_recovery WHERE order_id=s.order_id)
    AND NOT EXISTS(SELECT FROM commission_ledger_entry WHERE order_id=s.order_id AND kind='settlement')
    AND (SELECT sum(amount_cents) FROM commission_ledger_entry WHERE order_id=s.order_id AND kind IN ('accrual','refund_reversal'))>0
   ORDER BY o.created_at,o.id LIMIT 100 FOR UPDATE OF o,a SKIP LOCKED
  ), added AS (
   INSERT INTO sharing_profit_order(order_id,channel,agreement_version,effective_on,transfer_cutoff,transfer_notify_url)
   SELECT order_id,'merchant_transfer','V2.0.5',$4,$3,$5 FROM source ON CONFLICT(order_id) DO NOTHING RETURNING order_id
  ) INSERT INTO sharing_profit_event(order_id,event) SELECT order_id,'HISTORICAL_TRANSFER_ROUTED' FROM added`,
   [profile.appId,profile.merchantId,rules.cutoff,date,gateway.notifyUrl]);
  return inserted.rowCount??0;
 });
}

export class OfficerTransferInbox{
 constructor(private pool:pg.Pool,private config:AppConfig,private profile:Profile,
  private channel:WechatOfficerTransferClient,private keys:{apiV3Key:string;publicKeys:ReadonlyMap<string,string>}){}
 async receive(rawBody:Buffer,headers:Record<string,string|undefined>){
  const {eventId,transfer}=decodeTransferNotification({rawBody,headers,...this.keys});
  const digest=createHash('sha256').update(rawBody).digest('hex');
  const conflict=await transaction(this.pool,async c=>{
   const w=(await c.query(`SELECT w.* FROM sharing_profit_order w JOIN commission_payment_inbox p ON p.id=w.payment_id
    WHERE w.channel='merchant_transfer' AND w.out_order_no=$1 AND p.app_id=$2 AND p.merchant_id=$3
     AND w.submissions>0 AND w.state IN ('processing','paid','review') FOR UPDATE OF w`,
    [transfer.out_bill_no,this.profile.appId,this.profile.merchantId])).rows[0];
   if(!w||eventId.length>128)unavailable();
   const fact=assertOfficerTransferNotification(transfer,transferBinding(this.config,this.profile,w));
   if(w.transfer_deadline&&+w.transfer_deadline!==Date.parse(fact.createdAt)+86400000)unavailable();
   const result=await c.query(`INSERT INTO sharing_officer_transfer_notice(notification_id,order_id,provider_bill_no,state,raw_sha256)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[eventId,w.order_id,fact.providerBillNo,fact.state,digest]);
   if(!result.rowCount&&!(await c.query(`SELECT FROM sharing_officer_transfer_notice
     WHERE notification_id=$1 AND order_id=$2 AND provider_bill_no=$3 AND state=$4 AND raw_sha256=$5`,
     [eventId,w.order_id,fact.providerBillNo,fact.state,digest])).rowCount)unavailable();
   if(w.state!=='processing'){
    // Keep the original terminal row immutable. Multiple notification IDs for
    // the same contradiction must not create repeated alerts or bypass backoff.
    if(!result.rowCount||w.transfer_state===fact.state)return false;
    const added=await c.query(`INSERT INTO sharing_profit_event(order_id,event,evidence_sha256)
      SELECT $1,'TRANSFER_NOTICE_CONFLICT',$2 WHERE NOT EXISTS(
       SELECT 1 FROM sharing_officer_transfer_notice WHERE order_id=$1 AND state=$3 AND notification_id<>$4)`,
     [w.order_id,digest,fact.state,eventId]);
    return Boolean(added.rowCount);
   }
   // A callback is a wake-up, never a receipt. Do not steal an in-flight lease.
   await c.query(`UPDATE sharing_profit_order SET next_at=clock_timestamp()
    WHERE order_id=$1 AND state='processing' AND (lease IS NULL OR next_at<clock_timestamp())`,[w.order_id]);
  });
  if(conflict)console.error('CISME_SHARING_REVIEW_REQUIRED','TRANSFER_NOTICE_CONFLICT');
 }
 async confirmation(member:string,principal:string|undefined,id:string){
  if(!principal||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))unavailable();
  const read=async(c:DbClient)=>{
   const w=(await c.query(`SELECT w.*,i.openid FROM sharing_profit_order w
    JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id AND s.referrer_member_id=w.member_id
    JOIN commerce_order o ON o.id=w.order_id JOIN commission_payment_inbox payment ON payment.id=w.payment_id AND payment.state='applied'
    JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
    JOIN wechat_identity i ON i.member_id=w.member_id AND i.adapter='wechat' AND i.provider='wechat_miniprogram'
     AND i.app_id=payment.app_id AND ('wechat_miniprogram:'||i.id::text)=$3
    JOIN member m ON m.id=i.member_id AND m.status='active' AND m.registration_completed_at IS NOT NULL
    WHERE w.order_id=$1 AND w.member_id=$2 AND w.channel='merchant_transfer' AND w.state='processing'
     AND payment.app_id=$4 AND payment.merchant_id=$5 AND w.transfer_state='WAIT_USER_CONFIRM'
     AND w.package_sealed IS NOT NULL AND NOT w.query_only AND w.transfer_deadline>clock_timestamp()
     AND NOT EXISTS(SELECT FROM sharing_officer_transfer_notice n WHERE n.order_id=w.order_id)
     AND ${verifiedSharingOrderSql} AND w.basis_cents=${retainedCashSql} AND NOT ${sharingDisputeSql('s')}
     FOR SHARE OF w,o,i,m`,[id,member,principal,this.profile.appId,this.profile.merchantId])).rows[0];
   if(!w||w.openid!==transferBinding(this.config,this.profile,w).payeeOpenid)unavailable();
   return w;
  };
  const first=await transaction(this.pool,read);
  const remote=await this.channel.queryOfficerTransfer(transferBinding(this.config,this.profile,first));
  if(remote.state!=='WAIT_USER_CONFIRM'||Date.parse(remote.createdAt)+86400000!==+first.transfer_deadline)unavailable();
  return transaction(this.pool,async c=>{
   const w=await read(c);
   if(w.provider_order_id!==remote.providerBillNo||w.package_sealed!==first.package_sealed)unavailable();
   const pkg=openSharingPayload(this.config,w.package_sealed,'transfer-package:'+w.id).package;
   if(typeof pkg!=='string'||!pkg)unavailable();
   return {appId:this.profile.appId,mchId:this.profile.merchantId,package:pkg};
  });
 }
}
