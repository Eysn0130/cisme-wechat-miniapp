import { DomainError } from '@cisme/domain';
import { boundedWechatJson } from './boundedWechatJson.js';
import { dependencySignal } from './operationBudget.js';

/** PRD §8.2 / WX-PAY-MAKE-01. A shipping observation is not a local
 * payment, carrier-delivery, receipt or after-sales terminal fact. */
export type ShippingBinding = Readonly<{
  merchantId: string; merchantOrderNumber: string; transactionId: string;
  payerOpenid: string; payerTotalCents: number;
  verifiedDiscount?: Readonly<{paymentTotalCents:number;discountCents:number}>;
}>;
export type NoCourierDelivery = 'local_delivery' | 'pickup';
export type UnifiedParcel = Readonly<{
  deliveryMethod?: undefined; trackingNumber: string; carrierCode: string; description: string;
  receiverContactMasked?: string;
}> | Readonly<{
  deliveryMethod: NoCourierDelivery; description: string;
  trackingNumber?: never; carrierCode?: never; receiverContactMasked?: never;
}>;
const logisticsTypes = { local_delivery: 2, pickup: 4 } as const;
export type ShippingObservation = {
  decision: 'matched' | 'not_uploaded' | 'conflict';
  platformOrderState: number;
  inComplaint: boolean;
};
/** A get_order result is a platform observation, never a local delivery or
 * settlement fact. Unknown future state values remain unknown. */
export type ReceiptObservation = { platformOrderState: number; inComplaint: boolean };
type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('WECHAT_SHIPPING_RESPONSE_INVALID', 502);
  return value as JsonObject;
}
function fail(code: string, status = 422): never {
  throw new DomainError(code, '发货信息需核对；请保留原操作记录，不要重复发货', status);
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && Buffer.byteLength(value) <= max && !/[\u0000-\u001f\u007f]/u.test(value);
}
export function validateShippingBinding(binding: ShippingBinding): void {
  if (!/^\d{6,20}$/.test(binding.merchantId) || !/^[A-Za-z0-9_*-]{1,32}$/.test(binding.merchantOrderNumber)
    || !text(binding.transactionId, 64) || !text(binding.payerOpenid, 128)
    || !Number.isSafeInteger(binding.payerTotalCents) || binding.payerTotalCents < 0)
    fail('WECHAT_SHIPPING_BINDING_INVALID');
  const proof=binding.verifiedDiscount;
  if(proof!==undefined&&(!proof||!Number.isSafeInteger(proof.paymentTotalCents)||
    !Number.isSafeInteger(proof.discountCents)||proof.discountCents<=0||
    proof.paymentTotalCents-binding.payerTotalCents!==proof.discountCents))
    fail('WECHAT_SHIPPING_BINDING_INVALID');
}

