import {MemberAdministrators} from './memberAdministrators.js';
import {pendingRegistrationRoute} from './memberRegistration.js';
import {userPhoneQuery,userFail} from './memberAdministrationPolicy.js';
import {MemberAdministration} from './memberAdministration.js';
import {SharingOfficerService} from "./sharingOfficer.js";
import {recoverShareVisits} from "./shareVisitRecovery.js";
import {carrierSuggestions} from "./deliveryCarrier.js";
import {SharingOfficerFinance} from "./sharingOfficerFinance.js";
import {SharingOfficerAssets} from "./sharingOfficerAssets.js";
import {sharingFail} from "./sharingOfficerPolicy.js";
import type { CommerceCapability } from "./formalCommerceAuthorization.js";
import {CareOnboardingService} from './careOnboarding.js';
import {MemberPointsClub} from './memberPointsClub.js';
import {PointsGiftService} from './pointsGifts.js';
import {clubRulesV2} from './pointsLedger.js';
import {MemberPointsTasks} from './memberPointsTasks.js';
import { operationalSignals } from './operationalSignals.js';
import { exchangeWechatIdentity } from './wechatIdentity.js';
import { discoverCommerceCommands } from "./commerceCommandDiscovery.js";
import { commerceCommandReceipt } from "./commerceCommandReceipt.js";
import { listMemberRefundRequests, listMemberSettlements } from "./commerceHistory.js";
import { MemberProfile, type MemberProfileInput } from "./memberProfile.js";
import { CommunityProfileService } from "./communityProfile.js";
import { startBackgroundWorker } from "../../worker/src/jobs.js";
import { startMoneyBackgroundWorker } from "../../worker/src/moneyJobs.js";
import { randomUUID } from "node:crypto";
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {catalogPublicImageByName} from './catalogPublicMedia.js';
import type {LogisticsQueryChannel} from './wechatLogisticsQuery.js';
import {parseFulfillmentWorkbook} from './fulfillmentImport.js';
import rateLimit from "@fastify/rate-limit";
import type pg from "pg";
import { hasOfficerSupplement, loadConfig, migrationReadOnly, type AppConfig } from "@cisme/config";
import { DomainError } from "@cisme/domain";
import type { CareMilestoneCommandInput, CareVersionCommandInput, EmergencySwitchKey, WorkerQueue } from "@cisme/contracts";
import { bearer, issueSessionToken, verifySessionToken } from "./auth.js";
import { installRequestBudgets, dependencySignal } from "./operationBudget.js";
import { createPool, requestBudgetPool, transaction } from "./db.js";
import { PrivacyRights } from "./privacyRights.js";
import { AccountClosure, type SuppressionRemote } from './accountClosure.js';
import { createCosSuppressionRemote } from './accountClosureRemote.js';
import { SyntheticPrivacyExecution } from "./privacyExecution.js";
import { FormalPrivacyExecution } from './formalPrivacyExecution.js';
import { PhoneBinding } from "./phoneBinding.js";
import { DeliveryAddressService } from "./deliveryAddress.js";
import { CloudUpload } from "./cloudUpload.js";
import { CommunityAccess } from "./communityAccess.js";
import {officialPublisher} from './editorialPublisher.js';
import { CommunityService } from "./communityService.js";
import { CommunityFollowingService } from "./communityFollowing.js";
import { EditorialService } from "./editorial.js";
import { EditorialCommentsService } from "./editorialComments.js";
import { EditorialActivityService } from "./editorialActivity.js";
import { DailyCareService } from "./dailyCare.js";
import { AuthorityService } from "./authority.js";
import { SupportService } from "./supportService.js";
import { CommerceCatalogService } from "./commerceCatalog.js";
import { ProductReviewService } from "./productReviews.js";
import { CommerceOrderService } from "./commerceOrders.js";
import { ActivityRewardService } from './activityRewards.js';
import { parcelTracking } from './parcelTracking.js';
import { PaymentAttemptService } from "./paymentAttempt.js";
import { VerifiedPaymentInbox } from "./verifiedPaymentInbox.js";
import { VerifiedRefundInbox } from "./verifiedRefundInbox.js";
import { AftersaleService, configuredReturnWarehouse } from "./aftersale.js";
import { AftersalePickup } from "./aftersalePickup.js";
import { formalJdReturnPickup, type JdReturnPickup } from "./jdReturnPickup.js";
import { ManagementAttentionService } from "./managementAttention.js";
import { RefundCommandService } from "./refundCommand.js";
import { FulfillmentReleaseService } from "./fulfillmentRelease.js";
import { startWorkerLoop } from "../../worker/src/loop.js";
import { fulfillmentRuntime } from "./fulfillmentRuntime.js";
import {WechatTradeEvents} from './wechatTradeEvents.js';
import type { WechatOrderShippingClient } from "./wechatOrderShipping.js";
import { SettlementCommandService } from "./settlementCommand.js";
import { SettlementCycleService } from "./settlementCycle.js";
import { ShoppingCreditService } from "./shoppingCredit.js";
import { TransferCallbackInbox } from "./transferCallbackInbox.js";
import { MoneyOperationsService } from "./moneyOperations.js";
import { TradeBillReconciliationService } from "./tradeBillReconciliation.js";
import { WechatPayV3Client } from "./wechatPayV3.js";
import { isolatedPaymentProtocol } from "./isolatedPaymentProtocol.js";
import type { RecoveryCapability } from "./formalPaymentAuthorization.js";
import { startFormalRecoveryWorker } from "../../worker/src/formalRecovery.js";
import { formalPaymentProtocol } from "./formalPaymentProtocol.js";
import { CommercialMembershipService } from "./commercialMembership.js";
import { FormalUgcService } from "./formalUgc.js";
import { encodeCommunityShareImage } from "./communityShareImage.js";
import { UgcSafetyService, startUgcSafetyLoop } from "./ugcSafety.js";
import { createSupportAiBoundary } from "./deepseekSupportAi.js";
import { supportCatalogKnowledge } from './supportCatalogKnowledge.js';
import {publicCatalogQuestion,supportQuestionText} from './supportKnowledgeRetrieval.js';
import { PlatformService } from "./platformService.js";
import { createObjectStorage, type ObjectStorage } from "./storage.js";
import { registerCloudHttpTransport } from "./cloudHttpTransport.js";
import { installHttpMetrics, registerHttpRoute, runtimeMetrics, safeFailureFields, safeLoggerOptions } from "./observability.js";
import { createRateLimitChecks } from "./rateLimits.js";

declare module "fastify" {
  interface FastifyRequest {
    memberId?: string;
    principalId?: string;
    authScope?: "member" | "privacy_rights";
  }
}

interface AppDependencies {
  returnWarehouse?: ReturnType<typeof configuredReturnWarehouse>;
  jdPickupTestChannel?:JdReturnPickup;
  config: AppConfig;
  pool: pg.Pool;
  storage: ObjectStorage;
  paymentProtocol?: { channel: WechatPayV3Client; inbox: VerifiedPaymentInbox;
    refundInbox: VerifiedRefundInbox; paymentNotifyUrl: string; refundNotifyUrl: string;
    officerTransferInbox?:import('./sharingOfficerTransferChannel.js').OfficerTransferInbox;
    transferNotifyUrl?: string; transferInbox?: TransferCallbackInbox;
    isolatedSyntheticTransport?: boolean; formalRecovery?: boolean; authorizeRecovery?:(capability:RecoveryCapability)=>string; authorizeCommerce?:(capability:CommerceCapability)=>string };
  legacyDirectSettlementFixture?: boolean;
  loggerInstance?: FastifyBaseLogger;
  phoneFetcher?: typeof fetch;
  sharingFetcher?: typeof fetch;
  shippingTestChannel?: Pick<WechatOrderShippingClient,'query'|'uploadOnce'> & Partial<Pick<WechatOrderShippingClient,'queryOrder'>>;
  logisticsQueryTestChannel?:LogisticsQueryChannel;
  logisticsMessageTestChannel?:LogisticsQueryChannel;
  wechatIdentityFetcher?: typeof fetch;
  suppressionRemote?: SuppressionRemote;
}

function devClock(request: FastifyRequest): string | undefined {
  const value = request.headers["x-dev-clock"];
  return typeof value === "string" ? value : undefined;
}

function privacyActor(request: FastifyRequest): string {
  if(!request.memberId)throw new DomainError("PRIVACY_ACTOR_REQUIRED","数据权利受理需要有效账号会话",403);
  return request.memberId;
}

function privacyPageQuery(query:{page?:string;cursor?:string}):{cursor?:string}|undefined {
  if(query.page===undefined&&query.cursor===undefined)return undefined;
  if(query.page!=='1'||(query.cursor!==undefined&&typeof query.cursor!=='string'))
    throw new DomainError('PRIVACY_PAGE_INVALID','分页参数无效，请刷新记录',422);
  return query.cursor===undefined?{}:{cursor:query.cursor};
}

function adminPrincipal(request: FastifyRequest, _config: AppConfig): string {
  // The legacy shared secret is not an actor credential. Only the signed
  // session resolved by the common preHandler may select an audit principal.
  const principal = request.principalId;
  if (!principal) throw new DomainError("ADMIN_AUTH_REQUIRED", "Operator session required", 401);
  const claimed = request.headers["x-principal-id"];
  if (claimed !== undefined && claimed !== principal) throw new DomainError("ADMIN_ACTOR_MISMATCH", "Operator actor does not match session", 403);
  return principal;
}

function idempotencyKey(request: FastifyRequest): string {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || value.length < 8 || value.length > 200) throw new DomainError("IDEMPOTENCY_KEY_INVALID", "Idempotency-Key must be 8 to 200 characters", 400);
  return value;
}

