import {createHash} from 'node:crypto';
import {boundedWechatJson} from './boundedWechatJson.js';
import {dependencySignal} from './operationBudget.js';
import type {TrackingObservation} from './shipmentTrackingSnapshot.js';
import type {LogisticsEventState} from './wechatLogistics.js';
import type {KuaidiScan} from './kuaidi100Detail.js';

// Keep the authorized view separate from the serializable state machine.
// Only a verified response object can supply the rows for its own snapshot.
const scansByObservation=new WeakMap<TrackingObservation,KuaidiScan[]>();
export function kuaidi100Scans(observation:TrackingObservation){
  return scansByObservation.get(observation)??[];
}

export type Kuaidi100Credentials={customer:string;key:string};
export type Kuaidi100Parcel={carrierCode:string;trackingNumber:string;phoneSuffix?:string};
export type Kuaidi100ErrorKind='config'|'quota'|'limited'|'phone'|'parcel'|'unavailable'|'invalid';

export class Kuaidi100Error extends Error {
  constructor(readonly kind:Kuaidi100ErrorKind){
    super('KUAIDI100_TRACKING_'+kind.toUpperCase());
    this.name='Kuaidi100Error';
  }
}

function fail(kind:Kuaidi100ErrorKind):never{throw new Kuaidi100Error(kind);}
type Fields=Record<string,unknown>;
type State=Exclude<LogisticsEventState,'unknown'>;

// https://api.kuaidi100.com/document/5f0ffb5ebc8da837cbd8aefc
const endpoint='https://poll.kuaidi100.com/poll/query.do';
const carriers=new Map([['YTO','yuantong'],['ZTO','zhongtong'],['SF','shunfeng']]);
const codes=new Map<string,State>([
  ['0','in_transit'],['1','collected'],['2','held'],['3','delivered'],['4','delivery_failed'],
  ['5','out_for_delivery'],['6','held'],['7','in_transit'],['8','in_transit'],['10','in_transit'],
  ['11','in_transit'],['12','in_transit'],['13','held']
]);
const statuses=new Map<string,State>([
  ['揽收','collected'],['已揽收','collected'],['已下单','assigned'],['待揽收','assigned'],
  ['在途','in_transit'],['转投','in_transit'],['清关','in_transit'],['待清关','in_transit'],
  ['清关中','in_transit'],['已清关','in_transit'],['派件','out_for_delivery'],['签收','delivered'],
  ['疑难','held'],['退回','held'],['清关异常','held'],['退签','delivery_failed'],['已销单','cancelled'],
  ['拒签','delivery_failed'],['派件异常','delivery_failed']
]);
const token=(value:unknown)=>typeof value==='string'||Number.isSafeInteger(value)?String(value):'';

function time(value:unknown,now:number){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value))fail('invalid');
  const local=value.replace(' ','T'),ms=Date.parse(local+'+08:00');
  if(!Number.isFinite(ms)||ms<=0||ms>now||new Date(ms+8*3600_000).toISOString().slice(0,19)!==local)fail('invalid');
  return new Date(ms).toISOString();
}

function scan(raw:unknown,now:number,com:string,num:string){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('invalid');
  const row=raw as Fields;
  if((row.nu!==undefined&&row.nu!==num)||(row.com!==undefined&&row.com!==com))fail('invalid');
  const at=time(row.ftime===undefined?row.time:row.ftime,now);
  // time is the carrier's raw timestamp. The normalized ftime takes precedence.
  if(typeof row.time==='string'&&/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.time)&&time(row.time,now)!==at)
    fail('invalid');
  const named=typeof row.status==='string'?statuses.get(row.status):undefined;
  const code=row.statusCode===undefined?undefined:codes.get(token(row.statusCode));
  if((row.status!==undefined&&typeof row.status!=='string')||
    (row.statusCode!==undefined&&!/^\d+$/.test(token(row.statusCode)))||(named&&code&&named!==code))fail('invalid');
  const unclassified=(row.status!==undefined&&!named)||(row.statusCode!==undefined&&!code);
  return {time:at,state:named??code,unclassified};
}

