import {request} from '../../services/api';
import {pageRead} from '../../services/page-requests';
import type {OrderShipment,WechatReceiptState} from '../../services/orders';
import {beijingDateParts} from '../../services/business-time';

interface WechatReceiptQuery extends WechatReceiptState {orderId:string;shipmentId:string;receiptConfirmedAt?:string|null;component?:{transactionId:string}}
export function queryMyWechatReceipt(id:string):Promise<WechatReceiptQuery>{
  return request({path:`/v1/me/orders/${encodeURIComponent(id)}/wechat-receipt/query`,method:'POST',data:{},cacheTags:['orders']});
}
export function myShipment(id:string,page:object):Promise<OrderShipment>{
  return pageRead(page,{path:`/v1/me/orders/${encodeURIComponent(id)}/shipment`,cacheTags:['orders']});
}
export interface OrderTracking {orderId:string;shipmentId:string;source:'wechat_logistics'|'jd_logistics';observedAt:string;refreshDue?:boolean;
  events:Array<{time:string;message:string;state?:string;label?:string}>}
const labels:Record<string,string>={collected:'已揽收',collect_failed:'揽收异常',assigned:'待揽收',
  in_transit:'运输中',out_for_delivery:'派送中',delivered:'已签收',delivery_failed:'派送异常',cancelled:'已取消',held:'运输异常'};
export function trackingRows(events:OrderTracking['events']){
  return events.map((event,index)=>{
    const {date,time}=beijingDateParts(event.time);
    return {key:`${event.time}:${index}`,label:event.label??labels[event.state??'']??'物流更新',date:`${date.replace(/-/g,'.')} ${time}`,shortDate:`${Number(date.slice(5,7))}月${Number(date.slice(8,10))}日 ${time}`,message:event.message};
  });
}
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
