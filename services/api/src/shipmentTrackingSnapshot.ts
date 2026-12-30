import type {DbClient} from './db.js';

export type TrackingProvider = 'wechat_logistics' | 'jd_logistics';
export type TrackingEvent = {time:string; message:string; state?:string; label?:string};
export type TrackingObservation = {observedAt:string; events:TrackingEvent[]};
export type ShipmentTracking = TrackingObservation & {
  orderId:string; shipmentId:string; source:TrackingProvider; refreshDue:boolean;
};

type ParcelIdentity = {shipmentId:string; version:number; parcelRevision:string; warehouse?:boolean};
function refreshDue(events:TrackingEvent[],checkedAt:Date,received:boolean,warehouse:boolean) {
  const now=Date.now();
  const first=events[0];
  if(received&&!warehouse)return false;
  // Receipt can precede the carrier's final scan. A receipt must not freeze
  // an empty or in-transit timeline forever.
  if(received && first && Date.parse(first.time)<=now &&
    events.every(e=>e.time!==first.time||e.state==='delivered'||e.label==='已签收'))return false;
  const age=now-checkedAt.getTime();
  return age<0 || age>=(first?(warehouse?2:5):1)*60_000;
}

export async function readTrackingSnapshot(client:DbClient, parcel:ParcelIdentity, received:boolean) {
  const row=(await client.query<{source:TrackingProvider;observed_at:Date;checked_at:Date;events:TrackingEvent[]}>(`
    SELECT source,observed_at,checked_at,events FROM commerce_shipment_tracking_snapshot
    WHERE shipment_id=$1 AND parcel_revision=$2`,[parcel.shipmentId,parcel.parcelRevision])).rows[0];
  if(!row)return null;
  return {source:row.source,observedAt:row.observed_at.toISOString(),events:row.events,
    refreshDue:refreshDue(row.events,row.checked_at,received,parcel.warehouse===true)};
}

export async function saveTrackingSnapshot(client:DbClient, parcel:ParcelIdentity,
  source:TrackingProvider, observation:TrackingObservation){
  // Courier remarks can contain recipient and driver contact details. Archive
  // the complete ordered sequence of normalized events without those remarks.
  const events=observation.events.map(({time,state,label})=>({time,state,label,message:''}));
  // Comparing request completion times alone lets a slower upstream replace
  // delivery with an older transit scan. Both adapters emit UTC ISO times,
  // newest first. Corrections always start a separate parcel revision.
  const saved=await client.query(`
    INSERT INTO commerce_shipment_tracking_snapshot(shipment_id,parcel_revision,source,observed_at,checked_at,events)
    SELECT id,$3,$4,$5,$5,$6 FROM commerce_shipment WHERE id=$1 AND version=$2 FOR SHARE
    ON CONFLICT(shipment_id) DO UPDATE SET parcel_revision=EXCLUDED.parcel_revision,checked_at=EXCLUDED.checked_at,
      source=EXCLUDED.source,observed_at=EXCLUDED.observed_at,events=EXCLUDED.events
    WHERE commerce_shipment_tracking_snapshot.parcel_revision<>EXCLUDED.parcel_revision
      OR (commerce_shipment_tracking_snapshot.checked_at<=EXCLUDED.checked_at
        AND (jsonb_array_length(commerce_shipment_tracking_snapshot.events)=0
          OR EXCLUDED.events->0->>'time'>=commerce_shipment_tracking_snapshot.events->0->>'time'))`,
    [parcel.shipmentId,parcel.version,parcel.parcelRevision,source,observation.observedAt,JSON.stringify(events)]);
  return saved.rowCount===1;
}
