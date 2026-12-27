import type pg from "pg";
import { DomainError } from "@cisme/domain";
import { transaction, type DbClient } from "./db.js";
import { CommerceOrderService } from "./commerceOrders.js";
import { VerifiedPaymentInbox } from "./verifiedPaymentInbox.js";
import { WechatPayV3Client } from "./wechatPayV3.js";

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Attempt={id:string;order_id:string;out_trade_no:string;member_id:string;payer_openid:string;
  app_id:string;merchant_id:string;amount_cents:string;currency:string;expires_at:Date;
  state:"prepared"|"prepay_ready"|"unknown"|"closed"|"paid";prepay_id:string|null;
  request_lease_until:Date|null;request_lease_token:string|null;first_dispatch_started_at:Date|null};
type OrderAttempt=Attempt & {requires_split:boolean;profit_sharing:boolean;order_status:string;order_version:number;product_name:string|null;verified_payment:boolean};

function queryBoundPayment(channel:WechatPayV3Client,row:Attempt,inbox:Pick<VerifiedPaymentInbox,"queryOriginal">){
  const binding={appId:row.app_id,merchantId:row.merchant_id,outTradeNo:row.out_trade_no,
    totalCents:Number(row.amount_cents),currency:'CNY' as const,payerOpenid:row.payer_openid};
  return inbox.queryOriginal(channel,binding);
}

/** The channel must confirm the original number is closed before expiry can
 * release its inventory. Lost or inconsistent responses leave the order held. */
