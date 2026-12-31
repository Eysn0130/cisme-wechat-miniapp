import { createHmac } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '@cisme/config';
import { DomainError } from '@cisme/domain';
import { protectedText } from './formalPaymentAuthorization.js';
import {ownerExperienceCommerceScope} from './experienceCommerceScope.js';
import { boundedWechatJson } from './boundedWechatJson.js';
import { dependencySignal } from './operationBudget.js';
import { AuthorityService } from './authority.js';
import { DeliveryAddressService } from './deliveryAddress.js';
import { OrderFulfillmentService } from './orderFulfillment.js';
import { WechatReceiptService } from './wechatReceipt.js';
import { WechatReceiptWatch } from './wechatReceiptWatch.js';
import { ShippingSyncService } from './shippingSync.js';
import { WechatOrderShippingClient, type ShippingBinding, type ShippingCapability } from './wechatOrderShipping.js';
import { LogisticsViewService } from './logisticsView.js';
import { catalogPublicImageUrl } from './catalogPublicMedia.js';
import { WechatLogisticsQueryClient,WechatLogisticsMessageClient,type LogisticsMessageCapability,type LogisticsQueryCapability,type LogisticsQueryChannel } from './wechatLogisticsQuery.js';
import { WechatLogisticsClient, type LogisticsCapability } from './wechatLogistics.js';
import {PaidParcelSource} from './paidParcel.js';
import {CommerceCourierWatch} from './commerceCourierTracking.js';
import {JdGiftReceiptWatch} from './jdGiftReceipt.js';
import {parcelTracking} from './parcelTracking.js';
import {LogisticsMessageService} from './logisticsMessages.js';
import {WechatTradeAccountClient} from './wechatTradeAccount.js';
import {kuaidiDetailCodec} from './kuaidi100Detail.js';
import {WechatTradeEvents} from './wechatTradeEvents.js';

function denied():never{throw new DomainError('SHIPPING_OUTBOUND_NOT_AUTHORIZED','微信发货同步权限待核验，本地发货记录已保留',503);}
export function shippingAuthorization(config:AppConfig,now=()=>Date.now()){
  const profile=config.commerce.fulfillment;
  const read=()=>{
    if(!profile?.authorizationFile)denied();
    let grant:Record<string,unknown>;
    try{grant=JSON.parse(protectedText(profile.authorizationFile));}catch{denied();}
    if(!grant||grant.schemaVersion!==1||grant.mode!=='wechat-shipping-sync'
      || !['staging','production'].includes(config.env)||grant.environment!==config.env
      || grant.appId!==profile.appId||grant.merchantId!==profile.merchantId
      || typeof grant.approvalReference!=='string'||!/^[-A-Za-z0-9_:.]{8,120}$/.test(grant.approvalReference)
      || typeof grant.expiresAt!=='string'||!Number.isFinite(Date.parse(grant.expiresAt))||Date.parse(grant.expiresAt)<=now()
      || !Array.isArray(grant.capabilities)||!grant.capabilities.length
      || grant.capabilities.some(x=>!['shipping.query','shipping.upload','logistics.accounts.read','logistics.tracking.read','logistics.query.register','logistics.message.register'].includes(String(x)))
      || new Set(grant.capabilities).size!==grant.capabilities.length
      || (config.env==='staging'&&!ownerExperienceCommerceScope(config,grant)&&(grant.dataScope!=='isolated-test-only'||!Array.isArray(grant.orderNumbers)
        || !grant.orderNumbers.length||grant.orderNumbers.length>100||grant.orderNumbers.some(x=>typeof x!=='string'||!/^[A-Za-z0-9_*-]{1,32}$/.test(x)))))denied();
    return grant;
  };
  // Keep local fulfillment and independent workers available when the remote
  // shipping grant expires. Each remote operation still validates it below.
  return (capability:ShippingCapability|LogisticsCapability|LogisticsQueryCapability|LogisticsMessageCapability,binding?:Partial<ShippingBinding>&{merchantId:string;appId?:string})=>{
    const grant=read();
    if(!(grant.capabilities as string[]).includes(capability)||['logistics.tracking.read','logistics.query.register','logistics.message.register'].includes(capability)&&binding?.appId!==profile!.appId||binding&&binding.merchantId!==profile!.merchantId
      || binding&&config.env==='staging'&&!ownerExperienceCommerceScope(config,grant)&&(typeof binding.merchantOrderNumber!=='string'||!(grant.orderNumbers as string[]).includes(binding.merchantOrderNumber)))denied();
    return String(grant.approvalReference);
  };
}

