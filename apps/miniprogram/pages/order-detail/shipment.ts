import {request} from '../../services/api';
import {pageRead} from '../../services/page-requests';
import type {OrderShipment,WechatReceiptState} from '../../services/orders';

interface WechatReceiptQuery extends WechatReceiptState {orderId:string;shipmentId:string;receiptConfirmedAt?:string|null;component?:{transactionId:string}}
export function queryMyWechatReceipt(id:string):Promise<WechatReceiptQuery>{
  return request({path:`/v1/me/orders/${encodeURIComponent(id)}/wechat-receipt/query`,method:'POST',data:{},cacheTags:['orders']});
}
export function myShipment(id:string,page:object):Promise<OrderShipment>{
  return pageRead(page,{path:`/v1/me/orders/${encodeURIComponent(id)}/shipment`,cacheTags:['orders']});
}
export interface OrderTracking {orderId:string;shipmentId:string;source:'wechat_logistics'|'jd_logistics'|'huice_logistics'|'kuaidi100';observedAt:string;refreshDue?:boolean;
  events:Array<{time:string;message:string;state?:string;label?:string}>}
export function myTracking(id:string,page:object,version?:number,preferCached=false):Promise<OrderTracking>{
  const query=[version?`version=${version}`:'',preferCached?'cache=prefer':''].filter(Boolean).join('&');
  return pageRead(page,{path:`/v1/me/orders/${encodeURIComponent(id)}/shipment/tracking${query?`?${query}`:''}`});
}
export function myLogisticsView(id:string,version?:number):Promise<{orderId:string;shipmentId:string;source:'wechat_logistics_plugin';waybillToken:string}>{
  return request({path:`/v1/me/orders/${encodeURIComponent(id)}/shipment/logistics-view${version?`?version=${version}`:''}`,method:'POST',data:{}});
}
export function confirmMyReceipt(id:string,expectedVersion:number,idempotencyKey:string){
  return request({path:`/v1/me/orders/${encodeURIComponent(id)}/confirm-receipt`,method:'POST',data:{expectedVersion},idempotencyKey,cacheTags:['orders']});
}
