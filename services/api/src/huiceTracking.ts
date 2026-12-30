import {createHash} from 'node:crypto';
import type {DbClient} from './db.js';
import type {ShippingSyncService} from './shippingSync.js';
import {parcelReview} from './shipmentReceipt.js';
import {readTrackingSnapshot,saveTrackingSnapshot,type TrackingEvent} from './shipmentTrackingSnapshot.js';

// Private job input. No public HTTP route or client-supplied tracking state.
// Accept only the status and timestamp columns of a verified shop report.
const states=new Set(['collected','in_transit','out_for_delivery','delivered','held','delivery_failed']);
type Scan={time:string;state:string};
type Report={binding:string;events:Scan[]};
function requireReport(ok:unknown):asserts ok{
  if(!ok)throw Error('HUICE_REPORT_INVALID');
}
export function parseHuiceReport(raw:unknown,now:Date):Report[]{
  requireReport(Array.isArray(raw)&&raw.length>=1&&raw.length<=100);
  const seen=new Set<string>();
  return raw.map(item=>{
    requireReport(item&&typeof item==='object'&&Object.keys(item).sort().join(',')==='binding,events'
      &&typeof item.binding==='string'&&/^[a-f0-9]{64}$/.test(item.binding)&&!seen.has(item.binding)
      &&Array.isArray(item.events)&&item.events.length>0&&item.events.length<=200);
    seen.add(item.binding);
    let previous=now.getTime()+1;
    const events=item.events.map((scan:Scan)=>{
      requireReport(scan&&typeof scan==='object'&&Object.keys(scan).sort().join(',')==='state,time'
        &&states.has(scan.state)&&typeof scan.time==='string');
      const instant=Date.parse(scan.time);
      requireReport(Number.isFinite(instant)&&new Date(instant).toISOString()===scan.time
        &&instant<previous&&instant>=now.getTime()-92*86400000);
      previous=instant;
      return {time:scan.time,state:scan.state};
    });
    return {binding:item.binding,events};
  });
}

export function reportBinding(orderNumber:string,trackingNumber:string){
  return createHash('sha256').update('cisme|'+orderNumber+'|YTO|'+trackingNumber).digest('hex');
}

export function mergedReportScans(existing:TrackingEvent[],incoming:Scan[],paid:Date):TrackingEvent[]{
  const all=new Map<string,TrackingEvent>();
  for(const scan of [...existing,...incoming]){
    requireReport(scan.state&&states.has(scan.state)&&Date.parse(scan.time)>=Math.floor(+paid/1000)*1000);
    const prior=all.get(scan.time);
    requireReport(!prior||prior.state===scan.state);
    all.set(scan.time,{time:scan.time,state:scan.state,message:''});
  }
  const events=[...all.values()].sort((a,b)=>b.time.localeCompare(a.time));
  requireReport(events.length<=200);
  return events;
}

/** Run inside one serializable transaction. Re-read the current parcel through
 * the same service as the authorized fulfillment view. Never enqueue a shipment,
 * acknowledge an order, record a receipt, or write financial data here. */
export async function importHuiceTracking(client:DbClient,sync:Pick<ShippingSyncService,'parcelWithClient'>,
  input:unknown,apply=false){
  const now=new Date();
  const reports=parseHuiceReport(input,now);
  const byBinding=new Map(reports.map(r=>[r.binding,r.events]));
  const rows=(await client.query(`SELECT s.id,s.version,s.shipping_sync_id,o.order_number,
      greatest(o.created_at,o.paid_at) AS paid FROM commerce_shipment s
    JOIN commerce_order o ON o.id=s.order_id JOIN member m ON m.id=o.member_id
    WHERE o.transaction_source_kind='verified_commerce' AND o.status='paid' AND o.paid_at IS NOT NULL
      AND m.status='active' AND s.delivery_method='express' AND s.logistics_state IN ('shipped','delivered')
      AND s.shipped_at>=clock_timestamp()-interval '92 days' AND NOT ${parcelReview('s.order_id')}
    ORDER BY s.id LIMIT 501`)).rows;
  requireReport(rows.length<=500);
  const matched=new Set<string>();
  let changed=0,events=0;
  for(const row of rows){
    const parcel=await sync.parcelWithClient(client,row.shipping_sync_id);
    if(parcel.carrierCode!=='YTO'||!parcel.trackingNumber||!/^YT\d{13}$/.test(parcel.trackingNumber))continue;
    const binding=reportBinding(row.order_number,parcel.trackingNumber);
    const scans=byBinding.get(binding);
    if(!scans)continue;
    requireReport(!matched.has(binding));
    matched.add(binding);
    const key={shipmentId:row.id,version:row.version,parcelRevision:parcel.correctionId??row.shipping_sync_id};
    const prior=await readTrackingSnapshot(client,key,false);
    requireReport(!prior||prior.source==='huice_logistics'||!prior.events.length);
    const previous=prior?.events??[];
    const merged=mergedReportScans(previous,scans,row.paid);
    events+=merged.length;
    if(merged.length===previous.length)continue;
    changed++;
    if(!apply)continue;
    // A correction or hold invalidates the entire batch, including earlier rows.
    const locked=(await client.query(`SELECT 1 FROM commerce_shipment s WHERE s.id=$1 AND s.version=$2
      AND NOT ${parcelReview('s.order_id')} FOR UPDATE`,[row.id,row.version])).rowCount;
    requireReport(locked===1);
    requireReport(await saveTrackingSnapshot(client,key,'huice_logistics',{observedAt:now.toISOString(),events:merged}));
    await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
      VALUES('system:huice-report','commerce.shipment.tracking_import','commerce_shipment',$1,$2,gen_random_uuid()::text)`,
      [row.id,{source:'huice_logistics',eventCount:merged.length,added:merged.length-previous.length}]);
  }
  if(apply&&matched.size!==reports.length)throw Error('HUICE_REPORT_UNMATCHED');
  return {received:reports.length,matched:matched.size,changed,events,applied:apply?changed:0};
}