/** Configuration enables only local records; the protected, revocable grant
 * separately controls network I/O. There is no fallback public/provider URL. */
export function fulfillmentRuntime(config:AppConfig,pool:pg.Pool,
  testChannel?:Pick<WechatOrderShippingClient,'query'|'uploadOnce'> & Partial<Pick<WechatOrderShippingClient,'queryOrder'>>,testQueryChannel?:LogisticsQueryChannel,testMessageChannel?:LogisticsQueryChannel){
  const profile=config.commerce.fulfillment;if(!profile)return undefined;
  if((testChannel||testQueryChannel||testMessageChannel)&&config.env!=='test')throw new Error('FAIL_CLOSED:SHIPPING_TEST_TRANSPORT_ONLY');
  const authorize=shippingAuthorization(config);
  let cached:{value:string;expiresAt:number}|undefined;
  const token=async()=>{
    if(cached&&cached.expiresAt>Date.now())return cached.value;
    if(!config.wechat.appSecret)denied();
    try{
      const response=await fetch('https://api.weixin.qq.com/cgi-bin/stable_token',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({grant_type:'client_credential',appid:profile.appId,secret:config.wechat.appSecret}),
        signal:dependencySignal(15000),redirect:'error'});
      const data=await boundedWechatJson<{access_token?:unknown;expires_in?:unknown}>(response);
      if(typeof data.access_token!=='string'||!data.access_token||data.access_token.length>4096
        || typeof data.expires_in!=='number'||!Number.isFinite(data.expires_in)||data.expires_in<1||data.expires_in>7200)denied();
      cached={value:data.access_token,expiresAt:Date.now()+Math.max(0,data.expires_in-120)*1000};return cached.value;
    }catch{throw new DomainError('SHIPPING_TOKEN_UNAVAILABLE','微信发货服务暂不可用，本地记录已保留',503);}
  };
  const authority=new AuthorityService(pool,config.env);
  const derive=(secret:string,label:string)=>createHmac('sha256',Buffer.from(secret,'hex')).update(label).digest('hex');
  const liveChannel=new WechatOrderShippingClient(token,authorize,fetch,()=>{cached=undefined;});
  const account=new WechatTradeAccountClient(profile.appId,token,()=>authorize('shipping.query'));
  const trade=new WechatTradeEvents(pool,profile.appId,profile.merchantId,liveChannel,account);
  let accountNextRead=0;
  const runTradeCycle=async()=>{
    try{authorize('shipping.query');}catch{return {processed:0,status:'not_authorized'};}
    // Refresh within the 30-minute payment gate. Retry an incomplete pair on
    // the next minute tick without blocking existing orders or refund reads.
    if(Date.now()>=accountNextRead){
      accountNextRead=Date.now()+60_000;
      try{
        const result=await trade.refreshAccount();
        if(result.managed===true&&result.settlementConfirmed===true)accountNextRead=Date.now()+15*60_000;
        else console.warn('CISME_WECHAT_TRADE_CHECK_INCOMPLETE');
      }catch{console.warn('CISME_WECHAT_TRADE_CHECK_FAILED');}
    }
    return trade.runCycle();
  };
  const verifyWarehousePayment=async(binding:ShippingBinding)=>{
    await trade.requirePaymentsAllowed(true);
    // A paid transaction alone is not proof of WeChat shipping enrollment.
    // Never send a parcel here, or fall through to live I/O in a test runtime.
    if(testChannel||config.env!=='production')denied();
    authorize('shipping.upload',binding);
    await liveChannel.assertAwaitingDispatch(binding);
    authorize('shipping.upload',binding);
    await trade.requirePaymentsAllowed(true);
  };
  const sync=new ShippingSyncService(pool,authority,{enabled:true,appId:profile.appId,merchantId:profile.merchantId,
    encryptionKey:derive(config.contacts.encryptionKey!,'cisme-shipping-encryption-v1'),
    hashKey:derive(config.contacts.hashKey!,'cisme-shipping-request-v1'),keyVersion:config.contacts.keyVersion},
    testChannel??liveChannel);
  const imageOrigin=config.commerce.formalProtocol?new URL(config.commerce.formalProtocol.paymentNotifyUrl).origin:'';
  const addresses=new DeliveryAddressService(pool,config),parcelOptions={appId:profile.appId,merchantId:profile.merchantId,imageUrl:(code:string)=>catalogPublicImageUrl(imageOrigin,code)};
  const messages=config.env==='test'&&!testMessageChannel?undefined:new LogisticsMessageService(pool,new PaidParcelSource(addresses,sync,parcelOptions),
    testMessageChannel??new WechatLogisticsMessageClient(token,authorize,fetch,()=>{cached=undefined;}),{
      encryptionKey:derive(config.contacts.encryptionKey!,'cisme-logistics-message-encryption-v1'),
      hashKey:derive(config.contacts.hashKey!,'cisme-logistics-message-binding-v1'),keyVersion:config.contacts.keyVersion});
  const queryChannel=testQueryChannel??new WechatLogisticsQueryClient(token,authorize,fetch,'query',()=>{cached=undefined;});
  const jdLookup=config.env==='production'&&config.commerce.jdTrackingFile?parcelTracking(config):undefined;
  const logistics=new WechatLogisticsClient(token,authorize,fetch,()=>{cached=undefined;});
  const service=new OrderFulfillmentService(pool,authority,addresses,sync,true,logistics,messages,
    queryChannel.carriers?()=>queryChannel.carriers!({appId:profile.appId,merchantId:profile.merchantId}):undefined,
    jdLookup,kuaidiDetailCodec(config.contacts.encryptionKey!,config.contacts.keyVersion));
  const logisticsView=new LogisticsViewService(pool,new DeliveryAddressService(pool,config),sync,
    queryChannel,{appId:profile.appId,merchantId:profile.merchantId,
      encryptionKey:derive(config.contacts.encryptionKey!,'cisme-logistics-query-encryption-v1'),
      hashKey:derive(config.contacts.hashKey!,'cisme-logistics-query-binding-v1'),keyVersion:config.contacts.keyVersion,
      imageUrl:code=>catalogPublicImageUrl(imageOrigin,code)});
  const receipt=testChannel&&!testChannel.queryOrder?undefined:new WechatReceiptService(pool,profile.appId,profile.merchantId,
    testChannel?.queryOrder?{queryOrder:binding=>testChannel.queryOrder!(binding)}:liveChannel);
  const receiptWatch=testChannel&&!testChannel.queryOrder?undefined:new WechatReceiptWatch(pool,profile.appId,profile.merchantId,
    testChannel?.queryOrder?{queryOrder:binding=>testChannel.queryOrder!(binding)}:liveChannel);
  const runCycle=async()=>{
    if(!testChannel){try{authorize('shipping.query');}catch{return {processed:0,status:'not_authorized'};}}
    const rows=(await pool.query(`SELECT id FROM commerce_shipping_sync WHERE state IN ('prepared','dispatching','verifying')
      AND next_attempt_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<clock_timestamp())
      ORDER BY next_attempt_at,id LIMIT 10`)).rows;
    for(const row of rows){
      const state=await sync.processOne(row.id);
      if(state==='manual_review')console.warn('CISME_WECHAT_SHIPPING_REVIEW');
    }
    return {processed:rows.length,status:'processed'};
  };
  const giftWatch=jdLookup?new JdGiftReceiptWatch(pool,config,jdLookup):undefined;
  const warehouseTracking=config.env==='production'&&profile.authorizationFile?{
    appId:profile.appId,merchantId:profile.merchantId,client:logistics,
    authorized:()=>{
      try{authorize('logistics.tracking.read',{appId:profile.appId,merchantId:profile.merchantId});return true;}
      catch{return false;}
    }
  }:undefined;
  const courierWatch=jdLookup||warehouseTracking?new CommerceCourierWatch(pool,sync,addresses,jdLookup,warehouseTracking):undefined;
  const runCarrierCycle=async()=>{
    const checks=await Promise.allSettled([giftWatch?.runCycle(),courierWatch?.runCycle()]);
    for(const check of checks)if(check.status==='rejected')throw check.reason;
  };
  const runReceiptCycle=async()=>{
    const autoConfirmed=await service.confirmDueNoCourierReceipts();
    if(!receiptWatch)return {autoConfirmed,processed:0,status:'not_configured'};
    if(!testChannel){try{authorize('shipping.query');}catch{return {autoConfirmed,processed:0,status:'not_authorized'};}}
    return {autoConfirmed,...await receiptWatch.runCycle()};
  };
  const runMessageCycle=async()=>messages?messages.runCycle():{processed:0,states:{}};
  return {service,receipt,sync,logisticsView,messages,trade,giftWatch,courierWatch,runCarrierCycle,runCycle,runReceiptCycle,runMessageCycle,runTradeCycle,verifyWarehousePayment};
}
