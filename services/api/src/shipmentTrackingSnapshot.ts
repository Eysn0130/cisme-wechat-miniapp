import type {DbClient} from './db.js';
import type {KuaidiDetailCodec,KuaidiScan} from './kuaidi100Detail.js';

export type TrackingProvider = 'wechat_logistics' | 'jd_logistics' | 'huice_logistics' | 'kuaidi100';
export type TrackingEvent = {
  time:string; message:string; state?:string; label?:string;
  detail?:string; status?:string; location?:string;
};
export type TrackingObservation = {observedAt:string; events:TrackingEvent[]};
export type ShipmentTracking = TrackingObservation & {
  orderId:string; shipmentId:string; source:TrackingProvider; refreshDue:boolean;
};

type ParcelIdentity = {shipmentId:string; version:number; parcelRevision:string; warehouse?:boolean};
// Never trust the shape of a stored event. A provider remark, arbitrary label
// or free-form state could disclose a telephone number, address or courier name.
const states=new Set(['assigned','collected','collect_failed','in_transit','out_for_delivery',
  'delivered','delivery_failed','cancelled','held','unknown']);
const labels=new Set(['待揽收','揽收中','已揽收','运输中','派送中','已签收','部分签收','待自提',
  '运输异常','已拒收','退回途中','已退回','已取消','物流更新']);

function instant(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value))return;
  const ms=Date.parse(value),local=Date.parse(value.slice(0,19)+'Z');
  if(!Number.isFinite(ms)||!Number.isFinite(local)||new Date(local).toISOString().slice(0,19)!==value.slice(0,19))return;
  return ms;
}

function validDate(value:unknown):value is Date{
  return value instanceof Date&&Number.isFinite(value.getTime());
}

// Kuaidi100 reports scan times to the second. Keep the highest precision
// timestamp seen for a matching HuiCe or carrier scan.
const scanSecond=(time:string)=>time.slice(0,19);
function normalizedEvents(rows:unknown[],observedAt:number,source:TrackingProvider,notBefore=0):TrackingEvent[]{
  const result=new Map<string,TrackingEvent>();
  const ceiling=Math.min(observedAt,Date.now());
  for(const item of rows){
    if(!item||typeof item!=='object'||Array.isArray(item))continue;
    const event=item as Record<string,unknown>,ms=instant(event.time);
    if(ms===undefined||ms<Math.floor(notBefore/1000)*1000||ms>ceiling)continue;
    const time=new Date(ms).toISOString();
    if(typeof event.state==='string'&&states.has(event.state)){
      const key=(source==='kuaidi100'?scanSecond(time):time)+event.state;
      const prior=result.get(key);
      result.set(key,{time:prior&&prior.time>time?prior.time:time,state:event.state,message:''});
    }
    else if(event.state===undefined&&typeof event.label==='string'&&labels.has(event.label))
      result.set(time+event.label,{time,label:event.label,message:''});
  }
  return [...result.values()].sort((a,b)=>b.time.localeCompare(a.time));
}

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

