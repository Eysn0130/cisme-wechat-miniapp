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

type Fragment={key:number;text:string;ref?:string};
let sequence=0,calling=false;
const phone=/(?:(?:\+86|0086)[ -]?)?(?:1[3-9]\d[ -]?\d{4}[ -]?\d{4}|0(?:10|2[0-57-9]|[3-9]\d\d)[ -]?[1-9]\d{2,3}[ -]?\d{4}|400[ -]?\d{3}[ -]?\d{4}|95554|95338|95311|95543|95546|95353|95320|11183)/g;

// Keep every character. Only explicit contact numbers get a tap target.
function description(event:DeliveryEvent,label:string):{info?:string;parts?:Fragment[];detail?:string}{
  const detail=typeof event.detail==='string'?event.detail:'';
  const info=[...new Set([event.status,event.location].filter(v=>typeof v==='string'&&v&&v!==label&&!detail.includes(v)))].join(' · ');
  const parts:Fragment[]=[];
  let end=0;
  for(const match of detail.matchAll(phone)){
    const i=match.index!,text=match[0],left=detail.slice(Math.max(0,i-96),i),right=detail.slice(i+text.length,i+text.length+16);
    if(/[\w+*#=.%＠@＊Ｘ－\-]$/i.test(left)||/^[\w+*#=%＠@＊Ｘ－\-]|^\.\d|^转\d/i.test(right)||
      /(?:https?:|www\.|tel:|[a-z0-9]\.[a-z]{2,}\/|<)[^\s，。；、【】]*$/i.test(left)||
      /(?:单号|运单|订单|编号|编码|验证码|取件码|提货码|自提码|取货码|口令|尾号|取件号|柜号|包裹号|密码|时间)[^，。；、【】\n]{0,12}$/.test(left))continue;
    // A courier's mobile can precede the action. Caller-ID prefixes are not contacts.
    if(/^\s*(?:号段|开头)/.test(right))continue;
    const courier=/^1[3-9]\d{9}$/.test(text.replace(/[ -]/g,'').replace(/^(?:\+86|0086)/,''))&&
      /[（(]\s*$/.test(left)&&/^\s*[）)]\s*(?:正在|正)?(?:为您)?(?:派件|派送|配送)/.test(right);
    if(!courier&&!/(?:电话|手机|联系|派件|派送|揽件|揽收|快递员|配送员|业务员|小哥|网点|客服|热线|咨询|拨打|致电|投诉|服务站|驿站)[^。；\n]{0,28}$/.test(left)
      &&!(end&&/^[、，,；;或\/\s]+$/.test(detail.slice(end,i))))continue;
    if(i>end)parts.push({key:end,text:detail.slice(end,i)});
    parts.push({key:i,text,ref:'p'+ ++sequence});
    end=i+text.length;
  }
  if(end&&end<detail.length)parts.push({key:end,text:detail.slice(end)});
  return {...(info?{info}:{}),...(end?{parts}:detail?{detail}:{})};
}

export function dialCourier(ref:unknown,rows:Array<{parts?:Fragment[]}>,active:()=>boolean){
  if(calling||!active()||typeof ref!=='string'||!ref)return;
  for(const row of rows){
    const match=row.parts?.find(p=>p.ref===ref);
    if(!match)continue;
    const phoneNumber=match.text.replace(/[ -]/g,'').replace(/^(?:\+86|0086)/,'');
    const fail=(error:unknown)=>{
      if(active()&&!/cancel|取消/i.test((error as {errMsg?:string})?.errMsg??''))
        wx.showToast({title:'无法拨打，请在手机上手动拨号',icon:'none'});
    };
    calling=true;
    try{wx.makePhoneCall({phoneNumber,fail,complete:()=>{calling=false;}});}
    catch(error){calling=false;fail(error);}
    return;
  }
}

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
      ...description(event,label),message:withRemarks&&typeof event.message==='string'?event.message:''}];
  }).sort((a,b)=>b.at-a.at).map((e,i)=>({...e,key:e.at+':'+i}));
  const first=events[0];
  const latestLabel=first&&!events.some(e=>e.at===first.at&&e.label!==first.label)?first.label:null;
  // Reference the original rows so a large carrier reply crosses setData only once.
  const preview=(events.length>1?[0,events.length-1]:first?[0]:[]).map(pos=>{
    const {key,label,shortDate}=events[pos]!;
    return {key,label,shortDate,pos};
  });
  return {events,preview,latestLabel};
}

// Bind embedded scans to the precise parcel returned by the authorized
// shipment read, including on a background refresh with no address.
export function shipmentTracking(parcel:OrderShipment,events?:DeliveryEvent[]){
  if(!parcel.id||!parcel.trackingNumber?.trim()||!Number.isSafeInteger(parcel.version)||parcel.version!<1||
    parcel.deliveryMethod!=='express'||parcel.holdReason||!['shipped','delivered'].includes(parcel.logisticsState)||
    !Array.isArray(events)||!events.length||events.length>400)return null;
  // The server checks this revision against its own time bounds. A verified
  // historical carrier report may precede the local manual registration.
  const view=trackingView(events);
  return view.events.length?view:null;
}
