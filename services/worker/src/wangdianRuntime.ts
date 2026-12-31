import {createHash} from 'node:crypto';
import type pg from 'pg';
import {protectedText,type AppConfig} from '@cisme/config';
import {AuthorityService} from '../../api/src/authority.js';
import {DeliveryAddressService} from '../../api/src/deliveryAddress.js';
import {safeFailureFields} from '../../api/src/observability.js';
import type {OrderFulfillmentService} from '../../api/src/orderFulfillment.js';
import {createWdtClient,preflightWdt,type WdtCall,type WdtCredentials} from './wangdianClient.js';
import {wdtKitSha256,approvedV4Mapping,wdtBindingsConfigured} from './wangdianProducts.js';
import {verifyWdtMappings} from './wangdianCatalog.js';
import {WdtOrders,type WdtOrdersConfig,type WdtShippingCheck} from './wangdianOrders.js';
import {WdtPointsOrders} from './wangdianPoints.js';
import {wdtPointsNumber} from './wangdianTrade.js';
import {refreshWdtInventory,applyWdtStock} from './wangdianInventory.js';
import {syncWdtLogistics,syncWdtStock} from './wangdianSync.js';
import {startWorkerLoop} from './loop.js';

type Profile = WdtCredentials & Omit<WdtOrdersConfig,'scope'> & {
  mode:'observe'|'live'|'drain'; approvedKitSha256?:string; warehouseType:0|2|3|4; extWarehouseCode?:string;
  expiresAt:string; lowerOnly:boolean; routeVerified:boolean;
  interceptions?:Array<{tid:string;warehouseReceipt:string}>;
};
const reference=/^[A-Za-z0-9._:-]{8,100}$/;
const orderNumber=/^CM\d{8}[A-Z0-9]{12}$/;

export async function verifyWdtCarriers(call:WdtCall,carriers:WdtOrdersConfig['carriers']){
  const response=await call('logistics',{page_no:'0',page_size:'100'});
  const rows=response.logistics_list;
  if(!Array.isArray(rows)||rows.length>=100||Number(response.total_count)!==rows.length||
    Object.entries(carriers).some(([key,carrier])=>rows.filter(r=>
      r&&String(r.status)==='1'&&String(r.logistics_type)===key&&r.logistics_name===carrier.erpName).length!==1))
    throw new Error('WDT_CARRIER_DIRECTORY_MISMATCH');
}

// A stale shop limit may itself be the cause of the shortfall. Keep reading
// updates in that case, but require a fresh clean warehouse cycle before export.
// Any other blocking warning also forbids processing the callbacks.
export async function wdtStockReady(warnings:readonly string[],poll?:()=>ReturnType<typeof syncWdtStock>){
  if(warnings.some(w=>w!=='WDT_STOCK_PENDING_DISPATCH'&&w!=='WDT_STOCK_COMMITTED_SHORTFALL'))return false;
  if(poll){
    const result=await poll();
    if(result.skipped||result.failed){
      console.warn('CISME_WDT_STOCK_ACK_REVIEW',result);
      return false;
    }
  }
  return !warnings.includes('WDT_STOCK_COMMITTED_SHORTFALL');
}

