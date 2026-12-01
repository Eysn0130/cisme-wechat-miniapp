import {request} from "../../services/api";
import type {NoCourierDelivery} from "../../services/orders";

export type ShipmentDispatchInput = {evidenceReference:string;expectedOrderVersion:number} & (
  {deliveryMethod?:undefined;carrierCode:string;carrierName:string;trackingNumber:string;shippedAt?:string}
  | {deliveryMethod:NoCourierDelivery}
);
export function dispatchShipment(id:string,input:ShipmentDispatchInput,idempotencyKey:string){
  return request({path:`/v1/management/commerce/orders/${encodeURIComponent(id)}/shipment`,method:"POST",data:input,idempotencyKey,cacheTags:["orders","authority"]});
}

export type ShipmentCorrection={shipmentVersion:number;carrierCode:string;carrierName:string;trackingNumber:string};
export function reconcileShipment(id:string,evidenceReference:string,idempotencyKey:string,correction?:ShipmentCorrection){
  return request<{state:string;queryOutcome:string;queryOnly:true;correctionRecorded?:boolean}>({path:`/v1/management/commerce/orders/${encodeURIComponent(id)}/shipment/reconcile`,method:"POST",data:{evidenceReference,...(correction?{correction}:{})},idempotencyKey,cacheTags:["orders","authority"]});
}
