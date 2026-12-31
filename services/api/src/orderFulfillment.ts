import { fulfillmentWorkbook } from './fulfillmentWorkbook.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '@cisme/domain';
import { AuthorityService, requireActiveMemberWithClient, requireHistoricalMemberWithClient } from './authority.js';
import { transaction, type DbClient } from './db.js';
import { DeliveryAddressService } from './deliveryAddress.js';
import { ShippingSyncService } from './shippingSync.js';
import type { WechatLogisticsClient, LogisticsBinding } from './wechatLogistics.js';
import type { ParcelLookup, ParcelTracking } from './parcelTracking.js';
import { validateShippingBinding, type NoCourierDelivery, type UnifiedParcel } from './wechatOrderShipping.js';
import {queryCarrierObservation,rememberCourierTracking} from './commerceCourierTracking.js';
import {readTrackingSnapshot,saveTrackingSnapshot,type TrackingObservation,type TrackingProvider,type ShipmentTracking} from './shipmentTrackingSnapshot.js';
import type {KuaidiDetailCodec} from './kuaidi100Detail.js';
import { receiptView } from './wechatReceipt.js';
import { recordShipmentReceipt,courierReceiptHold,parcelReview } from './shipmentReceipt.js';
import {deliveryParcel} from './deliveryCarrier.js';
import {unverifiedWechatRefundSql,wechatComplaintSql} from './sharingOfficerV2.js';
import {shipmentRefundHold,shipmentAftersaleHold,warehouseRouted} from './fulfillmentPolicy.js';

type DispatchEvidence = { evidenceReference: string; expectedOrderVersion: number };
type Dispatch = DispatchEvidence & ({ deliveryMethod?: undefined; carrierCode: string; carrierName: string;
  trackingNumber: string; shippedAt?: string } | { deliveryMethod: NoCourierDelivery });
type Shipment = { id: string; order_id: string; shipping_sync_id: string; carrier_name: string;
  delivery_method: 'express'|NoCourierDelivery;
  logistics_state: 'shipped'|'delivered'|'exception'; version: number; shipped_at: Date;
  delivered_at: Date|null; receipt_confirmed_at: Date|null };
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key=/^[A-Za-z0-9._:-]{8,100}$/;
const autoReceiptHours=7*24;
const deliveryNames={local_delivery:'同城配送',pickup:'用户自提'};
const shipmentOrderProjection=`SELECT o.status,o.transaction_source_kind,(${shipmentRefundHold}) AS refund_hold,
  ${shipmentAftersaleHold} AS aftersale_hold FROM commerce_order o WHERE o.id=$1`;