// For a verified coupon, get_order can echo the original payment total.
// Never use this observation as the customer's cash, refund or commission basis.
function matchesShippingAmount(amount:unknown,binding:ShippingBinding):boolean {
  return amount===binding.payerTotalCents||
    (binding.verifiedDiscount!==undefined&&amount===binding.verifiedDiscount.paymentTotalCents);
}
function validateParcel(parcel: UnifiedParcel): void {
  if (!text(parcel.description, 480) || Array.from(parcel.description).length > 120)
    fail('WECHAT_SHIPPING_PARCEL_INVALID');
  if (parcel.deliveryMethod !== undefined) {
    if ((parcel.deliveryMethod !== 'local_delivery' && parcel.deliveryMethod !== 'pickup')
      || parcel.trackingNumber !== undefined || parcel.carrierCode !== undefined || parcel.receiverContactMasked !== undefined)
      fail('WECHAT_SHIPPING_PARCEL_INVALID');
    return;
  }
  if (!text(parcel.trackingNumber, 128) || !text(parcel.carrierCode, 128))
    fail('WECHAT_SHIPPING_PARCEL_INVALID');
  if (parcel.receiverContactMasked !== undefined
    && (!/^\*{4}\d{4}$/.test(parcel.receiverContactMasked))) fail('WECHAT_SHIPPING_CONTACT_NOT_MASKED');
  if (parcel.carrierCode === 'SF' && !parcel.receiverContactMasked) fail('WECHAT_SHIPPING_CONTACT_REQUIRED');
}
export function unifiedShippingPayload(binding: ShippingBinding, parcel: UnifiedParcel, uploadTime: string) {
  validateShippingBinding(binding); validateParcel(parcel);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(uploadTime)
    || !Number.isFinite(Date.parse(uploadTime)) || new Date(uploadTime).toISOString() !== uploadTime)
    fail('WECHAT_SHIPPING_UPLOAD_TIME_INVALID');
  return {
    order_key: { order_number_type: 2, transaction_id: binding.transactionId },
    logistics_type: parcel.deliveryMethod ? logisticsTypes[parcel.deliveryMethod] : 1, delivery_mode: 1,
    shipping_list: [parcel.deliveryMethod ? { item_desc: parcel.description } : {
      tracking_no: parcel.trackingNumber, express_company: parcel.carrierCode,
      item_desc: parcel.description, ...(parcel.receiverContactMasked
        ? { contact: { receiver_contact: parcel.receiverContactMasked } } : {}) }],
    upload_time: uploadTime, payer: { openid: binding.payerOpenid }
  };
}

/** Check all payment identity fields before interpreting shipping state. No
 * upstream body, OpenID, tracking number or contact is retained in the result. */
export function shippingObservation(raw: unknown, binding: ShippingBinding, parcel: UnifiedParcel): ShippingObservation {
  validateShippingBinding(binding); validateParcel(parcel);
  const order = object(raw);
  if (order.transaction_id !== binding.transactionId || order.merchant_id !== binding.merchantId
    || order.merchant_trade_no !== binding.merchantOrderNumber || order.openid !== binding.payerOpenid
    || (order.sub_merchant_id !== undefined && order.sub_merchant_id !== '')
    || ![1, 2, 3, 4, 5, 6].includes(Number(order.order_state)) || typeof order.order_state !== 'number'
    || typeof order.in_complaint !== 'boolean') fail('WECHAT_SHIPPING_ORDER_BINDING_MISMATCH', 502);
  // The amount can lag on a discounted order. Only another read can resolve
  // this discrepancy, never an upload with an unverified total.
  if(!matchesShippingAmount(order.paid_amount,binding))fail('WECHAT_SHIPPING_AMOUNT_UNVERIFIED',502);
  const result = { platformOrderState: order.order_state, inComplaint: order.in_complaint };
  if (order.order_state === 5 || order.in_complaint) return { ...result, decision: 'conflict' };
  const shipping = order.shipping === undefined ? undefined : object(order.shipping);
  if (order.order_state === 1) return { ...result, decision: emptyShipment(shipping) ? 'not_uploaded' : 'conflict' };
  if (!shipping) return { ...result, decision: 'conflict' };
  const parcels = shipping.shipping_list;
  const logisticsType = parcel.deliveryMethod ? logisticsTypes[parcel.deliveryMethod] : 1;
  if (shipping.delivery_mode !== 1 || shipping.logistics_type !== logisticsType || shipping.finish_shipping !== true
    || !Number.isInteger(shipping.finish_shipping_count) || Number(shipping.finish_shipping_count) < 1
    || Number(shipping.finish_shipping_count) > 2) return { ...result, decision: 'conflict' };
  if (parcel.deliveryMethod) {
    // Non-courier uploads may be returned with the goods description and no waybill entry.
    if ((shipping.goods_desc !== undefined && shipping.goods_desc !== '' && shipping.goods_desc !== parcel.description)
      || (parcels !== undefined && (!Array.isArray(parcels) || parcels.length > 1)))
      return { ...result, decision: 'conflict' };
    const uploaded = Array.isArray(parcels) && parcels.length ? object(parcels[0]) : {};
    const recorded = (value: unknown) => value !== undefined && value !== '';
    if (recorded(uploaded.tracking_no) || recorded(uploaded.express_company)
      || (recorded(uploaded.goods_desc) && uploaded.goods_desc !== parcel.description))
      return { ...result, decision: 'conflict' };
    return { ...result, decision: 'matched' };
  }
  if (!Array.isArray(parcels) || parcels.length !== 1) return { ...result, decision: 'conflict' };
  const uploaded = object(parcels[0]);
  if (uploaded.tracking_no !== parcel.trackingNumber || uploaded.express_company !== parcel.carrierCode
    || (uploaded.goods_desc !== undefined && uploaded.goods_desc !== parcel.description))
    return { ...result, decision: 'conflict' };
  return { ...result, decision: 'matched' };
}