async function storedSnapshot(client:DbClient, parcel:ParcelIdentity, received:boolean) {
  // Historical hand-entered dispatches can postdate the actual first scan.
  // Only the bound report may precede local handoff, never creation/payment.
  const row=(await client.query<{source:TrackingProvider;observed_at:Date;checked_at:Date;events:unknown[];not_before:Date}>(`
    SELECT t.source,t.observed_at,t.checked_at,t.events,
      CASE WHEN t.source IN ('huice_logistics','kuaidi100') THEN greatest(o.created_at,o.paid_at) ELSE s.shipped_at END AS not_before
    FROM commerce_shipment_tracking_snapshot t JOIN commerce_shipment s ON s.id=t.shipment_id
    JOIN commerce_order o ON o.id=s.order_id
    WHERE t.shipment_id=$1 AND t.parcel_revision=$2 AND s.delivery_method='express'
      AND t.parcel_revision=coalesce((SELECT c.id FROM commerce_shipment_correction c
        WHERE c.shipment_id=s.id ORDER BY c.source_version DESC LIMIT 1),s.shipping_sync_id)`,
    [parcel.shipmentId,parcel.parcelRevision])).rows[0];
  if(!row||!Array.isArray(row.events)||row.events.length>200||!validDate(row.observed_at)||
    !validDate(row.not_before)||!validDate(row.checked_at)||row.observed_at.getTime()>Date.now()||
    !['wechat_logistics','jd_logistics','huice_logistics','kuaidi100'].includes(row.source))return null;
  const events=normalizedEvents(row.events,+row.observed_at,row.source,+row.not_before);
  if(!events.length&&(row.events.length||['huice_logistics','kuaidi100'].includes(row.source)))return null;
  const box=(row.events[0] as Record<string,unknown>|undefined)?.encryptedDetails;
  return {source:row.source,observedAt:row.observed_at.toISOString(),events,notBefore:+row.not_before,
    box:row.source==='kuaidi100'&&typeof box==='string'?box:undefined,
    // Report imports refresh independently. In particular, never attempt a
    // new WeChat transaction query to read a historical report.
    refreshDue:row.source!=='huice_logistics'&&row.source!=='kuaidi100'&&refreshDue(events,row.checked_at,received,parcel.warehouse===true)};
}

// Keep the authenticated raw scans separate from the order state machine.
// A missing or rotated key must not hide an otherwise valid timeline.
function openScans(codec:KuaidiDetailCodec,parcel:ParcelIdentity,box:string):KuaidiScan[]{
  try{return codec.open(parcel,box);}catch{return [];}
}

function visibleScans(rows:KuaidiScan[],events:TrackingEvent[],observedAt:number,notBefore:number){
  const remaining=events.slice(),expanded:TrackingEvent[]=[];
  for(const row of rows){
    const ms=instant(row.time);
    if(ms===undefined||ms<Math.floor(notBefore/1000)*1000||ms>observedAt)continue;
    const time=new Date(ms).toISOString();
    const index=remaining.findIndex(event=>scanSecond(event.time)===scanSecond(time));
    // Associate at most one normalized observation with each source row.
    // Unknown or repeated rows remain visible without inventing a status.
    const normalized=index===-1?{state:'unknown',message:''}:remaining.splice(index,1)[0]!;
    expanded.push({...normalized,time,detail:row.context,
      ...(row.status!==undefined?{status:row.status}:{}),...(row.location!==undefined?{location:row.location}:{})});
  }
  return [...expanded,...remaining].sort((a,b)=>b.time.localeCompare(a.time));
}

export async function readTrackingSnapshot(client:DbClient,parcel:ParcelIdentity,received:boolean,codec?:KuaidiDetailCodec){
  const stored=await storedSnapshot(client,parcel,received);
  if(!stored)return null;
  const {source,observedAt,refreshDue,events,box,notBefore}=stored;
  return {source,observedAt,refreshDue,events:codec&&box
    ?visibleScans(openScans(codec,parcel,box),events,Date.parse(observedAt),notBefore):events};
}

function sealScans(codec:KuaidiDetailCodec,parcel:ParcelIdentity,rows:KuaidiScan[],prior?:string){
  if(!prior)return codec.seal(parcel,rows);
  // This response is authoritative for each represented second, including
  // duplicate rows. Only fill missing seconds from earlier responses.
  const represented=new Set(rows.map(row=>scanSecond(row.time)));
  const older=openScans(codec,parcel,prior).filter(row=>!represented.has(scanSecond(row.time)))
    .sort((a,b)=>b.time.localeCompare(a.time));
  const combined=[...rows,...older].slice(0,200);
  return codec.seal(parcel,Buffer.byteLength(JSON.stringify(combined))<=512*1024?combined:rows);
}

