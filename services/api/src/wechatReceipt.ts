import {shippingPayment} from './shippingPayment.js';
import {unverifiedWechatRefundSql} from './sharingOfficerV2.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '@cisme/domain';
import { requireActiveMemberWithClient } from './authority.js';
import { transaction, type DbClient } from './db.js';
import { applyVerifiedCourierReceipt,courierReceiptHold } from './shipmentReceipt.js';
import { type ReceiptObservation, type ShippingBinding,
  type WechatOrderShippingClient } from './wechatOrderShipping.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=(code:string,status=409):never=>{throw new DomainError(code,'微信收货状态暂无法核对，请稍后刷新原订单或联系客服',status);};
type Source={receiptHeld:boolean;receiptConfirmedAt:Date|null;owner:string;orderVersion:number;shipmentId:string;shipmentVersion:number;paymentInboxId:string;binding:ShippingBinding};

export function receiptState(state:number|null):'unverified'|'awaiting_shipping'|'shipped'|'confirmed'|'completed'|'refunded'|'settlement_pending'|'unknown'{
  switch(state){case null:return 'unverified';case 1:return 'awaiting_shipping';case 2:return 'shipped';
    case 3:return 'confirmed';case 4:return 'completed';case 5:return 'refunded';
    case 6:return 'settlement_pending';default:return 'unknown';}
}
export function receiptView(state:number|null,inComplaint:boolean|null,observedAt:Date|null,receiptHeld=false){
  const status=receiptState(state);
  const labels:Record<typeof status,string>={unverified:'微信收货状态尚未核对',awaiting_shipping:'微信仍显示待发货',
    shipped:'微信显示已发货',confirmed:'微信已记录确认收货',completed:'微信显示交易完成',
    refunded:'微信显示已退款',settlement_pending:'微信显示资金待结算',unknown:'微信状态需人工核对'};
  return {source:'wechat_get_order' as const,status,label:labels[status],inComplaint,
    observedAt:observedAt?.toISOString()??null,canOpenComponent:status==='shipped'&&inComplaint===false&&!receiptHeld};
}

/** Queries get_order and projects eligible receipt facts without touching the provider's order. */
export class WechatReceiptService {
  constructor(private readonly pool:pg.Pool,private readonly appId:string,private readonly merchantId:string,
    private readonly channel:Pick<WechatOrderShippingClient,'queryOrder'>){}

  private async source(client:DbClient,actor:string|undefined,orderId:string):Promise<Source>{
    const owner=await requireActiveMemberWithClient(client,actor);
    const order=(await client.query(`SELECT o.order_number,o.status,o.version AS order_version,o.transaction_source_kind,
      s.id AS shipment_id,s.version AS shipment_version,s.receipt_confirmed_at,
      (s.receipt_confirmed_at IS NOT NULL OR ${courierReceiptHold} OR ${unverifiedWechatRefundSql('s')}
       OR s.logistics_state='exception'
       OR NOT EXISTS(SELECT FROM commerce_shipping_sync y WHERE y.id=s.shipping_sync_id AND y.order_id=o.id AND y.state='synced')
       OR EXISTS(SELECT FROM commission_payment_composition_observation x WHERE x.order_id=o.id)) AS receipt_held
      FROM commerce_order o JOIN commerce_shipment s ON s.order_id=o.id
      WHERE o.id=$1 AND o.member_id=$2`,[orderId,owner])).rows[0];
    if(!order)fail('ORDER_NOT_FOUND',404);
    if(order.status!=='paid'||order.transaction_source_kind!=='verified_commerce')fail('WECHAT_RECEIPT_NOT_APPLICABLE');
    const paid=await shippingPayment(client,{orderId},this.appId,this.merchantId);
    if(!paid||paid.owner!==owner)return fail('WECHAT_RECEIPT_PAYMENT_BINDING_REQUIRED');
    const {binding,paymentInboxId}=paid;
    return {owner,receiptHeld:order.receipt_held,receiptConfirmedAt:order.receipt_confirmed_at,orderVersion:order.order_version,shipmentId:order.shipment_id,
      shipmentVersion:order.shipment_version,paymentInboxId,binding};
  }

