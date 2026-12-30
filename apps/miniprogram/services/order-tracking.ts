import {beijingDateParts} from './business-time';
import type {DeliveryEvent,OrderShipment} from './orders';

const carrierLabels=new Set(['待揽收','揽收中','已揽收','运输中','派送中','已签收','部分签收','待自提',
  '运输异常','已拒收','退回途中','已退回','已取消','物流更新']);
const labels:Record<string,string>={collected:'已揽收',collect_failed:'揽收异常',assigned:'待揽收',
  in_transit:'运输中',out_for_delivery:'派送中',delivered:'已签收',delivery_failed:'派送异常',cancelled:'已取消',held:'运输异常'};

export function sameWaybill(a:OrderShipment|null,b:OrderShipment){
  return !!b.id&&a?.id===b.id&&a.orderId===b.orderId&&a.version===b.version&&a.trackingNumber===b.trackingNumber
    &&a.carrierCode===b.carrierCode&&a.carrierName===b.carrierName&&a.deliveryMethod===b.deliveryMethod;
}

// Shipment snapshots are status-only. Only a live buyer query can carry
// transient carrier remarks. Never forward the raw event object to setData.
export function trackingView(scans:Array<DeliveryEvent&{message?:string}>,shippedAt?:string,withRemarks=false){
  const now=Date.now(),start=shippedAt?Date.parse(shippedAt):0;
  const events=scans.flatMap(event=>{
    if(!event||typeof event.time!=='string'||event.time.length>40)return [];
    const at=Date.parse(event.time);
    if(!Number.isFinite(at)||at<=0||at>now)return [];
    const state=event.state;
    const known=typeof state==='string'&&Object.prototype.hasOwnProperty.call(labels,state)?labels[state]:undefined;
    const label=known??(typeof event.label==='string'&&carrierLabels.has(event.label)?event.label:'物流更新');
    if(label==='已签收'&&!(at>=start))return [];
    const {date,time}=beijingDateParts(event.time);
    return [{at,label,date:date.replace(/-/g,'.')+' '+time,shortDate:Number(date.slice(5,7))+'月'+Number(date.slice(8,10))+'日 '+time,
      message:withRemarks&&typeof event.message==='string'?event.message:''}];
  }).sort((a,b)=>b.at-a.at).map((e,i)=>({...e,key:e.at+':'+i}));
  const first=events[0];
  const latestLabel=first&&!events.some(e=>e.at===first.at&&e.label!==first.label)?first.label:null;
  return {events,preview:events.length>1?[first!,events[events.length-1]!]:events,latestLabel};
}

// Bind embedded scans to the precise parcel returned by the authorized
// shipment read, including on a background refresh with no address.
export function shipmentTracking(parcel:OrderShipment,events?:DeliveryEvent[]){
  if(!parcel.id||!parcel.trackingNumber?.trim()||!Number.isSafeInteger(parcel.version)||parcel.version!<1||
    parcel.deliveryMethod!=='express'||parcel.holdReason||!['shipped','delivered'].includes(parcel.logisticsState)||
    !Array.isArray(events)||!events.length||events.length>200)return null;
  // The server checks this revision against its own time bounds. A verified
  // historical carrier report may precede the local manual registration.
  const view=trackingView(events);
  return view.events.length?view:null;
}