export async function saveTrackingSnapshot(client:DbClient, parcel:ParcelIdentity,
  source:TrackingProvider, observation:TrackingObservation,details?:{codec:KuaidiDetailCodec;rows:KuaidiScan[]}){
  // Provider text is never accepted from the plaintext status projection.
  const observedAt=instant(observation.observedAt);
  if(observedAt===undefined)return false;
  let events=normalizedEvents(observation.events,observedAt,source);
  let encryptedDetails:string|undefined;
  if(source==='kuaidi100'){
    if(!events.length||observedAt>Date.now())return false;
    const latest=scanSecond(events[0]!.time);
    if(events[1]&&scanSecond(events[1].time)===latest)return false;
    // The basic service can supply only a current state. Merge genuine prior
    // scans for this exact revision, never free text or a different waybill.
    await client.query('SELECT 1 FROM commerce_shipment_tracking_snapshot WHERE shipment_id=$1 FOR UPDATE',[parcel.shipmentId]);
    const prior=await storedSnapshot(client,parcel,false);
    if(prior?.events.length){
      if(Date.parse(prior.observedAt)>observedAt)return false;
      const previous=scanSecond(prior.events[0]!.time);
      if(latest<previous||prior.events.some(e=>e.state==='delivered'||e.state==='cancelled'||
        e.label==='已签收'||e.label==='已取消'||e.label==='已退回'))return false;
      const conflicts=new Set(prior.events.filter(e=>events.some(v=>scanSecond(v.time)===scanSecond(e.time)
        &&(v.state!==e.state||v.label!==e.label))).map(e=>scanSecond(e.time)));
      // A carrier may reclassify an earlier scan. Keep the trusted version
      // only when a strictly newer, unambiguous event advances this parcel.
      if(conflicts.size){
        if(latest<=previous)return false;
        events=events.filter(e=>!conflicts.has(scanSecond(e.time)));
      }
      const union=normalizedEvents([...events,...prior.events],observedAt,source);
      // Preserve the earliest pickup even on a long journey.
      events=union.length<=200?union:[...union.slice(0,199),union[union.length-1]!];
    }
    encryptedDetails=prior?.box;
    if(details?.rows.length){
      if(details.rows.length>200)return false;
      try{encryptedDetails=sealScans(details.codec,parcel,details.rows,encryptedDetails);}
      catch{return false;}
    }
  }
  if(observation.events.length&&!events.length)return false;
  // Comparing request completion times alone lets a slower upstream replace
  // delivery with an older transit scan. Both adapters emit UTC ISO times,
  // newest first. Corrections always start a separate parcel revision.
  const saved=await client.query(`
    INSERT INTO commerce_shipment_tracking_snapshot(shipment_id,parcel_revision,source,observed_at,checked_at,events)
    SELECT id,$3,$4,$5,$5,$6 FROM commerce_shipment WHERE id=$1 AND delivery_method='express'
      AND $3::uuid=coalesce((SELECT c.id FROM commerce_shipment_correction c
        WHERE c.shipment_id=$1 ORDER BY c.source_version DESC LIMIT 1),shipping_sync_id)
      AND version=$2 FOR SHARE
    ON CONFLICT(shipment_id) DO UPDATE SET parcel_revision=EXCLUDED.parcel_revision,checked_at=EXCLUDED.checked_at,
      source=EXCLUDED.source,observed_at=EXCLUDED.observed_at,events=EXCLUDED.events
    WHERE commerce_shipment_tracking_snapshot.parcel_revision<>EXCLUDED.parcel_revision
      OR (commerce_shipment_tracking_snapshot.checked_at<=EXCLUDED.checked_at
        AND (commerce_shipment_tracking_snapshot.source<>'kuaidi100' OR EXCLUDED.source='kuaidi100')
        AND (jsonb_array_length(commerce_shipment_tracking_snapshot.events)=0
          OR EXCLUDED.events->0->>'time'>=commerce_shipment_tracking_snapshot.events->0->>'time'))`,
    [parcel.shipmentId,parcel.version,parcel.parcelRevision,source,observation.observedAt,JSON.stringify(
      encryptedDetails?[{...events[0],encryptedDetails},...events.slice(1)]:events
    )]);
  return saved.rowCount===1;
}