export function wdtProfile(config:AppConfig, text:string, now=Date.now()){
  const p:Profile=JSON.parse(text),binding=config.commerce.fulfillment;
  if(!p || !binding || p.appId!==binding.appId || p.merchantId!==binding.merchantId ||
    !((config.env==='production'&&p.environment==='production') || (config.env==='test'&&p.environment==='test')) ||
    !['live','observe','drain'].includes(p.mode) || typeof p.startAt!=='string' ||
    [p.rawTradeQuery,p.rawRefundQuery].some(v=>v!==undefined&&typeof v!=='boolean') ||
    !Number.isFinite(Date.parse(p.startAt)) || typeof p.expiresAt!=='string' || !(Date.parse(p.expiresAt)>now) ||
    Date.parse(p.expiresAt)<=Date.parse(p.startAt) || !/^[a-f0-9-]{36}$/i.test(p.actorId) ||
    typeof p.approvalReference!=='string' || !reference.test(p.approvalReference) ||
    (p.mode==='live' && p.approvedKitSha256!==wdtKitSha256 && !approvedV4Mapping(p.approvedKitSha256))
    || typeof p.lowerOnly!=='boolean' || (p.mode!=='live'&&p.lowerOnly) ||
    (p.environment==='production' && (!p.shopName?.trim()||!p.shopNo?.trim()||!p.warehouseName?.trim()
      ||!p.warehouseId||!/^[1-9]\d{0,19}$/.test(p.warehouseId))) ||
    ![0,2,3,4].includes(p.warehouseType) || !/^[1-9]\d{0,9}$/.test(p.shopId) ||
    typeof p.warehouseNo!=='string' || !p.warehouseNo.trim() ||
    (p.orderNumbers!==undefined && (!Array.isArray(p.orderNumbers)||!p.orderNumbers.length||
      p.orderNumbers.some(t=>typeof t!=='string'||!(orderNumber.test(t)||wdtPointsNumber.test(t))))) ||
    (p.environment==='test'&&!p.orderNumbers) ||
    (p.mode!=='observe' && (p.routeVerified!==true || !p.carriers ||
      (p.environment==='production' && (p.warehouseType!==3 || !p.extWarehouseCode?.trim())) ||
      !Object.keys(p.carriers).length || Object.entries(p.carriers).some(([key,v])=>
        !/^[1-9]\d*$/.test(key)||!v||!v.erpName?.trim()||!v.name?.trim()||!/^[A-Z0-9_]{2,32}$/.test(v.code)))) ||
    (p.interceptions!==undefined && (!Array.isArray(p.interceptions)||p.interceptions.some(i=>
      !i||!orderNumber.test(i.tid)||!reference.test(i.warehouseReceipt)))))
    throw new Error('WDT_PROFILE_INVALID');
  const scope=createHash('sha256').update(JSON.stringify(
    [p.environment,p.sid,p.shopId,p.warehouseNo,p.appId,p.merchantId])).digest('hex');
  return {...p,scope};
}

