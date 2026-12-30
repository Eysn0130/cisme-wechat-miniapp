import type pg from 'pg';
import {DomainError} from '@cisme/domain';
import type {DbClient} from './db.js';
import {transaction} from './db.js';
import type {DeliveryAddressService} from './deliveryAddress.js';
import type {ShippingSyncService} from './shippingSync.js';
import {signedDelivery,type ParcelLookup,type ParcelTracking} from './parcelTracking.js';
import {saveTrackingSnapshot,type TrackingObservation,type TrackingProvider} from './shipmentTrackingSnapshot.js';
import {shippingPayment} from './shippingPayment.js';
import {parcelReview} from './shipmentReceipt.js';
import type {LogisticsTrack,WechatLogisticsClient} from './wechatLogistics.js';

type ParcelVersion={shipmentId:string;version:number};
type WechatTracking = {
  appId:string; merchantId:string;
  authorized:()=>boolean;
  client:Pick<WechatLogisticsClient,'query'>;
};
type Observation={provider:TrackingProvider;observation:TrackingObservation;tracking:ParcelTracking};

// Inline reads and background observations use the same priority. Registering
// a plugin token is a separate, owner-initiated operation and never runs here.
export async function queryCarrierObservation(
  direct:(()=>Promise<ParcelTracking>)|undefined,
  wechat:(()=>Promise<LogisticsTrack>)|undefined,allowEmptyFallback=true
):Promise<Observation|undefined>{
  let empty:Observation|undefined;
  let unavailable:DomainError|undefined;
  if(direct){
    try{
      const tracking=await direct();
      if(tracking.status!=='unavailable'){
        const result:Observation={provider:'jd_logistics',tracking,
          observation:{observedAt:new Date().toISOString(),events:tracking.events}};
        if(tracking.events.length||!allowEmptyFallback)return result;
        empty=result;
      }
    }catch(error){
      if(!(error instanceof DomainError)||error.code!=='PARCEL_TRACKING_UNAVAILABLE')throw error;
      unavailable=error;
    }
  }
  if(!wechat){
    if(unavailable)throw unavailable;
    return empty;
  }
  try{
    const observation=await wechat();
    if(empty&&!observation.events.length)return empty;
    return {provider:'wechat_logistics',observation,tracking:{
      status:observation.events.length?'available':'empty',
      events:observation.events.map(event=>({time:event.time,label:event.state==='delivered'?'已签收':event.state,message:event.message}))
    }};
  }catch(error){
    // An absent optional WeChat grant does not disable a temporarily
    // unreachable JD channel for the rest of this buyer's page session.
    if(unavailable&&error instanceof DomainError&&
       ['SHIPPING_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_NOT_ENABLED'].includes(error.code))throw unavailable;
    if(empty&&error instanceof DomainError&&error.status>=500&&
      ['SHIPPING_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_QUERY_UNAVAILABLE',
        'LOGISTICS_TOKEN_UNAVAILABLE','LOGISTICS_NOT_ENABLED'].includes(error.code))return empty;
    throw error;
  }
}

/** An older read, corrected waybill or concurrent receipt cannot replace a newer parcel observation. */
export async function rememberCourierTracking(client:DbClient,source:ParcelVersion,tracking:ParcelTracking,now=new Date()){
  if(tracking.status!=='available'||!tracking.events.length)return;
  const eventTime=new Date(tracking.events[0]!.time);
  if(!Number.isFinite(+eventTime)||eventTime>now)return;
  const shipment=(await client.query<{shipped_at:Date}>(`SELECT s.shipped_at FROM commerce_shipment s WHERE s.id=$1 AND s.version=$2 AND s.delivery_method='express'
    AND s.receipt_confirmed_at IS NULL FOR SHARE OF s`,[source.shipmentId,source.version])).rows[0];
  if(!shipment||eventTime<shipment.shipped_at)return;
  const signed=signedDelivery(tracking,now);
  await client.query(`UPDATE commerce_courier_tracking SET latest_event_at=$2,signed_at=$3
    WHERE shipment_id=$1 AND (latest_event_at IS NULL OR latest_event_at<$2 OR latest_event_at=$2 AND $3::timestamptz IS NULL)`,
    [source.shipmentId,eventTime,signed]);
}

export class CommerceCourierWatch {
  constructor(private pool:pg.Pool,private sync:Pick<ShippingSyncService,'parcelWithClient'>,
    private addresses:Pick<DeliveryAddressService,'orderPhoneSuffix'>,private lookup:ParcelLookup|undefined,
    private wechat?:WechatTracking){}