function emptyShipment(shipping: JsonObject | undefined) {
  return !shipping || Object.keys(shipping).length===0 ||
    shipping.finish_shipping===false && shipping.finish_shipping_count===0 &&
    Array.isArray(shipping.shipping_list) && shipping.shipping_list.length===0;
}

export function receiptObservation(raw: unknown, binding: ShippingBinding): ReceiptObservation {
  validateShippingBinding(binding);
  const order = object(raw);
  if (order.transaction_id !== binding.transactionId || order.merchant_id !== binding.merchantId
    || order.merchant_trade_no !== binding.merchantOrderNumber || order.openid !== binding.payerOpenid
    || !matchesShippingAmount(order.paid_amount,binding)
    || (order.sub_merchant_id !== undefined && order.sub_merchant_id !== '')
    || typeof order.order_state !== 'number' || !Number.isSafeInteger(order.order_state)
    || order.order_state < 1 || order.order_state > 2147483647
    || typeof order.in_complaint !== 'boolean') fail('WECHAT_RECEIPT_ORDER_BINDING_MISMATCH', 502);
  return {platformOrderState: order.order_state, inComplaint: order.in_complaint};
}

export type ShippingCapability = 'shipping.query' | 'shipping.upload';
const deny = () => fail('WECHAT_SHIPPING_OUTBOUND_NOT_AUTHORIZED', 503);

/** Explicit account-status diagnostic only. These two fixed POSTs read platform
 * enrollment; they never upload a parcel, confirm receipt or enumerate orders. */
export async function queryShippingAccountReadiness(appId:string,accessToken:()=>Promise<string>,
  authorize:()=>void=deny,fetcher:typeof fetch=fetch){
  if(!/^wx[A-Za-z0-9]{16}$/.test(appId))fail('WECHAT_SHIPPING_APP_ID_INVALID');
  authorize();
  let token:string;
  try{token=await accessToken();}catch{fail('WECHAT_SHIPPING_TOKEN_UNAVAILABLE',503);}
  if(!text(token,4096))fail('WECHAT_SHIPPING_TOKEN_UNAVAILABLE',503);
  const results:Record<string,boolean|null>={};
  const checks:Array<{operation:string;httpStatus:number|null;errcode:number|null;verified:boolean}>=[];
  for(const [path,field] of [['is_trade_managed','is_trade_managed'],['is_trade_management_confirmation_completed','completed']] as const){
    authorize();
    const check={operation:path,httpStatus:null as number|null,errcode:null as number|null,verified:false};
    results[field]=null;
    try{
      const response=await fetcher(`https://api.weixin.qq.com/wxa/sec/order/${path}?access_token=${encodeURIComponent(token)}`,
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({appid:appId}),redirect:'error',signal:dependencySignal(15000)});
      check.httpStatus=response.status;
      const body=await boundedWechatJson<JsonObject>(response);
      check.errcode=typeof body.errcode==='number'&&Number.isSafeInteger(body.errcode)?body.errcode:null;
      if(response.ok&&body.errcode===0&&typeof body[field]==='boolean'){results[field]=body[field];check.verified=true;}
    }catch{/* Preserve UNKNOWN separately from a verified false; never return raw errors/token URLs. */}
    checks.push(check);
  }
  return {managed:results.is_trade_managed??null,settlementConfirmed:results.completed??null,checks};
}
/** Outbound access is denied unless explicitly supplied by the composition
 * root. No live credentials/configuration are installed by this module. */