// The web process has no credentials. Invalid/expired profiles fail only this
// integration, not the existing payment, refund or WeChat recovery workers.
export function startWdt(config:AppConfig,pool:pg.Pool,service:OrderFulfillmentService|undefined,path:string|undefined,
  verifyShipping:WdtShippingCheck|undefined){
  if(!path)return;
  const authority=new AuthorityService(pool,config.env);
  const addresses=new DeliveryAddressService(pool,config);
  let preflightAt=0,inventoryAt=0,logisticsAt=0,aftersaleAt=0;
  let previous='', warehouseId='', shopCreated='', mappingUntil=0, readyForExport=false;
  const report=(lane:string,error:unknown)=>console.error('CISME_WDT_'+lane,safeFailureFields(error));
  let stopping=false;
  const loop=startWorkerLoop(async()=>{
    if(!wdtBindingsConfigured)throw new Error('WDT_PRODUCTS_REQUIRED');
    const raw=protectedText(path),p=wdtProfile(config,raw);
    const fingerprint=createHash('sha256').update(raw).digest('hex');
    const client=createWdtClient(p);
    const call:WdtCall=async(method,fields)=>{
      if(stopping||protectedText(path)!==raw || Date.parse(p.expiresAt)<=Date.now())throw new Error('WDT_PROFILE_CHANGED');
      await authority.require(p.actorId,'commerce.fulfillment.manage');
      if(['sales_refund_push','refund_query','vip_api_refund_query','stockin_order_query_refund'].includes(method))
        await authority.require(p.actorId,'commerce.aftersale.review');
      return client(method,fields);
    };
    if(!service)throw new Error('WDT_FULFILLMENT_REQUIRED');
    if(previous!==fingerprint || Date.now()>=preflightAt){
      if(p.mode==='live' && !(await pool.query(
        'SELECT FROM commerce_wdt_route WHERE active AND scope=$1 AND start_at=$2',[p.scope,p.startAt])).rowCount)
        throw new Error('WDT_CUTOVER_MISMATCH');
      const target=await preflightWdt(call,p);
      if(warehouseId!==target.warehouseId || previous!==fingerprint){
        mappingUntil=0;
        readyForExport=false;
        inventoryAt=0;
      }
      warehouseId=target.warehouseId;
      shopCreated=target.shopCreated??'';
      if(previous!==fingerprint)inventoryAt=logisticsAt=aftersaleAt=0;
      previous=fingerprint;
      preflightAt=Date.now()+300_000;
    }
    const orders=new WdtOrders(pool,{...p,warehouseId},call,authority,addresses,service,verifyShipping);
    const points=new WdtPointsOrders(pool,{...p,warehouseId},call,authority,addresses);
    const run=async(lane:string,fn:()=>Promise<void>)=>{
      try{await fn();}catch(error){report(lane,error);}
    };
    if(p.mode!=='observe'){
      await run('VERIFY',async()=>{
        for(let i=0;i<5;i++) if(!await orders.reconcileOne())break;
      });
      await run('POINTS_VERIFY',async()=>{
        for(let i=0;i<5;i++) if(!await points.reconcileOne())break;
      });
      if(Date.now()>=aftersaleAt){
        aftersaleAt=Date.now()+15_000;
        await run('AFTERSALE',async()=>{await orders.syncAftersales();});
      }
      await run('RECENT_PARCEL',async()=>{
        for(let i=0;i<3;i++)if(!await orders.checkRecentParcel())break;
      });
      for(const r of p.interceptions??[]) await run('INTERCEPT',async()=>{
        await orders.confirmIntercept(r.tid,r.warehouseReceipt);
      });
      if(Date.now()>=logisticsAt){
        logisticsAt=Date.now()+300_000;
        await run('SHIPMENT',async()=>{
          const result=await syncWdtLogistics(call,p.shopId,item=>
            wdtPointsNumber.test(item.tid)?points.receive(item):orders.receive(item));
          if(result.skipped||result.failed)console.warn('CISME_WDT_SHIPMENT_REVIEW',result);
        });
      }
    }
    if(p.mode!=='drain'&&Date.now()>=inventoryAt){
      inventoryAt=Date.now()+300_000;
      readyForExport=false;
      await run('STOCK',async()=>{
        if(p.mode==='live' && Date.now()>=mappingUntil){
          await verifyWdtCarriers(call,p.carriers);
          const stockSwitches=await verifyWdtMappings(call,p.shopId,shopCreated);
          console.info('CISME_WDT_MAPPING_VERIFIED',{products:stockSwitches.length,
            storeSyncEnabled:stockSwitches.filter(s=>s.stockSync==='on').length});
          mappingUntil=Date.now()+3_600_000;
        }
        const target={env:config.env,scope:p.scope,warehouseId,warehouseNo:p.warehouseNo,shopId:p.shopId,
          lowerOnly:p.lowerOnly,actorId:p.actorId,approvedKitSha256:p.approvedKitSha256};
        const report=await refreshWdtInventory(pool,call,target);
        if(report.warnings.length)console.warn('CISME_WDT_STOCK_REVIEW',report);
        const poll=p.lowerOnly?()=>syncWdtStock(call,p.shopId,item=>applyWdtStock(pool,target,item)):undefined;
        if(!await wdtStockReady(report.warnings,poll))return;
        if(!readyForExport && p.mode==='live') console.info('CISME_WDT_READY',{observed:report.observed,
          lowered:report.lowered, approvalReference:p.approvalReference});
        readyForExport=true;
      });
    }
    const ready=()=>!stopping && p.mode==='live' && readyForExport && Date.now()<inventoryAt;
    if(!ready())return false;
    let paid=false,redeemed=false;
    await run('EXPORT',async()=>{paid=await orders.exportNext();});
    if(ready())await run('POINTS_EXPORT',async()=>{redeemed=await points.exportNext();});
    return paid||redeemed;
  },error=>report('WORKER',error),15_000);
  return {async stop(){stopping=true;await loop.stop();}};
}
