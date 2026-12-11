import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {boundedWechatJson} from './boundedWechatJson.js';
import {protectedText} from './formalPaymentAuthorization.js';
import {dependencySignal} from './operationBudget.js';

export type JdContact = {name:string; fullAddress:string; mobile?:string; phone?:string};
export type JdReturnParcel = {
  sender:JdContact; receiver:JdContact;
  goods:Array<{name:string; code:string; quantity:number}>;
};
export type PickupWindow = {start:number; end:number};
export type JdPickupReference = {orderCode:string; waybillCode:string};
type CreateResult = {kind:'booked'; reference:JdPickupReference} | {kind:'rejected'} | {kind:'unknown'};
type CancelResult = {kind:'accepted'; reference:JdPickupReference} | {kind:'not_canceled'} | {kind:'unknown'};
export type JdReturnPickup = {
  binding:string;
  available():boolean;
  options(parcel:JdReturnParcel):Promise<PickupWindow[]>;
  create(parcel:JdReturnParcel, reference:string, window:PickupWindow):Promise<CreateResult>;
  status(reference:JdPickupReference):Promise<string|null>;
  cancel(reference:JdPickupReference | string):Promise<CancelResult>;
};

type Credential = {appKey:string; appSecret:string; accessToken:string; customerCode:string};
type Operation = 'precheck'|'create'|'status/get'|'cancel';
const route = '/ecap/v1/orders/';
const productCode = 'ed-m-0001';
const limit = 200;
const beijingOffset = 8 * 3_600_000;
const refusedCreate = new Set([1200011,1200012,1204001]);
const noCancel = new Set([1200019]);
const pickupSettlement = {
  basicFreigthSettleType:3,
  packageServiceSettleType:3,
  guaranteeMoneyServiceSettleType:3,
  inspectionServiceSettleType:3
};
function record(value:unknown):Record<string,unknown> {
  if(!value || typeof value!=='object' || Array.isArray(value))throw new Error('JD_ECAP_MALFORMED_RESPONSE');
  return value as Record<string,unknown>;
}
function loadCredential(path:string, now:number, sandbox:boolean):Credential|null {
  try {
    const {appKey,appSecret,accessToken,customerCode,expiresAt}=record(JSON.parse(protectedText(path)));
    if(typeof appKey!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(appKey)
      || typeof appSecret!=='string'||!/^[!-~]{1,256}$/.test(appSecret)
      || typeof accessToken!=='string'||!/^[!-~]{1,4096}$/.test(accessToken)
      || typeof customerCode!=='string'||!(sandbox?/^\d{2,3}K[A-Za-z0-9]{4,28}$/:/^\d{3}K[A-Za-z0-9]{4,28}$/).test(customerCode)
      || typeof expiresAt!=='string'||!(Date.parse(expiresAt)>now))return null;
    return {appKey,appSecret,accessToken,customerCode};
  } catch {return null;}
}
const validReference=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9-]{6,64}$/.test(value);
function pickupReference(data:Record<string,unknown>):JdPickupReference|null {
  return validReference(data.orderCode)&&validReference(data.waybillCode)
    ?{orderCode:data.orderCode,waybillCode:data.waybillCode}:null;
}
function slotDate(value:unknown) {
  const match=typeof value==='string'?/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(value):null;
  if(!match)return null;
  return [match[1]!,match[2]!.padStart(2,'0'),match[3]!.padStart(2,'0')].join('-');
}
function slotTime(date:string,value:unknown) {
  if(typeof value!=='string'||!/^\d{2}:\d{2}:\d{2}$/.test(value))return NaN;
  const parsed=Date.parse(date+'T'+value+'+08:00');
  return Number.isFinite(parsed)&&new Date(parsed+beijingOffset).toISOString().slice(0,19)===date+'T'+value?parsed:NaN;
}
function pickupWindows(data:Record<string,unknown>, now:number) {
  if(!Array.isArray(data.productInfos)||!data.productInfos.some(item=>item?.productCode===productCode)
    ||!Array.isArray(data.pickupSliceTimes))return [];
  const windows=new Map<number,PickupWindow>();
  let examined=0;
  for(const raw of data.pickupSliceTimes) {
    const day=record(raw),date=slotDate(day.dateKey);
    if(!date||!Array.isArray(day.pickupSliceTimes))continue;
    for(const rawSlot of day.pickupSliceTimes) {
      if(++examined>limit)throw new Error('JD_ECAP_MALFORMED_RESPONSE');
      const slot=record(rawSlot),start=slotTime(date,slot.startTime),end=slotTime(date,slot.endTime);
      if(start>now+60_000&&end>start)windows.set(start,{start,end});
    }
  }
  return [...windows.values()].sort((a,b)=>a.start-b.start).slice(0,48);
}