  async runCycle(){
    if(!this.lookup&&!this.wechat?.authorized())return;
    const due=(await this.pool.query<{shipment_id:string;next_check_at:string}>(`WITH due AS (
      SELECT shipment_id FROM commerce_courier_tracking WHERE next_check_at<=clock_timestamp()
      ORDER BY next_check_at,shipment_id LIMIT 4 FOR UPDATE SKIP LOCKED)
      UPDATE commerce_courier_tracking c SET next_check_at=clock_timestamp()+interval '5 minutes'
      FROM due WHERE c.shipment_id=due.shipment_id RETURNING c.shipment_id,c.next_check_at::text`)).rows;
    const results=await Promise.allSettled(due.map(row=>this.check(row.shipment_id,row.next_check_at)));
    for(const result of results)if(result.status==='rejected')throw result.reason;
  }

  private async check(shipmentId:string,lease:string){
    const source=await transaction(this.pool,async c=>{
      const row=(await c.query(`SELECT s.id,s.order_id,s.version,s.shipping_sync_id,s.carrier_name,o.member_id,
          EXISTS (SELECT FROM commerce_wdt_trade w WHERE w.order_id=s.order_id AND w.state='shipped') AS warehouse
        FROM commerce_shipment s JOIN commerce_order o ON o.id=s.order_id JOIN member m ON m.id=o.member_id
        WHERE s.id=$1 AND s.delivery_method='express' AND s.receipt_confirmed_at IS NULL AND NOT ${parcelReview('s.order_id')}
        AND m.status='active' AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
        FOR SHARE OF s,m`,[shipmentId])).rows[0];
      if(!row)return null;
      const parcel=await this.sync.parcelWithClient(c,row.shipping_sync_id);
      if(!parcel.trackingNumber || (parcel.carrierCode!=='JD'&&!row.warehouse))return null;
      return {shipmentId,version:row.version,parcelRevision:parcel.correctionId??row.shipping_sync_id,orderId:row.order_id,owner:row.member_id,
        warehouse:row.warehouse===true,
        parcel:{carrierCode:parcel.carrierCode,trackingNumber:parcel.trackingNumber,carrierName:parcel.correctedCarrierName??row.carrier_name}};
    });
    if(!source){
      await this.pool.query('UPDATE commerce_courier_tracking SET next_check_at=NULL WHERE shipment_id=$1 AND next_check_at=$2',[shipmentId,lease]);
      return;
    }
    const jd=source.parcel.carrierCode==='JD'?this.lookup:undefined;
    const wechat=source.warehouse&&this.wechat?.authorized()?this.wechat:undefined;
    const observed=await queryCarrierObservation(jd?()=>jd(source.parcel,async()=>{
      const row=(await this.pool.query(`SELECT a.encrypted_payload,a.payload_hmac,a.key_version FROM commerce_order_address a
        JOIN commerce_shipment s ON s.order_id=a.order_id JOIN commerce_order o ON o.id=s.order_id
        JOIN member m ON m.id=o.member_id AND m.status='active'
        WHERE s.id=$1 AND s.version=$2 AND s.receipt_confirmed_at IS NULL AND NOT ${parcelReview('s.order_id')}`,
        [shipmentId,source.version])).rows[0];
      return row?this.addresses.orderPhoneSuffix(source.owner,source.orderId,row.encrypted_payload,row.payload_hmac,row.key_version):null;
    }):undefined,wechat?async()=>{
      // New warehouse dispatches only. Do not turn an additional capability
      // into a historical paid-order backfill or query an unrelated OpenID.
      const paid=await shippingPayment(this.pool,{orderId:source.orderId},wechat.appId,wechat.merchantId);
      if(!paid||paid.owner!==source.owner||!(await this.pool.query(`SELECT 1 FROM commerce_shipment s
        JOIN commerce_order o ON o.id=s.order_id JOIN member m ON m.id=o.member_id AND m.status='active'
        WHERE s.id=$1 AND s.version=$2 AND s.receipt_confirmed_at IS NULL AND o.member_id=$3 AND NOT ${parcelReview('s.order_id')}`,
      [shipmentId,source.version,source.owner])).rowCount)throw new Error('LOGISTICS_BINDING_CHANGED');
      return wechat.client.query({...paid.binding,appId:wechat.appId},source.parcel.carrierCode,source.parcel.trackingNumber);
    }:undefined);
    if(!observed || (observed.provider==='wechat_logistics'&&!wechat?.authorized()))return;
    await transaction(this.pool,async c=>{
      if(!(await c.query(`SELECT 1 FROM commerce_shipment s JOIN member m ON m.id=$3 AND m.status='active'
        WHERE s.id=$1 AND s.version=$2 AND s.receipt_confirmed_at IS NULL AND NOT ${parcelReview('s.order_id')} FOR SHARE OF s,m`,
      [shipmentId,source.version,source.owner])).rowCount)return;
      await rememberCourierTracking(c,source,observed.tracking);
      await saveTrackingSnapshot(c,source,observed.provider,observed.observation);
      await c.query(`UPDATE commerce_courier_tracking SET next_check_at=clock_timestamp()+
          CASE WHEN $3 THEN interval '30 minutes' ELSE interval '5 minutes' END
        WHERE shipment_id=$1 AND next_check_at=$2`,[shipmentId,lease,observed.tracking.status==='available']);
    });
  }
}