  async queryMine(actor:string|undefined,orderId:string){
    if(!uuid.test(orderId))fail('WECHAT_RECEIPT_ORDER_ID_INVALID',404);
    const queryId=randomUUID();
    const source=await transaction(this.pool,async client=>{
      const found=await this.source(client,actor,orderId);
      await client.query(`INSERT INTO commerce_wechat_receipt_observation
        (order_id,shipment_id,payment_inbox_id,query_id,query_started_at)
        VALUES($1,$2,$3,$4,clock_timestamp()) ON CONFLICT(order_id) DO UPDATE SET
        query_id=EXCLUDED.query_id,query_started_at=clock_timestamp(),
        watch_lease_token=NULL,watch_lease_until=NULL`,
        [orderId,found.shipmentId,found.paymentInboxId,queryId]);
      return found;
    });
    // The protected channel checks the revocable shipping.query grant before
    // and after token retrieval. This is the only outbound operation here.
    const observed:ReceiptObservation=await this.channel.queryOrder(source.binding);
    return transaction(this.pool,async client=>{
      await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[orderId]);
      const current=await this.source(client,actor,orderId);
      if(current.orderVersion!==source.orderVersion||current.shipmentVersion!==source.shipmentVersion
        ||current.shipmentId!==source.shipmentId||current.paymentInboxId!==source.paymentInboxId
        ||JSON.stringify(current.binding)!==JSON.stringify(source.binding))fail('WECHAT_RECEIPT_BINDING_CHANGED');
      // A later contradictory observation cannot erase get_order's refund
      // evidence or enable receipt while the refund inbox is reconciling.
      const row=(await client.query(`UPDATE commerce_wechat_receipt_observation SET
        platform_order_state=$3,in_complaint=$4,observed_at=clock_timestamp(),version=version+1,
        watch_state=CASE WHEN $3::integer=5 OR ($3::integer=4 AND NOT $4) THEN 'complete' ELSE 'active' END,
        watch_next_attempt_at=CASE WHEN $3::integer=5 OR ($3::integer=4 AND NOT $4) THEN NULL
          ELSE clock_timestamp()+(CASE WHEN $3::integer=2 THEN 12 ELSE 24 END * interval '1 hour') END,
        watch_failures=0,watch_last_error_code=NULL
        WHERE order_id=$1 AND query_id=$2 AND shipment_id=$5 AND payment_inbox_id=$6
          AND (platform_order_state IS DISTINCT FROM 5 OR $3=5)
        RETURNING platform_order_state,in_complaint,observed_at,version`,
        [orderId,queryId,observed.platformOrderState,observed.inComplaint,source.shipmentId,source.paymentInboxId])).rows[0]
        ??(await client.query(`SELECT platform_order_state,in_complaint,observed_at,version FROM commerce_wechat_receipt_observation
          WHERE order_id=$1 AND query_id=$2 AND shipment_id=$3 AND payment_inbox_id=$4 AND platform_order_state=5`,
          [orderId,queryId,source.shipmentId,source.paymentInboxId])).rows[0];
      if(!row)fail('WECHAT_RECEIPT_NEWER_QUERY_EXISTS',409);
      const confirmedAt=current.receiptConfirmedAt??([3,4].includes(row.platform_order_state)
        ?await applyVerifiedCourierReceipt(client,orderId,queryId):null);
      const result=receiptView(row.platform_order_state,row.in_complaint,row.observed_at,current.receiptHeld);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.wechat_receipt.queried','commerce_order',$2,$3,$4)`,
        [`member:${source.owner}`,orderId,{source:result.source,status:result.status,
          inComplaint:result.inComplaint,observedAt:result.observedAt,version:row.version},`wechat-receipt:${queryId}`]);
      return {orderId,shipmentId:source.shipmentId,receiptConfirmedAt:confirmedAt?.toISOString()??null,...result,
        ...(result.canOpenComponent?{component:{transactionId:source.binding.transactionId}}:{})};
    });
  }
}
