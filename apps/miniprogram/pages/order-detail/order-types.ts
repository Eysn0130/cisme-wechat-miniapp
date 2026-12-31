import type { OrderAftersale } from '../../services/order-aftersale';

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
export interface DeliveryEvent {time:string;state?:string;label?:string;detail?:string;status?:string;location?:string}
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
