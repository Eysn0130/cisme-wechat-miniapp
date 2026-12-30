import {checkoutContentShareReceipts} from './share-visit-store';
import { request } from "./api";
import { pageRead } from "./page-requests";
import type { OrderAftersale } from './order-aftersale';
import {catalogSkuLabel} from "./catalog";

export type PendingOrderStatus = "pending_payment" | "cancelled" | "expired" | "paid";
export interface CheckoutAddress {
  id: string; recipientName: string; phone: string; province: string; city: string; district: string; detail: string;
  postalCode: string; nationalCode: string; provinceCode?: string; cityCode?: string; districtCode?: string;
  label: "home" | "company" | "other"; isDefault: boolean; version: number; updatedAt: string;
}
export interface FulfillmentPolicy {
  version:string; dispatchWithinHoursAfterPaid?:number; shippingPromise:string; dispatchPromise:string; returnsPromise:string;
  returnFreight:{noReason:string;qualityWrongMissingTransport:string};
}
export type NoCourierDelivery = "local_delivery" | "pickup";
export interface DeliveryEvent {time:string;state?:string;label?:string}
export interface OrderShipment {
  deliveryEvents?:DeliveryEvent[];
  orderId:string; id?:string; version?:number; carrierCode?:string|null; carrierName?:string; trackingNumber?:string|null;
  deliveryMethod?:"express"|NoCourierDelivery;
  logisticsState:"not_ready"|"awaiting_dispatch"|"shipped"|"delivered"|"exception";
  holdReason?:"aftersale"|"refund"|"warehouse";
  warehouseState?:"processing"|"review"|"cancelled"|"intercepted";
  shippedAt?:string; deliveredAt?:string|null; receiptConfirmedAt?:string|null; autoReceiptAt?:string|null; wechatSyncState?:string;
  wechatSyncIssue?:'order_not_found';
  logisticsMessageState?:'queued'|'retry'|'dispatching'|'registered'|'unknown'|'review'|'cancelled'|null;
  logisticsMessageOriginal?:boolean;
  wechatReceipt?: (WechatReceiptState&{observedLabel?:string;displayLabel?:string})|null;
}
export interface WechatReceiptState {source:'wechat_get_order';status:'unverified'|'awaiting_shipping'|'shipped'|'confirmed'|'completed'|'refunded'|'settlement_pending'|'unknown';
  label:string;inComplaint:boolean|null;observedAt:string|null;canOpenComponent:boolean}