// YTO basic responses may omit per-scan codes. Match affirmative operational
// phrases only, never a signature or receipt. This affects status only.
function ytoHistory(value:unknown):'collected'|'in_transit'|'out_for_delivery'|undefined{
  if(typeof value!=='string'||!value||value.length>512)return;
  const text=value.normalize('NFKC').replace(/\s/g,'');
  if(/[\p{C}?未不没否非吗]|无法|无效|无人|无揽收|暂缓|暂停|失败|异常|疑难|延误|滞留|丢失|破损|退|拒|取消|撤|拦截|改址|虚假|投诉|申诉|反馈|争议/u.test(text)
    ||/签|收货|妥投|送达|入柜|自提|待|预|计划|将|可能|准备|如果|若|请|承诺|提醒|提示|声明|说明|告知|通知|短信|电话|手机|联系|客服|咨询|热线/.test(text)
    ||/营销|推广|关注|优惠|扫码|微信|领券|广告|活动|验证码|取件码|https?:|www\./i.test(text))return;
  // A place or person inside brackets must not itself trigger an action.
  const action=text.replace(/[【〖\[(][^】〗\])]{1,80}[】〗\])]/g,
    part=>/分拨|转运|中转|集散|处理中心/.test(part)?'分拨中心':'#');
  const picked=/已(?:经)?(?:成功|由#|在#)?揽收|揽收成功|^#?揽收$/.test(action);
  const moving=/已(?:经)?(?:从[^,。;]{1,48})?发出(?:[,。;!]|下一站|$)|已(?:经)?(?:发往|离开)/.test(action)
    ||/(?:^|快件|快递|包裹|[,。;#])(?:发往|离开)(?:#|分拨中心)/.test(action)
    ||/(?:已(?:经)?|快件|快递|包裹|^|#)到达[^,。;]{0,48}(?:分拨|转运|中转|集散|处理中心)/.test(action);
  const dispatch=/(?:正在(?:为您)?|已开始)(?:派件|派送)|(?:派件|派送)中/.test(action);
  if(Number(picked)+Number(moving)+Number(dispatch)!==1)return;
  return picked?'collected':moving?'in_transit':'out_for_delivery';
}

function observation(body:Fields,com:string,num:string):TrackingObservation{
  const now=Date.now(),observedAt=new Date(now).toISOString();
  if((body.nu!==undefined&&body.nu!==num)||(body.com!==undefined&&body.com!==com))fail('invalid');
  if(body.returnCode!==undefined&&token(body.returnCode)!=='200'){
    if(body.result!==false||body.data!==undefined&&(!Array.isArray(body.data)||body.data.length))fail('invalid');
    switch(token(body.returnCode)){
      case '400':case '501':case '503':return fail('config');
      case '401':return fail('parcel');
      case '408':return fail('phone');
      case '500':return {observedAt,events:[]};
      case '502':return fail('unavailable');
      case '504':return fail('limited');
      case '601':return fail('quota');
      default:return fail('invalid');
    }
  }
  if(token(body.status)!=='200'||body.com!==com||body.nu!==num||
    (body.result!==undefined&&body.result!==true)||!Array.isArray(body.data)||body.data.length>200)fail('invalid');
  const current=codes.get(token(body.state));
  if(!current)fail('invalid');
  if(body.ischeck!==undefined&&token(body.ischeck)!==(current==='delivered'?'1':'0'))fail('invalid');
  if(!body.data.length){
    if(current==='delivered')fail('invalid');
    return {observedAt,events:[]};
  }
  const scans=body.data.map((row,index)=>({...scan(row,now,com,num),index})).sort((a,b)=>b.time.localeCompare(a.time));
  const latest=scans[0]!.time;
  // The current status must still be unambiguous. New labels on historic
  // YTO rows are displayable, but must never be inferred from their text.
  if(scans.some(row=>row.unclassified&&(com!=='yuantong'||row.time===latest)))fail('invalid');
  const history=new Map<string,State|null>();
  if(com==='yuantong'){
    const typed=new Set(scans.filter(row=>row.state||row.unclassified).map(row=>row.time));
    for(const row of scans){
      if(row.time===latest||typed.has(row.time))continue;
      const state=ytoHistory(body.data[row.index].context);
      if(state)history.set(row.time,history.has(row.time)&&history.get(row.time)!==state?null:state);
    }
  }
  const seen=new Set<string>(),events:TrackingObservation['events']=[];
  for(const row of scans){
    // The header owns the latest instant. Explicit historical states outrank
    // text hints. Contradictory hints at one instant convey no reliable status.
    if(row.time===latest&&row.state&&row.state!==current)fail('invalid');
    const state=row.time===latest?current:row.state??history.get(row.time);
    if(!state||seen.has(row.time+state))continue;
    seen.add(row.time+state);
    events.push({time:row.time,state,message:''});
  }
  const result={observedAt,events};
  if(com==='yuantong'){
    const data=body.data as Fields[];
    scansByObservation.set(result,scans.map(({index,time})=>{
      const {context,status,location}=data[index]!;
      return {time,context:typeof context==='string'?context:'',
        ...(typeof status==='string'?{status}:{}),...(typeof location==='string'?{location}:{})};
    }));
  }
  return result;
}

// A custom transport or response stream may not itself honor cancellation.
// Native fetch receives the same signal, so a timeout aborts its network I/O.
function withinBudget<T>(signal:AbortSignal,work:Promise<T>):Promise<T>{
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(new Kuaidi100Error('unavailable'));
    signal.addEventListener('abort',stop,{once:true});
    work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
    if(signal.aborted)stop();
  });
}

/** One ordinary query. The caller owns the order binding, quota and cooldown.
 * No registration, address, courier details, extended service or implicit retry. */
export async function queryKuaidi100(credentials:Kuaidi100Credentials,parcel:Kuaidi100Parcel,
  fetcher:typeof fetch=fetch):Promise<TrackingObservation>{
  const {customer,key}=credentials??{};
  if(![customer,key].every(v=>typeof v==='string'&&/^[-A-Za-z0-9_]{1,128}$/.test(v)))fail('config');
  const com=carriers.get(parcel?.carrierCode),num=parcel?.trackingNumber;
  if(!com||typeof num!=='string'||!/^[A-Za-z0-9-]{6,40}$/.test(num))fail('parcel');
  const phone=com==='yuantong'?undefined:parcel.phoneSuffix;
  if(com!=='yuantong'&&(typeof phone!=='string'||!/^\d{4}$/.test(phone)))fail('phone');
  const param=JSON.stringify({com,num,...(phone?{phone}:{}),show:'0',order:'desc',lang:'zh'});
  const sign=createHash('md5').update(param+key+customer,'utf8').digest('hex').toUpperCase();
  let response:Response,signal:AbortSignal;
  try{
    signal=dependencySignal(5000);
    response=await withinBudget(signal,fetcher(endpoint,{method:'POST',redirect:'error',signal,
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({customer,sign,param}).toString()}));
  }catch{fail('unavailable');}
  if(!response)fail('invalid');
  if(response.redirected||response.url&&response.url!==endpoint||response.status!==200){
    void response.body?.cancel().catch(()=>{});
    if(response.redirected||response.url&&response.url!==endpoint)fail('invalid');
    if(response.status===401||response.status===403)fail('config');
    if(response.status===429)fail('limited');
    if(response.status>=500||response.status===408)fail('unavailable');
    fail('invalid');
  }
  let body:Fields;
  try{body=await withinBudget(signal,boundedWechatJson<Fields>(response,262_144));}
  catch{fail(signal.aborted?'unavailable':'invalid');}
  if(signal.aborted)fail('unavailable');
  return observation(body,com,num);
}
