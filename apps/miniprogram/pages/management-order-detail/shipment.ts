import {request} from "../../services/api";
import {pageRead} from "../../services/page-requests";
import type {CommerceOrder,ManagementOrderAddress,MemberOrderAddress,NoCourierDelivery,OrderShipment} from "../../services/orders";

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

export function managementOrder(id: string, page?:object): Promise<CommerceOrder<ManagementOrderAddress>> {
  const options={path:`/v1/management/commerce/orders/${encodeURIComponent(id)}`,cacheTags:["orders","authority"]};
  return page?pageRead(page,options):request(options);
}
export function managementShipment(id:string,page?:object,includeAddress=true):Promise<OrderShipment & {deliveryAddress?:Omit<MemberOrderAddress,'postalCode'>|null}>{
  const options={path:`/v1/management/commerce/orders/${encodeURIComponent(id)}/shipment${includeAddress?'?includeDeliveryAddress=1':''}`,cacheTags:["orders","authority"]};
  return page?pageRead(page,options):request(options);
}