export async function createApp(dependencies: AppDependencies): Promise<FastifyInstance> {
  const { config, storage } = dependencies;
  const pool = requestBudgetPool(dependencies.pool, config.database);
  if(config.env==='production'&&!config.privacy.suppressionDirectory)
    throw new Error('FAIL_CLOSED:PRIVACY_SUPPRESSION_DIR_REQUIRED');
  const remote=dependencies.suppressionRemote??(config.env==='production'?createCosSuppressionRemote(config):undefined);
  const accountClosure=new AccountClosure(config.privacy.suppressionDirectory,remote);
  await accountClosure.replay(pool);
  const app = Fastify({ ...(dependencies.loggerInstance && config.env === "test"
    ? { loggerInstance: dependencies.loggerInstance } : { logger: safeLoggerOptions(config.observability.logLevel) }),
    logController: new LogController({ disableRequestLogging: true }),
    // Trace IDs are server-owned. A caller-controlled x-request-id could be
    // a phone number, token, or signed URL and would otherwise enter logs.
    genReqId: () => randomUUID(),
    bodyLimit: 12 * 1024 * 1024, requestTimeout: config.api.receiveTimeoutMs, handlerTimeout: 0 });
  installRequestBudgets(app, config.api.routeDeadlineMs);
  app.addHook("onRoute", route => registerHttpRoute(route.method, route.url));
  // API representations include sessions, revocable capabilities, signed media
  // URLs and personal records. Apply to errors and anonymous reads too: cloud
  // transport may wrap an authorization failure in an HTTP 200 response.
  // Public API caching requires a separately reviewed invalidation policy.
  app.addHook("onSend", async (request, reply, payload) => {
    if ((request.routeOptions.url ?? request.url).startsWith("/v1/")) {
      reply.header("Cache-Control", request.routeOptions.url==='/v1/catalog/public-images/:name'&&reply.statusCode===200?"public, max-age=31536000, immutable":"private, no-store");
    }
    return payload;
  });
  const service = new PlatformService(pool, config, storage,undefined,accountClosure);
  const dailyCare = new DailyCareService(pool,accountClosure);
  const careOnboarding = new CareOnboardingService(pool,config);
  const community = new CommunityService(pool, config);
  const authority = new AuthorityService(pool, config.env);
  const editorial = new EditorialService(pool,config,storage,authority);
  const editorialComments = new EditorialCommentsService(pool,config,editorial,authority);
  const editorialActivity = new EditorialActivityService(pool,config,editorial);
  const managementAttention = new ManagementAttentionService(pool,config.env);
  const commercial = new CommercialMembershipService(pool, authority,config.env);
  const formalUgc = new FormalUgcService(pool, config, storage, authority);
  const followingFeed = new CommunityFollowingService(pool, config, editorial, formalUgc);
  // The same encrypted callback URL continues to accept content-safety events.
  // Trade notices are durable provider observations, never money commands.
  const tradeEvents=new WechatTradeEvents(pool,config.wechat.appId??'',config.commerce.fulfillment?.merchantId??'');
  const ugcSafety = new UgcSafetyService(pool, config, storage,fetch,body=>tradeEvents.receive(body));
  const productReviews = new ProductReviewService(pool, config, formalUgc, ugcSafety, authority);
  const communityProfile = new CommunityProfileService(pool,config,editorial,formalUgc,ugcSafety,authority);
  const supportAi = createSupportAiBoundary(config.supportAi);
  const support = new SupportService(pool, authority, service, storage, accountClosure, supportAi, async projection => {
    if(!publicCatalogQuestion(projection))return [];
    try { return [supportCatalogKnowledge(await catalog.publicList({ limit: 50 }),supportQuestionText(projection))]; }
    catch { return [supportCatalogKnowledge(null)]; }
  });
  const access = new CommunityAccess(pool, config, authority);
  const cloudUpload = new CloudUpload(pool, config, service);
  const phone = new PhoneBinding(pool, config, config.env === "test" ? dependencies.phoneFetcher : undefined);
  const deliveryAddresses = new DeliveryAddressService(pool, config,
    config.privacy.suppressionDirectory?accountClosure:undefined);
  const jdPickup=new AftersalePickup(pool,deliveryAddresses,
    config.env==='test'?dependencies.jdPickupTestChannel:formalJdReturnPickup(config.env),
    config.contacts.hashKey??undefined,dependencies.returnWarehouse);
  const aftersales = new AftersaleService(pool,authority,dependencies.paymentProtocol?.formalRecovery===true,dependencies.returnWarehouse,jdPickup);
  const memberPointsClub=new MemberPointsClub(pool,config,authority);
  const memberPointsTasks=new MemberPointsTasks(pool,config,authority);
  const pointsGifts=new PointsGiftService(pool,authority,deliveryAddresses,config.env,parcelTracking(config));
  const activityRewards=new ActivityRewardService(pool,config,authority,deliveryAddresses);
 const authorizeSupplement=(submit:boolean)=>{
  const terms=config.wechatOfficerTransfer,protocol=dependencies.paymentProtocol;
  if(!submit&&config.env==='test'&&config.commerce.simulatedPayment&&protocol?.officerTransferInbox)return;
  if(!hasOfficerSupplement(terms)||!protocol?.formalRecovery||!protocol.authorizeCommerce||
    !protocol.officerTransferInbox||(submit&&!terms.enabled))
   throw new DomainError('SHARING_TRANSFER_UNAVAILABLE','微信收款服务暂不可用',503);
  protocol.authorizeCommerce(submit?'officer.transfer.submit':'officer.transfer.query');
 };
 const officers=new SharingOfficerService(pool,authority,config,()=>authorizeSharingPayment(),()=>authorizeSupplement(true)),officerFinance=new SharingOfficerFinance(officers),officerAssets=new SharingOfficerAssets(officers,
  {appId:config.wechat.appId,appSecret:config.wechat.appSecret,environment:config.wechat.sharingEnvironment},config.env==="test"?dependencies.sharingFetcher:undefined);
 app.get<{Params:{id:string}}>('/v1/me/sharing-officer/orders/:id/transfer-confirmation',
  {config:{rateLimit:{max:20,timeWindow:'1 minute'}}},(r,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const inbox=dependencies.paymentProtocol?.officerTransferInbox;
   if(!r.memberId||!config.wechatOfficerTransfer||!inbox)throw new DomainError('SHARING_TRANSFER_UNAVAILABLE','微信收款服务暂不可用',503);
   authorizeSupplement(false);
   return inbox.confirmation(r.memberId,r.principalId,r.params.id);
  });
 app.get('/v1/me/sharing-officer',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  return officers.mine(r.memberId,r.principalId);
 });
 app.post<{Body:{reveal?:boolean}}>('/v1/me/sharing-officer/payee/view',{bodyLimit:256,config:{rateLimit:{max:20,timeWindow:'1 minute'}}},(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  if(!r.body||typeof r.body.reveal!=='boolean'||Object.keys(r.body).some(key=>key!=='reveal'))
   sharingFail('SHARING_INPUT_INVALID','请求内容无效',422);
  return officers.readOwnPayee(r.memberId,r.body.reveal);
 });
 app.get<{Params:{key:string}}>('/v1/me/sharing-officer/commands/:key',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');return officers.commandStatus(r.memberId,r.params.key);
 });
 app.post<{Params:{key:string}}>('/v1/me/sharing-officer/commands/:key/abandon',{bodyLimit:1000},(r,reply)=>{
  reply.header('Cache-Control','private, no-store');return officers.commandStatus(r.memberId,r.params.key,true);
 });
 app.get<{Querystring:{limit?:string;cursor?:string;id?:string;lineId?:string;view?:string;month?:string;fulfillment?:string}}>('/v1/me/sharing-officer/orders',(r,reply)=>{reply.header('Cache-Control','private, no-store');return officers.orders(r.memberId,r.query);});
 app.get<{Querystring:{limit?:string;cursor?:string}}>('/v1/me/sharing-officer/customers',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  return officers.customers(r.memberId,r.query);
 });
 app.get<{Params:{customerId:string};Querystring:{cursor?:string;limit?:string}}>('/v1/me/sharing-officer/customers/:customerId/purchases',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  return officers.customerPurchases(r.memberId,r.params.customerId,r.query);
 });
 app.get<{Params:{id:string};Querystring:{cursor?:string;limit?:string}}>('/v1/me/sharing-officer/orders/:id',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  return officerFinance.orderDetail(r.memberId,r.params.id,false,r.query,r.principalId);
 });
 app.get<{Querystring:{limit?:string;cursor?:string;id?:string}}>('/v1/me/sharing-officer/settlements',r=>officerFinance.settlements(r.memberId,r.query));
 app.get<{Querystring:{code?:string}}>('/v1/me/sharing-officer/referrer-preview',r=>officers.previewReferrer(r.memberId,r.query.code));
 app.post<{Body:{action:string;input:Record<string,unknown>}}>('/v1/me/sharing-officer/commands',{bodyLimit:12_000},r=>{
  if(!r.body||typeof r.body.action!=='string'||!r.body.input||Array.isArray(r.body.input)||typeof r.body.input!=='object')sharingFail('SHARING_INPUT_INVALID','请求内容无效',422);
  return officers.memberCommand(r.memberId,String(r.headers['idempotency-key']??''),r.body.action,r.body.input,r.principalId);
 });
 app.post<{Params:{shareId:string};Body:{visitKey:unknown}}>('/v1/officer-shares/:shareId/visits',{bodyLimit:2000,config:{rateLimit:{max:60,timeWindow:'1 minute'}}},r=>officers.visit(r.params.shareId,r.body?.visitKey));
 app.post<{Body:{visits?:unknown}}>('/v1/me/share-visits/recover',{bodyLimit:16_000},async r=>{
  if (!r.memberId) throw new DomainError('AUTH_REQUIRED','请先登录会员账号',401);
  const owner=r.memberId;
  return {settledShareVisits:await transaction(pool,c=>recoverShareVisits(c,officers,owner,r.body?.visits,service.now()))};
 });
 app.post<{Body:{shareId:unknown}}>('/v1/me/sharing-officer/share-assets',{bodyLimit:2000},r=>officerAssets.assets(r.memberId,r.body?.shareId));
 app.get<{Querystring:{section?:string;cursor?:string;limit?:string;filter?:string;batchId?:string;lineId?:string;memberId?:string;version?:string;customerFilter?:string;orderId?:string}}>('/v1/management/sharing-officer',(r,reply)=>{
  reply.header('Cache-Control','private, no-store');return officerFinance.management(r.memberId,r.query);
 });
 app.post<{Body:Record<string,unknown>}>('/v1/management/sharing-officer/customer-options',{bodyLimit:4000},(r,reply)=>{
  reply.header('Cache-Control','private, no-store');return officers.customerOptions(r.memberId,r.body);
 });
 app.get<{Params:{id:string};Querystring:{cursor?:string;limit?:string}}>('/v1/management/sharing-officer/orders/:id',r=>officerFinance.orderDetail(r.memberId,r.params.id,true,r.query));
 app.post<{Body:{action:string;input:Record<string,unknown>}}>('/v1/management/sharing-officer/commands',{bodyLimit:12_000},(r,reply)=>{
  reply.header('Cache-Control','private, no-store');
  if(!r.body||typeof r.body.action!=='string'||!r.body.input||Array.isArray(r.body.input)||typeof r.body.input!=='object')sharingFail('SHARING_INPUT_INVALID','请求内容无效',422);
  return officerFinance.command(r.memberId,String(r.headers['idempotency-key']??''),r.body.action,r.body.input);
 });
 app.post<{Params:{memberId:string};Body:{lineId?:unknown;expectedVersion?:unknown}}>('/v1/management/sharing-officer/payee/:memberId',{bodyLimit:1000},async(r,reply)=>{
  reply.header('Cache-Control','no-store');
  const line=r.body;
  if(line&&(typeof line!=='object'||Array.isArray(line)))sharingFail('SHARING_INPUT_INVALID','请求内容无效',422);
  return officers.readPayee(r.memberId,r.params.memberId,line&&('lineId' in line||'expectedVersion' in line)?line:undefined);
 });
 app.get<{Params:{batchId:string};Querystring:{limit?:string;cursor?:string}}>('/v1/management/sharing-officer/batches/:batchId/export',async(r,reply)=>{
  reply.header('Cache-Control','no-store');return officerFinance.exportBatch(r.memberId,r.params.batchId,r.query);
 });

  // Formal commands require separate revocable per-capability approvals.
  const formalTestProfile=config.env==="test"&&dependencies.paymentProtocol?.isolatedSyntheticTransport===true
    ?config.commerce.formalProtocol:undefined;
  const formalRecoveryProfile=dependencies.paymentProtocol?.formalRecovery===true ? config.commerce.formalProtocol : undefined;
  const paymentProfile=config.commerce.simulatedPayment??formalTestProfile??formalRecoveryProfile;
  if(dependencies.paymentProtocol&&!paymentProfile)
    throw new Error("FAIL_CLOSED:PAYMENT_PROTOCOL_NO_ISOLATED_PROFILE");
  if(dependencies.legacyDirectSettlementFixture&&
    (config.env!=="test"||!config.commerce.simulatedPayment?.transferSceneId))
    throw new Error("FAIL_CLOSED:LEGACY_DIRECT_SETTLEMENT_TEST_FIXTURE_ONLY");
  const authorizeSharingPayment=()=>{
    if(!config.wechatProfitSharing||!config.wechatProfitSharingEnabled)throw new DomainError('SHARING_TERMS_UNAVAILABLE','推广订单结算暂不可用',503);
    if(config.env==='test'&&!formalRecoveryProfile)return;
    const grant=dependencies.paymentProtocol?.authorizeCommerce;
    if(!grant)throw new DomainError('SHARING_TERMS_UNAVAILABLE','推广订单结算暂不可用',503);
    try{grant('profitsharing.query');grant('profitsharing.submit');}
    catch(error){
      if(error instanceof DomainError&&error.code==='FORMAL_COMMERCE_NOT_AUTHORIZED')
        throw new DomainError('SHARING_TERMS_UNAVAILABLE','推广订单结算暂不可用',503);
      throw error;
    }
  };
  const orders = new CommerceOrderService(pool, authority, deliveryAddresses, commercial, {
    catalogEnvironment:config.env,
    sharing:officers,
    requireSharingRoute:config.env==='production'||config.env==='staging',
    ...(config.wechatProfitSharing?{profitSharing:{
      ...config.wechatProfitSharing,agreementVersion:'V2.0.4',authorize:authorizeSharingPayment
    }}:{}),
    ...(config.wechat.appId?{identityAppId:config.wechat.appId}:{}),
    enabled: config.commerce.orderFlowEnabled,
    quoteTtlMinutes: config.commerce.quoteTtlMinutes,
    pendingOrderTtlMinutes: config.commerce.pendingOrderTtlMinutes,
    isolatedCreditCheckout:config.env==="test"&&!formalRecoveryProfile&&Boolean(paymentProfile),
    ...(config.commerce.simulatedPayment?{simulatedPayment:{appId:config.commerce.simulatedPayment.appId,
      merchantId:config.commerce.simulatedPayment.merchantId,
      ...(config.commerce.simulatedPayment.transferSceneId
        ?{transferSceneId:config.commerce.simulatedPayment.transferSceneId}:{})}}:{}),
    ...(formalTestProfile?{formalTestPayment:{appId:formalTestProfile.appId,
      merchantId:formalTestProfile.merchantId}}:{}),
    ...(formalRecoveryProfile?{formalPayment:{appId:formalRecoveryProfile.appId,merchantId:formalRecoveryProfile.merchantId,
      recoveryAvailable:()=>{try{for(const cap of ['payment.query','refund.query','bill.read'] as const){
        if(!dependencies.paymentProtocol?.authorizeRecovery)return false;
        dependencies.paymentProtocol.authorizeRecovery(cap);
      }return true;}catch{return false;}},
      authorize:()=>{
        if(!dependencies.paymentProtocol?.authorizeCommerce)throw new DomainError("FORMAL_COMMERCE_NOT_AUTHORIZED","正式交易尚未授权",503);
        // Purchase availability does not grant staff refund execution. Each refund
        // action retains its own capability check in refundRequired below.
        for(const capability of ['order.create','payment.prepare','payment.close','refund.request'] as const)
          dependencies.paymentProtocol.authorizeCommerce(capability);
      }}}:{})
  });
  const catalog = new CommerceCatalogService(pool, authority, config.env, config.commerce.orderFlowEnabled,
    formalRecoveryProfile?()=>orders.status().paymentAvailable:undefined,async()=>!(await tradeEvents.restriction(Boolean(formalRecoveryProfile))).restricted);
  if(paymentProfile&&!dependencies.paymentProtocol)
    throw new Error("FAIL_CLOSED:PAYMENT_PROTOCOL_REQUIRED");
  const payment= paymentProfile&&dependencies.paymentProtocol
    ? new PaymentAttemptService(pool,orders,dependencies.paymentProtocol.inbox,
      dependencies.paymentProtocol.channel,{appId:paymentProfile.appId,
        merchantId:paymentProfile.merchantId,notifyUrl:dependencies.paymentProtocol.paymentNotifyUrl,
        simulation:!formalRecoveryProfile,authorizeSharingPayment,
        guardSharingCutover:config.env==='production'||config.env==='staging'||Boolean(config.wechatProfitSharing)})
    : null;
  const refunds=paymentProfile&&dependencies.paymentProtocol
    ?new RefundCommandService(pool,authority,dependencies.paymentProtocol.channel,
      dependencies.paymentProtocol.refundInbox,{merchantId:paymentProfile.merchantId,
      notifyUrl:dependencies.paymentProtocol.refundNotifyUrl}):null;
  const fulfillment=new FulfillmentReleaseService(pool,authority,config.env);
  const localFulfillment=fulfillmentRuntime(config,pool,dependencies.shippingTestChannel,dependencies.logisticsQueryTestChannel,dependencies.logisticsMessageTestChannel);
  const shipmentRequired=()=>{
    if(!localFulfillment)throw new DomainError('FULFILLMENT_NOT_ENABLED','发货与物流功能尚未在当前环境开放',503);
    return localFulfillment.service;
  };
  const receiptRequired=()=>{
    if(!localFulfillment?.receipt)throw new DomainError('WECHAT_RECEIPT_NOT_AVAILABLE','微信收货状态暂无法核对，请稍后重试或联系客服',503);
    return localFulfillment.receipt;
  };
  if(config.commerce.simulatedPayment?.transferSceneId&&
    (!dependencies.paymentProtocol?.transferNotifyUrl||!dependencies.paymentProtocol.transferInbox))
    throw new Error("FAIL_CLOSED:ISOLATED_TRANSFER_PROTOCOL_REQUIRED");
  const settlement=config.commerce.simulatedPayment?.transferSceneId&&dependencies.paymentProtocol?.transferNotifyUrl
    ?new SettlementCommandService(pool,authority,dependencies.paymentProtocol.channel,config.env,
      {appId:config.commerce.simulatedPayment.appId,merchantId:config.commerce.simulatedPayment.merchantId,
        sceneId:config.commerce.simulatedPayment.transferSceneId,
        notifyUrl:dependencies.paymentProtocol.transferNotifyUrl,
        legacyDirectFixture:dependencies.legacyDirectSettlementFixture===true}):null;
  const settlementCycle=new SettlementCycleService(pool,authority,config.env);
  const shoppingCredit=new ShoppingCreditService(pool,config.env);
  const moneyOps=dependencies.paymentProtocol
    ?new MoneyOperationsService(pool,authority,dependencies.paymentProtocol.channel,
      dependencies.paymentProtocol.inbox,dependencies.paymentProtocol.refundInbox,settlement):null;
  const tradeBills=paymentProfile&&dependencies.paymentProtocol
    ?new TradeBillReconciliationService(pool,authority,dependencies.paymentProtocol.channel,
      paymentProfile.merchantId):null;
  const privacyRights = new PrivacyRights(pool,config.env,accountClosure,Boolean(config.privacy.formalExportKey));
  const privacyExecution = new SyntheticPrivacyExecution(pool,config.env,config.privacy.syntheticExportKey);
  const formalPrivacyExecution = new FormalPrivacyExecution(pool,config,storage);
  await app.register(cors, { origin: config.env === "production" ? false : true });
  await app.register(multipart, { limits: { files: 1, fileSize: 10 * 1024 * 1024, fields: 8 } });
  registerCloudHttpTransport(app);
  await app.register(rateLimit, { global: false, cache: config.api.rateLimit.cacheSize });
  const rateChecks = createRateLimitChecks(app, config.api.rateLimit);

  installHttpMetrics(app);
  app.addHook("onRequest", async (request, reply) => { await rateChecks.onRequest(request, reply); });

  app.setErrorHandler((error, request, reply) => {
    const pgCode = (error as { code?: string }).code;
    const message = (error as Error).message;
    const databaseDomain = pgCode === "23505" ? new DomainError("DUPLICATE_BUSINESS_FACT", "The same link, hash or business fact already exists", 409)
      : pgCode === "40001" || pgCode === "40P01" ? new DomainError("CONCURRENT_OPERATION_RETRY", "Concurrent operation could not be completed; retry safely", 409)
      : pgCode === "55P03" ? new DomainError("DATABASE_RESOURCE_BUSY", "Database resource is busy; retry this operation safely", 409)
      : pgCode === "57014" ? new DomainError("DATABASE_DEADLINE_EXCEEDED", "Database deadline exceeded", 504)
      : pgCode === "53300" || message === "timeout exceeded when trying to connect" ? new DomainError("DATABASE_SATURATED", "Database capacity is temporarily saturated", 503)
      : null;
    const domain = error instanceof DomainError ? error : pgCode === "FST_ERR_HANDLER_TIMEOUT"
      ? new DomainError("HANDLER_DEADLINE_EXCEEDED", "处理超时；写入结果待查询确认，请保留原幂等键", 503) : databaseDomain;
    const status = domain?.status ?? ((error as { statusCode?: number }).statusCode ?? 500);
    const retryAfter = Number(reply.getHeader("Retry-After"));
    if (status >= 500) request.log.error({ event: "http_failure", request_id: request.id,
      method: request.method, route: request.routeOptions.url, status_code: status,
      ...safeFailureFields(error) });
    void reply.status(status).type("application/problem+json").send({
      type: `https://cisme.example/problems/${domain?.code ?? "INTERNAL_ERROR"}`,
      title: domain?.message ?? "Internal server error",
      status,
      code: domain?.code ?? "INTERNAL_ERROR",
      ...(status === 429 && Number.isInteger(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      ...(config.env === "test" && !domain ? { detail: (error as Error).message } : {}),
      trace_id: request.id
    });
  });

  app.addHook("preHandler", async (request, reply) => {
    if (migrationReadOnly() && !["GET", "HEAD", "OPTIONS"].includes(request.method)) throw new DomainError("SERVICE_MIGRATING", "会员服务正在迁移，请稍后重试；已保存的数据不受影响", 503);
    const path = request.url.split("?")[0] ?? request.url;
    const publicCommunityRead = request.method === "GET" && (/^\/v1\/community\/[^/]+$/.test(path) ||
      /^\/v1\/community\/authors\/[0-9a-f-]{36}$/i.test(path)) && !request.headers.authorization;
    const publicShareRead = request.method === "GET" && /^\/v1\/shares\/[0-9a-f]{32}$/.test(path);
    const publicShareVisit = request.method === "POST" && /^\/v1\/shares\/[0-9a-f]{32}\/visits$/.test(path);
    const publicRewardInvitation = request.method === "GET" && /^\/v1\/rewards\/invitations\/[0-9a-f]{64}$/.test(path);
    const publicFeedRead = request.method === "GET" && (path === "/v1/feed" || path.startsWith("/v1/feed/"));
    const publicUgcRead = request.method === "GET" && !request.headers.authorization &&
      (path === "/v1/ugc/status" || path === "/v1/ugc/posts" || /^\/v1\/ugc\/posts\/[0-9a-f-]+$/i.test(path) ||
        /^\/v1\/ugc\/authors\/[0-9a-f-]+$/i.test(path) ||
        /^\/v1\/ugc\/media\/[0-9a-f-]+$/i.test(path) || /^\/v1\/ugc\/review-preview\/[0-9a-f-]+$/i.test(path) ||
        /^\/v1\/ugc\/scan-source\/[0-9a-f-]+$/i.test(path) ||
        /^\/v1\/ugc\/own-preview\/[0-9a-f-]+\/[0-9a-f-]+$/i.test(path));
    const publicEditorialRead = request.method === "GET" && !request.headers.authorization &&
      (path === "/v1/community/featured" || path === "/v1/editorial/articles" || /^\/v1\/editorial\/(articles|authors)\/[^/]+$/.test(path) ||
        /^\/v1\/editorial\/media\/[0-9a-f-]{36}\/[0-9a-f]{64}$/i.test(path));
    const publicProductReviews = request.method === "GET" && !request.headers.authorization && /^\/v1\/catalog\/[a-z0-9][a-z0-9-]{2,63}\/reviews$/.test(path);
    const publicCatalogRead = request.method === "GET" && (path === "/v1/catalog" || /^\/v1\/catalog\/public-images\/[a-z0-9-]+\.jpg$/.test(path) || path === "/v1/commerce/orders/status" || /^\/v1\/catalog\/[a-z0-9][a-z0-9-]{2,63}$/.test(path));
    if (!path.startsWith("/v1/") || path.startsWith("/v1/identity/") || path === "/v1/capabilities" || request.method==="GET"&&path==="/v1/points/guide" || path === "/v1/legal" || path === "/v1/ugc/safety-callback" || path === "/v1/payments/wechat/callback" || path === "/v1/payments/wechat/refund-callback" || path === "/v1/payments/wechat/transfer-callback" || path.startsWith("/v1/uploads/") || publicFeedRead || publicUgcRead || publicEditorialRead || publicCatalogRead || publicProductReviews || publicShareRead || publicShareVisit || publicRewardInvitation || (request.method==="POST"&&/^\/v1\/officer-shares\/[0-9a-f]{32}\/visits$/.test(path)) || publicCommunityRead) return;
    const token = bearer(request.headers.authorization);
    const principal = verifySessionToken(token, config.sessionSecret, { wechatAppId: config.wechat.appId, allowDevAdapters: config.allowDevAdapters });
    if(principal.scope==="privacy_rights"){
      const rightsRoute=path==='/v1/me/privacy-requests'&&['GET','POST'].includes(request.method) ||
        request.method==='POST'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/reply$/i.test(path) ||
        request.method==='GET'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export$/i.test(path) ||
        request.method==='GET'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export\/parts\/[1-9][0-9]*$/i.test(path) ||
        request.method==='GET'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export\/manifest-pages\/[1-9][0-9]*$/i.test(path) ||
        request.method==='GET'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/media\/[0-9a-f-]{36}$/i.test(path) ||
        request.method==='POST'&&/^\/v1\/me\/privacy-requests\/[0-9a-f-]{36}\/export-(revoke|retry)$/i.test(path);
      const historicalCommerceRoute=request.method==='GET'&&(
        path==='/v1/me/orders'||path==='/v1/me/orders/resolve'||/^\/v1\/me\/orders\/[0-9a-f-]{36}$/i.test(path)||
        /^\/v1\/me\/orders\/[0-9a-f-]{36}\/aftersales\/availability$/i.test(path)||
        /^\/v1\/me\/orders\/[0-9a-f-]{36}\/shipment(?:\/tracking)?$/i.test(path)||
        path==='/v1/me/aftersales'||/^\/v1\/me\/aftersales\/[0-9a-f-]{36}$/i.test(path)||
        path==='/v1/me/refund-requests'||path==='/v1/me/commercial-membership'||path==='/v1/me/commission/settlement-requests'||
        path==='/v1/me/commission/credit-conversions'||path==='/v1/me/support/messages'||
        /^\/v1\/me\/support\/media\/[0-9a-f-]{36}$/i.test(path)) ||
        request.method==='POST'&&(
          /^\/v1\/me\/orders\/[0-9a-f-]{36}\/aftersales$/i.test(path)||
          /^\/v1\/me\/aftersales\/[0-9a-f-]{36}\/actions$/i.test(path)||
          path==='/v1/me/support/messages');
      if(!rightsRoute&&!historicalCommerceRoute)throw new DomainError('AUTH_SCOPE_FORBIDDEN','此身份核验仅用于历史事项和隐私请求',403);
      const identity=(await pool.query(`SELECT 1 FROM wechat_identity w JOIN member m ON m.id=w.member_id
        WHERE w.member_id=$1 AND w.provider='wechat_miniprogram' AND w.app_id=$2
          AND ('wechat_miniprogram:'||w.id::text)=$3 AND m.status='deleted'`,
        [principal.memberId,config.wechat.appId,principal.id])).rowCount;
      if(!identity)throw new DomainError('AUTH_REVOKED','身份状态已变化，请重新核验',401);
    }else if (principal.memberId) {
      if(await accountClosure.hasMember(principal.memberId)){
        await accountClosure.replayMember(pool,principal.memberId);
        throw new DomainError('AUTH_REVOKED','账号已注销，请重新核验身份',401);
      }
      await service.assertActiveMember(principal.memberId, pendingRegistrationRoute(request.method,path));
    }
    if (principal.memberId) request.memberId = principal.memberId;
    request.principalId = principal.id;
    request.authScope = principal.scope;
    await rateChecks.afterAuth(request, reply);
  });

  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async () => {
    await pool.query("SELECT 1");
    await accountClosure.assertReady();
    return { status: "ready" };
  });

  app.get("/v1/capabilities", async () => {
    const clubPolicy=await memberPointsClub.publicPolicy();
    return { version: 1, communityPreviewEnabled: community.enabled(), socialPreviewEnabled: community.enabled(), transactionProfile: config.selectedTransactionProfile,
    pointsRedemptionEnabled: Boolean(clubPolicy), ugcGoLiveGate: config.ugcGoLiveGate, pointsRulesEnabled: Boolean(clubPolicy)||service.pointsPolicyEnabled(), directMediaUploadEnabled: config.media.directUploadEnabled };
  });

  app.get("/v1/ugc/status", async () => ({ publicEnabled: await formalUgc.publicEnabled(), draftsEnabled: true }));
  app.get<{Params:{id:string};Querystring:{limit?:string;cursor?:string}}>("/v1/community/authors/:id",
    request=>communityProfile.page(request.memberId,request.params.id,request.query));
  app.get<{Querystring:{limit?:string;cursor?:string;includeHidden?:string}}>("/v1/me/community-profile",
    request=>communityProfile.page(request.memberId,request.memberId,request.query,request.query.includeHidden==="1"));
  app.put("/v1/me/community-profile",request=>communityProfile.updateBio(request.memberId,request.principalId,(request.body??{}) as never));
  app.put("/v1/management/community/official-profile",request=>communityProfile.updateOfficialBio(request.memberId,request.principalId,(request.body??{}) as never));
  app.post("/v1/me/legal-acceptances",request=>editorial.acceptCurrentLegal(request.memberId,request.principalId,(request.body??{}) as {consents?:unknown}));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/editorial/articles",request=>editorial.list(request.query));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/community/featured",request=>editorial.communityFeatured(request.memberId,request.query));
  app.get<{Params:{id:string}}>("/v1/editorial/articles/:id",request=>editorial.detail(request.memberId,request.params.id));
  app.get<{Params:{id:string};Querystring:{limit?:string;cursor?:string}}>("/v1/editorial/authors/:id",request=>editorial.author(request.memberId,request.params.id,request.query));
  app.get<{Params:{id:string;sha:string};Querystring:{format?:string;shape?:string}}>("/v1/editorial/media/:id/:sha",async(request,reply)=>{
    const shareImage=request.query.format==="jpeg";
    const object=await editorial.media(request.params.id,request.params.sha,request.headers.range,shareImage);
    reply.header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').code(object.statusCode);
    if(shareImage)return reply.type('image/jpeg').send(await encodeCommunityShareImage(object.bytes,request.query.shape==="square"));
    if(object.acceptRanges)reply.header('Accept-Ranges','bytes');
    if(object.contentRange)reply.header('Content-Range',object.contentRange);
    return reply.type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.put<{Params:{id:string}}>("/v1/editorial/articles/:id/reaction",request=>editorial.react(request.memberId,request.principalId,request.params.id,(request.body??{}) as never));
  app.put<{Params:{id:string}}>("/v1/editorial/articles/:id/follow",request=>editorial.follow(request.memberId,request.principalId,request.params.id,(request.body as {active?:unknown})?.active));
  app.get<{Params:{id:string};Querystring:{limit?:string;cursor?:string}}>("/v1/editorial/articles/:id/comments",request=>editorialComments.read(request.memberId,request.principalId,request.params.id,request.query));
  app.post<{Params:{id:string}}>("/v1/editorial/articles/:id/comments",request=>editorialComments.create(request.memberId,request.principalId,request.params.id,idempotencyKey(request),(request.body??{}) as never));
  app.delete<{Params:{id:string;commentId:string}}>("/v1/editorial/articles/:id/comments/:commentId",request=>editorialComments.remove(request.memberId,request.principalId,request.params.id,request.params.commentId));
  app.put<{Params:{id:string;commentId:string}}>("/v1/editorial/articles/:id/comments/:commentId/like",request=>editorialComments.like(request.memberId,request.principalId,request.params.id,request.params.commentId,(request.body as {active?:unknown})?.active));
  app.post<{Params:{id:string;commentId:string}}>("/v1/editorial/articles/:id/comments/:commentId/report",request=>editorialComments.report(request.memberId,request.principalId,request.params.id,request.params.commentId,(request.body??{}) as never));
  app.put<{Params:{memberId:string}}>("/v1/editorial/blocks/:memberId",request=>editorialComments.block(request.memberId,request.principalId,request.params.memberId,(request.body as {active?:unknown})?.active));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/editorial/blocks",request=>editorialComments.blocks(request.memberId,request.principalId,request.query));
  app.get<{Params:{section:string};Querystring:{limit?:string;cursor?:string}}>("/v1/me/editorial/activity/:section",
    request=>editorialActivity.read(request.memberId,request.principalId,request.params.section,request.query));
  app.delete<{Params:{articleId:string}}>("/v1/me/editorial/saves/:articleId",
    request=>editorialActivity.removeSave(request.memberId,request.principalId,request.params.articleId));
  app.get<{Querystring:{limit?:string;cursor?:string;state?:string;articleId?:string}}>("/v1/management/editorial/comments",request=>editorialComments.queue(request.memberId,request.principalId,request.query));
  app.post<{Params:{commentId:string}}>("/v1/management/editorial/comments/:commentId/review",request=>editorialComments.review(request.memberId,request.principalId,request.params.commentId,(request.body??{}) as never));
  app.put<{Params:{id:string}}>("/v1/management/editorial/articles/:id/comments-policy",request=>editorialComments.setPolicy(request.memberId,request.principalId,request.params.id,(request.body??{}) as never));

  app.get<{Querystring:{q?:string;authorId?:string;limit?:string;cursor?:string;following?:string;channel?:string}}>("/v1/ugc/posts", async request => formalUgc.feed(request.memberId,request.query));
  app.get<{Params:{authorId:string}}>("/v1/ugc/authors/:authorId", async request => formalUgc.publicAuthor(request.memberId,request.params.authorId));
  app.get<{Params:{postId:string}}>("/v1/ugc/posts/:postId", async request => formalUgc.publicPost(request.memberId,request.params.postId));
  app.get<{Params:{postId:string};Querystring:{limit?:string;cursor?:string;reader?:string}}>("/v1/ugc/posts/:postId/comments",
    async request => formalUgc.publicComments(request.memberId,request.params.postId,request.query));
  app.get<{Params:{mediaId:string};Querystring:{variant?:string;format?:string;shape?:string}}>("/v1/ugc/media/:mediaId", async (request,reply) => {
    const shareImage=request.query.format==="jpeg";
    const object=await formalUgc.publicMedia(request.params.mediaId,shareImage||request.query.variant==="thumbnail"?"thumbnail":"detail");
    reply.header("Cache-Control","no-store");
    if(shareImage)return reply.header("X-Content-Type-Options","nosniff").type("image/jpeg").send(await encodeCommunityShareImage(object.bytes,request.query.shape==="square"));
    return reply.type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.get<{Params:{mediaId:string};Querystring:{token?:string}}>("/v1/ugc/review-preview/:mediaId", async (request,reply) => {
    const object=await formalUgc.reviewMediaPreview(request.params.mediaId,request.query.token);
    return reply.header("Cache-Control","no-store").type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.get<{Params:{ownerId:string;mediaId:string};Querystring:{token?:string}}>("/v1/ugc/own-preview/:ownerId/:mediaId", async (request,reply) => {
    const object=await formalUgc.ownMediaPreview(request.params.ownerId,request.params.mediaId,request.query.token);
    return reply.header("Cache-Control","private, no-store").type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.get<{Params:{mediaId:string};Querystring:{token?:string}}>("/v1/ugc/scan-source/:mediaId", async (request,reply) => {
    const object=await ugcSafety.scanSource(request.params.mediaId,request.query.token);
    return reply.header("Cache-Control","no-store").type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.get<{Querystring:{signature?:string;msg_signature?:string;timestamp?:string;nonce?:string;echostr?:string}}>("/v1/ugc/safety-callback", async (request,reply) =>
    reply.header("Cache-Control","no-store").type("text/plain").send(ugcSafety.verifyChallenge(request.query)));
  app.post<{Querystring:{signature?:string;msg_signature?:string;timestamp?:string;nonce?:string}}>("/v1/ugc/safety-callback", async (request,reply) =>
    reply.type("text/plain").send(await ugcSafety.receiveCallback(request.query,(request.body??{}) as never)));
  app.get<{Querystring:{limit?:string;cursor?:string;state?:string}}>("/v1/me/ugc/posts", async request => formalUgc.myPosts(request.memberId,request.query));
  app.get<{Params:{section:string};Querystring:{limit?:string;cursor?:string;postId?:string}}>("/v1/me/ugc/activity/:section",
    async request => formalUgc.myActivity(request.memberId,request.params.section,request.query));
  app.post("/v1/me/ugc/posts", async request => formalUgc.createDraft(request.memberId,idempotencyKey(request)));
  app.get<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId", async request => formalUgc.readOwn(request.memberId,request.params.postId));
  app.post<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId/appeals",async request=>
    formalUgc.submitAppeal(request.memberId,request.params.postId,(request.body??{}) as never));
  app.put<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId/draft", async request => formalUgc.saveDraft(request.memberId,request.params.postId,(request.body??{}) as never));
  app.post<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId/submit", async request => {
    const input=(request.body??{}) as {expectedVersion?:unknown};
    const scanBase=config.media.ugcScanBaseUrl;
    if(!scanBase)throw new DomainError("UGC_SCAN_UNAVAILABLE","内容安全服务暂不可用，草稿仍保留，请稍后发布。",503);
    await formalUgc.submit(request.memberId,request.params.postId,input.expectedVersion);
    await ugcSafety.scanPost(request.memberId,request.params.postId,scanBase);
    return formalUgc.readOwn(request.memberId,request.params.postId);
  });
  app.post<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId/scan", async request => {
    const scanBase=config.media.ugcScanBaseUrl;
    if(!scanBase)throw new DomainError("UGC_SCAN_UNAVAILABLE","内容安全服务暂不可用，请稍后重试",503);
    return ugcSafety.scanPost(request.memberId,request.params.postId,scanBase);
  });
  app.delete<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId", async request => formalUgc.deleteOwn(request.memberId,request.params.postId,(request.body as {expectedVersion?:unknown})?.expectedVersion));
  app.post<{Params:{postId:string}}>("/v1/me/ugc/posts/:postId/media/authorize", async request => {
    const input=(request.body??{}) as {mimeType?:unknown;maxBytes?:unknown};
    const protocol=request.headers["x-forwarded-proto"]??"http",host=request.headers.host??`127.0.0.1:${config.port}`;
    return formalUgc.authorizeMedia(request.memberId,request.params.postId,{...input,baseUrl:`${protocol}://${host}`});
  });
  app.post<{Params:{postId:string;mediaId:string}}>("/v1/me/ugc/posts/:postId/media/:mediaId/complete", async request => formalUgc.completeMedia(request.memberId,request.params.postId,request.params.mediaId));
  app.get<{Params:{mediaId:string}}>("/v1/me/ugc/media/:mediaId", async (request,reply) => {
    const object=await formalUgc.ownMedia(request.memberId,request.params.mediaId);
    return reply.header("Cache-Control","private, no-store").type(object.mimeType).send(Buffer.from(object.bytes));
  });
  app.get<{Params:{mediaId:string}}>("/v1/me/ugc/media/:mediaId/preview-url", async request => {
    const protocol=request.headers["x-forwarded-proto"]??"http",host=request.headers.host??`127.0.0.1:${config.port}`;
    return formalUgc.ownMediaPreviewUrl(request.memberId,request.params.mediaId,`${protocol}://${host}`);
  });
  app.get<{Params:{postId:string;mediaId:string}}>("/v1/me/ugc/posts/:postId/media/:mediaId/preview-url",async request=>{
    const protocol=request.headers["x-forwarded-proto"]??"http",host=request.headers.host??`127.0.0.1:${config.port}`;
    return formalUgc.ownPostMediaPreviewUrl(request.memberId,request.params.postId,request.params.mediaId,`${protocol}://${host}`);
  });
  app.delete<{Params:{mediaId:string}}>("/v1/me/ugc/media/:mediaId", async request => formalUgc.deleteOwnMedia(request.memberId,request.params.mediaId));
  app.put<{Params:{postId:string}}>("/v1/ugc/posts/:postId/reaction", async request => formalUgc.react(request.memberId,request.params.postId,(request.body??{}) as never));
  app.put<{Params:{memberId:string}}>("/v1/me/ugc/follows/:memberId", async request => formalUgc.follow(request.memberId,request.params.memberId,(request.body as {active?:unknown})?.active));
  app.post<{Params:{postId:string}}>("/v1/ugc/posts/:postId/comments", async request =>
    formalUgc.comment(request.memberId,request.params.postId,idempotencyKey(request),(request.body??{}) as never,ugcSafety));
  app.delete<{Params:{postId:string;commentId:string}}>("/v1/ugc/posts/:postId/comments/:commentId", async request => formalUgc.deleteComment(request.memberId,request.params.postId,request.params.commentId));
  app.put<{Params:{postId:string;commentId:string}}>("/v1/ugc/posts/:postId/comments/:commentId/like",async request=>formalUgc.likeComment(request.memberId,request.params.postId,request.params.commentId,(request.body as {active?:unknown})?.active));
  app.post<{Params:{targetType:string;targetId:string}}>("/v1/ugc/reports/:targetType/:targetId", async request => formalUgc.report(request.memberId,request.params.targetType,request.params.targetId,(request.body??{}) as never));
  app.put<{Params:{memberId:string}}>("/v1/me/ugc/blocks/:memberId", async request => formalUgc.block(request.memberId,request.params.memberId,(request.body as {active?:unknown})?.active));
  app.get("/v1/management/ugc/review-queue", async request => formalUgc.reviewQueue(request.memberId));
  app.get<{Querystring:{state?:string;q?:string;limit?:string;cursor?:string}}>("/v1/management/ugc/posts",request=>formalUgc.managementPosts(request.memberId,request.query));
  app.put<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId/placement",request=>formalUgc.managePlacement(request.memberId,request.params.postId,(request.body??{}) as never));
  app.delete<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId",request=>formalUgc.deleteManagedPost(request.memberId,request.params.postId,(request.body as {expectedVersion?:unknown})?.expectedVersion));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/ugc/reports",async request=>
    formalUgc.reportQueue(request.memberId,request.query));
  app.post<{Params:{reportId:string}}>("/v1/management/ugc/reports/:reportId/decision",async request=>
    formalUgc.decideReport(request.memberId,request.params.reportId,(request.body??{}) as never));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/ugc/appeals",async request=>
    formalUgc.appealQueue(request.memberId,request.query));
  app.post<{Params:{appealId:string}}>("/v1/management/ugc/appeals/:appealId/decision",async request=>
    formalUgc.decideAppeal(request.memberId,request.params.appealId,(request.body??{}) as never));
  app.post<{Params:{mediaId:string}}>("/v1/management/ugc/media/:mediaId/review", async request => formalUgc.reviewMedia(request.memberId,request.params.mediaId,(request.body??{}) as never));
  app.get<{Params:{mediaId:string}}>("/v1/management/ugc/media/:mediaId/preview-url", async request => {
    const protocol=request.headers["x-forwarded-proto"]??"http",host=request.headers.host??`127.0.0.1:${config.port}`;
    return formalUgc.reviewPreviewUrl(request.memberId,request.params.mediaId,`${protocol}://${host}`);
  });
  app.get<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId", async request => formalUgc.reviewCandidate(request.memberId,request.params.postId));
  app.post<{Params:{commentId:string}}>("/v1/management/ugc/comments/:commentId/review", async request => formalUgc.reviewComment(request.memberId,request.params.commentId,(request.body??{}) as never));
  app.post<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId/review", async request => formalUgc.reviewPost(request.memberId,request.params.postId,(request.body??{}) as never));
  app.post<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId/publish", async request => formalUgc.publish(request.memberId,request.params.postId,(request.body as {expectedVersion?:unknown})?.expectedVersion));
  app.post<{Params:{postId:string}}>("/v1/management/ugc/posts/:postId/hide", async request => formalUgc.hidePost(request.memberId,request.params.postId,(request.body??{}) as never));

  app.post("/v1/identity/dev", async (request) => {
    if (!config.allowDevAdapters) throw new DomainError("DEV_ADAPTER_FORBIDDEN", "Development identity adapter is disabled", 503);
    const body = request.body as { externalUserId: string; displayName: string; consents: Array<{ documentType: string; version: string }>; shareVisits?:unknown };
    const now = service.now(devClock(request));
    const result = await service.identity({ provider: "dev_test", appId: "dev", openid: `dev:${body.externalUserId}`, displayName: body.displayName, adapter: "dev", consents: body.consents }, now,
      body.shareVisits ? (c,owner)=>recoverShareVisits(c,officers,owner,body.shareVisits,now) : undefined);
    return { ...result, sessionToken: issueSessionToken({ principalId: result.principalId, memberId: result.memberId, adapter: "dev", provider: "dev_test", appId: "dev" }, config.sessionSecret) };
  });

  app.get("/v1/identity/capabilities", async () => ({ phoneBindingEnabled: phone.enabled(), avatarSelection: "chooseAvatar" }));

  app.post("/v1/identity/wechat", async (request) => {
    if (!config.wechat.appId || !config.wechat.appSecret) throw new DomainError("WECHAT_NOT_CONFIGURED", "WeChat credentials are not configured", 503);
    const body = (request.body ?? {}) as { code: unknown; displayName: string; consents: Array<{ documentType: string; version: string }>; shareVisits?:unknown };
    const session = await exchangeWechatIdentity(config.wechat.appId,config.wechat.appSecret,body.code,
      config.env==='test'?dependencies.wechatIdentityFetcher:undefined);
    const now = service.now();
    const result = await service.identity({
      provider: "wechat_miniprogram",
      appId: config.wechat.appId,
      openid: session.openid,
      ...(session.unionid ? { unionid: session.unionid } : {}),
      displayName: body.displayName,
      adapter: "wechat",
      consents: body.consents
    }, now, body.shareVisits ? (c,owner)=>recoverShareVisits(c,officers,owner,body.shareVisits,now) : undefined);
    return { ...result, phoneBindingEnabled: phone.enabled(), sessionToken: issueSessionToken({ principalId: result.principalId, memberId: result.memberId, adapter: "wechat", provider: "wechat_miniprogram", appId: config.wechat.appId }, config.sessionSecret) };
  });

  // A fresh WeChat code can re-identify a closed member without reactivating
  // the account. The short token only reaches the existing rights records.
  app.post('/v1/identity/wechat/privacy-rights',async request=>{
    if(!config.wechat.appId||!config.wechat.appSecret)throw new DomainError('WECHAT_NOT_CONFIGURED','微信身份核验暂不可用',503);
    const body=(request.body??{}) as {code?:unknown};
    const session=await exchangeWechatIdentity(config.wechat.appId,config.wechat.appSecret,body.code,
      config.env==='test'?dependencies.wechatIdentityFetcher:undefined);
    const row=(await pool.query<{identity_id:string;member_id:string}>(`SELECT w.id AS identity_id,w.member_id
      FROM wechat_identity w JOIN member m ON m.id=w.member_id
      WHERE w.provider='wechat_miniprogram' AND w.app_id=$1 AND w.openid=$2 AND m.status='deleted'`,
      [config.wechat.appId,session.openid])).rows[0];
    if(!row)throw new DomainError('PRIVACY_IDENTITY_NOT_FOUND','未找到可继续核验的历史账号',404);
    return {scope:'privacy_rights',sessionToken:issueSessionToken({principalId:`wechat_miniprogram:${row.identity_id}`,
      memberId:row.member_id,adapter:'wechat',provider:'wechat_miniprogram',appId:config.wechat.appId,
      scope:'privacy_rights'},config.sessionSecret)};
  });

  app.post("/v1/qualifications/dev", async (request) => {
    if (!config.allowDevAdapters) throw new DomainError("DEV_ADAPTER_FORBIDDEN", "Development qualification adapter is disabled", 503);
    const body = request.body as { externalRef: string; occurredAt: string; payload?: Record<string, unknown> };
    return service.recordQualification(request.memberId, { source: "dev_purchase_fixture", ...body }, service.now(devClock(request)));
  });

  app.post("/v1/care-cycles", async (request) => service.planCycle(request.memberId, request.body as { qualificationFactId: string; timezone: string; protocolVersion: string }, service.now(devClock(request))));
  app.get<{ Querystring: { limit?: string; cursor?: string } }>("/v1/me/care", async (request) => service.getCare(request.memberId, service.now(devClock(request)), { ...(request.query.limit ? { limit: Number(request.query.limit) } : {}), ...(request.query.cursor ? { cursor: request.query.cursor } : {}) }));
  app.get<{ Querystring: { limit?: string; cursor?: string } }>("/v1/me/daily-care-records", request => dailyCare.list(request.memberId, request.query,service.now()));
  app.get('/v1/me/care-profile',request=>careOnboarding.get(request.memberId));
  app.put('/v1/me/care-profile',request=>careOnboarding.save(request.memberId,idempotencyKey(request),request.body,false));
  app.post('/v1/me/care-profile/complete',request=>careOnboarding.save(request.memberId,idempotencyKey(request),request.body,true));
  app.post("/v1/me/daily-care-records", request => dailyCare.create(request.memberId, idempotencyKey(request), request.body, service.now()));
  app.put<{Params:{id:string}}>("/v1/me/daily-care-records/:id",request=>dailyCare.update(request.memberId,request.params.id,idempotencyKey(request),request.body,service.now()));
  app.delete<{Params:{id:string}}>("/v1/me/daily-care-records/:id",request=>dailyCare.visibility(request.memberId,request.params.id,idempotencyKey(request),request.body,'delete',service.now()));
  app.post<{Params:{id:string}}>("/v1/me/daily-care-records/:id/restore",request=>dailyCare.visibility(request.memberId,request.params.id,idempotencyKey(request),request.body,'restore',service.now()));
  for (const scope of ["home", "profile", "settings"] as const) app.get(`/v1/bootstrap/${scope}`, async (request) => service.bootstrap(request.memberId, scope, service.now(devClock(request))));
  app.get("/v1/legal", async () => {
    const documents = await pool.query("SELECT document_type,version,title,body,operator_name,contact,published_at FROM legal_document WHERE active=true ORDER BY document_type");
    return { ready: ["terms", "privacy"].every(type => documents.rows.some(doc => doc.document_type === type)), documents: documents.rows };
  });
  app.get('/v1/management/attention', async request => managementAttention.summary(request.memberId,request.principalId));
  app.get<{Querystring:{page?:string;cursor?:string}}>("/v1/me/privacy-requests", async request =>
    privacyRights.list(request.memberId,privacyPageQuery(request.query),request.authScope==='privacy_rights'));
  app.post("/v1/me/privacy-requests", async request => privacyRights.submit(request.memberId, request.body as {kind?:unknown;message?:unknown;scopeCode?:unknown;consentGrantId?:unknown},request.authScope==='privacy_rights'));
  app.post<{Params:{requestId:string}}>("/v1/me/privacy-requests/:requestId/reply", async request =>
    privacyRights.memberReply(request.memberId,request.params.requestId,idempotencyKey(request),
      (request.body??{}) as {message?:unknown;expectedVersion?:unknown},request.authScope==='privacy_rights'));
  // Native management uses the verified member's current capability. Legacy
  // operator roles cannot substitute for a revoked native capability here.
  app.get<{Querystring:{page?:string;cursor?:string;memberId?:string;requestId?:string}}>("/v1/management/privacy-requests", async request =>
    privacyRights.queue(adminPrincipal(request,config),privacyActor(request),'capability',privacyPageQuery(request.query),{...(request.query.memberId?{memberId:request.query.memberId}:{}),...(request.query.requestId?{requestId:request.query.requestId}:{})}));
  app.post<{Params:{requestId:string}}>("/v1/management/privacy-requests/:requestId/response", async request =>
    privacyRights.respond(adminPrincipal(request,config),request.params.requestId,
      request.body as {status?:unknown;response?:unknown;expectedVersion?:unknown;waitingOn?:unknown},privacyActor(request),'capability'));
  app.post<{Params:{requestId:string}}>("/v1/management/privacy-requests/:requestId/profile-correction", async request =>
    privacyRights.executeProfileCorrection(adminPrincipal(request,config),request.params.requestId,
      (request.body??{}) as {expectedVersion?:unknown;expectedProfileVersion?:unknown},privacyActor(request),'capability'));
  app.get<{Querystring:{page?:string;cursor?:string}}>("/v1/admin/privacy-requests", async request => {
    return privacyRights.queue(adminPrincipal(request, config),privacyActor(request),'role',privacyPageQuery(request.query));
  });
  app.post<{Params:{requestId:string}}>("/v1/admin/privacy-requests/:requestId/response", async request => {
    const principal = adminPrincipal(request, config);
    await privacyRights.requireOperator(principal);
    return privacyRights.respond(principal, request.params.requestId, request.body as {status?:unknown;response?:unknown;expectedVersion?:unknown;waitingOn?:unknown},privacyActor(request));
  });
  app.post<{Params:{requestId:string}}>("/v1/admin/privacy-requests/:requestId/execution-plan", async request => {
    const principal = adminPrincipal(request, config);
    return privacyRights.planExecution(principal, request.params.requestId, idempotencyKey(request), request.body as {expectedVersion?:unknown;reasonCode?:unknown},privacyActor(request));
  });
  app.post<{Params:{requestId:string}}>("/v1/admin/privacy-requests/:requestId/export-approval", async request =>
    privacyExecution.approveExport(adminPrincipal(request,config),request.params.requestId,
      request.body as {reasonCode?:unknown;expectedVersion?:unknown}|undefined,privacyActor(request)));
  app.post<{Params:{requestId:string}}>("/v1/admin/privacy-requests/:requestId/erasure-approval", async request =>
    privacyExecution.approveProfileErasure(adminPrincipal(request,config),request.params.requestId,
      request.body as {reasonCode?:unknown;expectedVersion?:unknown}|undefined,privacyActor(request)));
  app.post<{Params:{requestId:string}}>("/v1/admin/privacy-requests/:requestId/execution-redrive", async request =>
    privacyExecution.redrive(adminPrincipal(request,config),request.params.requestId,
      request.body as {reasonCode?:unknown;expectedVersion?:unknown}|undefined,privacyActor(request)));
  const formalExportFor=async(memberId:string|undefined,requestId:string)=>{
    if(!memberId)return Boolean(config.privacy.formalExportKey);
    const result=await pool.query<{formal:boolean}>(`SELECT scope->>'formalSelfService'='true' AS formal
      FROM data_export_job WHERE privacy_request_id=$1 AND member_id=$2`,[requestId,memberId]);
    return result.rows[0]?.formal??Boolean(config.privacy.formalExportKey);
  };
  app.get<{Params:{requestId:string}}>("/v1/me/privacy-requests/:requestId/export", async (request,reply) => {
    const bytes=await formalExportFor(request.memberId,request.params.requestId)
      ?await formalPrivacyExecution.download(request.memberId,request.params.requestId,request.authScope==='privacy_rights')
      :await privacyExecution.download(request.memberId,request.params.requestId);
    return reply.header('Cache-Control','private, no-store').header('Content-Disposition','attachment; filename="cisme-data.json"')
      .type('application/json').send(bytes);
  });
  app.get<{Params:{requestId:string;partNumber:string}}>("/v1/me/privacy-requests/:requestId/export/parts/:partNumber",async(request,reply)=>{
    const bytes=await formalPrivacyExecution.downloadPart(request.memberId,request.params.requestId,
      Number(request.params.partNumber),request.authScope==='privacy_rights');
    return reply.header('Cache-Control','private, no-store')
      .header('Content-Disposition',`attachment; filename="cisme-data-part-${request.params.partNumber}.ndjson"`)
      .type('application/x-ndjson').send(bytes);
  });
  app.get<{Params:{requestId:string;pageNumber:string}}>("/v1/me/privacy-requests/:requestId/export/manifest-pages/:pageNumber",async(request,reply)=>{
    const page=await formalPrivacyExecution.downloadPartManifestPage(request.memberId,request.params.requestId,
      Number(request.params.pageNumber),request.authScope==='privacy_rights');
    return reply.header('Cache-Control','private, no-store').type('application/json').send(page);
  });
  app.get<{Params:{requestId:string;mediaId:string}}>("/v1/me/privacy-requests/:requestId/media/:mediaId",async(request,reply)=>{
    const media=await formalPrivacyExecution.downloadSupplementaryMedia(request.memberId,request.params.requestId,
      request.params.mediaId,request.authScope==='privacy_rights');
    return reply.header('Cache-Control','private, no-store').header('Content-Disposition','attachment')
      .type(media.mimeType).send(Buffer.from(media.bytes));
  });
  app.post<{Params:{requestId:string}}>("/v1/me/privacy-requests/:requestId/export-revoke", async request =>
    await formalExportFor(request.memberId,request.params.requestId)
      ?formalPrivacyExecution.revoke(request.memberId,request.params.requestId,request.authScope==='privacy_rights')
      :privacyExecution.revoke(request.memberId,request.params.requestId));
  app.post<{Params:{requestId:string}}>("/v1/me/privacy-requests/:requestId/export-retry", async request =>
    formalPrivacyExecution.retry(request.memberId,request.params.requestId,request.authScope==='privacy_rights'));
  const memberProfile = new MemberProfile(pool,config.env,config);
  app.get("/v1/me/authority", async request => authority.projection(request.memberId));
  app.get("/v1/me/commercial-membership", async request => commercial.myStatus(request.memberId));
  app.post("/v1/me/commercial-membership/code", async request => commercial.ensureCode(request.memberId));
  app.get<{Querystring:{code?:string}}>("/v1/me/referral/preview",async request => commercial.previewReferral(request.memberId,request.query.code));
  app.post("/v1/me/referral/confirm", async request => {
    const input=(request.body ?? {}) as {code?:unknown;confirmationKey?:unknown};
    return commercial.confirmReferral(request.memberId,request.principalId,input.code,input.confirmationKey);
  });
  const memberAdministration=new MemberAdministration(pool,config);
  const memberAdministrators=new MemberAdministrators(memberAdministration);
  app.get<{Querystring:Record<string,unknown>}>('/v1/management/users',(r,reply)=>{reply.header('Cache-Control','private, no-store');if(userPhoneQuery(r.query.q))userFail('PRIVATE_SEARCH_REQUIRED','请使用私密查询入口',422);return memberAdministration.list(r.memberId,r.query);});
  app.post<{Body:Record<string,unknown>}>('/v1/management/users/search',{bodyLimit:4000},(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministration.list(r.memberId,r.body);});
  app.get<{Params:{memberId:string}}>('/v1/management/users/:memberId',(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministration.overview(r.memberId,r.params.memberId);});
  app.get<{Params:{memberId:string;section:string};Querystring:Record<string,unknown>}>('/v1/management/users/:memberId/sections/:section',(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministration.section(r.memberId,r.params.memberId,r.params.section,r.query);});
  app.post<{Params:{memberId:string};Body:Record<string,unknown>}>('/v1/management/users/:memberId/contact',{bodyLimit:2000},async(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministration.contact(r.memberId,r.params.memberId,r.body);});
  app.post<{Body:Record<string,unknown>}>('/v1/management/users/export',{bodyLimit:40000},async(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministration.export(r.memberId,r.body);});
  app.get<{Params:{memberId:string}}>('/v1/management/users/:memberId/administrator',(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministrators.read(r.memberId,r.params.memberId);});
  app.post<{Params:{memberId:string};Body:Record<string,unknown>}>('/v1/management/users/:memberId/administrator',{bodyLimit:4000},(r,reply)=>{reply.header('Cache-Control','private, no-store');return memberAdministrators.save(r.memberId,r.params.memberId,idempotencyKey(r),r.body);});
  app.get<{Querystring:{q?:string;filter?:string;limit?:string;cursor?:string}}>("/v1/management/members", async request => commercial.listMembers(request.memberId,request.query));
  app.get<{Params:{memberId:string}}>("/v1/management/members/:memberId", async request => commercial.memberDetail(request.memberId,request.params.memberId));
  app.get<{Params:{memberId:string;section:string};Querystring:{limit?:string;cursor?:string}}>("/v1/management/members/:memberId/sections/:section",
    async request => commercial.memberSection(request.memberId,request.params.memberId,request.params.section,request.query));
  app.post<{Params:{memberId:string}}>("/v1/management/members/:memberId/membership", async request => commercial.setMembership(
    request.memberId,request.principalId,request.params.memberId,(request.body ?? {}) as {state?:unknown;expiresAt?:unknown;term?:unknown;expectedVersion?:unknown;reason?:unknown}));
  app.post("/v1/management/commission-rates", async request => commercial.proposeRate(request.memberId,request.principalId,request.headers["idempotency-key"],
    (request.body ?? {}) as {memberId?:unknown;action?:unknown;basisPoints?:unknown;effectiveAt?:unknown;reason?:unknown}));
  app.get("/v1/management/commission-rates/current",async request=>commercial.currentGlobalRate(request.memberId));
  app.get<{Params:{requestKey:string}}>("/v1/management/commission-rates/by-request/:requestKey",
    async request => commercial.proposalByRequest(request.memberId,request.principalId,request.params.requestKey));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/commission-rates/pending", async request => commercial.pendingRates(request.memberId,request.query));
  app.post<{Params:{ruleId:string}}>("/v1/management/commission-rates/:ruleId/decision", async request => commercial.approveRate(
    request.memberId,request.principalId,request.params.ruleId,request.headers["idempotency-key"],
    (request.body ?? {}) as {decision?:unknown;expectedVersion?:unknown;reason?:unknown}));
  app.get("/v1/me/support/summary", async request => support.summary(request.memberId));
  app.get<{Querystring:{after?:string;before?:string;limit?:string;consultationCaseId?:string;aftersaleCaseId?:string}}>("/v1/me/support/messages", async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    return support.messagesForMember(request.memberId, request.query,request.authScope!=='privacy_rights');
  });
  app.post("/v1/me/support/new-topic",async request=>support.startNewTopic(request.memberId,request.principalId,
    (request.body??{}) as {conversationId?:unknown;expectedVersion?:unknown;requestId?:unknown;consultationCaseId?:unknown},request.id));
  app.post("/v1/me/support/messages", async request => {
    const input=(request.body??{}) as {body?:unknown;clientMessageId?:unknown;mediaIds?:unknown;linkedOrderId?:unknown;expectedConversationId?:unknown;contextVersion?:unknown;consultationCaseId?:unknown};
    if(request.authScope==='privacy_rights'&&(!input.linkedOrderId||input.mediaIds!==undefined))
      throw new DomainError('HISTORICAL_SUPPORT_SCOPE_REQUIRED','请从历史订单进入客服并发送文字说明',422);
    return support.sendMember(request.memberId,request.principalId,input,request.id,request.authScope==='privacy_rights');
  });
  app.post("/v1/me/support/handoff", async request => support.requestHuman(request.memberId, request.principalId,
    (request.body??{}) as {expectedConversationId?:unknown;contextVersion?:unknown;questionMessageId?:unknown;consultationCaseId?:unknown}));
  app.post("/v1/me/support/resume-ai", async request => support.resumeAi(request.memberId, request.principalId, (request.body ?? {}) as {expectedVersion?:unknown}, request.id));
  app.post("/v1/me/support/read", async request => support.markMemberRead(request.memberId, (request.body ?? {}) as {lastSeenSequence?:unknown}));
  app.post("/v1/me/support/presence", async request => support.touchMemberPresence(request.memberId, (request.body ?? {}) as {online?:unknown;typing?:unknown}));
  app.post("/v1/me/support/media/authorize", async request => {
    const body = (request.body ?? {}) as {mimeType?:unknown;maxBytes?:unknown};
    const protocol = request.headers["x-forwarded-proto"] ?? "http";
    const host = request.headers.host ?? `127.0.0.1:${config.port}`;
    return support.authorizeSupportMedia(request.memberId, request.principalId, {...body,baseUrl:`${protocol}://${host}`}, request.id);
  });
  app.post<{Params:{mediaId:string}}>("/v1/me/support/media/:mediaId/complete", async request => support.completeSupportMedia(request.memberId, request.principalId, request.params.mediaId, request.id));
  app.delete<{Params:{mediaId:string}}>("/v1/me/support/media/:mediaId", async request => support.deleteSupportMedia(request.memberId, request.principalId, request.params.mediaId, request.id));
  app.get<{Params:{mediaId:string}}>("/v1/me/support/media/:mediaId", async (request, reply) => {
    const media = await support.memberSupportMedia(request.memberId, request.params.mediaId,request.authScope!=='privacy_rights');
    return reply.header("Cache-Control", "private, no-store").type(media.mimeType).send(Buffer.from(media.bytes));
  });
  app.get<{Querystring:{cursor?:string;limit?:string}}>("/v1/management/support/conversations", async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    return support.queue(request.memberId,request.query,request.principalId);
  });
  app.get<{Params:{conversationId:string};Querystring:{after?:string;before?:string;limit?:string}}>("/v1/management/support/conversations/:conversationId/messages", async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    return support.operatorMessages(request.memberId,request.principalId,request.params.conversationId,request.query);
  });
  app.get<{Params:{conversationId:string};Querystring:{caseId?:string}}>("/v1/management/support/conversations/:conversationId/aftersales", async request =>
    aftersales.forConversation(request.memberId,request.params.conversationId,request.query.caseId));
  app.post<{Params:{conversationId:string;caseId:string}}>("/v1/management/support/conversations/:conversationId/aftersales/:caseId/actions", async request =>{
    const input=(request.body??{}) as Record<string,unknown>;
    if(input.action!=='approve_return'&&input.action!=='send_return_instruction'&&input.action!=='approve_refund_without_return')
      throw new DomainError('AFTERSALE_ACTION_INVALID','请在售后案件中选择有效操作',422);
    return aftersales.act(request.memberId,request.params.caseId,idempotencyKey(request),input,true,
      undefined,{conversationId:request.params.conversationId,principalId:request.principalId});
  });
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/claim", async request => support.claim(request.memberId, request.principalId, request.params.conversationId, (request.body ?? {}) as {expectedVersion?:unknown}, request.id));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/return-to-queue", async request => support.returnToQueue(request.memberId,request.principalId,request.params.conversationId,(request.body??{}) as {expectedVersion?:unknown},request.id));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/dismiss", async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    return support.dismissFromQueue(request.memberId,request.params.conversationId,(request.body??{}) as {expectedVersion?:unknown});
  });
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/messages", async request => support.reply(request.memberId, request.principalId, request.params.conversationId,
    (request.body ?? {}) as {body?:unknown;clientMessageId?:unknown;replyToMessageId?:unknown;aftersaleCaseId?:unknown;expectedHumanRequestGeneration?:unknown;contextVersion?:unknown}, request.id));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/read", async request => support.markTeamRead(request.memberId, request.params.conversationId, (request.body ?? {}) as {lastSeenSequence?:unknown}));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/presence", async request => support.touchOperatorPresence(request.memberId, request.principalId, request.params.conversationId, (request.body ?? {}) as {online?:unknown;typing?:unknown}));
  app.get<{Params:{conversationId:string;mediaId:string}}>("/v1/management/support/conversations/:conversationId/media/:mediaId", async (request, reply) => {
    const media = await support.operatorSupportMedia(request.memberId, request.params.conversationId, request.params.mediaId);
    return reply.header("Cache-Control", "private, no-store").type(media.mimeType).send(Buffer.from(media.bytes));
  });
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/resolve", async request => support.resolve(request.memberId, request.principalId, request.params.conversationId, (request.body ?? {}) as {expectedVersion?:unknown}, request.id));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/member-context", async request => support.memberContext(request.memberId, request.principalId, request.params.conversationId, request.id));
  app.get<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/retention", async request => support.retentionEligibility(request.memberId, request.params.conversationId));
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/purge", async request => support.purge(request.memberId, request.principalId, request.params.conversationId, idempotencyKey(request), (request.body ?? {}) as {expectedVersion?:unknown}, request.id));
  app.get("/v1/me/profile", async request => memberProfile.get(request.memberId));
  app.put("/v1/me/profile", async request => memberProfile.update(request.memberId, request.body as MemberProfileInput));
  app.get("/v1/team/member-profiles", async request => {
    await access.teamPrincipal(request.memberId, request.principalId);
    return memberProfile.queue();
  });
  app.post<{Params:{memberId:string}}>("/v1/team/member-profiles/:memberId/review", async request => {
    const principal = await access.teamPrincipal(request.memberId, request.principalId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.params.memberId)) throw new DomainError("MEMBER_ID_INVALID", "会员编号无效", 422);
    return memberProfile.review(request.memberId, principal, request.params.memberId, request.body as {decision?:unknown;expectedVersion?:unknown;reason?:unknown});
  });
  app.get("/v1/me/phone", async request => phone.status(request.memberId));
  app.delete("/v1/me/phone", async request => phone.unbind(request.memberId));
  app.post("/v1/me/phone", async request => phone.bind(request.memberId, (request.body as {code?: unknown}).code));
  app.get("/v1/me/addresses", async request => deliveryAddresses.list(request.memberId));
  app.post("/v1/me/addresses", async request => deliveryAddresses.create(request.memberId, idempotencyKey(request), request.body as never));
  app.put<{Params:{addressId:string}}>("/v1/me/addresses/:addressId", async request => deliveryAddresses.update(request.memberId, request.params.addressId, request.body as never));
  app.post<{Params:{addressId:string}}>("/v1/me/addresses/:addressId/default", async request => deliveryAddresses.setDefault(request.memberId, request.params.addressId, request.body as never));
  app.delete<{Params:{addressId:string}}>("/v1/me/addresses/:addressId", async request => deliveryAddresses.remove(request.memberId, request.params.addressId, request.body as never));
  app.get("/v1/me/community-access", async request => access.capabilities(request.memberId));
  app.get("/v1/me/following", async request => service.feed(request.memberId));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/me/community/following", request => followingFeed.page(request.memberId, request.principalId, request.query));
  app.get<{ Querystring: { limit?: string; cursor?: string } }>("/v1/me/following/page", async request => service.feedPage(request.memberId, { ...(request.query.limit ? { limit: Number(request.query.limit) } : {}), ...(request.query.cursor ? { cursor: request.query.cursor } : {}) }));
  app.get("/v1/me/follows", async request => access.follows(request.memberId));
  app.put<{ Params: { authorId: string } }>("/v1/me/follows/:authorId", async request => request.params.authorId===officialPublisher.id
    ?editorial.followPublisher(request.memberId,request.principalId,(request.body as {active?:unknown})?.active)
    :access.follow(request.memberId, request.params.authorId, (request.body as { active?: unknown })?.active));
  app.get("/v1/team/reviews", async request => service.adminQueue(await access.teamPrincipal(request.memberId, request.principalId), service.now(), "capability"));
  app.get("/v1/team/publications", async request => service.adminPublicationQueue(await access.teamPrincipal(request.memberId, request.principalId), "capability"));
  app.post<{ Params: { submissionId: string } }>("/v1/team/submissions/:submissionId/review", async request => service.review(await access.teamPrincipal(request.memberId, request.principalId), request.params.submissionId, idempotencyKey(request), request.body as never, service.now(), "capability"));
  app.post<{ Params: { submissionId: string } }>("/v1/team/submissions/:submissionId/publish", async request => service.publishSubmission(await access.teamPrincipal(request.memberId, request.principalId), request.params.submissionId, idempotencyKey(request), request.body as never, service.now(), "capability"));
  app.get("/v1/me", async (request) => service.getMember(request.memberId));
  app.get("/v1/me/tasks", async (request) => service.getEligibleTasks(request.memberId, service.now(devClock(request))));
  app.get("/v1/me/consents", async (request) => service.getConsentGrants(request.memberId));
  app.get<{ Querystring: { targetType?: string } }>("/v1/me/shares", async (request) => service.getShareLinks(request.memberId, service.now(devClock(request)), request.query.targetType));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/catalog", async request => catalog.publicList(request.query));
  app.get<{Params:{productCode:string}}>("/v1/catalog/:productCode", async request => catalog.publicDetail(request.params.productCode));
  app.get<{Params:{productCode:string};Querystring:{limit?:string;cursor?:string}}>("/v1/catalog/:productCode/reviews",
    r=>productReviews.read(r.params.productCode,r.memberId,r.query));
  app.post<{Params:{productCode:string};Body:{body?:unknown}}>("/v1/catalog/:productCode/reviews",{bodyLimit:4000},
    r=>productReviews.create(r.params.productCode,r.memberId,idempotencyKey(r),r.body?.body));
  app.put<{Params:{productCode:string;reviewId:string};Body:{vote?:unknown}}>("/v1/catalog/:productCode/reviews/:reviewId/vote",{bodyLimit:1000},
    r=>productReviews.vote(r.params.productCode,r.params.reviewId,r.memberId,r.body?.vote));
  app.post<{Params:{productCode:string;reviewId:string}}>("/v1/catalog/:productCode/reviews/:reviewId/report",{bodyLimit:1000},
    r=>productReviews.report(r.params.productCode,r.params.reviewId,r.memberId));
  app.delete<{Params:{productCode:string;reviewId:string}}>("/v1/catalog/:productCode/reviews/:reviewId",
    r=>productReviews.remove(r.params.productCode,r.params.reviewId,r.memberId));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/product-review-reports",r=>productReviews.queue(r.memberId,r.query));
  app.post<{Params:{reviewId:string}}>("/v1/management/product-review-reports/:reviewId/hide",r=>productReviews.hide(r.params.reviewId,r.memberId));
  app.get("/v1/commerce/orders/status", async () => {
    const status=orders.status(),restriction=await tradeEvents.restriction(Boolean(formalRecoveryProfile));
    return restriction.restricted?{...status,orderFlowEnabled:false,formalMoneyOperationsAvailable:false,paymentAvailable:false,paymentOnboarding:'IN_PROGRESS',paymentRestriction:restriction.reason}:status;
  });
  app.get('/v1/me/sharing-officer/reward-activities',async(request,reply)=>{reply.header('Cache-Control','private, no-store');return activityRewards.officerOffers(request.memberId);});
  app.post<{Params:{activityId:string}}>('/v1/me/sharing-officer/reward-activities/:activityId/share',request=>activityRewards.prepareOfficerShare(request.memberId,request.params.activityId,idempotencyKey(request)));
  app.get<{Params:{token:string}}>('/v1/rewards/invitations/:token',request=>activityRewards.invitation(request.params.token));
  app.post<{Params:{token:string}}>('/v1/me/rewards/invitations/:token/accept',request=>activityRewards.acceptInvitation(request.memberId,request.params.token,idempotencyKey(request)));
  app.get<{Querystring:{claimsCursor?:string}}>('/v1/me/rewards',async(request,reply)=>{reply.header('Cache-Control','private, no-store');return activityRewards.mine(request.memberId,undefined,request.query.claimsCursor);});
  app.get<{Params:{voucherId:string}}>('/v1/me/rewards/vouchers/:voucherId',request=>activityRewards.selection(request.memberId,request.params.voucherId));
  app.post('/v1/me/rewards/quotes',request=>activityRewards.quote(request.memberId,idempotencyKey(request),request.body));
  app.post('/v1/me/rewards/claims',request=>activityRewards.claim(request.memberId,idempotencyKey(request),request.body));
  app.get<{Params:{claimId:string}}>('/v1/me/rewards/claims/:claimId',request=>activityRewards.detail(request.memberId,request.params.claimId));
  app.get<{Params:{claimId:string};Querystring:{version?:string}}>('/v1/me/rewards/claims/:claimId/tracking',(request,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return activityRewards.tracking(request.memberId,request.params.claimId,request.query.version);
  });
  app.post<{Params:{claimId:string;action:string}}>('/v1/me/rewards/claims/:claimId/:action',request=>{
    if(!['cancel','receive','request_return'].includes(request.params.action))throw new DomainError('REWARD_ACTION_INVALID','请选择有效操作',422);
    return activityRewards.operate(request.memberId,request.params.claimId,idempotencyKey(request),request.params.action,request.body);
  });
  app.get<{Params:{operationId:string}}>('/v1/me/rewards/command-receipts/:operationId',request=>activityRewards.commandReceipt(request.memberId,request.params.operationId));
  app.post<{Params:{operationId:string}}>('/v1/me/rewards/command-receipts/:operationId/abandon',request=>activityRewards.abandonCommand(request.memberId,request.params.operationId));
  app.get<{Querystring:{skuId:string;quantity?:string}}>('/v1/me/coupons/eligible',request=>activityRewards.eligibleCoupons(request.memberId,request.query.skuId,request.query.quantity));
  app.get<{Querystring:{activityId?:string;state?:string;after?:string;memberId?:string;voucherId?:string;claimId?:string;from?:string;through?:string;claimCursor?:string}}>('/v1/management/rewards',request=>activityRewards.management(request.memberId,request.query));
  app.post('/v1/management/rewards/activities',request=>activityRewards.configure(request.memberId,idempotencyKey(request),request.body));
  app.post('/v1/management/rewards/inventory',request=>activityRewards.inventory(request.memberId,idempotencyKey(request),request.body));
  app.post('/v1/management/rewards/bundle-inventory',request=>activityRewards.bundleInventory(request.memberId,idempotencyKey(request),request.body));
  app.post<{Params:{activityId:string}}>('/v1/management/rewards/activities/:activityId/share',request=>activityRewards.prepareShare(request.memberId,request.params.activityId,idempotencyKey(request)));
  app.post<{Params:{activityId:string};Body:{filename?:unknown;contentBase64?:unknown;skipIncomplete?:unknown}}>('/v1/management/rewards/activities/:activityId/shipments/preview',{bodyLimit:2_900_000},async request=>{
    await authority.require(request.memberId,'commerce.fulfillment.manage');const input=request.body;
    if(!input||Object.keys(input).some(k=>!['filename','contentBase64','skipIncomplete'].includes(k))||typeof input.filename!=='string'||input.filename.length>160||!input.filename.toLowerCase().endsWith('.xlsx')||typeof input.contentBase64!=='string'||input.contentBase64.length>2_800_000||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.contentBase64))throw new DomainError('SHIPMENT_XLSX_INPUT','请选择2MB以内的XLSX文件',422);
    if(input.skipIncomplete!==undefined&&typeof input.skipIncomplete!=='boolean')throw new DomainError('SHIPMENT_XLSX_INPUT','请重新选择发货表',422);
    const bytes=Buffer.from(input.contentBase64,'base64');if(bytes.toString('base64')!==input.contentBase64)throw new DomainError('SHIPMENT_XLSX_INPUT','表格数据不完整，请重新选择',422);
    // Installed clients opt in only if they present the skipped rows before confirmation.
    const preview=parseFulfillmentWorkbook(bytes,'reward',input.skipIncomplete===true);
    const sheet=preview.rowNumbers&&preview.incompleteRows?{rowNumbers:preview.rowNumbers,incompleteRows:preview.incompleteRows}:undefined;
    return {...await activityRewards.previewShipments(request.memberId,request.params.activityId,preview.rows,preview.sha256,sheet),skippedRows:preview.skippedRows};
  });
  app.post<{Params:{activityId:string}}>('/v1/management/rewards/activities/:activityId/shipments/import',request=>activityRewards.importShipments(request.memberId,request.params.activityId,idempotencyKey(request),request.body));
  app.post<{Params:{activityId:string}}>('/v1/management/rewards/activities/:activityId/issue',request=>activityRewards.issue(request.memberId,request.params.activityId,idempotencyKey(request),request.body));
  app.post<{Params:{voucherId:string}}>('/v1/management/rewards/vouchers/:voucherId/revoke',request=>activityRewards.revoke(request.memberId,request.params.voucherId,idempotencyKey(request),request.body));
  app.get<{Params:{claimId:string}}>('/v1/management/rewards/claims/:claimId',request=>activityRewards.detail(request.memberId,request.params.claimId,true));
  app.post<{Params:{claimId:string;action:string}}>('/v1/management/rewards/claims/:claimId/:action',request=>{
    if(!['ship','correct_shipment','resolve_return','reject_return'].includes(request.params.action))throw new DomainError('REWARD_ACTION_INVALID','请选择有效管理操作',422);
    return activityRewards.operate(request.memberId,request.params.claimId,idempotencyKey(request),request.params.action,request.body);
  });
  app.get<{Params:{activityId:string;kind:string};Querystring:{after?:string;from?:string;through?:string;state?:string}}>('/v1/management/rewards/activities/:activityId/export/:kind',async(request,reply)=>{
    reply.header('Cache-Control','private, no-store');const result=await activityRewards.export(request.memberId,request.params.activityId,request.params.kind,request.query.after,request.query);
    return {fileBase64:result.workbook.toString('base64'),fileName:`CISME-rewards-${request.params.kind}.xlsx`,count:result.count,nextCursor:result.nextCursor};
  });
  app.get<{Params:{kind:string};Querystring:Record<string,unknown>}>("/v1/me/commerce/command-receipts/:kind", async (request,reply) => {
    reply.header("Cache-Control", "no-store");
    return commerceCommandReceipt(pool,request.memberId,request.principalId,request.params.kind,idempotencyKey(request),request.query);
  });
  app.get<{Params:{kind:string};Querystring:Record<string,unknown>}>("/v1/me/commerce/recorded-commands/:kind", async (request,reply) => {
    reply.header("Cache-Control", "no-store");
    return discoverCommerceCommands(pool,request.memberId,request.principalId,config.env,request.params.kind,request.query);
  });
  app.post("/v1/me/commerce/quotes", async request => {await tradeEvents.requirePaymentsAllowed(Boolean(formalRecoveryProfile));return orders.quote(request.memberId,request.principalId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>,service.now(devClock(request)));});
  app.post("/v1/me/orders", async request => {await tradeEvents.requirePaymentsAllowed(Boolean(formalRecoveryProfile));return orders.create(request.memberId,request.principalId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>,request.id,service.now(devClock(request)));});
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/me/orders", async request => orders.listMine(request.memberId,request.query,request.authScope==='privacy_rights'));
  app.get<{Querystring:{outTradeNo?:string}}>("/v1/me/orders/resolve", async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    return orders.resolveMine(request.memberId,request.query.outTradeNo,request.authScope==='privacy_rights');
  });
  app.get<{Params:{orderId:string}}>("/v1/me/orders/:orderId", async request => orders.detailMine(request.memberId,request.params.orderId,request.authScope==='privacy_rights'));
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/cancel", async request => orders.cancel(request.memberId,request.principalId,request.params.orderId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>,request.id));
  const recoveryGate=(capability:RecoveryCapability)=>{
    if(formalRecoveryProfile){
      if(!dependencies.paymentProtocol?.authorizeRecovery)throw new DomainError("FORMAL_PAYMENT_RECOVERY_NOT_AUTHORIZED","正式支付恢复尚未授权",503);
      dependencies.paymentProtocol.authorizeRecovery(capability);
    }
  };
  const commerceGate=(capability:CommerceCapability)=>{
    if(!formalRecoveryProfile)return;
    if(!dependencies.paymentProtocol?.authorizeCommerce)throw new DomainError("FORMAL_PAYMENT_NEW_COMMAND_DISABLED","正式资金新命令尚未批准",503);
    dependencies.paymentProtocol.authorizeCommerce(capability);
  };
  const paymentRequired=(mode:"new"|"close"|"query"|"callback"="new")=>{
    if(mode==="new"||mode==="close")commerceGate(mode==="close"?"payment.close":"payment.prepare");
    if(mode==="query"||mode==="callback")recoveryGate(mode==="query"?"payment.query":"payment.callback");
    if(!payment||!dependencies.paymentProtocol)throw new DomainError("PAYMENT_SIMULATION_DISABLED",
      "支付协议测试仅在隔离环境可用",503);
    return payment;
  };
  const refundRequired=(mode:"new"|"approve"|"submit"|"read"|"callback"="new")=>{
    if(mode==="new"||mode==="approve"||mode==="submit")commerceGate(mode==="approve"?"refund.approve":mode==="submit"?"refund.submit":"refund.request");
    if(mode==="callback")recoveryGate("refund.callback");
    if(!refunds||!dependencies.paymentProtocol)throw new DomainError("REFUND_SIMULATION_DISABLED",
      "退款协议测试仅在隔离环境可用",503);
    return refunds;
  };
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/payment-intent",async request=>{
    const checkoutPayment=paymentRequired();
    await tradeEvents.requirePaymentsAllowed(Boolean(formalRecoveryProfile));
    return checkoutPayment.prepare(request.memberId,request.principalId,request.params.orderId,request.id);
  });
  app.get('/v1/management/commerce/wechat-trade',async(request,reply)=>{
    await authority.require(request.memberId,'commerce.fulfillment.manage');reply.header('Cache-Control','private, no-store');
    if(!localFulfillment)throw new DomainError('FULFILLMENT_NOT_ENABLED','微信交易接入尚未配置',503);
    return localFulfillment.trade.refreshAccount();
  });
  app.post('/v1/management/commerce/wechat-trade/clear-control',async request=>{
    await authority.require(request.memberId,'commerce.fulfillment.manage');await authority.require(request.memberId,'commerce.money.reconcile');
    if(!localFulfillment)throw new DomainError('FULFILLMENT_NOT_ENABLED','微信交易接入尚未配置',503);
    return localFulfillment.trade.clearControl(request.principalId??'',(request.body as {reference?:unknown})?.reference,async client=>{
      await authority.requireWithClient(client,request.memberId,'commerce.fulfillment.manage');
      await authority.requireWithClient(client,request.memberId,'commerce.money.reconcile');
    });
  });
  app.get<{Params:{orderId:string}}>("/v1/me/orders/:orderId/payment-intent",async request=>
    paymentRequired("query").refresh(request.memberId,request.principalId,request.params.orderId,request.id));
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/cancel-verified",async request=>
    paymentRequired("close").cancel(request.memberId,request.principalId,request.params.orderId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>,request.id));
  app.get<{Params:{orderId:string}}>("/v1/me/orders/:orderId/aftersales/availability",async request=>
    aftersales.availability(request.memberId,request.params.orderId,request.authScope==='privacy_rights'));
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/aftersales",async request=>
    aftersales.request(request.memberId,request.params.orderId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>,request.authScope==='privacy_rights'));
  app.get<{Querystring:{orderId?:string;limit?:string;cursor?:string}}>("/v1/me/aftersales",async request=>
    aftersales.list(request.memberId,request.query,false,request.authScope==='privacy_rights'));
  app.get<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId",async request=>
    aftersales.detail(request.memberId,request.params.caseId,false,request.authScope==='privacy_rights'));
  app.post<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId/actions",async request=>
    aftersales.act(request.memberId,request.params.caseId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>,false,undefined,undefined,request.authScope==='privacy_rights'));
  app.post<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId/return-pickup/options",{bodyLimit:2048},request=>
    jdPickup.options(request.memberId,request.params.caseId,(request.body??{}) as Record<string,unknown>));
  app.post<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId/return-pickup/book",{bodyLimit:2048},request=>
    jdPickup.book(request.memberId,request.params.caseId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>));
  app.post<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId/return-pickup/status",{bodyLimit:1024},request=>
    jdPickup.status(request.memberId,request.params.caseId));
  app.post<{Params:{caseId:string}}>("/v1/me/aftersales/:caseId/return-pickup/cancel",{bodyLimit:1024},request=>
    jdPickup.cancel(request.memberId,request.params.caseId,(request.body as {bookingId?:unknown}|undefined)?.bookingId));
  app.get<{Querystring:{orderId?:string;limit?:string;cursor?:string;attention?:string;stage?:string}}>("/v1/management/aftersales",async request=>
    aftersales.list(request.memberId,request.query,true));
  app.get<{Params:{caseId:string}}>("/v1/management/aftersales/:caseId",async request=>
    aftersales.detail(request.memberId,request.params.caseId,true));
  app.post<{Params:{caseId:string}}>("/v1/management/aftersales/:caseId/contact",async request=>
    aftersales.contact(request.memberId,request.params.caseId,request.id));
  app.post<{Params:{caseId:string}}>("/v1/management/aftersales/:caseId/actions",async request=>{
    const input=(request.body??{}) as Record<string,unknown>;
    if(input.approveRefund===true)refundRequired('approve');
    return aftersales.act(request.memberId,request.params.caseId,idempotencyKey(request),input,true,
      input.action==='request_refund'?refundRequired():undefined);
  });
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/refund-requests",async request=>{
    // Formal refunds must be linked to the reviewed aftersale case. The old
    // direct route remains only for isolated protocol tests and old reads.
    if(formalRecoveryProfile)throw new DomainError('AFTERSALE_CASE_REQUIRED','请重新进入小程序，从订单详情申请售后；若当前版本没有该入口，请联系在线客服。本次未提交退款申请',409);
    return refundRequired().request(request.memberId,request.params.orderId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>);
  });
  app.get<{Querystring:{limit?:string;cursor?:string;orderId?:string}}>("/v1/me/refund-requests",async request=>
    listMemberRefundRequests(pool,request.memberId,request.query,request.authScope==='privacy_rights'));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/refund-requests/pending",async request=>
    refundRequired("read").pending(request.memberId,request.query));
  app.post<{Params:{requestId:string}}>("/v1/management/refund-requests/:requestId/decision",async request=>
    refundRequired("approve").decide(request.memberId,request.params.requestId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  app.post<{Params:{intentId:string}}>("/v1/management/refund-submissions/:intentId/redrive",async request=>
    refundRequired("submit").redrive(request.memberId,request.params.intentId,
      (request.body??{}) as Record<string,unknown>));
  app.post<{Params:{orderId:string}}>("/v1/management/commerce/orders/:orderId/fulfillment",async request=>
    fulfillment.submit(request.memberId,request.params.orderId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/fulfillment/pending",async request=>
    fulfillment.pending(request.memberId,request.query));
  app.get<{Params:{name:string}}>("/v1/catalog/public-images/:name",async(request,reply)=>{
    const asset=catalogPublicImageByName(request.params.name);
    return reply.header('ETag',`"${asset.sha256}"`).type('image/jpeg').send(asset.bytes);
  });
  const trackingVersion=(value:unknown)=>{
    if(value===undefined)return undefined;
    if(typeof value!=='string'||!/^[1-9]\d{0,9}$/.test(value)||Number(value)>2_000_000_000)
      throw new DomainError('LOGISTICS_QUERY_INPUT_INVALID','请刷新原订单后查看物流',422);
    return Number(value);
  };
  app.post<{Params:{orderId:string};Querystring:{version?:string}}>("/v1/me/orders/:orderId/shipment/logistics-view",async request=>{
    if(!localFulfillment)throw new DomainError('FULFILLMENT_NOT_ENABLED','物流详情暂不可用',503);
    if(Object.keys((request.body??{}) as object).length)throw new DomainError('LOGISTICS_QUERY_INPUT_INVALID','请从原订单查看物流',422);
    return localFulfillment.logisticsView.view(request.memberId,request.params.orderId,trackingVersion(request.query.version));
  });
  app.get<{Params:{orderId:string}}>("/v1/me/orders/:orderId/shipment",async request=>
    shipmentRequired().detailMine(request.memberId,request.params.orderId,request.authScope==='privacy_rights'));
  app.get<{Params:{orderId:string};Querystring:{version?:string;cache?:string}}>("/v1/me/orders/:orderId/shipment/tracking",async(request,reply)=>{
    reply.header('Cache-Control','no-store, private');
    return shipmentRequired().trackingMine(request.memberId,request.params.orderId,request.authScope==='privacy_rights',trackingVersion(request.query.version),request.query.cache==='prefer');
  });
  app.get("/v1/management/logistics/capabilities",async(request,reply)=>{
    reply.header('Cache-Control','no-store, private');
    return shipmentRequired().logisticsCapabilities(request.memberId);
  });
  app.post<{Params:{orderId:string};Body:{expectedVersion:number}}>("/v1/me/orders/:orderId/confirm-receipt",async request=>{
    if(config.env==='production'||formalRecoveryProfile)
      throw new DomainError('WECHAT_RECEIPT_REQUIRED','快递订单请在订单详情使用微信确认收货；无需物流订单由系统确认',409);
    return shipmentRequired().confirmReceipt(request.memberId,request.params.orderId,idempotencyKey(request),request.body?.expectedVersion);
  });
  app.post<{Params:{orderId:string}}>("/v1/me/orders/:orderId/wechat-receipt/query",async request=>
    receiptRequired().queryMine(request.memberId,request.params.orderId));
  app.get<{Params:{orderId:string};Querystring:{includeDeliveryAddress?:string}}>("/v1/management/commerce/orders/:orderId/shipment",async(request,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return shipmentRequired().detailManagement(request.memberId,request.params.orderId,request.query.includeDeliveryAddress==='1');
  });
  app.post<{Params:{orderId:string}}>("/v1/management/commerce/orders/:orderId/shipment",async request=>
    shipmentRequired().dispatch(request.memberId,request.params.orderId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>));
  app.post<{Params:{orderId:string}}>("/v1/management/commerce/orders/:orderId/shipment/reconcile",async request=>
    shipmentRequired().reconcileShipping(request.memberId,request.params.orderId,idempotencyKey(request),(request.body??{}) as Record<string,unknown>));
  app.get("/v1/management/shipments/carriers",async request=>
    shipmentRequired().carriers(request.memberId));
  app.post<{Body:{trackingNumber?:unknown}}>('/v1/management/shipments/carrier-match',{bodyLimit:1000},async(request,reply)=>{
    reply.header('Cache-Control','private, no-store');
    await authority.require(request.memberId,'commerce.fulfillment.manage');
    const result=await carrierSuggestions(config.commerce.carrierRecognitionFile,request.body?.trackingNumber,
      async()=> (await shipmentRequired().carriers(request.memberId)).carriers);
    await authority.require(request.memberId,'commerce.fulfillment.manage');
    return result;
  });
  app.get<{Querystring:Record<string,unknown>}>("/v1/management/shipments",async request=>
    shipmentRequired().managementList(request.memberId,request.query));
  app.get<{Querystring:Record<string,unknown>}>("/v1/management/shipments/export",async(request,reply)=>{
    const result=await shipmentRequired().managementList(request.memberId,request.query,true);
    return reply.header('Cache-Control','no-store, private').header('Pragma','no-cache')
      .header('Content-Disposition','attachment; filename="cisme-fulfillment.xlsx"')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(result.workbook);
  });
  app.post<{Body:{rows:unknown}}>("/v1/management/shipments/import",async request=>
    shipmentRequired().importRows(request.memberId,idempotencyKey(request),request.body?.rows));
  app.post<{Body:{filename?:unknown;contentBase64?:unknown}}>("/v1/management/shipments/import-xlsx/preview",{bodyLimit:2_900_000},async request=>{
    await authority.require(request.memberId,'commerce.fulfillment.manage');
    shipmentRequired();
    const input=request.body;
    if(!input||Object.keys(input).some(k=>!['filename','contentBase64'].includes(k))||typeof input.filename!=='string'||input.filename.length>160||!input.filename.toLowerCase().endsWith('.xlsx')||typeof input.contentBase64!=='string'||input.contentBase64.length>2_800_000||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.contentBase64))throw new DomainError('SHIPMENT_XLSX_INPUT','请选择2MB以内的XLSX文件',422);
    const bytes=Buffer.from(input.contentBase64,'base64');
    if(bytes.toString('base64')!==input.contentBase64)throw new DomainError('SHIPMENT_XLSX_INPUT','表格数据不完整，请重新选择',422);
    const preview=parseFulfillmentWorkbook(bytes);
    await authority.require(request.memberId,'commerce.fulfillment.manage');
    return preview;
  });
  app.post<{Body:{entries:unknown}}>("/v1/management/shipments/batch",async request=>
    shipmentRequired().dispatchBatch(request.memberId,idempotencyKey(request),request.body?.entries));
  app.post<{Params:{attestationId:string}}>("/v1/management/fulfillment/:attestationId/decision",async request=>
    fulfillment.decide(request.memberId,request.params.attestationId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  const settlementRequired=()=>{
    if(!settlement)throw new DomainError("SETTLEMENT_SIMULATION_DISABLED",
      "隔离转账场景未配置，正式结算尚未启用",503);
    return settlement;
  };
  app.post("/v1/me/commission/settlement-requests",async request=>
    settlementRequired().request(request.memberId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/me/commission/settlement-requests",async request=>
    listMemberSettlements(pool,request.memberId,request.query,request.authScope==='privacy_rights'));
  app.post("/v1/me/commission/credit-conversions",async request=>
    shoppingCredit.convert(request.memberId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/me/commission/credit-conversions",async request=>
    shoppingCredit.listMine(request.memberId,request.query));
  app.post<{Params:{conversionId:string}}>("/v1/me/commission/credit-conversions/:conversionId/cancel",async request=>
    shoppingCredit.cancel(request.memberId,request.params.conversionId,idempotencyKey(request)));
  app.get<{Params:{requestId:string}}>("/v1/me/commission/settlement-requests/:requestId/confirmation",async request=>
    settlementRequired().receiptConfirmation(request.memberId,request.params.requestId));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/commission/settlement-requests/pending",async request=>
    settlementRequired().pending(request.memberId,request.query));
  app.post<{Params:{requestId:string}}>("/v1/management/commission/settlement-requests/:requestId/decision",async request=>
    settlementRequired().decide(request.memberId,request.params.requestId,idempotencyKey(request),
      (request.body??{}) as Record<string,unknown>));
  app.post<{Params:{requestId:string}}>("/v1/management/commission/settlement-requests/:requestId/redrive",async request=>
    settlementRequired().redrive(request.memberId,request.params.requestId,
      (request.body??{}) as Record<string,unknown>));
  app.post("/v1/management/commission/settlement-cycles/prepare",async request=>
    settlementCycle.prepare(request.memberId,(request.body as {periodEnd?:unknown}|null)?.periodEnd));
  app.post<{Params:{cycleId:string}}>("/v1/management/commission/settlement-cycles/:cycleId/approve-member",async request=>
    settlementRequired().approveCycleMember(request.memberId,request.params.cycleId,
      idempotencyKey(request),(request.body??{}) as Record<string,unknown>));
  const moneyOpsRequired=()=>{
    if(!moneyOps)throw new DomainError("MONEY_OPERATIONS_DISABLED","隔离资金核对未启用",503);
    return moneyOps;
  };
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/money/issues",async request=>
    moneyOpsRequired().issues(request.memberId,request.query));
  app.post<{Params:{kind:string;inboxId:string}}>("/v1/management/money/inboxes/:kind/:inboxId/redrive",async request=>
    moneyOpsRequired().redriveInbox(request.memberId,request.params.kind,request.params.inboxId,
      (request.body??{}) as Record<string,unknown>));
  app.post<{Params:{kind:string;objectId:string}}>("/v1/management/money/recheck/:kind/:objectId",async request=>
    moneyOpsRequired().recheck(request.memberId,request.params.kind,request.params.objectId));
  app.post<{Params:{orderId:string}}>("/v1/management/money/orders/:orderId/external-refund",async request=>
    moneyOpsRequired().reconcileExternalRefund(request.memberId,request.params.orderId,
      (request.body??{}) as Record<string,unknown>));
  app.post<{Body:{billDate:string;billType:"SUCCESS"|"REFUND"}}>("/v1/management/money/trade-bills/import",async request=>{
    if(!tradeBills)throw new DomainError("TRADE_BILL_DISABLED","隔离交易账单核对未启用",503);
    return tradeBills.import(request.memberId,request.body?.billDate,request.body?.billType);
  });
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/money/trade-bills",async request=>{
    if(!tradeBills)throw new DomainError("TRADE_BILL_DISABLED","隔离交易账单核对未启用",503);
    return tradeBills.list(request.memberId,request.query);
  });
  await app.register(async callbackScope=>{
    callbackScope.addContentTypeParser("application/json",{parseAs:"buffer"},(_request,body,done)=>done(null,body));
    callbackScope.post("/v1/payments/wechat/callback",async(request,reply)=>{
      paymentRequired("callback");
      if(!Buffer.isBuffer(request.body))throw new DomainError("PAYMENT_CALLBACK_RAW_REQUIRED","支付通知原文缺失",400);
      await dependencies.paymentProtocol!.inbox.receive(request.body,request.headers as Record<string,string|undefined>);
      return reply.status(204).send();
    });
    callbackScope.post("/v1/payments/wechat/refund-callback",async(request,reply)=>{
      refundRequired("callback");
      if(!Buffer.isBuffer(request.body))throw new DomainError("REFUND_CALLBACK_RAW_REQUIRED","退款通知原文缺失",400);
      await dependencies.paymentProtocol!.refundInbox.receive(request.body,request.headers as Record<string,string|undefined>);
      return reply.status(204).send();
    });
    callbackScope.post("/v1/payments/wechat/transfer-callback",async(request,reply)=>{
      const officerInbox=config.wechatOfficerTransfer?dependencies.paymentProtocol?.officerTransferInbox:undefined;
      if(officerInbox)authorizeSupplement(false);else settlementRequired();
      if(!Buffer.isBuffer(request.body))throw new DomainError("TRANSFER_CALLBACK_RAW_REQUIRED",
        "转账通知原文缺失",400);
      await (officerInbox??dependencies.paymentProtocol!.transferInbox!).receive(request.body,
        request.headers as Record<string,string|undefined>);
      return reply.status(204).send();
    });
  });
  app.get<{Querystring:{limit?:string;cursor?:string;stage?:string;from?:string;through?:string}}>("/v1/management/commerce/orders", async request => orders.managementList(request.memberId,request.query));
  app.get<{Params:{orderId:string}}>("/v1/management/commerce/orders/:orderId", async request => orders.managementDetail(request.memberId,request.params.orderId));
  app.get<{Querystring:{limit?:string;cursor?:string}}>("/v1/management/catalog/products", async request => catalog.managementList(request.memberId, request.query));
  app.get<{Params:{productId:string}}>("/v1/management/catalog/products/:productId", async request => catalog.managementDetail(request.memberId, request.params.productId));
  app.post("/v1/management/catalog/products", async request => catalog.create(request.memberId, request.principalId, idempotencyKey(request), (request.body ?? {}) as Record<string,unknown>, request.id));
  app.put<{Params:{productId:string}}>("/v1/management/catalog/products/:productId", async request => catalog.update(request.memberId, request.principalId, request.params.productId, idempotencyKey(request), (request.body ?? {}) as Record<string,unknown>, request.id));
  app.post<{Params:{productId:string}}>("/v1/management/catalog/products/:productId/qualification", async request => catalog.qualify(request.memberId, request.principalId, request.params.productId, idempotencyKey(request), (request.body ?? {}) as Record<string,unknown>, request.id));
  app.post<{Params:{productId:string}}>("/v1/management/catalog/products/:productId/publication", async request => catalog.publish(request.memberId, request.principalId, request.params.productId, idempotencyKey(request), (request.body ?? {}) as Record<string,unknown>, request.id));
  app.post<{Params:{skuId:string}}>("/v1/management/catalog/skus/:skuId/inventory-adjustments", async request => catalog.adjustInventory(request.memberId, request.principalId, request.params.skuId, idempotencyKey(request), (request.body ?? {}) as Record<string,unknown>, request.id));
  app.get("/v1/management/support/ai/status", async request => { await authority.require(request.memberId,"support.read"); return supportAi.status(); });
  app.post<{Params:{conversationId:string}}>("/v1/management/support/conversations/:conversationId/suggested-reply", async request => {
    const projection=await support.modelProjectionForAssignedOperator(request.memberId,request.principalId,request.params.conversationId,
      (request.body??{}) as {replyToMessageId?:unknown;expectedHumanRequestGeneration?:unknown;contextVersion?:unknown});
    return support.suggestedReply(projection);
  });
  app.post("/v1/shares", async (request) => {
    return service.createShare(request.memberId, idempotencyKey(request), request.body as never, service.now(devClock(request)));
  });
  app.get<{ Params: { shareId: string } }>("/v1/shares/:shareId", async (request) => service.resolveShare(request.params.shareId, service.now(devClock(request))));
  app.post<{ Params: { shareId: string } }>("/v1/shares/:shareId/visits", async (request) => service.recordShareVisit(request.params.shareId, (request.body as { visitKey: string }).visitKey, service.now(devClock(request))));
  app.post<{ Params: { shareId: string } }>("/v1/shares/:shareId/attributions/identity", async (request) => service.attributeShareIdentity(request.memberId, request.params.shareId, (request.body as { visitKey: string }).visitKey, service.now(devClock(request))));
  app.post<{ Params: { cycleId: string } }>("/v1/care-cycles/:cycleId/activate", async (request) => service.activateCycle(
    request.memberId,
    request.params.cycleId,
    idempotencyKey(request),
    request.body as CareVersionCommandInput,
    service.now(devClock(request))
  ));
  for (const action of ["pause", "resume", "terminate"] as const) {
    app.post<{ Params: { cycleId: string } }>(`/v1/care-cycles/:cycleId/${action}`, async (request) => service.changeCyclePhase(request.memberId, request.params.cycleId, action, idempotencyKey(request), request.body as { reasonCode: string; expectedVersion: number }, service.now(devClock(request))));
  }
  app.post<{ Params: { cycleId: string; milestone: string } }>("/v1/care-cycles/:cycleId/milestones/:milestone/complete-with-usage", async (request) => {
    const input = request.body as CareMilestoneCommandInput;
    if (!input?.dailyUsage) throw new DomainError('CARE_USAGE_REQUIRED', '请先选择今天使用的护理产品', 422);
    return service.completeMilestone(request.memberId, request.params.cycleId, request.params.milestone,
      idempotencyKey(request), input, service.now(devClock(request)));
  });
  app.post<{ Params: { cycleId: string; milestone: string } }>("/v1/care-cycles/:cycleId/milestones/:milestone/complete", async (request) => service.completeMilestone(
    request.memberId,
    request.params.cycleId,
    request.params.milestone,
    idempotencyKey(request),
    request.body as CareMilestoneCommandInput,
    service.now(devClock(request))
  ));

  app.post<{ Params: { taskId: string } }>("/v1/tasks/:taskId/claim", async (request) => {
    return service.claimTask(request.memberId, request.params.taskId, idempotencyKey(request), service.now(devClock(request)));
  });
  app.get<{ Params: { taskId: string } }>("/v1/tasks/:taskId", async (request) => service.getTask(request.memberId, request.params.taskId, service.now(devClock(request))));

  app.post<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId/media/authorize", async (request) => {
    const body = request.body as { kind: "original" | "screenshot"; mimeType: string; maxBytes?: number };
    const protocol = request.headers["x-forwarded-proto"] ?? "http";
    const host = request.headers.host ?? `127.0.0.1:${config.port}`;
    return service.authorizeMedia(request.memberId, request.params.submissionId, { ...body, maxBytes: Math.min(body.maxBytes ?? 10 * 1024 * 1024, 10 * 1024 * 1024), baseUrl: `${protocol}://${host}` }, new Date());
  });

  app.post<{ Params: { mediaId: string } }>("/v1/uploads/:mediaId/chunks", { bodyLimit: 710000 }, async request =>
    await formalUgc.ownsAuthorizedUpload(request.params.mediaId)
      ? formalUgc.chunkMedia(request.params.mediaId,request.body as never)
      : cloudUpload.chunk(request.params.mediaId, request.body as never));
  app.post<{ Params: { mediaId: string } }>("/v1/uploads/:mediaId/assemble", async request =>
    await formalUgc.ownsAuthorizedUpload(request.params.mediaId)
      ? formalUgc.finishMedia(request.params.mediaId,(request.body as {token?:unknown})?.token)
      : cloudUpload.finish(request.params.mediaId, (request.body as { token: string }).token));
  app.post<{ Params: { mediaId: string } }>("/v1/uploads/:mediaId", async (request) => {
    const upload = await request.file();
    if (!upload) throw new DomainError("UPLOAD_FILE_REQUIRED", "Multipart file is required", 400);
    const fields = upload.fields as Record<string, { value?: unknown }>;
    const token = fields.token?.value;
    if (typeof token !== "string") throw new DomainError("UPLOAD_TOKEN_REQUIRED", "Upload token is required", 401);
    const bytes = await upload.toBuffer();
    if(await formalUgc.ownsAuthorizedUpload(request.params.mediaId))
      return formalUgc.gatewayUpload(request.params.mediaId,{token,bytes,mimeType:upload.mimetype});
    return service.gatewayUpload(request.params.mediaId, { token, bytes, mimeType: upload.mimetype }, new Date());
  });

  app.post<{ Params: { submissionId: string; mediaId: string } }>("/v1/submissions/:submissionId/media/:mediaId/complete", async (request) => service.completeMedia(request.memberId, request.params.submissionId, request.params.mediaId, new Date()));
  app.delete<{ Params: { submissionId: string; mediaId: string } }>("/v1/submissions/:submissionId/media/:mediaId", async (request) => service.deleteMedia(request.memberId, request.params.submissionId, request.params.mediaId, new Date()));
  app.put<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId/draft", async (request) => service.saveSubmissionDraft(
    request.memberId,
    request.params.submissionId,
    request.body as { postUrl: string; platformAccount: string; disclosure: string; license: Record<string, unknown>; expectedVersion: number },
    service.now(devClock(request))
  ));
  app.post<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId/submit", async (request) => {
    return service.submit(request.memberId, request.params.submissionId, idempotencyKey(request), request.body as never, service.now(devClock(request)));
  });
  app.get<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId", async (request) => service.getSubmission(request.memberId, request.params.submissionId, service.now(devClock(request))));
  app.post<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId/appeal", async (request) => {
    const body = request.body as { reason: string; expectedVersion: number };
    return service.appeal(request.memberId, request.params.submissionId, idempotencyKey(request), body.reason, body.expectedVersion, service.now(devClock(request)));
  });
  app.post<{ Params: { consentGrantId: string } }>("/v1/consents/:consentGrantId/revoke", async (request) => service.revokeConsent(request.memberId, request.params.consentGrantId, idempotencyKey(request), (request.body as { reason: string }).reason, service.now(devClock(request))));
  app.get<{ Querystring: { limit?: string; cursor?: string;source?:string } }>("/v1/me/points", async (request) => service.getPoints(request.memberId, service.now(devClock(request)), { ...(request.query.limit ? { limit: Number(request.query.limit) } : {}), ...(request.query.cursor ? { cursor: request.query.cursor } : {}),...(request.query.source?{source:request.query.source}:{}) }));
  app.get('/v1/points/guide',()=>memberPointsTasks.guide());
  app.get('/v1/me/points/receipts',request=>memberPointsTasks.receipts(request.memberId,service.now(devClock(request))));
  app.get('/v1/me/points/suggestions',request=>memberPointsTasks.suggestions(request.memberId));
  app.post('/v1/me/points/suggestions',request=>memberPointsTasks.submitSuggestion(request.memberId,idempotencyKey(request),request.body,service.now(devClock(request))));
  app.get('/v1/management/points/suggestions',request=>memberPointsTasks.suggestions(request.memberId,true));
  app.post<{Params:{id:string}}>('/v1/management/points/suggestions/:id/review',request=>memberPointsTasks.reviewSuggestion(request.memberId,request.params.id,request.body));
  app.put<{Params:{skuId:string}}>('/v1/management/points/skus/:skuId/offer',request=>pointsGifts.configureOffer(request.memberId,request.params.skuId,request.body));
  app.get('/v1/me/points/club',request=>memberPointsClub.overview(request.memberId,service.now(devClock(request))));
  app.get<{Querystring:{kind?:string;id?:string}}>('/v1/me/points/content-receipt',request=>memberPointsClub.contentReceipt(request.memberId,request.query));
  app.get<{Querystring:{before?:string;limit?:string;day?:string}}>('/v1/me/care-usage-records',request=>memberPointsClub.usageHistory(request.memberId,request.query,service.now(devClock(request))));
  app.get<{Querystring:{from?:string;through?:string}}>('/v1/me/care-usage-calendar',request=>memberPointsClub.usageCalendar(request.memberId,request.query,service.now(devClock(request))));
  app.post('/v1/me/points/checkin',request=>memberPointsClub.checkin(request.memberId,idempotencyKey(request),request.body,service.now(devClock(request))));
  app.put('/v1/me/points/birthday',request=>memberPointsClub.birthday(request.memberId,request.body,service.now(devClock(request))));
  app.get('/v1/me/points/gifts',request=>pointsGifts.offers(request.memberId,service.now(devClock(request))));
  app.get<{Querystring:{cursor?:string}}>('/v1/me/points/redemptions',request=>pointsGifts.list(request.memberId,false,request.query));
  app.get<{Params:{id:string};Querystring:{version?:string}}>('/v1/me/points/redemptions/:id/tracking',(request,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return pointsGifts.tracking(request.memberId,request.params.id,request.query.version);
  });
  app.get<{Querystring:{cursor?:string;state?:string;memberId?:string;redemptionId?:string}}>('/v1/management/points/redemptions',request=>pointsGifts.list(request.memberId,true,request.query));
  app.post('/v1/me/points/redemptions',request=>pointsGifts.redeem(request.memberId,idempotencyKey(request),request.body,service.now(devClock(request))));
  app.get<{Params:{operationId:string}}>('/v1/me/points/commands/:operationId',request=>pointsGifts.commandReceipt(request.memberId,request.params.operationId));
  app.post<{Params:{operationId:string}}>('/v1/me/points/commands/:operationId/abandon',request=>pointsGifts.commandReceipt(request.memberId,request.params.operationId,true,service.now(devClock(request))));
  app.post<{Params:{id:string;action:string}}>('/v1/me/points/redemptions/:id/:action',request=>{
    if(!['cancel','receive','request_return'].includes(request.params.action))throw new DomainError('POINTS_GIFT_ACTION_INVALID','兑换操作无效',422);
    return pointsGifts.operate(request.memberId,request.params.id,idempotencyKey(request),request.params.action,request.body,service.now(devClock(request)));
  });
  app.get('/v1/management/points',async request=>{
    const view=await authority.projection(request.memberId);
    const has=(capability:string)=>view.capabilities.includes(capability as never);
    await authority.requireAny(request.memberId,['commerce.money.reconcile','commerce.product.manage','commerce.fulfillment.manage','community.moderate']);
    return {firstPurchaseReview:has('commerce.money.reconcile')?(await pool.query(`SELECT chosen.order_number AS "awardedOrder",
      earlier.order_number AS "earlierOrder",d.reason FROM member_points_first_purchase_discrepancy d
      JOIN commerce_order chosen ON chosen.id=d.awarded_order_id LEFT JOIN commerce_order earlier ON earlier.id=d.earlier_order_id
      ORDER BY chosen.created_at DESC,chosen.id,earlier.id LIMIT 100`)).rows:[],reconciliation:has('commerce.money.reconcile')?(await pool.query("SELECT member_id,projection_version,status,checked_at FROM member_points_wallet_check WHERE status='mismatch' ORDER BY checked_at LIMIT 100")).rows:[],defaultRules:clubRulesV2,policies:has('commerce.money.reconcile')?await memberPointsClub.policies(request.memberId):[],
      offers:has('commerce.product.manage')?(await pointsGifts.managementOffers(request.memberId)).items:[],
      redemptions:has('commerce.fulfillment.manage')?(await pointsGifts.list(request.memberId,true)).items:[]};
  });
  app.put<{Params:{productId:string}}>('/v1/management/points/products/:productId/multiplier',request=>pointsGifts.configureMultiplier(request.memberId,request.params.productId,request.body));
  app.post('/v1/management/points/policies',request=>memberPointsClub.proposePolicy(request.memberId,request.body,service.now(devClock(request))));
  app.post<{Params:{version:string}}>('/v1/management/points/policies/:version/approve',request=>memberPointsClub.approvePolicy(request.memberId,request.params.version,request.body,service.now(devClock(request))));
  app.post<{Params:{postId:string}}>('/v1/management/points/featured/:postId',request=>memberPointsClub.selectFeatured(request.memberId,request.params.postId,request.body,devClock(request)?service.now(devClock(request)):undefined));
  app.post<{Params:{id:string;action:string}}>('/v1/management/points/redemptions/:id/:action',request=>{
    if(!['ship','return_received'].includes(request.params.action))throw new DomainError('POINTS_GIFT_ACTION_INVALID','履约操作无效',422);
    return pointsGifts.operate(request.memberId,request.params.id,idempotencyKey(request),request.params.action,request.body,service.now(devClock(request)));
  });
  app.get("/v1/feed", async () => service.feed());
  app.get<{ Querystring: { limit?: string; cursor?: string } }>("/v1/feed/page", async request => service.feedPage(undefined, { ...(request.query.limit ? { limit: Number(request.query.limit) } : {}), ...(request.query.cursor ? { cursor: request.query.cursor } : {}) }));
  app.get<{ Params: { postId: string } }>("/v1/feed/:postId", async request => service.feedItem(request.params.postId));
  app.get<{ Params: { postId: string }; Querystring: { limit?: string; cursor?: string } }>("/v1/community/:postId", async request => community.read(request.params.postId, request.memberId, { ...(request.query.limit ? { limit: Number(request.query.limit) } : {}), ...(request.query.cursor ? { cursor: request.query.cursor } : {}) }));
  app.put<{ Params: { postId: string } }>("/v1/community/:postId/reaction", async request => community.reaction(request.params.postId, request.memberId, request.body as never));
  app.post<{ Params: { postId: string } }>("/v1/community/:postId/comments", async request => community.comment(request.params.postId, request.memberId, idempotencyKey(request), request.body as never));
  app.delete<{ Params: { postId: string; commentId: string } }>("/v1/community/:postId/comments/:commentId", async request => community.deleteComment(request.params.postId, request.memberId, request.params.commentId));
  app.put<{ Params: { postId: string; commentId: string } }>("/v1/community/:postId/comments/:commentId/like", async request => community.likeComment(request.params.postId, request.memberId, request.params.commentId, (request.body as { active?: unknown })?.active));
  app.post<{ Params: { postId: string; commentId: string } }>("/v1/admin/community/:postId/comments/:commentId/review", async request => community.review(request.params.postId, adminPrincipal(request, config), request.params.commentId, request.body as never, request.id));


  app.get("/v1/admin/reviews", async (request) => service.adminQueue(adminPrincipal(request, config), service.now(devClock(request))));
  app.post("/v1/admin/tester-enrollments", async (request) => service.enrollExperienceMember(adminPrincipal(request, config), request.body as never, service.now(devClock(request))));
  app.get("/v1/admin/publications", async (request) => service.adminPublicationQueue(adminPrincipal(request, config)));
  app.post<{ Params: { submissionId: string } }>("/v1/admin/submissions/:submissionId/review", async (request) => service.review(adminPrincipal(request, config), request.params.submissionId, idempotencyKey(request), request.body as never, service.now(devClock(request))));
  app.post<{ Params: { submissionId: string } }>("/v1/admin/submissions/:submissionId/publish", async (request) => service.publishSubmission(adminPrincipal(request, config), request.params.submissionId, idempotencyKey(request), request.body as never, service.now(devClock(request))));
  app.get("/v1/admin/points/actions", async (request) => service.listPointsActions(adminPrincipal(request, config)));
  app.get("/v1/admin/points/grants", async (request) => service.listPointsGrants(adminPrincipal(request, config)));
  app.post<{ Params: { grantId: string } }>("/v1/admin/points/grants/:grantId/actions", async (request) => service.requestPointsAction(adminPrincipal(request, config), request.params.grantId, idempotencyKey(request), request.body as never, service.now(devClock(request))));
  for (const decision of ["approve", "reject"] as const) {
    app.post<{ Params: { requestId: string } }>(`/v1/admin/points/actions/:requestId/${decision}`, async (request) => service.decidePointsAction(adminPrincipal(request, config), request.params.requestId, decision, idempotencyKey(request), request.body as never, service.now(devClock(request))));
  }
  app.get("/v1/admin/switches", async (request) => service.listEmergencySwitches(adminPrincipal(request, config)));
  app.get("/v1/admin/campaigns", async (request) => service.listCampaigns(adminPrincipal(request, config)));
  app.put<{ Params: { campaignId: string } }>("/v1/admin/campaigns/:campaignId", async (request) => service.updateCampaign(
    adminPrincipal(request, config), request.params.campaignId, idempotencyKey(request), request.body as never, service.now(devClock(request))
  ));
  app.get("/v1/admin/worker-backlog", async (request) => service.listWorkerBacklog(adminPrincipal(request, config)));
  app.put<{ Params: { key: EmergencySwitchKey } }>("/v1/admin/switches/:key", async (request) => service.setEmergencySwitch(adminPrincipal(request, config), request.params.key, idempotencyKey(request), request.body as { enabled: boolean; reason: string; expectedVersion: number }, service.now(devClock(request))));
  app.get("/v1/admin/worker-failures", async (request) => service.listWorkerFailures(adminPrincipal(request, config)));
  app.get("/v1/admin/runtime-metrics", async (request) => {
    await service.requireOperationsReader(adminPrincipal(request, config));
    return {...runtimeMetrics(pool),operations:await operationalSignals(pool)};
  });
  app.post<{ Params: { queue: WorkerQueue; itemId: string } }>("/v1/admin/worker-failures/:queue/:itemId/redrive", async (request) => service.redriveWorkerFailure(
    adminPrincipal(request, config),
    request.params.queue,
    request.params.itemId,
    idempotencyKey(request),
    request.body as { reason: string; expectedAttempts: number },
    service.now(devClock(request))
  ));

  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, config.database);
  const storage = createObjectStorage(config);
  const isolatedProtocol=isolatedPaymentProtocol(config,pool);
  // Validate pinned trust and assemble inert recovery lanes. A profile alone
  // grants neither outbound traffic nor callback processing.
  const formalProtocol=isolatedProtocol?undefined:formalPaymentProtocol(config,pool);
  const paymentProtocol=isolatedProtocol??formalProtocol;
  const app = await createApp({ config, pool, storage,
    returnWarehouse: configuredReturnWarehouse(process.env.AFTERSALE_RETURN_WAREHOUSE_JSON),
    ...(paymentProtocol?{paymentProtocol}:{}) });
  const shipping=process.env.RUN_BACKGROUND_WORKER==="true"?fulfillmentRuntime(config,pool):undefined;
  const shippingWorker=shipping?startWorkerLoop(async()=>{await shipping.runCycle();return false;},
    error=>app.log.error({event:"shipping_worker_tick_failed",...safeFailureFields(error)}),5000):null;
  const pickupChannel=process.env.RUN_BACKGROUND_WORKER==='true'?formalJdReturnPickup(config.env):undefined;
  const pickupWatch=pickupChannel?new AftersalePickup(pool,new DeliveryAddressService(pool,config),pickupChannel):null;
  const pickupWorker=pickupWatch?startWorkerLoop(async()=>{await pickupWatch.runCycle();return false;},
    error=>app.log.error({event:'jd_pickup_watch_failed',...safeFailureFields(error)}),30_000):null;
  const giftReceiptWorker=shipping?.giftWatch||shipping?.courierWatch?startWorkerLoop(async()=>{await shipping.runCarrierCycle();return false;},
    error=>app.log.error({event:"gift_receipt_watch_tick_failed",...safeFailureFields(error)}),60_000):null;
  const receiptWorker=shipping?startWorkerLoop(async()=>{await shipping.runReceiptCycle();return false;},
    error=>app.log.error({event:"receipt_watch_tick_failed",...safeFailureFields(error)}),60_000):null;
  const logisticsMessageWorker=shipping?startWorkerLoop(async()=>{await shipping.runMessageCycle();return false;},
    error=>app.log.error({event:"logistics_message_tick_failed",...safeFailureFields(error)}),60_000):null;
  const tradeWorker=shipping?startWorkerLoop(async()=>{await shipping.runTradeCycle();return false;},
    error=>app.log.error({event:'wechat_trade_tick_failed',...safeFailureFields(error)}),60_000):null;
  const worker = process.env.RUN_BACKGROUND_WORKER === "true"
    ? startBackgroundWorker(pool, storage, { ugcGoLiveGate: config.ugcGoLiveGate,privacyEnvironment:config.env,
      privacySyntheticExportKey:config.env==='test'?config.privacy.syntheticExportKey:null,accountClosure:new AccountClosure(
        config.privacy.suppressionDirectory,config.env==='production'?createCosSuppressionRemote(config):undefined),
      formalPrivacyConfig:config },
      (error) => app.log.error({ event: "worker_tick_failed", ...safeFailureFields(error) }))
    : null;
  const safetyWorker=process.env.RUN_BACKGROUND_WORKER==="true"
    ? startUgcSafetyLoop(new UgcSafetyService(pool,config,storage),config.media.ugcScanBaseUrl??'',
      error=>app.log.error({ event: "ugc_safety_tick_failed", ...safeFailureFields(error) })) : null;
  const activeProfile=config.commerce.simulatedPayment;
  const moneyWorker=process.env.RUN_BACKGROUND_WORKER==="true"&&paymentProtocol&&activeProfile
    ?startMoneyBackgroundWorker(paymentProtocol.inbox,paymentProtocol.refundInbox,
      new RefundCommandService(pool,new AuthorityService(pool,config.env),paymentProtocol.channel,
        paymentProtocol.refundInbox,{merchantId:activeProfile.merchantId,
          notifyUrl:paymentProtocol.refundNotifyUrl}),
      config.commerce.simulatedPayment?.transferSceneId&&paymentProtocol.transferNotifyUrl
        ?new SettlementCommandService(pool,new AuthorityService(pool,config.env),paymentProtocol.channel,
          config.env,{appId:config.commerce.simulatedPayment.appId,
            merchantId:config.commerce.simulatedPayment.merchantId,
            sceneId:config.commerce.simulatedPayment.transferSceneId,
            notifyUrl:paymentProtocol.transferNotifyUrl}):undefined,
      paymentProtocol.transferInbox,
      error=>app.log.error({ event: "money_worker_tick_failed", ...safeFailureFields(error) })) : null;
  const recoveryWorker=process.env.RUN_BACKGROUND_WORKER==="true"&&formalProtocol
    ?startFormalRecoveryWorker(config,pool,formalProtocol,error=>app.log.error({event:"formal_recovery_tick_failed",...safeFailureFields(error)})):null;
  app.addHook("onClose", async () => {
    // Close admission on every lane before awaiting any slow provider call.
    await Promise.all([pickupWorker?.stop(),shippingWorker?.stop(),receiptWorker?.stop(),giftReceiptWorker?.stop(),logisticsMessageWorker?.stop(),tradeWorker?.stop(),recoveryWorker?.stop(),moneyWorker?.stop(),safetyWorker?.stop(),worker?.stop()]);
    await pool.end();
  });
  const stop = () => void app.close().catch((error) => { app.log.error({ event: "shutdown_failed", ...safeFailureFields(error) }); process.exitCode = 1; });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const listenHost = process.env.API_LISTEN_HOST ?? "0.0.0.0";
  if (listenHost !== "0.0.0.0" && listenHost !== "127.0.0.1") throw new Error("CONFIG_INVALID:API_LISTEN_HOST");
  await app.listen({ port: config.port, host: listenHost });
}
