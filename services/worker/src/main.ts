import {SharingOfficerTransferBills,SharingProfitBills} from '../../api/src/sharingProfitBill.js';
import {stageHistoricalTransfers} from '../../api/src/sharingOfficerTransferChannel.js';
import {SharingProfitWorker} from '../../api/src/sharingProfit.js';
import {hasSharingOrderAttributionGap} from "../../api/src/sharingOfficerOrderAttribution.js";
import {releaseSharingCommissions} from "../../api/src/sharingOfficer.js";
import {assessSharingV2Performance,reconcilePaidCustomers} from "../../api/src/sharingOfficerV2.js";
import { hasOfficerSupplement, loadConfig, type AppConfig } from "@cisme/config";
import type pg from "pg";
import { createPool } from "../../api/src/db.js";
import { createObjectStorage } from "../../api/src/storage.js";
import { startBackgroundWorker } from "./jobs.js";
import { startMoneyBackgroundWorker } from "./moneyJobs.js";
import { formalPaymentProtocol } from "../../api/src/formalPaymentProtocol.js";
import { startFormalRecoveryWorker } from "./formalRecovery.js";
import { isolatedPaymentProtocol } from "../../api/src/isolatedPaymentProtocol.js";
import { RefundCommandService } from "../../api/src/refundCommand.js";
import { AuthorityService } from "../../api/src/authority.js";
import { SettlementCommandService } from "../../api/src/settlementCommand.js";
import { safeFailureFields } from "../../api/src/observability.js";
import {startKuaidi100} from './kuaidi100Sync.js';
import { fulfillmentRuntime } from "../../api/src/fulfillmentRuntime.js";
import { AftersalePickup } from "../../api/src/aftersalePickup.js";
import { DeliveryAddressService } from "../../api/src/deliveryAddress.js";
import { formalJdReturnPickup } from "../../api/src/jdReturnPickup.js";
import { startWorkerLoop } from "./loop.js";
import { startWdt } from "./wangdianRuntime.js";
import { AccountClosure } from "../../api/src/accountClosure.js";
import { createCosSuppressionRemote } from "../../api/src/accountClosureRemote.js";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandaloneUgcSafety } from './ugcSafety.js';
export { processOutboxBatch, processMediaCleanup, sweepExpired, WORKER_MAX_ATTEMPTS } from "./jobs.js";
export { expirePendingOrders } from "../../api/src/commerceOrders.js";

/** All money paths share the worker's migration fence and drain on shutdown.
 * Supplemental enrollment never runs inside the ordinary split queue. */
