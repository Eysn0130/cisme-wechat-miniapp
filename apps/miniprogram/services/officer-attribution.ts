import {request} from './api';
import {syncShareVisitRecovery} from './share-visit-sync';
import {canRecoverShareVisit, newShareVisit, officerVisitStorage as storage, sameShareVisit as same, shareVisitOrigin as origin, type OfficerVisit as Visit} from './share-visit-store';
function queue():Visit[]{const r=wx.getStorageSync(storage);if(r===''||r==null)return[];
 if(!Array.isArray(r)||r.some(v=>!v||typeof v.origin!=='string'||!/^[a-f0-9]{32}$/.test(v.shareId)||typeof v.visitKey!=='string'||v.visitKey.length<16||v.token&&!/^[A-Za-z0-9_-]{43}$/.test(v.token)))throw {code:'SHARING_RECOVERY_INVALID',title:'推荐信息需要重新核对，请联系客服'};return r;}
const resolving=new Map<string,Promise<string|null>>();
function persist(operation:()=>void,forCheckout:boolean){
 try{operation();}catch(error){if(!forCheckout)throw error;}
}
function discard(entry:Visit,forCheckout=false){persist(()=>wx.setStorageSync(storage,queue().filter(v=>!same(v,entry))),forCheckout);}
async function resolve(entry:Visit,forCheckout=false):Promise<string|null>{
 const key=entry.origin+entry.visitKey;if(resolving.has(key))return resolving.get(key)!;
 const session=getApp<IAppOption>().globalData.sessionToken;
 const task=(async()=>{
  const result=await request<{productCode:string|null;visitToken:string|null}>({path:`/v1/officer-shares/${entry.shareId}/visits`,method:'POST',authMode:'public',data:{visitKey:entry.visitKey}});
  if(entry.origin!==origin()||session&&session!==getApp<IAppOption>().globalData.sessionToken)return null;
  if(entry.productCode&&result.productCode!==entry.productCode){discard(entry,forCheckout);throw {code:'SHARING_TARGET_MISMATCH',title:'分享商品与链接不一致'};}
  if(!result.visitToken){discard(entry,forCheckout);return result.productCode;}
  if(!/^[A-Za-z0-9_-]{43}$/.test(result.visitToken))throw {title:'推荐信息暂未确认，请重试'};
  persist(()=>wx.setStorageSync(storage,queue().map(v=>same(v,entry)?{...v,...(result.productCode ? {productCode:result.productCode} : {}),token:result.visitToken}:v)),forCheckout);
  return result.productCode;
 })();resolving.set(key,task);try{return await task;}catch(error){if(['SHARING_LINK_NOT_FOUND','SHARING_INPUT_INVALID'].includes(String((error as {code?:string})?.code))){discard(entry,forCheckout);return null;}throw error;}finally{if(resolving.get(key)===task)resolving.delete(key);}
}
let flushing:Promise<void>|null=null,flushingOwner='';
export async function incomingOfficerShare(
 shareId:string|undefined, expectedProduct?:string, checkout?:{onVisit:(entry:Visit)=>void;previous?:Visit}
):Promise<string|null>{
 if(!shareId||!/^[a-f0-9]{32}$/.test(shareId))return null;
 const previous=checkout?.previous;
 const entry:Visit=previous?.shareId===shareId&&canRecoverShareVisit(previous) ? previous :
  {...newShareVisit(shareId,Boolean(checkout)),...(expectedProduct?{productCode:expectedProduct}:{})};
 checkout?.onVisit(entry);
 persist(()=>{
  const entries=queue();
  if(!entries.some(v=>same(v,entry)))wx.setStorageSync(storage,[...entries,entry]);
 },Boolean(checkout));
 const product=await resolve(entry,Boolean(checkout));
 if(getApp<IAppOption>().globalData.sessionToken){
  if(checkout)void flushOfficerVisits().catch(()=>{});
  else await flushOfficerVisits();
 }
 return product;
}
/** Resolve the trusted visit before identity creation, including a retried weak-network launch. */
export async function prepareOfficerLoginVisits():Promise<void>{
 const from=origin();for(const saved of queue().filter(v=>canRecoverShareVisit(v)&&!v.token)){
  await resolve(saved);if(from!==origin())throw {title:'登录环境已更新，请重新登录'};
 }
}
async function bindQueuedVisit(saved:Visit,current:()=>boolean){
 if(!current())return;
 if(!saved.token)await resolve(saved);
 const entry=queue().find(v=>same(v,saved));
 if(!current()||!entry||!canRecoverShareVisit(entry))return;
 if(!entry.token)throw {title:'推荐信息暂未同步，请重试'};
 try{await request({path:'/v1/me/sharing-officer/commands',method:'POST',authMode:'optional',idempotencyKey:`touch-${entry.token}`,data:{action:'bind_visit',input:{visitToken:entry.token}}});}
 catch(error){if(!['SHARING_VISIT_ALREADY_BOUND','SHARING_VISIT_NOT_FOUND'].includes(String((error as {code?:string})?.code)))throw error;}
 if(current())discard(entry);
}
export function flushOfficerVisits():Promise<void>{
 const data=getApp<IAppOption>()?.globalData;
 // App.onShow may run before getApp exposes the newly registered instance.
 // Leave durable visits untouched; account confirmation/next onShow retries.
 if(!data?.sessionToken||!data.apiBaseUrl)return Promise.resolve();
 const session=data.sessionToken,from=origin();
 const current=()=>session===getApp<IAppOption>().globalData.sessionToken&&from===origin();
 if(flushing&&flushingOwner===session+from)return flushing;
 flushingOwner=session+from;
 const task=(async()=>{while(current()){
  try{await syncShareVisitRecovery();}catch(error){
   if((error as {status?:number})?.status!==404)throw error;
  }
  const entries=queue().filter(canRecoverShareVisit);if(!entries.length)return;
  for(const saved of entries)await bindQueuedVisit(saved,current);
 }})();flushing=task;void task.finally(()=>{if(flushing===task)flushing=null;}).catch(()=>{});return task;
}