export function jdReturnPickupChannel(profileFile:string, sandbox=false, fetcher:typeof fetch=fetch, clock=Date.now):JdReturnPickup|null {
  const initial=loadCredential(profileFile,clock(),sandbox);
  if(!initial)return null;
  const origin=sandbox?'https://test-api.jdl.com':'https://api.jdl.com';
  const binding=createHash('sha256').update(JSON.stringify([origin,initial.appKey,initial.customerCode])).digest('hex');
  const credentials=()=>{
    const profile=loadCredential(profileFile,clock(),sandbox);
    return profile&&profile.customerCode===initial.customerCode&&profile.appKey===initial.appKey?profile:null;
  };
  async function invoke(operation:Operation, fields:Record<string,unknown>) {
    try {
      const profile=credentials();
      if(!profile)return null;
      const {appKey,appSecret,accessToken,customerCode}=profile;
      const method=route+operation;
      const timestamp=new Date(clock()+beijingOffset).toISOString().slice(0,19).replace('T',' ');
      const body=JSON.stringify([{...fields,orderOrigin:2,customerCode}]);
      const sign=createHash('md5').update(
        `${appSecret}access_token${accessToken}app_key${appKey}method${method}param_json${body}timestamp${timestamp}v2.0${appSecret}`
      ).digest('hex').toUpperCase();
      const url=new URL(method,origin);
      url.search=new URLSearchParams({'LOP-DN':'ECAP',app_key:appKey,access_token:accessToken,timestamp,v:'2.0',sign,algorithm:'md5-salt'}).toString();
      const response=await fetcher(url,{method:'POST',headers:{'Content-Type':'application/json;charset=UTF-8'},body,
        redirect:'error',signal:dependencySignal(5500)});
      if(!response.ok || !credentials())return null;
      const envelope=record(await boundedWechatJson<unknown>(response,operation==='precheck'||operation==='create'?262_144:65_536));
      const content=envelope.content??envelope.result??envelope;
      const reply=record(typeof content==='string'?JSON.parse(content):content);
      if(typeof reply.code!=='number')return null;
      return {code:reply.code,data:reply.data==null?{}:record(reply.data)};
    } catch {return null;}
  }
  const parties=(parcel:JdReturnParcel)=>({
    senderContact:parcel.sender, receiverContact:parcel.receiver, goods:parcel.goods,
    settleType:5, c2bAddedSettleTypeInfo:pickupSettlement
  });
  return {
    binding,
    available:()=>Boolean(credentials()),
    async options(parcel) {
      const result=await invoke('precheck',{
        senderContact:{fullAddress:parcel.sender.fullAddress},receiverContact:{fullAddress:parcel.receiver.fullAddress},
        settleType:5,c2bAddedSettleTypeInfo:pickupSettlement
      });
      if(result?.code===1200011||result?.code===1200012)return [];
      if(result?.code!==0)throw new Error('JD_ECAP_PRECHECK_UNAVAILABLE');
      return pickupWindows(result.data,clock());
    },
    async create(parcel,orderId,window) {
      const result=await invoke('create',{
        ...parties(parcel),orderId,productsReq:{productCode},
        cargoes:[{name:'洗护用品',quantity:1}],
        pickupStartTime:window.start,pickupEndTime:window.end,pickupType:1,deliveryType:1
      });
      if(result&&refusedCreate.has(result.code))return {kind:'rejected'};
      const reference=result?.code===0&&result.data.needRetry!==true?pickupReference(result.data):null;
      return reference?{kind:'booked',reference}:{kind:'unknown'};
    },
    async status(reference) {
      const result=await invoke('status/get',reference);
      const status=result?.data.status;
      return result?.code===0&&typeof status==='string'&&/^\d{3}$/.test(status)?status:null;
    },
    async cancel(reference) {
      const result=await invoke('cancel',{
        ...(typeof reference==='string'?{customerOrderId:reference}:reference),
        cancelReason:'用户取消上门取件',cancelReasonCode:'1',cancelType:1
      });
      if(result&&noCancel.has(result.code))return {kind:'not_canceled'};
      const acknowledged=result?.code===0&&result.data.resultType===0?pickupReference(result.data):null;
      return acknowledged?{kind:'accepted',reference:acknowledged}:{kind:'unknown'};
    }
  };
}

export function formalJdReturnPickup(env:string) {
  const file=process.env.COMMERCE_JD_ECAP_PROFILE_FILE;
  if(env!=='production'||!file)return undefined;
  if(!isAbsolute(file))throw new Error('COMMERCE_JD_ECAP_PROFILE_FILE_ABSOLUTE_REQUIRED');
  return jdReturnPickupChannel(file)??undefined;
}
