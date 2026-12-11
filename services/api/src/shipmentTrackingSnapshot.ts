import type {DbClient} from './db.js';

export type TrackingProvider = 'wechat_logistics' | 'jd_logistics';
export type TrackingEvent = {time:string; message:string; state?:string; label?:string};
export type TrackingObservation = {observedAt:string; events:TrackingEvent[]};
export type ShipmentTracking = TrackingObservation & {
  orderId:string; shipmentId:string; source:TrackingProvider; refreshDue:boolean;
};

type ParcelIdentity = {shipmentId:string; version:number; parcelRevision:string};
const freshForMs = 5 * 60_000;

export async function readTrackingSnapshot(client:DbClient, parcel:ParcelIdentity, received:boolean) {
  const row=(await client.query<{source:TrackingProvider;observed_at:Date;checked_at:Date;events:TrackingEvent[]}>(`
    SELECT source,observed_at,checked_at,events FROM commerce_shipment_tracking_snapshot
    WHERE shipment_id=$1 AND parcel_revision=$2`,[parcel.shipmentId,parcel.parcelRevision])).rows[0];
  if(!row)return null;
  return {source:row.source,observedAt:row.observed_at.toISOString(),events:row.events,
    refreshDue:!received&&Date.now()-row.checked_at.getTime()>=freshForMs};
}

export async function saveTrackingSnapshot(client:DbClient, parcel:ParcelIdentity,
  source:TrackingProvider, observation:TrackingObservation){
  // Courier remarks can contain recipient and driver contact details. Archive
  // the complete ordered sequence of normalized events without those remarks.
  const events=observation.events.map(({time,state,label})=>({time,state,label,message:''}));
  await client.query(`
    INSERT INTO commerce_shipment_tracking_snapshot(shipment_id,parcel_revision,source,observed_at,checked_at,events)
    SELECT id,$3,$4,$5,$5,$6 FROM commerce_shipment WHERE id=$1 AND version=$2 FOR SHARE
    ON CONFLICT(shipment_id) DO UPDATE SET parcel_revision=EXCLUDED.parcel_revision,checked_at=EXCLUDED.checked_at,
      (source,observed_at,events)=(
        SELECT selected.source,selected.observed_at,selected.events FROM (
          SELECT EXCLUDED.source,EXCLUDED.observed_at,EXCLUDED.events
          WHERE EXCLUDED.parcel_revision<>commerce_shipment_tracking_snapshot.parcel_revision
            OR jsonb_array_length(EXCLUDED.events)>0
            OR jsonb_array_length(commerce_shipment_tracking_snapshot.events)=0
          UNION ALL
          SELECT commerce_shipment_tracking_snapshot.source,commerce_shipment_tracking_snapshot.observed_at,commerce_shipment_tracking_snapshot.events
          WHERE EXCLUDED.parcel_revision=commerce_shipment_tracking_snapshot.parcel_revision
            AND jsonb_array_length(EXCLUDED.events)=0
            AND jsonb_array_length(commerce_shipment_tracking_snapshot.events)>0
        ) selected
      )
    WHERE commerce_shipment_tracking_snapshot.parcel_revision<>EXCLUDED.parcel_revision
      OR commerce_shipment_tracking_snapshot.checked_at<=EXCLUDED.checked_at`,
    [parcel.shipmentId,parcel.version,parcel.parcelRevision,source,observation.observedAt,JSON.stringify(events)]);
}