export interface ShipmentCarrier {id:string;name:string}
export function shipmentCarriers(page:object){return pageRead<{carriers:ShipmentCarrier[]}>(page,{path:"/v1/management/shipments/carriers"});}
export function matchShipmentCarrier(trackingNumber:string){
  return request<{available:boolean;ambiguous:boolean;candidates:ShipmentCarrier[]}>({path:'/v1/management/shipments/carrier-match',method:'POST',data:{trackingNumber}});
}
const waybillKey=/^(?:way[ _-]?bill[ _-]?(?:id|no|number|code)|(?:tracking|mail|express|logistics)[ _-]?(?:no|number|code)|运单号|物流单号|快递单号)$/i;
export function shipmentNumberFromScan(raw:string,limit=64):string {
  if(typeof raw!=='string'||raw.length>4096)return '';
  const value=raw.normalize('NFKC').trim();
  const valid=(code:string)=>/^[A-Za-z0-9-]{6,80}$/.test(code)&&/\d/.test(code)&&code.length<=limit;
  if(valid(value))return value;
  const pairs:Array<[string,unknown]>=[];
  if(/^https?:\/\//i.test(value)){
    const query=value.slice(value.search(/[?#]|$/));
    for(const part of query.split(/[?&#]/)){
      const separator=part.indexOf('=');
      if(separator>0)try{pairs.push([decodeURIComponent(part.slice(0,separator)),decodeURIComponent(part.slice(separator+1))]);}catch{}
    }
  }else if(/^MMM\s*=\s*\{/i.test(value)){
    // In the SF paper waybill sort QR, k5 is the carrier waybill.
    for(const [,code] of value.matchAll(/(?:\{|,)\s*['"]?k5['"]?\s*:\s*['"]?(SF\d{13})(?=['"]?\s*[,}])/gi))
      pairs.push(['waybillNo',code]);
  }else if(value.startsWith('{')){
    try{
      const payload=JSON.parse(value);
      pairs.push(...Object.entries(payload),...Object.entries(payload.data??{}));
    }catch{return '';}
  }else{
    for(const line of value.split(/\r?\n/)){
      const field=line.match(/^\s*([^:=]+)[:=]\s*(.*?)\s*$/);
      if(field)pairs.push([field[1]!,field[2]!]);
    }
  }
  const matches=pairs.filter(([key,code])=>waybillKey.test(key.trim())||
    /^bill[ _-]?no$/i.test(key.trim())&&typeof code==='string'&&/^(?:SF\d{13}|JD[A-Z]\d{12})$/i.test(code.trim()));
  const codes=new Set(matches.map(([,code])=>typeof code==='string'?code.trim():''));
  const code=codes.values().next().value??'';
  return codes.size===1&&valid(code)?code:'';
}
export function scanShipmentNumber(limit=64){
  return new Promise<string>((resolve,reject)=>wx.scanCode({onlyFromCamera:true,scanType:['barCode','qrCode'],success:result=>{
    const retailCode=/^(?:EAN_|UPC_|RSS_|WX_CODE$)/.test(result.scanType);
    const value=retailCode||result.path?'':shipmentNumberFromScan(result.result,limit);
    if(!value)reject({title:'请扫描快递面单上的运单号'});
    else resolve(value);
  },fail:error=>error.errMsg?.includes('cancel')?resolve(''):reject(error)}));
}
export interface CheckoutQuote {
  couponId?:string;couponDiscountCents?:number;
  shoppingPointsMultiplier?:number;pointsSpent?:number;pointsMaximum?:number;pointsPolicyVersion?:string|null;
  fulfillmentPolicy?:FulfillmentPolicy|null;
  id: string; status: "active" | "consumed" | "expired"; currency: "CNY"; quantity: number; unitPriceCents: number;
  subtotalCents: number; memberDiscountCents: number; shippingCents: number; totalCents: number;
  creditTenderCents:number;cashPayableCents:number;pricingRuleVersion: string;
  addressId: string; addressVersion: number; expiresAt: string; serverTime: string; paymentAvailable: boolean;
  item: { productId: string; productCode: string; productName: string; image: string | null; skuId: string; skuCode: string; skuLabel: string };
}
export interface OrderLine {
  id: string; lineNumber: number; productCode: string; productName: string; skuCode: string; skuLabel: string; image: string | null;
  quantity: number; unitPriceCents: number; subtotalCents: number; discountCents: number; totalCents: number;
  creditTenderCents:number;cashPayableCents:number;
}
export interface MemberOrderAddress {
  recipientName: string; phone: string; province: string; city: string; district: string; detail: string; postalCode: string;
}
export interface ManagementOrderAddress { recipientNameMasked: string; phoneMasked: string; province: string; city: string; district: string }
export interface CommerceOrder<TAddress = MemberOrderAddress | ManagementOrderAddress> {
  paymentReview?:'confirming'|'attention';
  paidAt?:string|null; paymentMethod?:'wechat_pay'|'wechat_pay_and_credit'|'shopping_credit'|null;
  actualPaidCents?:number|null; paymentDiscountCents?:number;
  refundedCents?:number;
  aftersale?:OrderAftersale;
  aftersaleCaseId?:string;
  couponId?:string;couponDiscountCents?:number;
  shoppingPointsMultiplier?:number;pointsSpent?:number;
  fulfillmentPolicy?:FulfillmentPolicy|null;
  id: string; orderNumber: string; status: PendingOrderStatus; currency: "CNY"; subtotalCents: number; memberDiscountCents: number;
  shippingCents: number; totalCents: number; creditTenderCents:number;cashPayableCents:number;
  pricingRuleVersion: string; version: number; expiresAt: string;
  cancelledAt: string | null; expiredAt: string | null; terminalReason: string | null; createdAt: string; updatedAt: string;
  paymentAvailable: boolean; transactionSourceKind:"synthetic_nonproduction"|"verified_commerce"; lines: OrderLine[]; address: TAddress | null;
}
export function orderPaymentReviewLabel(order:Pick<CommerceOrder,'paymentReview'>):string|null{
  if(order.paymentReview==='attention')return '已付款 · 待核对';
  return order.paymentReview==='confirming'?'已付款 · 确认中':null;
}
export function orderFulfillmentLabel(state?:string):string|null{
  if(state==="completed")return "已完成";
  if(state==="delivered")return "已签收";
  return state==="shipped"?"已发货":null;
}
export function orderSkuLabel(line:{productName:string;skuLabel:string}):string{
  return catalogSkuLabel(line.productName,line.skuLabel);
}
export function orderLineSummary(line: {productName:string;skuLabel:string;quantity:number}): string {
  const variant=orderSkuLabel(line);
  return [line.productName?.trim(),variant].filter(Boolean).join(" · ")+` × ${line.quantity}`;
}
export type CommerceOrderSummary = Omit<CommerceOrder, "address"> & { address: null;fulfillmentState?:string;payerRefundCents?:number;
  buyerName?:string|null;buyerNumber?:string|null;
  shipmentDeliveryMethod?:OrderShipment["deliveryMethod"]|null; wechatReceipt?:WechatReceiptState|null };
export interface CommerceOrderPage {totalCount?:number|null;
  items: CommerceOrderSummary[]; nextCursor: string | null;
}
export interface CommerceOrderRuntimeStatus {
  paymentRestriction?:'wechat_trade_management'|null;
  version: 1|2; orderFlowEnabled: boolean; paymentAvailable: boolean; paymentOnboarding: "IN_PROGRESS"|"READY"; currency: "CNY";
  scope: "synthetic_nonproduction" | "verified_isolated_test" | "formal_protocol_synthetic_test" | "formal_commerce" | "disabled";
  formalMoneyOperationsAvailable?:boolean; formalRecoveryAvailable?:boolean;
  isolatedMoneyOperationsAvailable: boolean; isolatedTransferAvailable: boolean; isolatedCreditCheckoutAvailable:boolean;
}
export interface IsolatedCreditSummary{availableCents:number;checkoutAvailableCents:number;spendable:boolean;
  redemptionStatus:"ISOLATED_TEST_ONLY";totalCount:number}
export function isolatedCreditSummary():Promise<IsolatedCreditSummary>{
  return request({path:"/v1/me/commission/credit-conversions?limit=1",cacheTags:["member","orders"]});
}

export function clientOperationKey(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function orderRuntimeStatus(page?: object): Promise<CommerceOrderRuntimeStatus> {
  const options = { path: "/v1/commerce/orders/status", authMode: "public" as const, cacheTags: ["catalog"] };
  return page ? pageRead<CommerceOrderRuntimeStatus>(page, options) : request<CommerceOrderRuntimeStatus>(options);
}
export function memberAddresses(page?: object): Promise<{ enabled: boolean; maxAddresses: number; addresses: CheckoutAddress[] }> {
  const options = { path: "/v1/me/addresses", cacheTags: ["member"] };
  return page ? pageRead(page, options) : request(options);
}
export function createCheckoutQuote(input: { skuId: string; quantity: number; addressId: string; addressVersion: number;
  creditCents?:number;points?:number;couponId?:string; sharingSource?:{shareId:string;visitKey:string} }, idempotencyKey: string): Promise<CheckoutQuote> {
  return request({ path: "/v1/me/commerce/quotes", method: "POST", data: input, idempotencyKey, cacheTags: ["catalog", "orders"] });
}
export function createPendingOrder(quoteId: string, idempotencyKey: string): Promise<CommerceOrder<MemberOrderAddress>> {
  const shareVisits=checkoutContentShareReceipts();
  return request({ path: "/v1/me/orders", method: "POST", data: { quoteId, ...(shareVisits.length?{shareVisits}:{}) }, idempotencyKey, cacheTags: ["orders", "catalog","points"] });
}
export function myOrders(cursor?: string, page?: object): Promise<CommerceOrderPage> {
  const options = { path: `/v1/me/orders?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, cacheTags: ["orders"] };
  return page ? pageRead<CommerceOrderPage>(page, options) : request<CommerceOrderPage>(options);
}
export function myOrder(id: string, page?: object): Promise<CommerceOrder<MemberOrderAddress>> {
  const options = { path: `/v1/me/orders/${encodeURIComponent(id)}`, cacheTags: ["orders"] };
  return page ? pageRead<CommerceOrder<MemberOrderAddress>>(page, options) : request<CommerceOrder<MemberOrderAddress>>(options);
}
export function cancelMyOrder(id: string, expectedVersion: number, reason: string, idempotencyKey: string): Promise<CommerceOrder<MemberOrderAddress>> {
  return request({ path: `/v1/me/orders/${encodeURIComponent(id)}/cancel`, method: "POST", data: { expectedVersion, reason }, idempotencyKey, cacheTags: ["orders", "catalog"] });
}
export function managementOrders(cursor?: string, page?: object,filters:{stage?:string;from?:string;through?:string}={}): Promise<CommerceOrderPage> {
  const options = { path: `/v1/management/commerce/orders?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}${Object.entries(filters).filter(([,value])=>value).map(([key,value])=>'&'+key+'='+encodeURIComponent(value!)).join('')}`, cacheTags: ["orders", "authority"] };
  return page ? pageRead<CommerceOrderPage>(page, options) : request<CommerceOrderPage>(options);
}
