import type pg from 'pg';
import type { AppConfig } from '@cisme/config';
import { startWorkerLoop } from './loop.js';
import { formalPaymentProtocol } from '../../api/src/formalPaymentProtocol.js';
import { RefundCommandService } from '../../api/src/refundCommand.js';
import { AuthorityService } from '../../api/src/authority.js';
import { expirePendingOrders } from '../../api/src/commerceOrders.js';
import { reconcileExpiredPaymentAttempts } from '../../api/src/paymentAttempt.js';

/** Missing/expired independent grants skip their own lane, not other lanes. */
export async function runFormalRecoveryCycle(lanes:Array<{authorize:()=>unknown;run:()=>Promise<unknown>}>){
  const results=[];
  for(const lane of lanes){
    try{lane.authorize();}catch{results.push({status:'not_authorized'});continue;}
    try{await lane.run();results.push({status:'processed'});}
    catch{results.push({status:'failed'});}
  }
  return results;
}
/** A configured command lane still rechecks the live grant before every batch;
 * the channel separately checks it before every outbound refund submission.
 * Callback/query recovery continues when new-money authority is absent. */
export function formalRefundSubmissionLane(protocol:Pick<NonNullable<ReturnType<typeof formalPaymentProtocol>>,'authorizeCommerce'>,
  refunds:Pick<RefundCommandService,'processDue'>){
  return {authorize:()=>{
    if(!protocol.authorizeCommerce)throw new Error('FORMAL_REFUND_SUBMISSION_NOT_AUTHORIZED');
    protocol.authorizeCommerce('refund.submit');
  },run:()=>refunds.processDue(20)};
}

// The submission path already queries before creating or retrying a refund.
// When writes are paused, only an independently authorized signed GET may
// recover an interrupted dispatch. Never fall back after a failed run.
export function formalRefundRecoveryLane(
  protocol:Pick<NonNullable<ReturnType<typeof formalPaymentProtocol>>,'authorizeCommerce'|'authorizeRecovery'>,
  refunds:Pick<RefundCommandService,'processDue'|'reconcileDispatched'>
){
  const submission=formalRefundSubmissionLane(protocol,refunds);
  return {authorize:()=>protocol.authorizeRecovery('refund.query'),run:()=>{
    try{submission.authorize();}
    catch{return refunds.reconcileDispatched(20);}
    return submission.run();
  }};
}
export function startFormalRecoveryWorker(config:AppConfig,pool:pg.Pool,
  protocol:NonNullable<ReturnType<typeof formalPaymentProtocol>>,onError:(error:unknown)=>void){
  const profile=config.commerce.formalProtocol!;
  const refunds=new RefundCommandService(pool,new AuthorityService(pool,config.env),protocol.channel,
    protocol.refundInbox,{merchantId:profile.merchantId,notifyUrl:profile.refundNotifyUrl});
  return startWorkerLoop(async()=>{
    const results=await runFormalRecoveryCycle([
      {authorize:()=>protocol.authorizeRecovery('payment.callback'),run:()=>protocol.inbox.processPending(20)},
      {authorize:()=>protocol.authorizeRecovery('refund.callback'),run:()=>protocol.refundInbox.processPending(20)},
      {authorize:()=>protocol.authorizeRecovery('refund.query'),run:()=>refunds.reconcileAccepted(20)},
      {authorize:()=>protocol.authorizeRecovery('payment.query'),
        run:()=>protocol.inbox.reconcileIncompleteAmounts(protocol.channel)},
      {authorize:()=>protocol.authorizeRecovery('payment.query'),
        run:()=>reconcileExpiredPaymentAttempts(pool,protocol.channel,protocol.inbox,profile)},
      {authorize:()=>{},run:()=>expirePendingOrders(pool,new Date(),20,true)},
      formalRefundRecoveryLane(protocol,refunds)
    ]);
    if(results.some(r=>r.status==='failed'))onError(new Error('FORMAL_RECOVERY_LANE_FAILED'));
    return false;
  },onError,5000);
}