export class WechatOrderShippingClient {
  constructor(private readonly accessToken: () => Promise<string>,
    private readonly authorize: (capability: ShippingCapability, binding: ShippingBinding) => void = deny,
    private readonly fetcher: typeof fetch = fetch, private readonly invalidateToken?:()=>void) {}

  authorizeUpload(binding: ShippingBinding): void {
    validateShippingBinding(binding); this.authorize('shipping.upload', binding);
  }

  private async tokenFor(capability:ShippingCapability,binding:ShippingBinding):Promise<string>{
    this.authorize(capability, binding);
    let token: string;
    try { token = await this.accessToken(); } catch { fail('WECHAT_SHIPPING_TOKEN_UNAVAILABLE', 503); }
    if (!text(token, 4096)) fail('WECHAT_SHIPPING_TOKEN_UNAVAILABLE', 503);
    return token;
  }
  private async send(path:'get_order'|'upload_shipping_info',payloadJson:string,binding:ShippingBinding,token:string):Promise<JsonObject>{
    this.authorize(path==='get_order'?'shipping.query':'shipping.upload',binding);
    try {
      const response = await this.fetcher(`https://api.weixin.qq.com/wxa/sec/order/${path}?access_token=${encodeURIComponent(token)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body:payloadJson,
          redirect: 'error', signal: dependencySignal(15000) });
      if (!response.ok) fail('WECHAT_SHIPPING_PROVIDER_HTTP_ERROR', 502);
      const body = await boundedWechatJson<JsonObject>(response);
      if ([40001,40014,42001].includes(Number(body.errcode))&&this.invalidateToken){
        this.invalidateToken();
        fail('WECHAT_SHIPPING_TOKEN_REJECTED',503);
      }
      if (path === 'get_order' && body.errcode === 10060001) fail('WECHAT_SHIPPING_ORDER_NOT_FOUND', 409);
      // Error 10060023 (unchanged) is not proof that OUR parcel was recorded.
      if (body.errcode !== 0) fail('WECHAT_SHIPPING_PROVIDER_REJECTED', 502);
      return body;
    } catch (error) {
      // Fetch errors can contain access-token URLs. Never expose them or an
      // upstream errmsg. A failed upload has an UNKNOWN external outcome.
      if (error instanceof DomainError && ['WECHAT_SHIPPING_ORDER_NOT_FOUND','WECHAT_SHIPPING_TOKEN_REJECTED'].includes(error.code)) throw error;
      fail(path === 'get_order' ? 'WECHAT_SHIPPING_QUERY_UNAVAILABLE' : 'WECHAT_SHIPPING_UPLOAD_OUTCOME_UNKNOWN', 503);
    }
  }
  private async sendWithTokenRecovery(path:'get_order'|'upload_shipping_info',payload:string,binding:ShippingBinding,token:string){
    try{return await this.send(path,payload,binding,token);}
    catch(error){
      // Only WeChat's explicit credential rejection proves it did not accept this request.
      if(!(error instanceof DomainError)||error.code!=='WECHAT_SHIPPING_TOKEN_REJECTED')throw error;
      const renewed=await this.tokenFor(path==='get_order'?'shipping.query':'shipping.upload',binding);
      return this.send(path,payload,binding,renewed);
    }
  }
  private async readOrder(binding:ShippingBinding){
    const token=await this.tokenFor('shipping.query',binding);
    const payload=JSON.stringify({transaction_id:binding.transactionId,merchant_id:binding.merchantId,
      merchant_trade_no:binding.merchantOrderNumber});
    return this.sendWithTokenRecovery('get_order',payload,binding,token);
  }

  async query(binding: ShippingBinding, parcel: UnifiedParcel): Promise<ShippingObservation> {
    validateShippingBinding(binding); validateParcel(parcel);
    const body = await this.readOrder(binding);
    return shippingObservation(body.order, binding, parcel);
  }

  /** Before a warehouse has a parcel, only a verified, unshipped order can
   * proceed. The later upload independently verifies the actual waybill. */
  async assertAwaitingDispatch(binding: ShippingBinding): Promise<void> {
    validateShippingBinding(binding);
    const order=object((await this.readOrder(binding)).order);
    const observed=receiptObservation(order,binding);
    this.authorize('shipping.query',binding);
    if(observed.platformOrderState!==1 || observed.inComplaint ||
       !emptyShipment(order.shipping===undefined?undefined:object(order.shipping)))
      fail('WECHAT_SHIPPING_NOT_AWAITING_DISPATCH',409);
  }

  /** Isolated, query-only receipt verification. It never calls uploadOnce. */
  async queryOrder(binding: ShippingBinding): Promise<ReceiptObservation> {
    validateShippingBinding(binding);
    const body = await this.readOrder(binding);
    const observation=receiptObservation(body.order, binding);
    this.authorize('shipping.query', binding);
    return observation;
  }

  /** One upload attempt only. The caller durably records dispatch BEFORE
   * calling; all retries after this point must QUERY, including after a crash.
   * Re-uploading can consume WeChat's single permitted re-shipping opportunity. */
  async uploadOnce(binding: ShippingBinding, parcel: UnifiedParcel, persistedUploadTime: string): Promise<{ acknowledged: true }> {
    const upload=await this.prepareUpload(binding,parcel,persistedUploadTime);
    return upload();
  }

  /** Resolve fallible local preparation before the one-time dispatch fence. */
  async prepareUpload(binding:ShippingBinding,parcel:UnifiedParcel,time:string){
    const body=JSON.stringify(unifiedShippingPayload(binding,parcel,time));
    const token=await this.tokenFor('shipping.upload',binding);
    return async()=>{
      await this.sendWithTokenRecovery('upload_shipping_info',body,binding,token);
      return {acknowledged:true as const};
    };
  }
}

export type ShippingSyncState = 'prepared' | 'dispatching' | 'verifying' | 'synced' | 'manual_review';
/** Only read-only query retries are automatic after dispatch, even when a
 * lagging query reports no shipment. A new upload requires an explicit review. */
export function shippingSyncAction(state: ShippingSyncState, queryAttempts: number,
  observation?: ShippingObservation, extendReadOnly = false): { state: ShippingSyncState; action: 'upload_once' | 'query' | 'none' } {
  if (!Number.isSafeInteger(queryAttempts) || queryAttempts < 0) fail('WECHAT_SHIPPING_ATTEMPT_INVALID');
  if (state === 'synced' || state === 'manual_review') return { state, action: 'none' };
  if (observation) {
    if (observation.inComplaint === false && observation.decision === 'matched' && [2,3,4,6].includes(observation.platformOrderState))
      return { state: 'synced', action: 'none' };
    if (observation.inComplaint !== false || observation.decision !== 'not_uploaded' || observation.platformOrderState !== 1)
      return { state: 'manual_review', action: 'none' };
    if (state === 'prepared') return { state: 'dispatching', action: 'upload_once' };
    // The durable journal may have used all five slots before its first
    // upload. Only the post-dispatch read window can extend verification.
    if (queryAttempts >= 5 && !extendReadOnly) return { state: 'manual_review', action: 'none' };
  }
  return { state: state === 'prepared' ? 'prepared' : 'verifying', action: 'query' };
}