export function startSharingPayments(config:AppConfig,pool:pg.Pool,protocol:ReturnType<typeof formalPaymentProtocol>){
  const profile=config.commerce.formalProtocol;
  if(!protocol||!profile||!config.wechatProfitSharing)return;
  const supplement=hasOfficerSupplement(config.wechatOfficerTransfer)?protocol.supplementGateway:undefined;
  const enrollmentWorker=supplement&&config.wechatOfficerTransfer?.enabled
    ?startWorkerLoop(async()=>{
      supplement.authorize();
      await stageHistoricalTransfers(pool,config,profile,supplement);
      return false;
    },error=>console.error('CISME_OFFICER_SUPPLEMENT_ENROLLMENT_FAILED',safeFailureFields(error)),5*60_000):null;
  // Query and reconcile previously submitted bills even when enrollment and writes are paused.
  const transferBills=supplement?new SharingOfficerTransferBills(pool,config,profile.merchantId,supplement.channel):null;
  const transferBillWorker=transferBills?startWorkerLoop(async()=>{
    if(!protocol.authorizeCommerce)return false;
    protocol.authorizeCommerce('officer.transfer.query');
    return transferBills.runOne();
  },error=>console.error('CISME_OFFICER_SUPPLEMENT_BILL_FAILED',safeFailureFields(error)),15*60_000):null;
  const profitProcessor=new SharingProfitWorker(pool,config,profile,protocol.channel,supplement);
  // One signed query per tick. The database throttles each conflicted bill
  // across workers and restarts. Never feed a terminal row back into runOne.
  const conflictWorker=supplement?startWorkerLoop(async()=>{
    if(!protocol.authorizeCommerce)return false;
    protocol.authorizeCommerce('officer.transfer.query');
    await profitProcessor.recheckTransferConflict();
    return false;
  },error=>console.error('CISME_OFFICER_SUPPLEMENT_CONFLICT_FAILED',safeFailureFields(error)),5*60_000):null;
  const profitWorker=startWorkerLoop(()=>profitProcessor.runOne(),
    error=>console.error('CISME_SHARING_PROFIT_FAILED',safeFailureFields(error)),5000);
  const profitBills=new SharingProfitBills(pool,config,profile.merchantId,protocol.channel);
  const billWorker=startWorkerLoop(async()=>{
    // Guard the database claim too. The HTTP transport rechecks the live
    // approval immediately before dispatch, including after a rotation.
    if(!protocol.authorizeCommerce)return false;
    protocol.authorizeCommerce('profitsharing.query');
    return profitBills.runOne();
  },
    error=>console.error('CISME_SHARING_BILL_FAILED',safeFailureFields(error)),15*60_000);
  return {async stop(){await Promise.all([
    enrollmentWorker?.stop(),transferBillWorker?.stop(),conflictWorker?.stop(),billWorker.stop(),profitWorker.stop()
  ]);}};
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, config.database);
  const storage = createObjectStorage(config);
  if(config.env==='production'&&!config.privacy.suppressionDirectory)
    throw new Error('FAIL_CLOSED:PRIVACY_SUPPRESSION_DIR_REQUIRED');
  const accountClosure=new AccountClosure(config.privacy.suppressionDirectory,
    config.env==='production'?createCosSuppressionRemote(config):undefined);
  await accountClosure.replay(pool);
  const safetyWorker=startStandaloneUgcSafety(config,pool,storage,
    error=>console.error('CISME_UGC_SAFETY_TICK_FAILED',safeFailureFields(error)));
  const shipping=fulfillmentRuntime(config,pool);
  const carrierTracking=startKuaidi100(config,pool,shipping?.sync,process.env.CISME_KUAIDI100_PROFILE_FILE);
  const warehouse=startWdt(config,pool,shipping?.service,process.env.CISME_WANGDIAN_PROFILE_FILE,shipping?.verifyWarehousePayment);
  const shippingWorker=shipping?startWorkerLoop(async()=>{await shipping.runCycle();return false;},
    error=>console.error('CISME_SHIPPING_WORKER_FAILED',safeFailureFields(error)),5000):null;
  const pickupChannel=formalJdReturnPickup(config.env);
  const pickupWatch=pickupChannel?new AftersalePickup(pool,new DeliveryAddressService(pool,config),pickupChannel):null;
  const pickupWorker=pickupWatch?startWorkerLoop(async()=>{await pickupWatch.runCycle();return false;},
    error=>console.error('CISME_JD_PICKUP_WATCH_FAILED',safeFailureFields(error)),30_000):null;
  const giftReceiptWorker=shipping?.giftWatch||shipping?.courierWatch?startWorkerLoop(async()=>{await shipping.runCarrierCycle();return false;},
    error=>console.error('CISME_GIFT_RECEIPT_WATCH_FAILED',safeFailureFields(error)),60_000):null;
  const receiptWorker=shipping?startWorkerLoop(async()=>{await shipping.runReceiptCycle();return false;},
    error=>console.error('CISME_RECEIPT_WATCH_FAILED',safeFailureFields(error)),60_000):null;
  const logisticsMessageWorker=shipping?startWorkerLoop(async()=>{await shipping.runMessageCycle();return false;},
    error=>console.error('CISME_LOGISTICS_MESSAGE_FAILED',safeFailureFields(error)),60_000):null;
  const tradeWorker=shipping?startWorkerLoop(async()=>{await shipping.runTradeCycle();return false;},
    error=>console.error('CISME_WECHAT_TRADE_FAILED',safeFailureFields(error)),60_000):null;
  let sharingGapReported=false;
  const sharingWorker=startWorkerLoop(async()=>{
    try{
      const gap=await hasSharingOrderAttributionGap(pool);
      if(gap&&!sharingGapReported)console.error('CISME_SHARING_ORDER_ATTRIBUTION_GAP');
      sharingGapReported=gap;
    }catch(error){console.error('CISME_SHARING_ATTRIBUTION_AUDIT_FAILED',safeFailureFields(error));}
    await reconcilePaidCustomers(pool);
    await releaseSharingCommissions(pool);
    await assessSharingV2Performance(pool);
    return false;
  },
    error=>console.error('CISME_SHARING_RELEASE_FAILED',safeFailureFields(error)),60_000);
  let lastHeartbeat=0;
  const heartbeatPath=join(tmpdir(),'cisme-worker-heartbeat.json');
  const recordWorkerCycle=async()=>{
    if(Date.now()-lastHeartbeat<10_000)return;
    const temporary=`${heartbeatPath}.${process.pid}.tmp`;
    await writeFile(temporary,JSON.stringify({completedAtUtc:new Date().toISOString()})+'\n',{mode:0o600});
    await rename(temporary,heartbeatPath);
    lastHeartbeat=Date.now();
  };
  const worker = startBackgroundWorker(pool, storage, { ugcGoLiveGate: config.ugcGoLiveGate,privacyEnvironment:config.env,
    privacySyntheticExportKey:config.env==='test'?config.privacy.syntheticExportKey:null,
    formalPrivacyConfig:config,accountClosure },
    (error) => console.error("CISME_WORKER_TICK_FAILED", safeFailureFields(error)),recordWorkerCycle);
  const isolatedProtocol=isolatedPaymentProtocol(config,pool);
  const formalProtocol=isolatedProtocol?undefined:formalPaymentProtocol(config,pool);
  const paymentProtocol=isolatedProtocol??formalProtocol;
  const moneyWorker=paymentProtocol&&config.commerce.simulatedPayment
    ?startMoneyBackgroundWorker(paymentProtocol.inbox,paymentProtocol.refundInbox,
      new RefundCommandService(pool,new AuthorityService(pool,config.env),paymentProtocol.channel,
        paymentProtocol.refundInbox,{merchantId:config.commerce.simulatedPayment.merchantId,
          notifyUrl:paymentProtocol.refundNotifyUrl}),
      config.commerce.simulatedPayment.transferSceneId&&paymentProtocol.transferNotifyUrl
        ?new SettlementCommandService(pool,new AuthorityService(pool,config.env),paymentProtocol.channel,
          config.env,{appId:config.commerce.simulatedPayment.appId,
            merchantId:config.commerce.simulatedPayment.merchantId,
            sceneId:config.commerce.simulatedPayment.transferSceneId,
            notifyUrl:paymentProtocol.transferNotifyUrl}):undefined,
      paymentProtocol.transferInbox,
      error=>console.error("CISME_MONEY_WORKER_TICK_FAILED",safeFailureFields(error))):null;
  const sharingPayments=startSharingPayments(config,pool,formalProtocol);
  const recoveryWorker=formalProtocol
    ?startFormalRecoveryWorker(config,pool,formalProtocol,error=>console.error("CISME_FORMAL_RECOVERY_FAILED",safeFailureFields(error))):null;
  const stop = async () => {
    await Promise.all([warehouse?.stop(),carrierTracking?.stop()]);
    await Promise.all([sharingPayments?.stop(),pickupWorker?.stop(),shippingWorker?.stop(),receiptWorker?.stop(),giftReceiptWorker?.stop(),logisticsMessageWorker?.stop(),tradeWorker?.stop(),recoveryWorker?.stop(),moneyWorker?.stop(),safetyWorker?.stop(),sharingWorker.stop(),worker.stop()]);
    await pool.end();
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
}