export async function reconcileExpiredPaymentAttempts(pool:pg.Pool,channel:WechatPayV3Client,
  inbox:Pick<VerifiedPaymentInbox,'queryOriginal'>,binding:{appId:string;merchantId:string},limit=4){
  for(let index=0;index<limit;index++){
    const row=await transaction(pool,async client=>{
      const candidate=(await client.query<{id:string}>(`
        SELECT p.id FROM commerce_payment_attempt p JOIN commerce_order o ON o.id=p.order_id
        WHERE o.status='pending_payment' AND o.transaction_source_kind='verified_commerce'
          AND p.app_id=$1 AND p.merchant_id=$2 AND p.out_trade_no=o.order_number AND p.member_id=o.member_id
          AND p.state IN ('unknown','prepay_ready') AND p.first_dispatch_started_at IS NOT NULL
          AND GREATEST(p.expires_at,o.expires_at)<=clock_timestamp()
          AND p.updated_at<=clock_timestamp()-interval '5 minutes'
          AND (p.request_lease_until IS NULL OR p.request_lease_until<=clock_timestamp())
          AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=o.id)
        ORDER BY p.updated_at,p.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,[binding.appId,binding.merchantId])).rows[0];
      if(!candidate)return null;
      return (await client.query<Attempt>(`UPDATE commerce_payment_attempt SET state='unknown',
        request_lease_token=gen_random_uuid(),request_lease_until=clock_timestamp()+interval '2 minutes',updated_at=clock_timestamp()
        WHERE id=$1 AND state IN ('unknown','prepay_ready')
          AND (request_lease_until IS NULL OR request_lease_until<=clock_timestamp())
        RETURNING *`,[candidate.id])).rows[0]??null;
    },'READ COMMITTED',1);
    if(!row)break;
    try{
      let observed=await queryBoundPayment(channel,row,inbox);
      if(observed.tradeState==='NOTPAY'){
        // A lost close response may still have closed the order or raced a payment.
        await channel.closeByMerchantOrderNumber(row.out_trade_no).catch(()=>{});
        observed=await queryBoundPayment(channel,row,inbox);
      }
      if(observed.tradeState==='CLOSED')await transaction(pool,async client=>{
        const order=await client.query(`SELECT 1 FROM commerce_order WHERE id=$1 AND status='pending_payment' FOR UPDATE`,[row.order_id]);
        if(!order.rowCount)return;
        const closed=await client.query(`UPDATE commerce_payment_attempt p SET state='closed',request_lease_until=NULL,updated_at=clock_timestamp()
          WHERE p.id=$1 AND p.request_lease_token=$2 AND p.state IN ('unknown','prepay_ready')
            AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=p.order_id)
          RETURNING p.id`,[row.id,row.request_lease_token]);
        if(closed.rowCount)await client.query(`INSERT INTO audit_log
          (principal_id,action,object_type,object_id,before_state,after_state,trace_id)
          VALUES('worker:order-expiry','commerce.payment_intent.channel_closed','commerce_payment_attempt',$1,$2,$3,$4)`,
          [row.order_id,{state:row.state},{state:'closed'},`payment-expiry:${row.request_lease_token}`]);
      },'READ COMMITTED',1);
    }catch(error){
      // A signed missing order after the dispatch fence is inconclusive.
      if(!(error instanceof DomainError&&error.code==='WECHAT_PAY_ORDER_NOT_FOUND'))throw error;
    }finally{
      await pool.query(`UPDATE commerce_payment_attempt SET request_lease_until=NULL
        WHERE id=$1 AND request_lease_token=$2 AND state IN ('unknown','prepay_ready')`,[row.id,row.request_lease_token]);
    }
  }
}

/** Test-environment orchestration over the same signed WeChat APIv3 wire
 * contract. No route can instantiate this without an isolated loopback channel. */
export class PaymentAttemptService{
  constructor(private readonly pool:pg.Pool,private readonly orders:CommerceOrderService,
    private readonly inbox:VerifiedPaymentInbox,private readonly channel:WechatPayV3Client,
    private readonly options:{appId:string;merchantId:string;notifyUrl:string;simulation?:boolean;guardSharingCutover?:boolean;authorizeSharingPayment?:()=>void}){}

  private async attempt(orderId:string,memberId:string):Promise<OrderAttempt>{
    if(!UUID.test(orderId))throw new DomainError("ORDER_ID_INVALID","订单编号无效",422);
    const row=(await this.pool.query<OrderAttempt>(`SELECT a.*,o.status AS order_status,o.version AS order_version,
      EXISTS(SELECT 1 FROM sharing_profit_order sp WHERE sp.order_id=o.id AND sp.channel='profit_sharing') AS profit_sharing,
      EXISTS(SELECT 1 FROM commission_order_snapshot s WHERE s.order_id=o.id
        AND s.program='sharing_officer' AND s.cash_merchandise_cents>0) AS requires_split,
      l.product_name,EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=o.id) AS verified_payment
      FROM commerce_payment_attempt a JOIN commerce_order o ON o.id=a.order_id
      LEFT JOIN LATERAL (SELECT product_name FROM commerce_order_line WHERE order_id=o.id ORDER BY line_number LIMIT 1) l ON true
      WHERE a.order_id=$1 AND a.member_id=$2 AND o.transaction_source_kind='verified_commerce'`,
      [orderId,memberId])).rows[0];
    if(!row)throw new DomainError("PAYMENT_ATTEMPT_NOT_FOUND","支付意图不存在",404);
    return row;
  }

  private ready(row:Attempt & Pick<OrderAttempt,"order_version">){
    if(!row.prepay_id)throw new DomainError("PAYMENT_PREPAY_MISSING","预支付标识暂不可用",409);
    return {orderId:row.order_id,orderVersion:row.order_version,state:"prepay_ready" as const,
      simulation:this.options.simulation??true,expiresAt:row.expires_at.toISOString(),
      requestPayment:this.channel.miniProgramPaymentParams(row.app_id,row.prepay_id)};
  }

  private async queryAttempt(row:Attempt){
    return queryBoundPayment(this.channel,row,this.inbox);
  }

  private async audit(client:DbClient|pg.Pool,actor:string,action:string,orderId:string,
    before:Record<string,unknown>,after:Record<string,unknown>,traceId:string){
    await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,before_state,after_state,trace_id)
      VALUES($1,$2,'commerce_payment_attempt',$3,$4,$5,$6)`,[actor,action,orderId,before,after,traceId]);
  }

  async prepare(memberId:string|undefined,principalId:string|undefined,orderId:string,traceId:string){
    if(!memberId||!principalId)throw new DomainError("AUTH_REQUIRED","请先登录后继续",401);
    const current=await this.attempt(orderId,memberId);
    if(current.app_id!==this.options.appId||current.merchant_id!==this.options.merchantId)
      throw new DomainError("PAYMENT_ATTEMPT_CONFIG_MISMATCH","支付意图配置不一致",409);
    if(current.order_status!=="pending_payment"||current.state==="paid"||current.state==="closed")
      throw new DomainError("PAYMENT_ORDER_NOT_PENDING","订单已不在待支付状态",409);
    if(current.verified_payment)return {orderId,state:"verified_pending" as const,simulation:this.options.simulation??true};
    if(current.expires_at<=new Date())throw new DomainError("PAYMENT_ORDER_EXPIRED","订单支付时间已结束",409);
    // Never return a cached unmarked JSAPI payment either. Payment recovery
    // and notifications still reconcile previously dispatched attempts.
    if(this.options.guardSharingCutover&&current.requires_split&&!current.profit_sharing)
      throw new DomainError('SHARING_CHECKOUT_CHANGED','推广订单结算规则已更新，请核对支付结果后重新下单',409);
    // A marked prepay can outlive a revoked merchant grant. Never return
    // cached JSAPI parameters while paused. Preserve original-order queries.
    const checkSplit=()=>{
      if(!current.profit_sharing)return;
      if(!this.options.authorizeSharingPayment)
        throw new DomainError('SHARING_TERMS_UNAVAILABLE','推广订单结算暂不可用',503);
      this.options.authorizeSharingPayment();
    };
    if(current.state!=='unknown')checkSplit();
    if(current.state==="prepay_ready")return this.ready(current);
    const claim=await transaction(this.pool,async client=>{
      const prior=(await client.query<{state:Attempt["state"]}>(`SELECT state FROM commerce_payment_attempt
        WHERE id=$1 AND state IN ('prepared','unknown')
          AND (request_lease_until IS NULL OR request_lease_until<clock_timestamp()) FOR UPDATE`,[current.id])).rows[0];
      if(!prior)return undefined;
      const next=(await client.query<Attempt>(`UPDATE commerce_payment_attempt SET state='unknown',
        request_lease_until=clock_timestamp()+interval '20 seconds',request_lease_token=gen_random_uuid(),
        updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[current.id])).rows[0];
      if(!next)throw new DomainError("PAYMENT_ATTEMPT_IN_PROGRESS","支付意图已被其他处理者接管",409);
      await this.audit(client,principalId,"commerce.payment_intent.claim",orderId,
        {state:prior.state},{state:"unknown"},traceId);
      return {next,priorState:prior.state};
    });
    if(!claim)throw new DomainError("PAYMENT_ATTEMPT_IN_PROGRESS","支付意图正在处理，请稍后刷新",409);
    const claimed=claim.next;
    try{
      // An unknown prepay may already have reached the channel. A temporary
      // missing response does not prove the original number was never sent.
      if(claim.priorState==="unknown"){
        let queried;
        try{queried=await this.queryAttempt(current);}
        catch(error){
          if(!(error instanceof DomainError&&error.code==="WECHAT_PAY_ORDER_NOT_FOUND"))throw error;
        }
        if(queried){
          if(queried.receipt){
            await this.audit(this.pool,principalId,"commerce.payment_intent.query_verified",orderId,
              {state:"unknown"},{state:"verified_pending",inboxId:queried.receipt.inboxId},traceId);
            return {orderId,state:"verified_pending" as const,simulation:this.options.simulation??true};
          }
          if(queried.tradeState==="CLOSED"){
            await transaction(this.pool,async client=>{
              const closed=await client.query(`UPDATE commerce_payment_attempt p SET state='closed',request_lease_until=NULL,
                updated_at=clock_timestamp() WHERE id=$1 AND state='unknown' AND request_lease_token=$2
                AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=p.order_id)`,
                [current.id,claimed.request_lease_token]);
              if(closed.rowCount)await this.audit(client,principalId,"commerce.payment_intent.channel_closed",orderId,
                {state:"unknown"},{state:"closed"},traceId);
            });
            throw new DomainError("PAYMENT_CHANNEL_CLOSED","渠道订单已关闭",409);
          }
          if(queried.tradeState!=="NOTPAY")
            throw new DomainError("PAYMENT_CHANNEL_UNRESOLVED","渠道支付状态待确认，请稍后重查",409);
        }
        if(claimed.first_dispatch_started_at)
          throw new DomainError("PAYMENT_ORIGINAL_QUERY_REQUIRED","原支付单可能已发送，须沿原号核对",409);
      }
      const description=current.product_name?.trim();
      if(!description)throw new DomainError("PAYMENT_PRODUCT_DESCRIPTION_MISSING","订单商品信息不完整，请联系客服核对",409);
      const marked=await transaction(this.pool,async client=>{
        const active=await client.query("SELECT 1 FROM member WHERE id=$1 AND status='active' FOR SHARE",[memberId]);
        if(!active.rowCount)throw new DomainError('MEMBER_NOT_ACTIVE','账号暂不可发起支付',403);
        // Serialize the dispatch decision with local cancellation. A stale
        // initial read must never send a new prepay after inventory is freed.
        const order=await client.query(`SELECT 1 FROM commerce_order WHERE id=$1 AND member_id=$2
          AND status='pending_payment' FOR UPDATE`,[orderId,memberId]);
        if(!order.rowCount)throw new DomainError('PAYMENT_ORDER_NOT_PENDING','订单已不在待支付状态',409);
        if((await client.query("SELECT 1 FROM commission_payment_inbox WHERE order_id=$1 LIMIT 1",[orderId])).rowCount)
          throw new DomainError("PAYMENT_ALREADY_SUCCEEDED","微信已确认付款，订单正在核对",409);
        checkSplit();
        return client.query(`UPDATE commerce_payment_attempt SET
          first_dispatch_started_at=clock_timestamp() WHERE id=$1 AND state='unknown'
          AND request_lease_token=$2 AND first_dispatch_started_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,
          [claimed.id,claimed.request_lease_token]);
      });
      if(!marked.rowCount)throw new DomainError("PAYMENT_ATTEMPT_IN_PROGRESS","支付任务已被其他处理者接管",409);
      // This committed marker precedes the HTTP request. A crashed response
      // cannot make a later caller infer that prepay was never sent.
      const prepay=await this.channel.createJsapiPrepay({appId:claimed.app_id,outTradeNo:claimed.out_trade_no,
        payerOpenid:claimed.payer_openid,totalCents:Number(claimed.amount_cents),
        ...(current.profit_sharing?{profitSharing:true}:{}),
        description,notifyUrl:this.options.notifyUrl,
        expiresAt:claimed.expires_at});
      const saved=await transaction(this.pool,async client=>{
        const next=(await client.query<Attempt>(`UPDATE commerce_payment_attempt SET state='prepay_ready',
          prepay_id=$2,request_lease_until=NULL,updated_at=clock_timestamp()
          WHERE id=$1 AND state='unknown' AND request_lease_token=$3 RETURNING *`,
          [claimed.id,prepay.prepayId,claimed.request_lease_token])).rows[0];
        if(next)await this.audit(client,principalId,"commerce.payment_intent.prepay_ready",orderId,
          {state:"unknown"},{state:"prepay_ready"},traceId);
        return next;
      });
      if(!saved)throw new DomainError("PAYMENT_ATTEMPT_CONFLICT","支付意图状态已变化，请刷新",409);
      checkSplit();
      return this.ready({...saved,order_version:current.order_version});
    }catch(error){
      await this.pool.query(`UPDATE commerce_payment_attempt SET request_lease_until=NULL,
        updated_at=clock_timestamp() WHERE id=$1 AND state='unknown'
          AND request_lease_token=$2`,[claimed.id,claimed.request_lease_token]);
      throw error;
    }
  }

  async refresh(memberId:string|undefined,principalId:string|undefined,orderId:string,traceId:string){
    if(!memberId||!principalId)throw new DomainError("AUTH_REQUIRED","请先登录后继续",401);
    const current=await this.attempt(orderId,memberId);
    if(current.order_status==="paid")return {orderId,state:"paid" as const,simulation:this.options.simulation??true};
    if(current.verified_payment)return {orderId,state:"verified_pending" as const,simulation:this.options.simulation??true};
    if(current.order_status!=="pending_payment")return {orderId,state:current.order_status,simulation:this.options.simulation??true};
    const queried=await this.queryAttempt(current);
    if(queried.receipt){
      await this.audit(this.pool,principalId,"commerce.payment_intent.refresh_verified",orderId,
        {state:current.state},{state:"verified_pending",inboxId:queried.receipt.inboxId},traceId);
      return {orderId,state:"verified_pending" as const,inboxId:queried.receipt.inboxId,simulation:this.options.simulation??true};
    }
    return {orderId,state:queried.tradeState.toLowerCase(),simulation:this.options.simulation??true};
  }

  async cancel(memberId:string|undefined,principalId:string|undefined,orderId:string,
    key:string,input:Record<string,unknown>,traceId:string){
    if(!memberId)throw new DomainError("AUTH_REQUIRED","请先登录后继续",401);
    const current=await this.attempt(orderId,memberId);
    if(current.order_status!=="pending_payment")
      throw new DomainError("ORDER_NOT_CANCELLABLE","当前订单状态不可取消",409);
    if(current.verified_payment)
      throw new DomainError("PAYMENT_ALREADY_SUCCEEDED","微信已确认付款，订单正在核对",409);
    let state:string;
    try{state=(await this.queryAttempt(current)).tradeState;}
    catch(error){
      if(error instanceof DomainError&&error.code==="WECHAT_PAY_ORDER_NOT_FOUND"&&current.state==="prepared")
        state="ORDER_NOT_EXIST";
      else throw error;
    }
    if(state==="NOTPAY"){
      // A lost close response or a concurrent successful payment still
      // requires a signed read of the original order before any local change.
      await this.channel.closeByMerchantOrderNumber(current.out_trade_no).catch(()=>{});
      state=(await this.queryAttempt(current)).tradeState;
    }
    if(state==="SUCCESS"){
      throw new DomainError("PAYMENT_ALREADY_SUCCEEDED","微信已确认付款，订单正在核对",409);
    }
    if(state!=="CLOSED"&&state!=="ORDER_NOT_EXIST")
      throw new DomainError("PAYMENT_CHANNEL_UNRESOLVED","渠道支付状态待确认，不释放库存",409);
    // Keep the local close and inventory release in one database transaction.
    // A failed version check leaves the channel CLOSED and the attempt retryable.
    return this.orders.cancel(memberId,principalId,orderId,key,input,traceId,undefined,
      {attemptId:current.id,channelState:state});
  }
}