type ShipmentOrder={status:string;transaction_source_kind:string;refund_hold:boolean;aftersale_hold:boolean};
function unshippedProjection(orderId:string,order:ShipmentOrder){
  const holdReason=order.aftersale_hold?'aftersale':order.refund_hold?'refund':null;
  const ready=order.status==='paid'&&order.transaction_source_kind==='verified_commerce'&&!holdReason;
  return {orderId,logisticsState:ready?'awaiting_dispatch':'not_ready',shipment:null,...(holdReason?{holdReason}:{})};
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(code:string,status=409):never{throw new DomainError(code,'履约信息或状态需要核对，请刷新原订单后重试',status);}
function dispatchInput(raw: Record<string,unknown>, mode: 'single'|'batch' = 'single'): Dispatch {
  if(typeof raw.evidenceReference!=='string' || !/^[A-Za-z0-9._:-]{8,120}$/.test(raw.evidenceReference)
    || !Number.isSafeInteger(raw.expectedOrderVersion) || Number(raw.expectedOrderVersion)<1)fail('SHIPMENT_INPUT_INVALID',422);
  const evidence={evidenceReference:raw.evidenceReference,expectedOrderVersion:Number(raw.expectedOrderVersion)};
  if(mode==='single' && (raw.deliveryMethod==='local_delivery' || raw.deliveryMethod==='pickup')){
    if(Object.keys(raw).some(key=>!['deliveryMethod','evidenceReference','expectedOrderVersion'].includes(key)))fail('SHIPMENT_INPUT_INVALID',422);
    return {deliveryMethod:raw.deliveryMethod,...evidence};
  }
  const allowed=['carrierCode','carrierName','trackingNumber','shippedAt','evidenceReference','expectedOrderVersion'];
  if(Object.keys(raw).some(k=>!allowed.includes(k)))fail('SHIPMENT_INPUT_INVALID',422);
  const parcel=deliveryParcel(raw,{requireCode:true,trackingLimit:64,problem:'SHIPMENT_INPUT_INVALID'});
  const shippedAt=typeof raw.shippedAt==='string'?raw.shippedAt:undefined;
  if((raw.shippedAt!==undefined || mode==='batch') && (!shippedAt || !Number.isFinite(Date.parse(shippedAt))
    || new Date(shippedAt).toISOString()!==shippedAt))fail('SHIPMENT_INPUT_INVALID',422);
  return {...parcel,...(shippedAt?{shippedAt}:{}),...evidence};
}

/** Local physical facts first; WeChat synchronization is an independent durable
 * job. No network call occurs in these transactions. R0 ships all lines together. */
export class OrderFulfillmentService {
  private readonly trackingReads=new Map<string,Promise<ShipmentTracking>>();
  constructor(private pool:pg.Pool,private authority:AuthorityService,private addresses:DeliveryAddressService,
    private sync:ShippingSyncService,private enabled:boolean,
    private logistics?:Pick<WechatLogisticsClient,'query'|'capabilities'>,
    private messages?:{enqueue(client:DbClient,owner:string,orderId:string,shipmentId:string):Promise<void>},
    private carrierList?:()=>Promise<Array<{id:string;name:string}>>,
    private queryParcel?:ParcelLookup,private trackingCodec?:KuaidiDetailCodec) {}
  private gate(){if(!this.enabled)fail('FULFILLMENT_NOT_ENABLED',503);}
  async carriers(actor:string|undefined){
    this.gate();await this.authority.require(actor,'commerce.fulfillment.manage');
    if(!this.carrierList)fail('LOGISTICS_QUERY_NOT_READY',503);
    const carriers=await this.carrierList();
    await this.authority.require(actor,'commerce.fulfillment.manage');
    return {carriers};
  }
  private async projection(client:DbClient,row:Shipment,management=false,closedRights=false){
    const parcel=await this.sync.parcelWithClient(client,row.shipping_sync_id);
    const sync=(await client.query(`SELECT y.state,y.last_code,c.signed_at,${parcelReview('y.order_id')} AS parcel_review
      FROM commerce_shipping_sync y LEFT JOIN commerce_courier_tracking c ON c.shipment_id=$2 WHERE y.id=$1`,[row.shipping_sync_id,row.id])).rows[0];
    // Management detail uses the persisted dispatch state to offer a correction.
    const logisticsState=sync.parcel_review?(management?row.logistics_state:'exception'):
      row.logistics_state==='shipped'&&sync.signed_at?'delivered':row.logistics_state;
    const platform=(await client.query(`SELECT w.platform_order_state,w.in_complaint,w.observed_at,
      (${courierReceiptHold} OR ${unverifiedWechatRefundSql('w')}
        OR EXISTS(SELECT FROM commission_payment_composition_observation x WHERE x.order_id=o.id)) AS receipt_held
      FROM commerce_wechat_receipt_observation w JOIN commerce_order o ON o.id=w.order_id WHERE w.order_id=$1`,[row.order_id])).rows[0];
    const message=(await client.query(`SELECT response_body->>'state' AS state FROM idempotency_operation
      WHERE operation='commerce.logistics.message' AND idempotency_key=$1 AND business_key=$2`,[row.id,row.order_id])).rows[0]?.state;
    const snapshot=!closedRights&&row.delivery_method==='express'&&parcel.trackingNumber&&!sync.parcel_review
      ?await readTrackingSnapshot(client,{shipmentId:row.id,version:row.version,
        parcelRevision:parcel.correctionId??row.shipping_sync_id},!!row.receipt_confirmed_at,this.trackingCodec):null;
    const deliveryEvents=snapshot?.events.map(({time,state,label,detail,status,location})=>({
      time,...(state?{state}:{}),...(label?{label}:{}),...(detail!==undefined?{detail}:{}),
      ...(status!==undefined?{status}:{}),...(location!==undefined?{location}:{})
    }));
    return {id:row.id,orderId:row.order_id,deliveryMethod:row.delivery_method,carrierCode:parcel.carrierCode??null,carrierName:parcel.correctedCarrierName??row.carrier_name,
      // A disputed number may identify another customer's parcel. Keep it
      // available only to the fulfillment operator for reconciliation.
      trackingNumber:sync.parcel_review&&!management?null:parcel.trackingNumber??null,logisticsState,version:row.version,
      ...(deliveryEvents?.length?{deliveryEvents}:{}),
      shippedAt:row.shipped_at.toISOString(),deliveredAt:sync.parcel_review?null:(row.delivered_at??sync.signed_at)?.toISOString()??null,
      autoReceiptAt:row.delivery_method==='express'?null:new Date(row.shipped_at.getTime()+autoReceiptHours*3_600_000).toISOString(),
      receiptConfirmedAt:row.receipt_confirmed_at?.toISOString()??null,wechatSyncState:sync.state,
      ...(sync.last_code==='WECHAT_SHIPPING_ORDER_NOT_FOUND'?{wechatSyncIssue:'order_not_found' as const}:{}),
      logisticsMessageState:['queued','retry','dispatching','registered','unknown','review','cancelled'].includes(message)?message:null,
      ...(parcel.correctionId&&message?{logisticsMessageOriginal:true}:{}),
      wechatReceipt:platform?.observed_at?receiptView(platform.platform_order_state,platform.in_complaint,platform.observed_at,
        sync.parcel_review||platform.receipt_held||row.receipt_confirmed_at!==null||row.logistics_state==='exception'||sync.state!=='synced'):null};
  }
  async reconcileShipping(actor:string|undefined,orderId:string,requestKey:string,raw:Record<string,unknown>){
    this.gate();return this.sync.reconcile(actor,orderId,requestKey,raw,async client=>{
      const address=(await client.query(`SELECT o.member_id,a.encrypted_payload,a.payload_hmac,a.key_version
        FROM commerce_order o JOIN commerce_order_address a ON a.order_id=o.id WHERE o.id=$1`,[orderId])).rows[0];
      if(!address)fail('SHIPMENT_ADDRESS_REQUIRED');
      const snapshot=this.addresses.openOrderSnapshot(address.member_id,orderId,address.encrypted_payload,address.payload_hmac,address.key_version);
      return `****${snapshot.phone.slice(-4)}`;
    });
  }
  async dispatch(actor:string|undefined,orderId:string,requestKey:string,raw:Record<string,unknown>,
    warehouse?: {scope:string;recId:string}){
    this.gate();await this.authority.require(actor,'commerce.fulfillment.manage');
    if(!uuid.test(orderId)||!key.test(requestKey))fail('SHIPMENT_ID_INVALID',422);
    const input=dispatchInput(raw),fingerprint=digest({orderId,input,warehouse});
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`shipment:${actor}:${requestKey}`]);
      const replay=(await client.query(`SELECT request_hash,response_body FROM idempotency_operation
        WHERE principal_id=$1 AND operation='commerce.shipment.dispatch' AND idempotency_key=$2`,[`member:${actor}`,requestKey])).rows[0];
      if(replay){if(replay.request_hash!==fingerprint)fail('SHIPMENT_IDEMPOTENCY_CONFLICT');return replay.response_body;}
      const order=(await client.query(`SELECT id,member_id,status,version,transaction_source_kind,paid_at,clock_timestamp() AS server_time
        FROM commerce_order WHERE id=$1 FOR UPDATE`,[orderId])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND',404);
      if(order.status!=='paid'||order.transaction_source_kind!=='verified_commerce')fail('SHIPMENT_PAID_ORDER_REQUIRED');
      if(order.version!==input.expectedOrderVersion)fail('VERSION_CONFLICT');
      // Refund commands lock this same order row. R0 cannot safely dispatch a
      // partly refunded or unresolved order; operator review must settle it first.
      const hold=(await client.query(`SELECT (${shipmentRefundHold}) AS refund, ${shipmentAftersaleHold} AS aftersale
        FROM commerce_order o WHERE o.id=$1`,[orderId])).rows[0];
      if(hold.refund)fail('SHIPMENT_REFUND_REVIEW_REQUIRED');
      if(hold.aftersale)fail('SHIPMENT_AFTERSALE_REVIEW_REQUIRED');

      const deliveryMethod=input.deliveryMethod??'express';
      const shippedAt=(!input.deliveryMethod && input.shippedAt) || new Date(order.server_time).toISOString();
      if(Date.parse(shippedAt)<new Date(order.paid_at).getTime()||Date.parse(shippedAt)>new Date(order.server_time).getTime())fail('SHIPMENT_TIME_INVALID',422);
      if((await client.query('SELECT 1 FROM commerce_shipment WHERE order_id=$1',[orderId])).rowCount)fail('ORDER_ALREADY_SHIPPED');
      const lines=(await client.query('SELECT id,product_name,quantity FROM commerce_order_line WHERE order_id=$1 ORDER BY line_number',[orderId])).rows;
      if(!lines.length)fail('SHIPMENT_LINES_REQUIRED');
      const description=Array.from(lines.map(l=>`${l.product_name}×${l.quantity}`).join('；')).slice(0,120).join('');
      let parcel:UnifiedParcel,carrierName:string;
      if(input.deliveryMethod){
        parcel={deliveryMethod:input.deliveryMethod,description};
        carrierName=deliveryNames[input.deliveryMethod];
      }else{
        const address=(await client.query('SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1',[orderId])).rows[0];
        if(!address)fail('SHIPMENT_ADDRESS_REQUIRED');
        const opened=this.addresses.openOrderSnapshot(order.member_id,orderId,address.encrypted_payload,address.payload_hmac,address.key_version);
        parcel={carrierCode:input.carrierCode,trackingNumber:input.trackingNumber,description,
          ...(input.carrierCode==='SF'?{receiverContactMasked:`****${opened.phone.slice(-4)}`}:{})};
        carrierName=input.carrierName;
      }
      const proposal=await this.sync.prepareWithClient(client,actor,orderId,requestKey,parcel,input.evidenceReference,warehouse);
      const row=(await client.query<Shipment>(`INSERT INTO commerce_shipment(order_id,shipping_sync_id,carrier_name,
        shipped_at,created_by_member_id,delivery_method) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [orderId,proposal.id,carrierName,shippedAt,actor,deliveryMethod])).rows[0]!;
      await client.query(`INSERT INTO commerce_shipment_line(shipment_id,order_line_id,quantity)
        SELECT $1,id,quantity FROM commerce_order_line WHERE order_id=$2`,[row.id,orderId]);
      await client.query(`INSERT INTO commerce_shipment_event(shipment_id,event_key,event_type,actor_principal_id,evidence_reference,occurred_at)
        VALUES($1,$2,'shipped',$3,$4,$5)`,[row.id,`shipment:${row.id}`,`member:${actor}`,input.evidenceReference,shippedAt]);
      if(deliveryMethod==='express')await this.messages?.enqueue(client,order.member_id,orderId,row.id);
      const result={id:row.id,orderId,version:1,logisticsState:'shipped',wechatSyncState:proposal.state};
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,business_key,request_hash,response_status,response_body)
        VALUES($1,'commerce.shipment.dispatch',$2,$3,$4,200,$5)`,[`member:${actor}`,requestKey,`shipment:${row.id}`,fingerprint,result]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.shipment.dispatch','commerce_shipment',$2,$3,$4)`,[`member:${actor}`,row.id,
          {orderId,deliveryMethod,lineCount:lines.length,quantity:lines.reduce((n,l)=>n+Number(l.quantity),0),wechatSyncState:proposal.state},`shipment:${row.id}`]);
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      return result;
    },'SERIALIZABLE');
  }
  async detailMine(actor:string|undefined,orderId:string,closedRights=false){
    this.gate();if(!uuid.test(orderId))fail('ORDER_NOT_FOUND',404);
    return transaction(this.pool,async client=>{
      const owner=await requireHistoricalMemberWithClient(client,actor,closedRights);
      const order=(await client.query<ShipmentOrder>(`${shipmentOrderProjection} AND o.member_id=$2`,[orderId,owner])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND',404);
      const row=(await client.query<Shipment>('SELECT * FROM commerce_shipment WHERE order_id=$1',[orderId])).rows[0];
      return row?this.projection(client,row,false,closedRights):unshippedProjection(orderId,order);
    },'REPEATABLE READ');
  }
  async trackingMine(actor:string|undefined,orderId:string,closedRights=false,expectedVersion?:number,preferCached=false):Promise<ShipmentTracking>{
    this.gate();if(!uuid.test(orderId))fail('ORDER_NOT_FOUND',404);
    if(closedRights)fail('LOGISTICS_ACTIVE_SESSION_REQUIRED',403);
    const source=await transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,actor);
      const order=(await client.query('SELECT id,order_number FROM commerce_order WHERE id=$1 AND member_id=$2',[orderId,owner])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND',404);
      const row=(await client.query<Shipment & {warehouse:boolean;held:boolean}>(`SELECT s.*,
        ${parcelReview('s.order_id')} AS held,
        EXISTS(SELECT 1 FROM commerce_wdt_trade w WHERE w.order_id=s.order_id AND w.state='shipped') AS warehouse
        FROM commerce_shipment s WHERE s.order_id=$1 FOR SHARE OF s`,[orderId])).rows[0];
      if(!row)fail('SHIPMENT_NOT_FOUND',404);
      if(row.delivery_method!=='express')fail('LOGISTICS_NO_COURIER',404);
      if(row.held||expectedVersion!==undefined&&row.version!==expectedVersion)fail('LOGISTICS_BINDING_CHANGED');
      const payments=(await client.query(`SELECT p.app_id,p.merchant_id,p.payer_openid,p.out_trade_no,
        i.provider_transaction_id,v.payer_total_cents FROM commerce_payment_attempt p
        JOIN commission_payment_inbox i ON i.order_id=p.order_id AND i.app_id=p.app_id AND i.merchant_id=p.merchant_id
        JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=i.id
        WHERE p.order_id=$1 AND p.state='paid' AND i.state='applied'`,[orderId])).rows;
      const paid=payments.length===1&&payments[0].out_trade_no===order.order_number?payments[0]:null;
      const binding:LogisticsBinding|undefined=paid?{appId:paid.app_id,merchantId:paid.merchant_id,merchantOrderNumber:paid.out_trade_no,
        transactionId:paid.provider_transaction_id,payerOpenid:paid.payer_openid,payerTotalCents:Number(paid.payer_total_cents)}:undefined;
      const parcel=await this.sync.parcelWithClient(client,row.shipping_sync_id);
      if(parcel.deliveryMethod)fail('LOGISTICS_NO_COURIER',404);
      const identity={shipmentId:row.id,version:row.version,warehouse:row.warehouse,parcelRevision:parcel.correctionId??row.shipping_sync_id};
      const snapshot=await readTrackingSnapshot(client,identity,Boolean(row.receipt_confirmed_at),this.trackingCodec);
      return {...identity,owner,binding,snapshot,parcel:{...parcel,carrierName:parcel.correctedCarrierName??row.carrier_name}};
    });
    const {snapshot}=source;
    const cached=snapshot?{orderId,shipmentId:source.shipmentId,...snapshot}:null;
    if(cached&&(!cached.refreshDue||preferCached))return cached;
    const recheck=async(client:DbClient)=>{
      await requireActiveMemberWithClient(client,actor);
      if(!(await client.query('SELECT 1 FROM commerce_order WHERE id=$1 AND member_id=$2',[orderId,source.owner])).rowCount)fail('ORDER_NOT_FOUND',404);
      if(!(await client.query(`SELECT 1 FROM commerce_shipment s WHERE s.id=$1 AND s.version=$2
        AND NOT ${parcelReview('s.order_id')} FOR SHARE OF s`,[source.shipmentId,source.version])).rowCount)
        fail('LOGISTICS_BINDING_CHANGED');
    };
    const finish=(provider:TrackingProvider,result:TrackingObservation,carrierObservation:ParcelTracking)=>transaction(this.pool,async client=>{
      await recheck(client);
      await rememberCourierTracking(client,source,carrierObservation);
      await saveTrackingSnapshot(client,source,provider,result);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.shipment.tracking_read','commerce_shipment',$2,$3,$4)`,
        [`member:${source.owner}`,source.shipmentId,{source:provider,eventCount:result.events.length},`tracking:${source.shipmentId}`]);
      // A concurrent reader may have advanced the timeline. Use the same
      // sanitized projection even on the first successful live response.
      const latest=await readTrackingSnapshot(client,source,false,this.trackingCodec);
      if(!latest)fail('LOGISTICS_BINDING_CHANGED');
      return {orderId,shipmentId:source.shipmentId,...latest};
    });
    const fetchCurrent=async()=>{
      // The native WeChat query component is opened separately. The inline
      // timeline can also use a merchant-authorized carrier query for this parcel.
      const jd=source.parcel.carrierCode==='JD'?this.queryParcel:undefined;
      const wechat=this.logistics,binding=source.binding;
      const observed=await queryCarrierObservation(jd?()=>jd(source.parcel,()=>transaction(this.pool,async client=>{
        await recheck(client);
        const address=(await client.query('SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1',[orderId])).rows[0];
        return address?this.addresses.orderPhoneSuffix(source.owner,orderId,address.encrypted_payload,address.payload_hmac,address.key_version):null;
      })):undefined,wechat&&binding?async()=>{
        if(jd)await transaction(this.pool,recheck);
        validateShippingBinding(binding);
        return wechat.query(binding,source.parcel.carrierCode,source.parcel.trackingNumber);
      }:undefined,source.warehouse);
      if(!observed){
        if(!binding)fail('LOGISTICS_PAYMENT_BINDING_REQUIRED');
        fail('LOGISTICS_NOT_ENABLED',503);
      }
      return finish(observed.provider,observed.observation,observed.tracking);
    };
    const flightKey=`${source.owner}:${source.shipmentId}:${source.version}`;
    let flight=this.trackingReads.get(flightKey);
    if(!flight){
      flight=fetchCurrent().finally(()=>{this.trackingReads.delete(flightKey);});
      this.trackingReads.set(flightKey,flight);
    }
    try{
      const live=await flight;
      await transaction(this.pool,recheck);
      return live;
    }catch(error){
      // An outbound provider rejection does not revoke the owner's right
      // to a previously verified local timeline. Never mask a local denial,
      // an invalid binding, a changed waybill or a pending parcel review.
      if(!(error instanceof DomainError)||!['SHIPPING_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_OUTBOUND_NOT_AUTHORIZED',
        'LOGISTICS_NOT_ENABLED','LOGISTICS_PROVIDER_REJECTED','LOGISTICS_QUERY_UNAVAILABLE','LOGISTICS_TOKEN_UNAVAILABLE',
        'PARCEL_TRACKING_UNAVAILABLE','SHIPPING_TOKEN_UNAVAILABLE'].includes(error.code))throw error;
      const latest=await transaction(this.pool,async client=>{
        await recheck(client);
        return readTrackingSnapshot(client,source,false,this.trackingCodec);
      });
      if(!latest?.events.length)throw error;
      return {orderId,shipmentId:source.shipmentId,...latest};
    }
  }
  async logisticsCapabilities(actor:string|undefined){
    this.gate();await this.authority.require(actor,'commerce.fulfillment.manage');
    if(!this.logistics)fail('LOGISTICS_NOT_ENABLED',503);
    const result=await this.logistics.capabilities();
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.logistics.capabilities_read','fulfillment_capabilities',gen_random_uuid(),$2,$3)`,
        [`member:${actor}`,{accountCount:result.accounts.length,carrierCount:result.carriers.length},`logistics-capabilities:${actor}`]);
      return result;
    });
  }
  /** Internal read for post-dispatch checks and an ACK lost after commit. */
  async warehouseParcel(actor:string,orderId:string,scope:string){
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      const row=(await client.query(`SELECT s.shipping_sync_id,s.shipped_at,s.carrier_name,w.logistics_rec_id
        FROM commerce_shipment s JOIN commerce_wdt_trade w ON s.order_id=w.order_id
        WHERE w.order_id=$1 AND w.scope=$2 AND w.state='shipped' AND s.delivery_method='express'`,
        [orderId,scope])).rows[0];
      if(!row)return;
      const parcel=await this.sync.parcelWithClient(client,row.shipping_sync_id);
      if(parcel.deliveryMethod||parcel.correctionId||!parcel.trackingNumber)return;
      return {recId:String(row.logistics_rec_id),shippedAt:row.shipped_at.toISOString(),
        carrierCode:parcel.carrierCode,carrierName:row.carrier_name,trackingNumber:parcel.trackingNumber};
    },'REPEATABLE READ');
  }
  async detailManagement(actor:string|undefined,orderId:string,includeDeliveryAddress=false){
    this.gate();if(!uuid.test(orderId))fail('ORDER_NOT_FOUND',404);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      const order=(await client.query<ShipmentOrder>(shipmentOrderProjection,[orderId])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND',404);
      const row=(await client.query<Shipment>('SELECT * FROM commerce_shipment WHERE order_id=$1',[orderId])).rows[0];
      const warehouse=!row&&(await client.query(`SELECT CASE
        WHEN state IN ('intercepted','cancelled') THEN state
        WHEN state IN ('conflict','unknown') THEN 'review' ELSE 'processing' END AS state
        FROM commerce_wdt_trade WHERE order_id=$1
        UNION ALL SELECT 'review' FROM commerce_wdt_review WHERE order_id=$1
        UNION ALL SELECT 'processing' FROM commerce_order o WHERE o.id=$1 AND ${warehouseRouted}
          AND NOT EXISTS(SELECT FROM commerce_wdt_trade WHERE order_id=o.id)
          AND NOT EXISTS(SELECT FROM commerce_wdt_review WHERE order_id=o.id)`,[orderId])).rows[0];
      const shipment=row?await this.projection(client,row,true):warehouse?
        {orderId,logisticsState:'not_ready',shipment:null,holdReason:'warehouse',warehouseState:warehouse.state}:
        unshippedProjection(orderId,order);
      if(!includeDeliveryAddress)return shipment;
      const snapshot=(await client.query<{member_id:string;encrypted_payload:string;payload_hmac:string;key_version:string}>(`
        SELECT o.member_id,a.encrypted_payload,a.payload_hmac,a.key_version
        FROM commerce_order o JOIN commerce_order_address a ON a.order_id=o.id WHERE o.id=$1`,[orderId])).rows[0];
      if(!snapshot)return {...shipment,deliveryAddress:null};
      const {recipientName,phone,province,city,district,detail}=this.addresses.openOrderSnapshot(
        snapshot.member_id,orderId,snapshot.encrypted_payload,snapshot.payload_hmac,snapshot.key_version);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,trace_id)
        VALUES($1,'commerce.shipment.delivery_address_read','commerce_order',$2,gen_random_uuid()::text)`,[`member:${actor}`,orderId]);
      return {...shipment,deliveryAddress:{recipientName,phone,province,city,district,detail}};
    },'REPEATABLE READ');
  }
  async managementList(actor:string|undefined,raw:Record<string,unknown>,exportPersonal=false){
    this.gate();
    const allowed=['state','orderNumber','limit','before'];
    if(Object.keys(raw).some(k=>!allowed.includes(k)))fail('SHIPMENT_FILTER_INVALID',422);
    const state=raw.state??'awaiting_dispatch',number=raw.orderNumber??'',limit=Number(raw.limit??50),before=raw.before??null;
    if(!['awaiting_dispatch','shipped','delivered','exception','all'].includes(String(state))
      ||typeof number!=='string'||number&&!/^[A-Za-z0-9_*-]{1,32}$/.test(number)
      ||!Number.isSafeInteger(limit)||limit<1||limit>(exportPersonal?500:100)
      ||before!==null&&(typeof before!=='string'||!uuid.test(before)))fail('SHIPMENT_FILTER_INVALID',422);
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      const rows=(await client.query(`SELECT o.id,o.order_number,o.member_id,o.version,o.paid_at,
        s.id AS shipment_id,s.shipping_sync_id,s.shipped_at,
        CASE WHEN current_parcel.logistics_state='shipped' AND courier.signed_at IS NOT NULL
          THEN 'delivered' ELSE current_parcel.logistics_state END AS logistics_state,
        COALESCE(correction.carrier_name,s.carrier_name) AS carrier_name,s.receipt_confirmed_at,
        w.platform_order_state,w.in_complaint,w.observed_at,
        a.encrypted_payload,a.payload_hmac,a.key_version,
        (SELECT string_agg(l.product_name || ' × ' || l.quantity,'；' ORDER BY l.line_number) FROM commerce_order_line l WHERE l.order_id=o.id) AS items
        FROM commerce_order o LEFT JOIN commerce_shipment s ON s.order_id=o.id
        LEFT JOIN commerce_courier_tracking courier ON courier.shipment_id=s.id
        CROSS JOIN LATERAL (SELECT CASE WHEN ${parcelReview('s.order_id')} THEN 'exception'
          ELSE s.logistics_state END AS logistics_state) current_parcel
        LEFT JOIN LATERAL (SELECT carrier_name FROM commerce_shipment_correction
          WHERE shipment_id=s.id ORDER BY source_version DESC LIMIT 1) correction ON TRUE
        LEFT JOIN commerce_wechat_receipt_observation w ON w.order_id=o.id
        LEFT JOIN commerce_order_address a ON a.order_id=o.id
        WHERE o.status='paid' AND o.transaction_source_kind='verified_commerce'
        -- A payment remains a paid fact after its refund. Only actionable
        -- unshipped orders belong in picking lists; shipped history stays visible.
        AND (s.id IS NOT NULL OR (NOT (${shipmentRefundHold}) AND NOT (${shipmentAftersaleHold})))
        AND (s.id IS NOT NULL OR NOT EXISTS (SELECT FROM commerce_wdt_trade wt WHERE wt.order_id=o.id))
        AND (s.id IS NOT NULL OR NOT (${warehouseRouted}))
        AND (s.id IS NOT NULL OR NOT EXISTS (SELECT FROM commerce_wdt_review wr WHERE wr.order_id=o.id AND wr.external_order))
        AND ($1='all' OR ($1='awaiting_dispatch' AND s.id IS NULL) OR current_parcel.logistics_state=$1)
        AND ($2='' OR o.order_number=$2) AND ($3::uuid IS NULL OR o.id<$3::uuid)
        ORDER BY o.id DESC LIMIT $4`,[state,number,before,limit+1])).rows;
      const hasMore=rows.length>limit,selected=rows.slice(0,limit);
      if(exportPersonal&&hasMore)fail('SHIPMENT_EXPORT_TOO_LARGE',422);
      const items=selected.map(r=>({id:r.id,orderNumber:r.order_number,version:r.version,paidAt:r.paid_at.toISOString(),
        items:r.items,logisticsState:r.logistics_state??'awaiting_dispatch',carrierName:r.carrier_name,
        receiptConfirmedAt:r.receipt_confirmed_at?.toISOString()??null,
        wechatReceipt:r.observed_at?receiptView(r.platform_order_state,r.in_complaint,r.observed_at,
          r.logistics_state==='exception'||r.receipt_confirmed_at!==null):null}));
      if(!exportPersonal)return {items,nextCursor:hasMore?selected.at(-1)!.id:null};
      const cells=[['订单号','订单ID','订单版本','支付时间','商品','物流状态','收件人','手机号','省','市','区县','详细地址','快递代码','快递名称','运单号','实际交寄时间']];
      for(const r of selected){
        if(!r.encrypted_payload)fail('SHIPMENT_ADDRESS_REQUIRED');
        const a=this.addresses.openOrderSnapshot(r.member_id,r.id,r.encrypted_payload,r.payload_hmac,r.key_version);
        const parcel=r.shipping_sync_id?await this.sync.parcelWithClient(client,r.shipping_sync_id):null;
        cells.push([r.order_number,r.id,String(r.version),r.paid_at.toISOString(),r.items,r.logistics_state??'awaiting_dispatch',a.recipientName,a.phone,a.province,a.city,a.district,a.detail,parcel?.carrierCode??'',parcel?.correctedCarrierName??r.carrier_name??'',parcel?.trackingNumber??'',r.shipped_at?.toISOString()??'']);
      }
      const workbook=fulfillmentWorkbook(cells);
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.shipment.export','fulfillment_export',gen_random_uuid(),$2,$3)`,
        [`member:${actor}`,{filters:{state,orderNumber:number,limit,before},count:selected.length,format:'xlsx',sha256:createHash('sha256').update(workbook).digest('hex')},`shipment-export:${actor}`]);
      return {workbook}; // Memory only; response is sent only after audit COMMIT.
    });
  }
  async importRows(actor:string|undefined,batchKey:string,raw:unknown){
    this.gate();await this.authority.require(actor,'commerce.fulfillment.manage');
    if(!key.test(batchKey)||batchKey.length>50)fail('SHIPMENT_BATCH_INVALID',422);
    if(typeof raw!=='string'||Buffer.byteLength(raw)>16000||raw.includes('\0'))fail('SHIPMENT_IMPORT_INVALID',422);
    const lines=raw.trim().split(/\r?\n/);
    if(lines.length<1||lines.length>25)fail('SHIPMENT_IMPORT_INVALID',422);
    const seen=new Set<string>();
    const parsed=lines.map(line=>{
      const [orderNumber,carrierCode,carrierName,trackingNumber,shippedAt,...extra]=line.split('\t').map(v=>v.trim());
      if(extra.length||!orderNumber||!/^[A-Za-z0-9_*-]{1,32}$/.test(orderNumber)||seen.has(orderNumber))fail('SHIPMENT_IMPORT_DUPLICATE_OR_INVALID',422);
      seen.add(orderNumber);
      return {orderNumber,input:dispatchInput({carrierCode,carrierName,trackingNumber,shippedAt,expectedOrderVersion:1,evidenceReference:`batch:${batchKey}`},'batch')};
    });
    const fingerprint=digest(parsed);
    const plan=await transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,actor,'commerce.fulfillment.manage');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`shipment-import:${actor}:${batchKey}`]);
      const prior=(await client.query(`SELECT request_hash,response_body FROM idempotency_operation
        WHERE principal_id=$1 AND operation='commerce.shipment.import_plan' AND idempotency_key=$2`,[`member:${actor}`,batchKey])).rows[0];
      if(prior){if(prior.request_hash!==fingerprint)fail('SHIPMENT_IMPORT_IDEMPOTENCY_CONFLICT');return prior.response_body as Array<{orderId:string;expectedOrderVersion:number}>;}
      const result:Array<{orderId:string;expectedOrderVersion:number}>=[];
      for(const row of parsed){
        const order=(await client.query('SELECT id,version FROM commerce_order WHERE order_number=$1',[row.orderNumber])).rows[0];
        if(!order)fail('SHIPMENT_IMPORT_ORDER_NOT_FOUND',422);
        result.push({orderId:order.id,expectedOrderVersion:order.version});
      }
      // Persist only IDs/versions, never the imported tracking/contact text.
      // A retry uses this original plan even after later order-version changes.
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,business_key,request_hash,response_status,response_body)
        VALUES($1,'commerce.shipment.import_plan',$2,$3,$4,200,$5)`,[`member:${actor}`,batchKey,`shipment-import:${batchKey}`,fingerprint,JSON.stringify(result)]);
      return result;
    });
    const entries=plan.map((entry,index)=>({...parsed[index]!.input,...entry}));
    return this.dispatchBatch(actor,batchKey,entries);
  }
  async dispatchBatch(actor:string|undefined,batchKey:string,entries:unknown){
    this.gate();await this.authority.require(actor,'commerce.fulfillment.manage');
    if(!key.test(batchKey)||batchKey.length>50||!Array.isArray(entries)||entries.length<1||entries.length>25)fail('SHIPMENT_BATCH_INVALID',422);
    const seen=new Set<string>();
    const normalized=entries.map(entry=>{
      if(!entry||typeof entry!=='object'||Array.isArray(entry)||typeof entry.orderId!=='string'||!uuid.test(entry.orderId))fail('SHIPMENT_BATCH_INVALID',422);
      if(seen.has(entry.orderId))fail('SHIPMENT_BATCH_DUPLICATE_ORDER',422);
      seen.add(entry.orderId);
      const {orderId,...raw}=entry;
      return {orderId,input:dispatchInput(raw,'batch')};
    });
    // Every row has its own durable key and atomic local transaction. A partial
    // result must be shown per row, never labelled an all-or-nothing batch.
    const results=[];
    for(const entry of normalized){
      try{results.push({orderId:entry.orderId,status:'accepted',shipment:await this.dispatch(actor,entry.orderId,`${batchKey}:${entry.orderId}`,entry.input)});}
      catch(error){results.push({orderId:entry.orderId,status:'rejected',code:error instanceof DomainError?error.code:'SHIPMENT_REVIEW_REQUIRED'});}
    }
    return {results};
  }
  async confirmDueNoCourierReceipts(){
    this.gate();
    // A verified partial refund after delivery can settle. Keep dispatch
    // stricter and check both verified WeChat observation sources under lock.
    const eligible=`s.order_id=o.id AND y.id=s.shipping_sync_id AND y.order_id=o.id AND y.state='synced'
      AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
      AND s.delivery_method IN ('local_delivery','pickup') AND s.logistics_state='shipped'
      AND s.receipt_confirmed_at IS NULL AND s.shipped_at<=statement_timestamp()-make_interval(hours=>$1::int)
      AND NOT (${courierReceiptHold})
      AND NOT ${wechatComplaintSql('s')} AND NOT ${unverifiedWechatRefundSql('s')}
      AND NOT EXISTS(SELECT 1 FROM commission_payment_composition_observation WHERE order_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM commerce_wechat_receipt_observation w WHERE w.order_id=o.id
        AND w.platform_order_state IN (1,5))`;
    return transaction(this.pool,async client=>{
      const {rows}=await client.query<{id:string}>(`SELECT o.id FROM commerce_shipment s,commerce_order o,commerce_shipping_sync y
        WHERE ${eligible} ORDER BY s.shipped_at,s.id LIMIT 10 FOR UPDATE OF o SKIP LOCKED`,[autoReceiptHours]);
      if(!rows.length)return 0;
      // Use a fresh snapshot with the order locks held, just as refund and after-sales commands do.
      const completed=(await client.query<Shipment>(`UPDATE commerce_shipment s
        SET receipt_confirmed_at=clock_timestamp(),version=s.version+1
        FROM commerce_order o,commerce_shipping_sync y
        WHERE ${eligible} AND o.id=ANY($2::uuid[]) RETURNING s.*`,[autoReceiptHours,rows.map(row=>row.id)])).rows;
      for(const row of completed)await recordShipmentReceipt(client,row,'system:automatic-receipt',`auto-receipt:${row.id}`);
      return completed.length;
    });
  }

  async confirmReceipt(actor:string|undefined,orderId:string,requestKey:string,expectedVersion:number){
    this.gate();if(!uuid.test(orderId)||!key.test(requestKey)||!Number.isSafeInteger(expectedVersion)||expectedVersion<1)fail('SHIPMENT_CONFIRM_INPUT_INVALID',422);
    return transaction(this.pool,async client=>{
      const owner=await requireActiveMemberWithClient(client,actor);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`receipt:${owner}:${requestKey}`]);
      const fingerprint=digest({orderId,expectedVersion});
      const replay=(await client.query(`SELECT request_hash,response_body FROM idempotency_operation
        WHERE principal_id=$1 AND operation='commerce.shipment.receipt' AND idempotency_key=$2`,[`member:${owner}`,requestKey])).rows[0];
      if(replay){if(replay.request_hash!==fingerprint)fail('SHIPMENT_IDEMPOTENCY_CONFLICT');return replay.response_body;}
      const order=(await client.query('SELECT id FROM commerce_order WHERE id=$1 AND member_id=$2 FOR UPDATE',[orderId,owner])).rows[0];
      if(!order)fail('ORDER_NOT_FOUND',404);
      const row=(await client.query<Shipment>('SELECT * FROM commerce_shipment WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
      if(!row)fail('SHIPMENT_REQUIRED');
      if(row.version!==expectedVersion)fail('VERSION_CONFLICT');
      if(row.receipt_confirmed_at)fail('RECEIPT_ALREADY_CONFIRMED');
      const updated=(await client.query<Shipment>(`UPDATE commerce_shipment SET receipt_confirmed_at=clock_timestamp(),version=version+1
        WHERE id=$1 RETURNING *`,[row.id])).rows[0]!;
      await recordShipmentReceipt(client,updated,`member:${owner}`,`explicit-receipt:${row.id}`);
      const result={id:row.id,orderId,version:updated.version,receiptConfirmedAt:updated.receipt_confirmed_at!.toISOString()};
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,business_key,request_hash,response_status,response_body)
        VALUES($1,'commerce.shipment.receipt',$2,$3,$4,200,$5)`,[`member:${owner}`,requestKey,`receipt:${row.id}`,fingerprint,result]);
      return result; // No carrier delivery, refund, commission release or WeChat receipt is fabricated.
    },'SERIALIZABLE');
  }
}
