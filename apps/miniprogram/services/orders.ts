import {checkoutContentShareReceipts} from './share-visit-store';
import { request } from "./api";
import { pageRead } from "./page-requests";
import type {CheckoutAddress,ShipmentCarrier,CheckoutQuote,MemberOrderAddress,CommerceOrder,CommerceOrderPage,CommerceOrderRuntimeStatus,IsolatedCreditSummary} from '../pages/order-detail/order-types';
export type {PendingOrderStatus,CheckoutAddress,FulfillmentPolicy,NoCourierDelivery,DeliveryEvent,OrderShipment,WechatReceiptState,ShipmentCarrier,CheckoutQuote,OrderLine,MemberOrderAddress,ManagementOrderAddress,CommerceOrder,CommerceOrderSummary,CommerceOrderPage,CommerceOrderRuntimeStatus,IsolatedCreditSummary} from '../pages/order-detail/order-types';
import {catalogSkuLabel} from "./catalog";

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
