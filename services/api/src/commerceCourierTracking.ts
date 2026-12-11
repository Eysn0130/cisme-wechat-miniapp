import type pg from 'pg';
import type {DbClient} from './db.js';
import {transaction} from './db.js';
import type {DeliveryAddressService} from './deliveryAddress.js';
import type {ShippingSyncService} from './shippingSync.js';
import {signedDelivery,type ParcelLookup,type ParcelTracking} from './parcelTracking.js';
import {saveTrackingSnapshot} from './shipmentTrackingSnapshot.js';

type ParcelVersion={shipmentId:string;version:number};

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
    private addresses:Pick<DeliveryAddressService,'orderPhoneSuffix'>,private lookup:ParcelLookup){}

  async runCycle(){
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
      const row=(await c.query(`SELECT s.id,s.order_id,s.version,s.shipping_sync_id,s.carrier_name,o.member_id
        FROM commerce_shipment s JOIN commerce_order o ON o.id=s.order_id
        WHERE s.id=$1 AND s.delivery_method='express' AND s.receipt_confirmed_at IS NULL
        AND o.status='paid' AND o.transaction_source_kind='verified_commerce'`,[shipmentId])).rows[0];
      if(!row)return null;
      const parcel=await this.sync.parcelWithClient(c,row.shipping_sync_id);
      if(parcel.carrierCode!=='JD'||!parcel.trackingNumber)return null;
      return {shipmentId,version:row.version,parcelRevision:parcel.correctionId??row.shipping_sync_id,orderId:row.order_id,owner:row.member_id,
        parcel:{carrierCode:parcel.carrierCode,trackingNumber:parcel.trackingNumber,carrierName:parcel.correctedCarrierName??row.carrier_name}};
    });
    if(!source){
      await this.pool.query('UPDATE commerce_courier_tracking SET next_check_at=NULL WHERE shipment_id=$1 AND next_check_at=$2',[shipmentId,lease]);
      return;
    }
    const tracking=await this.lookup(source.parcel,async()=>{
      const row=(await this.pool.query(`SELECT a.encrypted_payload,a.payload_hmac,a.key_version FROM commerce_order_address a
        JOIN commerce_shipment s ON s.order_id=a.order_id WHERE s.id=$1 AND s.version=$2 AND s.receipt_confirmed_at IS NULL`,
        [shipmentId,source.version])).rows[0];
      return row?this.addresses.orderPhoneSuffix(source.owner,source.orderId,row.encrypted_payload,row.payload_hmac,row.key_version):null;
    });
    if(tracking.status==='unavailable')return;
    await transaction(this.pool,async c=>{
      await rememberCourierTracking(c,source,tracking);
      await saveTrackingSnapshot(c,source,'jd_logistics',{observedAt:new Date().toISOString(),events:tracking.events});
      await c.query(`UPDATE commerce_courier_tracking SET next_check_at=clock_timestamp()+interval '30 minutes'
        WHERE shipment_id=$1 AND next_check_at=$2`,[shipmentId,lease]);
    });
  }
}
