import {baseRule,checkoutRule,referencePrice} from "./checkoutPrice.js";
import {checkOffer,mappedEdition,offerImage,unverifiedReleases} from './aigerongCatalog.js';
import {recoverCheckoutContentVisits} from './shareVisitRecovery.js';
import {managementDates} from './managementDates.js';
import {pageScope,cursorTimestamp} from './keysetPage.js';
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { DomainError } from "@cisme/domain";
import { transaction, type DbClient } from "./db.js";
import { launchFulfillmentPolicy, shipmentRefundHold, shipmentAftersaleHold } from "./fulfillmentPolicy.js";
import { enqueue } from "./outbox.js";
import { AuthorityService, requireActiveMemberWithClient, requireHistoricalMemberWithClient } from "./authority.js";
import { DeliveryAddressService } from "./deliveryAddress.js";
import { CommercialMembershipService } from "./commercialMembership.js";
import { receiptView } from './wechatReceipt.js';
import { parcelReview } from './shipmentReceipt.js';
import { releaseReservedCreditForCheckout, reserveCreditForCheckout } from "./shoppingCredit.js";
import {quoteMemberPoints,reserveMemberPoints,settleOrderPoints,pointDay} from './pointsLedger.js';
import {quotePurchaseCoupon,reservePurchaseCoupon,settlePurchaseCoupon} from './rewardLedger.js';
import type {CheckoutSharingSource,SharingOfficerService} from './sharingOfficer.js';

function checkoutSharingSource(value: unknown): CheckoutSharingSource | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === "object") {
    const { shareId, visitKey } = value as Record<string, unknown>;
    if (typeof shareId === "string" && /^[a-f0-9]{32}$/.test(shareId) &&
        typeof visitKey === "string" && /^[A-Za-z0-9_-]{16,160}$/.test(visitKey)) return { shareId, visitKey };
  }
  throw new DomainError("CHECKOUT_SHARING_SOURCE_INVALID", "商品分享信息无效，请从原商品链接重新进入", 422);
}

async function registrationCheckoutSource(client:DbClient,buyer:string,product:string,at:Date,minutes:number){
  const row=(await client.query<CheckoutSharingSource>(`
    SELECT v.share_id AS "shareId",v.visit_key AS "visitKey"
    FROM member m JOIN sharing_visit v ON v.visitor_id=m.id JOIN sharing_link l ON l.share_id=v.share_id
    JOIN sharing_officer so ON so.member_id=l.officer_id AND so.state='active'
    JOIN member sponsor ON sponsor.id=so.member_id AND sponsor.status='active'
    WHERE m.id=$1 AND l.product_code=$2 AND l.product_code<>'' AND l.officer_id<>m.id
      AND m.registration_completed_at<=$3 AND v.visited_at>=$3::timestamptz-make_interval(mins=>$4)
      AND v.visited_at<=v.bound_at AND v.bound_at BETWEEN m.created_at AND m.registration_completed_at
      AND v.capture_stream IS NOT NULL AND v.capture_order IS NOT NULL
      AND (so.v2_application_version IS NULL OR sharing_v2_approval_at(so.member_id,so.v2_application_version)<=v.visited_at)
      AND NOT EXISTS(SELECT 1 FROM sharing_visit other WHERE other.visitor_id=m.id AND other.id<>v.id)
      AND NOT EXISTS(SELECT 1 FROM sharing_relation_event e WHERE e.buyer_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM sharing_v2_referral_intent i WHERE i.buyer_id=m.id AND i.source='member_choice')
      AND NOT EXISTS(SELECT 1 FROM commercial_referral_relation cr WHERE cr.referred_member_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM commerce_order o WHERE o.member_id=m.id AND o.status='paid')
      AND sharing_product_customer_available(m.id,l.officer_id)
  `,[buyer,product,at,minutes])).rows[0];
  return row;
}

type PaymentReview='confirming'|'attention';

type OrderStatus = "pending_payment" | "cancelled" | "expired" | "paid";
type QuoteRow = {
  sharing_source:CheckoutSharingSource|null;
  coupon_id:string|null;coupon_discount_cents:number;coupon_version:number|null;
  shopping_points_multiplier:number;points_spent:number;points_policy_version:string|null;points_offer_version:number|null;points_maximum:number;
  fulfillment_policy: ReturnType<typeof launchFulfillmentPolicy>|null;
  id: string; member_id: string; product_id: string; sku_id: string; address_id: string; address_version: number;
  quantity: number; currency: "CNY"; unit_price_cents: number; subtotal_cents: string; member_discount_cents: string;
  shipping_cents: string; total_cents: string; pricing_rule_version: string; product_version: number; sku_version: number;
  credit_tender_cents:string;
  price_version: number; status: "active" | "consumed" | "expired"; idempotency_key: string; request_hash: string;
  expires_at: Date; consumed_at: Date | null; created_at: Date;
};
type CatalogCheckoutRow = {
  shopping_points_multiplier:number;product_id: string; product_code: string; product_name: string; product_image: string | null; source_kind: string;
  qualification_status: string; publication_status: string; product_version: number; sku_id: string; sku_code: string;
  sku_label: string; sku_active: boolean; sku_version: number; currency: "CNY"; amount_cents: number; price_version: number;
  stock_on_hand: number; reserved_quantity: number; inventory_version: number;
};
type OrderRow = {
  actual_paid?:string|null; actual_refund?:string|null;
  buyer_name?: string | null; buyer_number?: string | null;
  cursor_at?:string;coupon_id:string|null;coupon_discount_cents:number;
  shopping_points_multiplier:number;points_spent:number;points_policy_version:string|null;
  fulfillment_policy: ReturnType<typeof launchFulfillmentPolicy>|null;
  id: string; order_number: string; member_id: string; source_quote_id: string; status: OrderStatus; currency: "CNY";
  subtotal_cents: string; member_discount_cents: string; shipping_cents: string; total_cents: string;
  credit_tender_cents:string;
  pricing_rule_version: string; version: number; expires_at: Date; cancelled_at: Date | null; expired_at: Date | null;
  terminal_reason: string | null; created_at: Date; updated_at: Date; paid_at?:Date|null;
  transaction_source_kind:"synthetic_nonproduction"|"verified_commerce";
};
type OrderLineRow = {
  id: string; order_id: string; line_number: number; product_code: string; product_name: string; sku_code: string; sku_label: string;
  image_path: string | null; quantity: number; unit_price_cents: number; line_subtotal_cents: string;
  line_discount_cents: string; line_total_cents: string;
  credit_tender_cents:string;
};
type OrderAddressRow = { encrypted_payload: string; payload_hmac: string; key_version: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_KEY = /^[A-Za-z0-9._:-]+$/;
const MAX_TOTAL_CENTS = 9_900_000_000;

function uuid(value: unknown, code: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new DomainError(code, "Identifier is invalid", 422);
  return value;
}
function integer(value: unknown, code: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new DomainError(code, "Integer value is outside the supported range", 422);
  return Number(value);
}
function version(value: unknown): number { return integer(value, "VERSION_INVALID", 1, 2_000_000_000); }
function key(value: string): string {
  if (value.length < 8 || value.length > 200 || !SAFE_KEY.test(value)) throw new DomainError("IDEMPOTENCY_KEY_INVALID", "Idempotency-Key must be 8 to 200 safe characters", 400);
  return value;
}
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function money(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TOTAL_CENTS) throw new DomainError("COMMERCE_MONEY_INVALID", "Order amount is outside the supported range", 500);
  return parsed;
}
function supportedCheckoutFields(input:Record<string,unknown>,allowed:readonly string[]):void{
  if(Object.keys(input).some(field=>!allowed.includes(field)))
    throw new DomainError("COMMERCE_TENDER_UNSUPPORTED",
      "当前报价尚不支持优惠券、积分或购物权益等额外支付组成，请移除后重新确认",422);
}
function member(memberId: string | undefined): string {
  if (!memberId) throw new DomainError("AUTH_REQUIRED", "请先登录后继续", 401);
  return memberId;
}
function principal(principalId: string | undefined): string {
  if (!principalId || principalId.length > 300) throw new DomainError("AUTH_REQUIRED", "Member session required", 401);
  return principalId;
}
function orderNumber(now: Date): string {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `CM${date}${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
}
function encodeCursor(row: OrderRow,scope?:string): string {
  return Buffer.from(JSON.stringify({ at: row.cursor_at??row.created_at.toISOString(), id: row.id,...(scope?{scope}:{}) })).toString("base64url");
}
function decodeCursor(value: unknown,scope?:string): { at: string; id: string } | null {
  if (value === undefined) return null;
  try {
    const decoded = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8")) as { at?: unknown; id?: unknown;scope?:unknown };
    if (scope&&decoded.scope!==scope||!cursorTimestamp(decoded.at) || typeof decoded.id !== "string" || !UUID.test(decoded.id)) throw new Error();
    return { at: decoded.at, id: decoded.id };
  } catch { throw new DomainError("CURSOR_INVALID", "Order cursor is invalid", 422); }
}
function pageLimit(value: unknown): number { return value === undefined ? 20 : integer(Number(value), "PAGE_LIMIT_INVALID", 1, 50); }

export class CommerceOrderService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly authority: AuthorityService,
    private readonly addresses: DeliveryAddressService,
    private readonly commercial: CommercialMembershipService,
    private readonly options: { enabled: boolean; quoteTtlMinutes: number; pendingOrderTtlMinutes: number;
      identityAppId?: string; catalogEnvironment?:string;
      sharing?: Pick<SharingOfficerService,'recordCheckoutVisit'>;
      requireSharingRoute?:boolean;
      profitSharing?: {agreementVersion?:string;effectiveOn:string; freezeDays:number; authorize:()=>void};
      simulatedPayment?: { appId: string; merchantId: string; transferSceneId?: string };
      formalTestPayment?: { appId: string; merchantId: string };
      formalPayment?: { appId:string; merchantId:string; authorize:()=>void; recoveryAvailable:()=>boolean }; isolatedCreditCheckout?:boolean }
  ) {}

  status() {
    if(this.options.formalPayment){
      let available=false;try{this.options.formalPayment.authorize();available=this.options.enabled;}catch{/* Remain closed without live approval. */}
      return {version:2,orderFlowEnabled:available,paymentAvailable:available,paymentOnboarding:available?"READY":"IN_PROGRESS",currency:"CNY" as const,
        scope:"formal_commerce",formalMoneyOperationsAvailable:available,formalRecoveryAvailable:this.options.formalPayment.recoveryAvailable(),isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false};
    }
    return { version: 1, orderFlowEnabled: this.options.enabled, paymentAvailable: false, paymentOnboarding: "IN_PROGRESS", currency: "CNY" as const,
      scope: this.options.simulatedPayment?"verified_isolated_test":
        this.options.formalTestPayment?"formal_protocol_synthetic_test":
        this.options.enabled?"synthetic_nonproduction":"disabled",
      isolatedMoneyOperationsAvailable:Boolean(this.options.simulatedPayment||this.options.formalTestPayment),
      isolatedTransferAvailable:Boolean(this.options.simulatedPayment?.transferSceneId),
      isolatedCreditCheckoutAvailable:Boolean(this.options.isolatedCreditCheckout) };
  }

  private requireEnabled(): void {
    this.options.formalPayment?.authorize();
    if (!this.options.enabled) throw new DomainError("COMMERCE_ORDER_FLOW_DISABLED", "待支付订单流程尚未在当前环境开放", 503);
  }

  private requireFormalRefundableQuote(quote:QuoteRow):void {
    if(!this.options.formalPayment)return;
    const rule=baseRule(quote.pricing_rule_version);
    if(quote.coupon_id&&rule==='activity-coupon-v1'&&quote.coupon_discount_cents===2000&&
      money(quote.subtotal_cents)>=19800&&money(quote.member_discount_cents)>=2000&&
      (quote.points_spent===0||quote.points_spent>0&&Boolean(quote.points_policy_version))&&
      money(quote.shipping_cents)===0&&money(quote.credit_tender_cents)===0&&
      money(quote.subtotal_cents)-money(quote.member_discount_cents)===money(quote.total_cents))return;
    if(rule==='member-points-discount-v1'&&quote.points_spent>0&&quote.points_policy_version&&
      money(quote.member_discount_cents)>0&&money(quote.shipping_cents)===0&&money(quote.credit_tender_cents)===0&&
      money(quote.subtotal_cents)-money(quote.member_discount_cents)===money(quote.total_cents))return;
    if(rule!=="launch-base-price-free-shipping-v1"||
      money(quote.member_discount_cents)!==0||money(quote.shipping_cents)!==0||
      money(quote.credit_tender_cents)!==0||money(quote.subtotal_cents)!==money(quote.total_cents))
      throw new DomainError("COMMERCE_QUOTE_POLICY_CHANGED","结算规则已更新，请重新获取报价",409);
  }

  private async catalogRow(client: DbClient, skuId: string, lockInventory: boolean, requireSellable = true,at=new Date()): Promise<CatalogCheckoutRow> {
    const suffix = lockInventory ? " FOR UPDATE OF i" : " FOR SHARE OF p,s,pr,i";
    const result = await client.query<CatalogCheckoutRow>(`SELECT p.id product_id,p.code product_code,p.name product_name,p.image_path product_image,p.source_kind,
      effective_shopping_points_multiplier(p.id,$2::timestamptz) AS shopping_points_multiplier,p.qualification_status,p.publication_status,p.version product_version,s.id sku_id,s.code sku_code,s.label sku_label,
      s.active sku_active,s.version sku_version,pr.currency,pr.amount_cents,pr.version price_version,
      i.stock_on_hand,i.reserved_quantity,i.version inventory_version
      FROM catalog_product p JOIN catalog_sku s ON s.product_id=p.id JOIN catalog_price pr ON pr.sku_id=s.id
      JOIN catalog_inventory_level i ON i.sku_id=s.id WHERE s.id=$1${suffix}`, [skuId,at]);
    const row = result.rows[0];
    if (!row) throw new DomainError("CATALOG_SKU_NOT_FOUND", "商品规格不存在", 404);
    if(requireSellable)checkOffer(row.product_code,row.sku_code,row.amount_cents);
    if(requireSellable&&row.product_code==='aigerong-v4-04'&&!mappedEdition(row.product_code,row.sku_code,row.sku_label,row.amount_cents,row.price_version))
      throw new DomainError("CATALOG_PRODUCT_NOT_SELLABLE","洗护组合已更新，请重新选择",409);
    if(requireSellable&&this.options.formalPayment&&row.source_kind!=="admin")
      throw new DomainError("COMMERCE_FORMAL_PRODUCT_REQUIRED","正式订单只能使用已审核的正式商品",409);
    if (requireSellable && !this.options.formalPayment && row.source_kind !== "synthetic_test") throw new DomainError("COMMERCE_ORDER_SYNTHETIC_ONLY", "当前待支付订单流程仅供隔离合成测试", 409);
    if (requireSellable && (row.qualification_status !== "eligible" || row.publication_status !== "published" || !row.sku_active)) {
      throw new DomainError("CATALOG_PRODUCT_NOT_SELLABLE", "商品或规格当前不可售，请返回商品页刷新", 409);
    }
    if(requireSellable)row.stock_on_hand-=await unverifiedReleases(client,row.product_code,row.sku_id);
    return row;
  }

  private quoteView(row: QuoteRow, item: CatalogCheckoutRow) {
    const reference=referencePrice(row.pricing_rule_version,[{...item,unit_price_cents:row.unit_price_cents}]);
    return { ...(reference?{referenceUnitPriceCents:reference}:{}),id: row.id, status: row.status, currency: row.currency, quantity: row.quantity, unitPriceCents: row.unit_price_cents,
      ...(row.coupon_id?{couponId:row.coupon_id,couponDiscountCents:row.coupon_discount_cents}:{}),
      subtotalCents: money(row.subtotal_cents), memberDiscountCents: money(row.member_discount_cents), shippingCents: money(row.shipping_cents),
      totalCents: money(row.total_cents),creditTenderCents:money(row.credit_tender_cents),
      cashPayableCents:money(row.total_cents)-money(row.credit_tender_cents),
      shoppingPointsMultiplier:row.shopping_points_multiplier,pointsSpent:row.points_spent??0,pointsPolicyVersion:row.points_policy_version,pointsMaximum:row.points_maximum??0,
      fulfillmentPolicy: row.fulfillment_policy??null, pricingRuleVersion: row.pricing_rule_version, addressId: row.address_id,
      addressVersion: row.address_version, expiresAt: row.expires_at.toISOString(), serverTime: new Date().toISOString(), paymentAvailable: this.status().paymentAvailable,
      item: { productId: item.product_id, productCode: item.product_code, productName: item.product_name, image: offerImage(item.product_code,item.product_image,this.options.catalogEnvironment??"test"),
        skuId: item.sku_id, skuCode: item.sku_code, skuLabel: item.sku_label } };
  }

  async quote(memberId: string | undefined, principalId: string | undefined, keyInput: string, input: Record<string, unknown>, now = new Date()) {
    this.requireEnabled(); const owner = member(memberId); const actor = principal(principalId); const idempotencyKey = key(keyInput);
    supportedCheckoutFields(input,["skuId","quantity","addressId","addressVersion","creditCents","points","couponId","sharingSource"]);
    const sharingSource = checkoutSharingSource(input.sharingSource);
    const requestedPoints=input.points===undefined?0:integer(input.points,'POINTS_AMOUNT_INVALID',0,2147483647);
    const creditCents=input.creditCents===undefined?0:integer(input.creditCents,"CREDIT_AMOUNT_INVALID",0,MAX_TOTAL_CENTS);
    if(creditCents&&!this.options.isolatedCreditCheckout)
      throw new DomainError("SHOPPING_CREDIT_LIVE_DISABLED","购物权益下单仅供隔离合成测试",503);
    const normalized = { skuId: uuid(input.skuId, "SKU_ID_INVALID"), quantity: integer(input.quantity, "ORDER_QUANTITY_INVALID", 1, 99),
      addressId: uuid(input.addressId, "DELIVERY_ADDRESS_NOT_FOUND"), addressVersion: version(input.addressVersion),
      creditCents,...(requestedPoints?{points:requestedPoints}:{}),...(input.couponId?{couponId:uuid(input.couponId,'COUPON_ID_INVALID')}:{}), ...(sharingSource ? { sharingSource } : {}) };
    if(input.couponId!==undefined&&input.couponId!==null&&input.couponId!==''&&!normalized.couponId)throw new DomainError('COUPON_ID_INVALID','优惠券编号无效',422);
    if(creditCents&&requestedPoints)throw new DomainError('POINTS_CREDIT_COMBINATION_UNSUPPORTED','本次请单独选择积分抵扣或购物权益',422);
    if(creditCents&&normalized.couponId)throw new DomainError('COUPON_CREDIT_COMBINATION_UNSUPPORTED','请单独选择优惠券或购物权益',422);
    const requestHash = hash(normalized);
    return transaction(this.pool, async client => {
      await requireActiveMemberWithClient(client,owner);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`commerce-quote:${owner}:${idempotencyKey}`]);
      const replay = await client.query<QuoteRow>("SELECT * FROM commerce_checkout_quote WHERE member_id=$1 AND idempotency_key=$2", [owner, idempotencyKey]);
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== requestHash) throw new DomainError("IDEMPOTENCY_CONFLICT", "同一请求键不能用于不同结算内容", 409);
        this.requireFormalRefundableQuote(replay.rows[0]);
        const item = await this.catalogRow(client, replay.rows[0].sku_id, false, false);
        return this.quoteView(replay.rows[0], item);
      }
      const delivery=await this.addresses.checkoutSnapshot(client, owner, normalized.addressId, normalized.addressVersion);
      const fulfillmentPolicy=launchFulfillmentPolicy(delivery.payload,true);
      const item = await this.catalogRow(client, normalized.skuId, false,true,now);
      const available = item.stock_on_hand - item.reserved_quantity;
      if (available < normalized.quantity) throw new DomainError("INVENTORY_NOT_AVAILABLE", "当前库存不足，请调整数量后重试", 409);
      const subtotal = item.amount_cents * normalized.quantity;
      if (!Number.isSafeInteger(subtotal) || subtotal > MAX_TOTAL_CENTS) throw new DomainError("COMMERCE_MONEY_OVERFLOW", "订单金额超过支持范围", 422);
      if(creditCents>=subtotal)
        throw new DomainError("CREDIT_CASH_COMPONENT_REQUIRED","隔离测试订单至少保留一分渠道现金支付",422);
      // Launch freight is owner-approved as zero. Sales/payment remain gated;
      // no member discount or carrier reachability is inferred from this policy.
      const coupon=normalized.couponId?await quotePurchaseCoupon(client,owner,normalized.couponId,item.product_id,subtotal,now):null;
      const couponDiscount=coupon?.discount_cents??0;
      const pointsQuote=await quoteMemberPoints(client,owner,item.sku_id,subtotal-couponDiscount,requestedPoints,now);
      const pricingRuleVersion = checkoutRule(coupon?'activity-coupon-v1':requestedPoints?'member-points-discount-v1':this.options.formalPayment?"launch-base-price-free-shipping-v1":"r4b-synthetic-base-price-v1",item);
      const total=subtotal-pointsQuote.discount-couponDiscount;
      const expiresAt = new Date(now.getTime() + this.options.quoteTtlMinutes * 60_000);
      // Login/onboarding can replace the original product page. Only recover the
      // same signed-in registration journey. Never look up a generic last click.
      const checkoutSource=sharingSource??(this.options.sharing
        ? await registrationCheckoutSource(client,owner,item.product_code,now,this.options.quoteTtlMinutes)
        : undefined);
      const inserted = await client.query<QuoteRow>(`INSERT INTO commerce_checkout_quote(member_id,product_id,sku_id,address_id,address_version,quantity,currency,
        unit_price_cents,subtotal_cents,member_discount_cents,shipping_cents,total_cents,credit_tender_cents,
        pricing_rule_version,product_version,sku_version,price_version,
        idempotency_key,request_hash,expires_at,created_at,fulfillment_policy,points_spent,points_policy_version,points_offer_version,points_maximum,shopping_points_multiplier,coupon_id,coupon_discount_cents,coupon_version,sharing_source)
        VALUES($1,$2,$3,$4,$5,$6,'CNY',$7,$8,$19,0,$20,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING *`,
        [owner,item.product_id,item.sku_id,normalized.addressId,normalized.addressVersion,normalized.quantity,item.amount_cents,subtotal,
          creditCents,pricingRuleVersion,item.product_version,item.sku_version,item.price_version,idempotencyKey,requestHash,expiresAt,now,fulfillmentPolicy,
          pointsQuote.discount+couponDiscount,total,requestedPoints,pointsQuote.policyVersion,pointsQuote.offerVersion,pointsQuote.maximum,item.shopping_points_multiplier,coupon?.id??null,couponDiscount,coupon?.version??null,checkoutSource??null]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.quote.create','commerce_checkout_quote',$2,$3,gen_random_uuid()::text)`, [actor, inserted.rows[0]!.id,
        { skuId: item.sku_id, quantity: normalized.quantity, totalCents: total, expiresAt: expiresAt.toISOString() }]);
      return {...this.quoteView(inserted.rows[0]!, item),pointsMaximum:pointsQuote.maximum,pointsEnabled:pointsQuote.enabled,
        ...(pointsQuote.pointsMemberDay?{pointsMemberDay:pointsQuote.pointsMemberDay}:{}),
        ...(pointsQuote.pointsPerYuan?{pointsPerYuan:pointsQuote.pointsPerYuan,pointsCapBps:pointsQuote.capBps}:{})};
    }, "SERIALIZABLE");
  }

  private async orderView(client: DbClient | pg.Pool, row: OrderRow, audience: "member" | "management" = "member") {
    const refundedCents=(await this.refundedTotals(client,[row.id])).get(row.id)??0;
    const paymentReview=row.status==='paid'?undefined:(await this.paymentReviews(client,[row.id])).get(row.id);
    const aftersale=row.status==='paid'?(await this.openAftersales(client,[row.id])).get(row.id):undefined;
    const aftersaleCaseId=audience==='management'&&row.status==='paid'
      ?aftersale?.caseId??(await client.query<{id:string}>(`SELECT id FROM commerce_aftersale_case
        WHERE order_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`,[row.id])).rows[0]?.id:undefined;
    const lines = await client.query<OrderLineRow>("SELECT * FROM commerce_order_line WHERE order_id=$1 ORDER BY line_number", [row.id]);
    const address = await client.query<OrderAddressRow>("SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1", [row.id]);
    const addressPayload = address.rows[0] ? this.addresses.openOrderSnapshot(row.member_id, row.id, address.rows[0].encrypted_payload, address.rows[0].payload_hmac, address.rows[0].key_version) : null;
    const addressView = !addressPayload ? null : audience === "member" ? addressPayload : {
      recipientNameMasked: `${Array.from(addressPayload.recipientName)[0] ?? ""}**`,
      phoneMasked: addressPayload.phone.length > 4 ? `****${addressPayload.phone.slice(-4)}` : "****",
      province: addressPayload.province, city: addressPayload.city, district: addressPayload.district
    };
    const paymentFacts=audience==='member'&&row.status==='paid'&&row.transaction_source_kind==='verified_commerce'&&row.paid_at
      ? (await client.query<{payer_total_cents:string;discount_cents:string;payer_refund:string|null}>(`
        SELECT a.payer_total_cents,a.discount_cents,
          (SELECT sum(ra.payer_refund_cents) FROM commission_refund_intent ri
           JOIN commerce_refund_amount ra ON ra.refund_intent_id=ri.id
           WHERE ri.order_id=i.order_id AND ri.state='succeeded') AS payer_refund
        FROM commerce_verified_payment_amount a
        JOIN commission_payment_inbox i ON i.id=a.payment_inbox_id WHERE i.order_id=$1 AND i.state='applied'
          AND i.amount_cents=$2 AND a.payer_total_cents+a.discount_cents=i.amount_cents LIMIT 2`,
        [row.id,money(row.total_cents)-money(row.credit_tender_cents)])).rows
      : [];
    const verifiedPayment=paymentFacts.length===1?paymentFacts[0]:undefined;
    const creditAmount=money(row.credit_tender_cents);
    const paymentMethod=verifiedPayment?(creditAmount>0?'wechat_pay_and_credit':'wechat_pay')
      : row.status==='paid'&&creditAmount>0&&creditAmount===money(row.total_cents)?'shopping_credit':null;
    const actualPaidCents=verifiedPayment?money(verifiedPayment.payer_total_cents):paymentMethod==='shopping_credit'?0:null;
    const payerRefundCents=verifiedPayment?money(verifiedPayment.payer_refund??0):null;
    const reference=referencePrice(row.pricing_rule_version,lines.rows);
    const paymentDiscountCents=verifiedPayment?money(verifiedPayment.discount_cents):0;
    return { id: row.id, orderNumber: row.order_number, status: row.status, refundedCents, currency: row.currency, subtotalCents: money(row.subtotal_cents),
      ...(paymentReview?{paymentReview}:{}),
      ...(aftersale?{aftersale}:{}),
      ...(aftersaleCaseId?{aftersaleCaseId}:{}),
      ...(row.coupon_id?{couponId:row.coupon_id,couponDiscountCents:row.coupon_discount_cents}:{}),
      memberDiscountCents: money(row.member_discount_cents), shippingCents: money(row.shipping_cents), totalCents: money(row.total_cents),
      creditTenderCents:money(row.credit_tender_cents),cashPayableCents:money(row.total_cents)-money(row.credit_tender_cents),
      shoppingPointsMultiplier:row.shopping_points_multiplier,pointsSpent:row.points_spent??0,
      fulfillmentPolicy: row.fulfillment_policy??null, pricingRuleVersion: row.pricing_rule_version, version: row.version, expiresAt: row.expires_at.toISOString(),
      cancelledAt: row.cancelled_at?.toISOString() ?? null, expiredAt: row.expired_at?.toISOString() ?? null,
      terminalReason: row.terminal_reason, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), paymentAvailable: this.status().paymentAvailable,
      transactionSourceKind:row.transaction_source_kind,
      ...(audience==='member'?{paidAt:row.status==='paid'?row.paid_at?.toISOString()??null:null,paymentMethod,actualPaidCents,paymentDiscountCents,
        ...(reference?{referenceUnitPriceCents:reference}:{}),
        ...(payerRefundCents!==null&&actualPaidCents!==null&&payerRefundCents<=actualPaidCents&&payerRefundCents<=refundedCents
          ?{payerRefundCents}:{})}:{}),
      lines: lines.rows.map(line => ({ id: line.id, lineNumber: line.line_number, productCode: line.product_code, productName: line.product_name,
        skuCode: line.sku_code, skuLabel: line.sku_label, image: offerImage(line.product_code,line.image_path,this.options.catalogEnvironment??"test"), quantity: line.quantity,
        unitPriceCents: line.unit_price_cents, subtotalCents: money(line.line_subtotal_cents), discountCents: money(line.line_discount_cents),
        totalCents: money(line.line_total_cents),creditTenderCents:money(line.credit_tender_cents),
        cashPayableCents:money(line.line_total_cents)-money(line.credit_tender_cents) })),
      address: addressView };
  }

  private orderSummaryView(row: OrderRow, lines: OrderLineRow[],receipt?:{platform_order_state:number;in_complaint:boolean;observed_at:Date},refundedCents=0,receiptHeld=false) {
    return { id: row.id, orderNumber: row.order_number, status: row.status, refundedCents, currency: row.currency, subtotalCents: money(row.subtotal_cents),
      ...(row.coupon_id?{couponId:row.coupon_id,couponDiscountCents:row.coupon_discount_cents}:{}),
      memberDiscountCents: money(row.member_discount_cents), shippingCents: money(row.shipping_cents), totalCents: money(row.total_cents),
      creditTenderCents:money(row.credit_tender_cents),cashPayableCents:money(row.total_cents)-money(row.credit_tender_cents),
      fulfillmentPolicy: row.fulfillment_policy??null, pricingRuleVersion: row.pricing_rule_version, version: row.version, expiresAt: row.expires_at.toISOString(),
      cancelledAt: row.cancelled_at?.toISOString() ?? null, expiredAt: row.expired_at?.toISOString() ?? null,
      terminalReason: row.terminal_reason, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), paymentAvailable: this.status().paymentAvailable,
      transactionSourceKind:row.transaction_source_kind,
      wechatReceipt:receipt?receiptView(receipt.platform_order_state,receipt.in_complaint,receipt.observed_at,receiptHeld):null,
      lines: lines.map(line => ({ id: line.id, lineNumber: line.line_number, productCode: line.product_code, productName: line.product_name,
        skuCode: line.sku_code, skuLabel: line.sku_label, image: offerImage(line.product_code,line.image_path,this.options.catalogEnvironment??"test"), quantity: line.quantity,
        unitPriceCents: line.unit_price_cents, subtotalCents: money(line.line_subtotal_cents), discountCents: money(line.line_discount_cents),
        totalCents: money(line.line_total_cents),creditTenderCents:money(line.credit_tender_cents),
        cashPayableCents:money(line.line_total_cents)-money(line.credit_tender_cents) })),
      // List endpoints deliberately omit delivery snapshots. Full or redacted
      // addresses are loaded only by the corresponding detail endpoint.
      address: null };
  }

  private async listPage(client: DbClient, owner: string | null, limit: number, cursor: { at: string; id: string } | null,filter?:{stage:string;from:string|null;through:string|null;scope:string}) {
    const refundSql=`COALESCE((SELECT sum(a.gross_cents) FROM commission_refund_intent i JOIN commerce_refund_amount a ON a.refund_intent_id=i.id WHERE i.order_id=o.id AND i.state='succeeded'),0)`;
    const receivedPayment=`EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=o.id)`;
    const stages:Record<string,string>={all:'true',pending_payment:`o.status='pending_payment' AND NOT ${receivedPayment}`,
      payment_review:`o.status<>'paid' AND ${receivedPayment}`,
      unshipped:`o.status='paid' AND ${refundSql}<o.total_cents AND NOT (${shipmentRefundHold}) AND NOT (${shipmentAftersaleHold})
        AND NOT EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id)`,
      shipped:`o.status='paid' AND EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id AND s.receipt_confirmed_at IS NULL)`,completed:`EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id AND s.receipt_confirmed_at IS NOT NULL)`,refunded:`${refundSql}>0`,closed:`o.status IN ('cancelled','expired') AND NOT ${receivedPayment}`};
    const predicate=stages[filter?.stage??'all']!+" AND ($4::date IS NULL OR o.created_at>=($4::date::timestamp AT TIME ZONE 'Asia/Shanghai')) AND ($5::date IS NULL OR o.created_at<(($5::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'))";
    const page = owner
      ? await client.query<OrderRow>(`SELECT commerce_order.*,created_at::text AS cursor_at,
          (SELECT a.payer_total_cents FROM commission_payment_inbox f JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=f.id
           WHERE f.order_id=commerce_order.id AND f.state='applied' AND commerce_order.status='paid'
            AND commerce_order.paid_at IS NOT NULL AND commerce_order.transaction_source_kind='verified_commerce'
            AND f.amount_cents=commerce_order.total_cents-commerce_order.credit_tender_cents
            AND a.payer_total_cents+a.discount_cents=f.amount_cents) AS actual_paid,
          (SELECT sum(ra.payer_refund_cents) FROM commission_refund_intent i JOIN commerce_refund_amount ra ON ra.refund_intent_id=i.id
           WHERE i.order_id=commerce_order.id AND i.state='succeeded') AS actual_refund
          FROM commerce_order WHERE member_id=$1 AND ($2::timestamptz IS NULL OR (created_at,id)<($2::timestamptz,$3::uuid))
          ORDER BY created_at DESC,id DESC LIMIT $4`, [owner,cursor?.at??null,cursor?.id??null,limit+1])
      : await client.query<OrderRow>(`SELECT o.*,o.created_at::text AS cursor_at,m.display_name AS buyer_name,n.number::text AS buyer_number
          FROM commerce_order o LEFT JOIN member m ON m.id=o.member_id AND m.status<>'deleted'
          LEFT JOIN member_card_number n ON n.member_id=m.id
          WHERE ($1::timestamptz IS NULL OR (o.created_at,o.id)<($1::timestamptz,$2::uuid)) AND ${predicate}
          ORDER BY o.created_at DESC,o.id DESC LIMIT $3`, [cursor?.at??null,cursor?.id??null,limit+1,filter?.from??null,filter?.through??null]);
    const hasMore = page.rows.length > limit;
    const rows = page.rows.slice(0, limit);
    const ids = rows.map(row => row.id);
    const linePage = ids.length
      ? await client.query<OrderLineRow>("SELECT * FROM commerce_order_line WHERE order_id=ANY($1::uuid[]) ORDER BY order_id,line_number", [ids])
      : { rows: [] as OrderLineRow[] };
    const byOrder = new Map<string, OrderLineRow[]>();
    for (const line of linePage.rows) {
      const orderId = line.order_id;
      const existing = byOrder.get(orderId) ?? [];
      existing.push(line);
      byOrder.set(orderId, existing);
    }
    const observed=ids.length?await client.query<{order_id:string;platform_order_state:number;in_complaint:boolean;observed_at:Date}>(
      `SELECT order_id,platform_order_state,in_complaint,observed_at
        FROM commerce_wechat_receipt_observation WHERE order_id=ANY($1::uuid[]) AND observed_at IS NOT NULL`,[ids]):{rows:[]};
    const byReceipt=new Map(observed.rows.map(item=>[item.order_id,item]));
    const refunded=await this.refundedTotals(client,ids);
    const paymentReviews=await this.paymentReviews(client,rows.filter(row=>row.status!=='paid').map(row=>row.id));
    const aftersales=await this.openAftersales(client,rows.filter(row=>row.status==='paid').map(row=>row.id));
    const fulfillment=ids.length?(await client.query<{order_id:string;receipt_confirmed_at:Date|null;delivery_method:string;delivered:boolean;exception:boolean}>(
      `SELECT s.order_id,s.receipt_confirmed_at,s.delivery_method,(s.logistics_state='exception' OR ${parcelReview('s.order_id')}) AS exception,
        (s.logistics_state='delivered' OR s.logistics_state='shipped' AND c.signed_at IS NOT NULL) AS delivered
        FROM commerce_shipment s LEFT JOIN commerce_courier_tracking c ON c.shipment_id=s.id WHERE s.order_id=ANY($1::uuid[])`,[ids])).rows:[];
    const shipping=new Map(fulfillment.map(row=>[row.order_id,row]));
    const total=!owner?(await client.query<{n:number}>(`SELECT count(*)::int AS n FROM commerce_order o WHERE ${predicate.replaceAll('$4','$1').replaceAll('$5','$2')}`, [filter?.from??null,filter?.through??null])).rows[0]!.n:null;
    return { totalCount:total,items: rows.map(row => {
      const aftersale=aftersales.get(row.id);
      const paymentReview=paymentReviews.get(row.id);
      const shipment=shipping.get(row.id);
      const fulfillmentState=!shipment?'unshipped':shipment.receipt_confirmed_at?'completed':
        shipment.exception?(owner?'exception':'shipped'):shipment.delivered?'delivered':'shipped';
      return {...this.orderSummaryView(row,byOrder.get(row.id)??[],byReceipt.get(row.id),refunded.get(row.id)??0,
        !shipment||shipment.exception||shipment.receipt_confirmed_at!==null),
        ...(paymentReview?{paymentReview}:{}),
        fulfillmentState,...(shipment?{shipmentDeliveryMethod:shipment.delivery_method}:{}),...(aftersale?{aftersale}:{}),
        ...(owner?(row.actual_paid==null?{}:{actualPaidCents:money(row.actual_paid),payerRefundCents:money(row.actual_refund??0)}):{buyerName:row.buyer_name??null,buyerNumber:row.buyer_number??null})};
    }), nextCursor: hasMore ? encodeCursor(rows[rows.length - 1]!,filter?.scope) : null };
  }

  private async paymentReviews(client:DbClient|pg.Pool,orderIds:string[]){
    const rows=orderIds.length?(await client.query<{order_id:string;phase:PaymentReview}>(`SELECT order_id,
      CASE WHEN bool_or(state='exception') THEN 'attention' ELSE 'confirming' END AS phase
      FROM commission_payment_inbox WHERE order_id=ANY($1::uuid[]) GROUP BY order_id`,[orderIds])).rows:[];
    return new Map(rows.map(row=>[row.order_id,row.phase]));
  }

  private async openAftersales(client:DbClient|pg.Pool,orderIds:string[]){
    const rows=orderIds.length?(await client.query<{order_id:string;id:string;phase:'returning'|'refund_review'|'refunding'|'refund_attention'}>(`SELECT DISTINCT ON (c.order_id) c.order_id,c.id,
      CASE WHEN r.state='rejected' OR i.state IN ('closed','abnormal') OR i.submission_quarantined_at IS NOT NULL
        OR EXISTS(SELECT 1 FROM commission_refund_inbox f WHERE f.refund_intent_id=i.id AND f.state='exception' AND f.quarantined_at IS NOT NULL)
        THEN 'refund_attention'
        WHEN c.kind='return_refund' AND c.state NOT IN ('quality_checked','refund_exception_approved','refund_pending') THEN 'returning'
        WHEN r.state IS DISTINCT FROM 'approved' THEN 'refund_review'
        ELSE 'refunding' END AS phase
      FROM commerce_aftersale_case c LEFT JOIN commerce_refund_request r ON r.id=c.refund_request_id
      LEFT JOIN commission_refund_intent i ON i.request_id=r.id
      WHERE c.order_id=ANY($1::uuid[]) AND c.state NOT IN ('cancelled','rejected')
        AND NOT (c.state='refund_pending' AND COALESCE(i.state='succeeded',false))
      ORDER BY c.order_id,c.created_at DESC,c.id DESC`,[orderIds])).rows:[];
    return new Map(rows.map(row=>[row.order_id,{caseId:row.id,phase:row.phase}]));
  }

  private async refundedTotals(client:DbClient|pg.Pool,orderIds:string[]){
    if(!orderIds.length)return new Map<string,number>();
    const rows=(await client.query<{order_id:string;amount:string}>(`SELECT i.order_id,
      sum(a.gross_cents)::text AS amount
      FROM commission_refund_intent i JOIN commerce_refund_amount a ON a.refund_intent_id=i.id
      WHERE i.order_id=ANY($1::uuid[]) AND i.state='succeeded'
      GROUP BY i.order_id`,[orderIds])).rows;
    return new Map(rows.map(row=>[row.order_id,money(row.amount)]));
  }

  async create(memberId: string | undefined, principalId: string | undefined, keyInput: string, input: Record<string, unknown>, traceId: string, now = new Date()) {
    this.requireEnabled(); const owner = member(memberId); const actor = principal(principalId); const idempotencyKey = key(keyInput);
    supportedCheckoutFields(input,["quoteId","shareVisits"]);
    const normalized = { quoteId: uuid(input.quoteId, "QUOTE_ID_INVALID") }; const requestHash = hash(normalized);
    return transaction(this.pool, async client => {
      await requireActiveMemberWithClient(client,owner);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`commerce-order:${owner}:${idempotencyKey}`]);
      const replay = await client.query<{ request_hash: string; response_body: { orderId?: string } }>(`SELECT request_hash,response_body FROM idempotency_operation
        WHERE principal_id=$1 AND operation='commerce.order.create' AND idempotency_key=$2`, [actor,idempotencyKey]);
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== requestHash) throw new DomainError("IDEMPOTENCY_CONFLICT", "同一请求键不能用于不同订单", 409);
        const replayId = replay.rows[0].response_body.orderId;
        const existing = replayId ? await client.query<OrderRow>("SELECT * FROM commerce_order WHERE id=$1 AND member_id=$2", [replayId,owner]) : null;
        if (!existing?.rows[0]) throw new DomainError("IDEMPOTENCY_RECORD_INVALID", "订单重试记录不完整，请联系客服", 500);
        return this.orderView(client, existing.rows[0]);
      }
      const quote = (await client.query<QuoteRow>("SELECT * FROM commerce_checkout_quote WHERE id=$1 AND member_id=$2 FOR UPDATE", [normalized.quoteId,owner])).rows[0];
      if (!quote) throw new DomainError("QUOTE_NOT_FOUND", "结算报价不存在", 404);
      if (quote.status === "consumed") {
        const existing = await client.query<OrderRow>("SELECT * FROM commerce_order WHERE source_quote_id=$1 AND member_id=$2", [quote.id,owner]);
        if (existing.rows[0]) return this.orderView(client,existing.rows[0]);
      }
      if (quote.status !== "active" || quote.expires_at <= now) {
        if (quote.status === "active") await client.query("UPDATE commerce_checkout_quote SET status='expired' WHERE id=$1", [quote.id]);
        throw new DomainError("QUOTE_EXPIRED", "结算报价已过期，请重新获取", 409);
      }
      this.requireFormalRefundableQuote(quote);
      if(quote.points_spent){
        const policy=(await client.query('SELECT rules FROM member_points_policy WHERE version=$1 AND approved_at IS NOT NULL',[quote.points_policy_version])).rows[0];
        if(policy?.rules.taskVersion===2&&Number(pointDay(now).slice(8))!==policy.rules.memberDay)throw new DomainError('POINTS_DISCOUNT_UNAVAILABLE','会员日已结束，请重新确认金额',409);
        const offer=(await client.query('SELECT version FROM catalog_price WHERE sku_id=$1 FOR SHARE',[quote.sku_id])).rows[0];
        if(!offer||offer.version!==quote.points_offer_version)throw new DomainError('POINTS_OFFER_CHANGED','商品价格已有更新，请重新确认',409);
      }
      const item = await this.catalogRow(client, quote.sku_id, true);
      if (item.product_id !== quote.product_id || item.product_version !== quote.product_version || item.sku_version !== quote.sku_version ||
          item.price_version !== quote.price_version || item.amount_cents !== quote.unit_price_cents) {
        throw new DomainError("QUOTE_STALE", "商品或价格已变化，请重新确认结算", 409);
      }
      const address = await this.addresses.checkoutSnapshot(client, owner, quote.address_id, quote.address_version);
      const available = item.stock_on_hand - item.reserved_quantity;
      if (available < quote.quantity) throw new DomainError("INVENTORY_NOT_AVAILABLE", "当前库存不足，请调整数量后重试", 409);
      const orderId = randomUUID(); const expiresAt = new Date(now.getTime() + this.options.pendingOrderTtlMinutes * 60_000);
      const number = orderNumber(now); const sealed = this.addresses.sealOrderSnapshot(owner,orderId,address.payload);
      this.options.formalPayment?.authorize();
      const paymentBinding=this.options.simulatedPayment??this.options.formalTestPayment??this.options.formalPayment;
      const transactionSource=paymentBinding?"verified_commerce":"synthetic_nonproduction";
      const birthday=(await client.query<{month:number}>(`SELECT substring(birthday_month_day,1,2)::int AS month FROM member_points_profile
        WHERE member_id=$1 AND birthday_month_day IS NOT NULL AND birthday_set_at<=$2`,[owner,now])).rows[0]?.month??null;
      const creditCents=money(quote.credit_tender_cents),cashPayable=money(quote.total_cents)-creditCents;
      if(creditCents&&(!this.options.isolatedCreditCheckout||!paymentBinding||cashPayable<1))
        throw new DomainError("SHOPPING_CREDIT_LIVE_DISABLED","购物权益支付组成仅供隔离合成测试",503);
      await recoverCheckoutContentVisits(client,owner,input.shareVisits,now);
      const order = (await client.query<OrderRow>(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,subtotal_cents,
        member_discount_cents,shipping_cents,total_cents,credit_tender_cents,pricing_rule_version,
        expires_at,created_at,updated_at,transaction_source_kind,fulfillment_policy,points_spent,points_policy_version,points_birthday_month,shopping_points_multiplier,coupon_id,coupon_discount_cents)
        VALUES($1,$2,$3,$4,'pending_payment',$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`,
        [orderId,number,owner,quote.id,quote.currency,quote.subtotal_cents,quote.member_discount_cents,
          quote.shipping_cents,quote.total_cents,creditCents,quote.pricing_rule_version,expiresAt,now,transactionSource,quote.fulfillment_policy,quote.points_spent,quote.points_policy_version,birthday,quote.shopping_points_multiplier,quote.coupon_id,quote.coupon_discount_cents??0])).rows[0]!;
      if(quote.points_spent)await reserveMemberPoints(client,owner,orderId,quote.points_spent,now);
      await reservePurchaseCoupon(client,owner,quote,orderId,now);
      if(creditCents)await reserveCreditForCheckout(client,owner,orderId,creditCents);
      if(paymentBinding){
        const identity=(await client.query<{openid:string}>(`SELECT openid FROM wechat_identity
          WHERE member_id=$1 AND provider='wechat_miniprogram' AND app_id=$2
          ORDER BY created_at DESC,id DESC LIMIT 1`,[owner,paymentBinding.appId])).rows[0];
        if(!identity)throw new DomainError("PAYMENT_PAYER_IDENTITY_REQUIRED","当前微信身份不可用于此订单支付",409);
        await client.query(`INSERT INTO commerce_payment_attempt(order_id,out_trade_no,member_id,payer_openid,
          app_id,merchant_id,amount_cents,currency,quote_id,pricing_rule_version,quote_price_version,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,'CNY',$8,$9,$10,$11)`,
          [orderId,number,owner,identity.openid,paymentBinding.appId,
            paymentBinding.merchantId,cashPayable,quote.id,quote.pricing_rule_version,quote.price_version,expiresAt]);
      }
      await client.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,sku_label,image_path,
        quantity,unit_price_cents,line_subtotal_cents,line_discount_cents,line_total_cents,credit_tender_cents)
        VALUES($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [orderId,item.product_id,item.sku_id,item.product_code,item.product_name,item.sku_code,item.sku_label,item.product_image,quote.quantity,quote.unit_price_cents,
          quote.subtotal_cents,quote.member_discount_cents,money(quote.subtotal_cents)-money(quote.member_discount_cents),creditCents]);
      const cashMerchandiseCents=money(quote.subtotal_cents)-money(quote.member_discount_cents)-creditCents;
      const protectedSharingSource=paymentBinding&&cashMerchandiseCents>0 ? quote.sharing_source : null;
      if(protectedSharingSource){
        if(!this.options.sharing)throw new DomainError("CHECKOUT_SHARING_UNAVAILABLE","推广归属服务暂时不可用，请重试",503);
        await this.options.sharing.recordCheckoutVisit(client,owner,item.product_code,protectedSharingSource);
      }
      const commission=await this.commercial.snapshotOrder(client,orderId,owner,transactionSource,cashMerchandiseCents,now);
      const sharingTracked=commission?.program==='sharing_officer';
      if(sharingTracked&&cashMerchandiseCents>0&&this.options.requireSharingRoute&&(!paymentBinding||!this.options.profitSharing)){
        throw new DomainError('SHARING_TERMS_UNAVAILABLE','微信分账暂未开放，推广订单暂不能支付',503);
      }
      if(sharingTracked&&paymentBinding&&cashMerchandiseCents>0&&this.options.profitSharing){
        const terms=this.options.profitSharing;
        terms.authorize();
        const routed=await client.query(`INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days,agreement_version)
          SELECT s.order_id,$2,$3,$4 FROM commission_order_snapshot s JOIN sharing_policy p ON p.id=s.sharing_policy_id
          WHERE s.order_id=$1 AND s.program='sharing_officer' AND s.basis_points=3000
           AND s.source_kind='verified_commerce' AND p.release_days<$3`,[orderId,terms.effectiveOn,terms.freezeDays,terms.agreementVersion??'V2.0.4']);
        if(!routed.rowCount)throw new DomainError('SHARING_TERMS_UNAVAILABLE','推广订单结算规则待核对，请稍后重试',503);
      }
      if(protectedSharingSource&&!sharingTracked&&
        (await client.query("SELECT 1 FROM sharing_product_checkout_visit($1)",[orderId])).rowCount){
        throw new DomainError("CHECKOUT_SHARING_UNAVAILABLE","推广归属记录暂未完成，请重试",503);
      }
      await client.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
        VALUES($1,$2,$3,$4,$5,$6)`, [orderId,sealed.encryptedPayload,sealed.payloadHmac,sealed.keyVersion,address.id,address.version]);
      await client.query(`INSERT INTO commerce_inventory_reservation(order_id,sku_id,quantity,expires_at) VALUES($1,$2,$3,$4)`, [orderId,item.sku_id,quote.quantity,expiresAt]);
      await client.query(`UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity+$2,version=version+1,updated_by=$3,updated_at=$4 WHERE sku_id=$1`,
        [item.sku_id,quote.quantity,actor,now]);
      await client.query("UPDATE commerce_checkout_quote SET status='consumed',consumed_at=$2 WHERE id=$1", [quote.id,now]);
      await client.query(`INSERT INTO commerce_order_transition(order_id,from_status,to_status,reason_code,actor_principal_id,order_version,occurred_at)
        VALUES($1,NULL,'pending_payment','ORDER_CREATED',$2,1,$3)`, [orderId,actor,now]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.order.create','commerce_order',$2,$3,$4)`, [actor,orderId,{ status:"pending_payment", totalCents:money(quote.total_cents), quantity:quote.quantity,
          ...(sharingTracked?{sharingAttribution:"tracked"}:protectedSharingSource?{sharingAttribution:"ineligible"}:{}) },traceId]);
      await enqueue(client,{eventType:"commerce.order.created.v1",aggregateType:"commerce_order",aggregateId:orderId,aggregateVersion:1,
        businessKey:`commerce-order:${orderId}:v1`,payload:{orderId,orderNumber:number,status:"pending_payment",currency:quote.currency,totalCents:money(quote.total_cents)},occurredAt:now});
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,business_key,request_hash,response_status,response_body)
        VALUES($1,'commerce.order.create',$2,$3,$4,200,$5)`, [actor,idempotencyKey,`quote:${quote.id}`,requestHash,{orderId}]);
      return this.orderView(client,order);
    }, "SERIALIZABLE");
  }

  private async release(client: DbClient, orderId: string, reason: string, now: Date, actor: string): Promise<void> {
    await settleOrderPoints(client,orderId,'release',now);
    await settlePurchaseCoupon(client,orderId,'release',now);
    const credit=(await client.query<{credit_tender_cents:string}>(
      "SELECT credit_tender_cents FROM commerce_order WHERE id=$1",[orderId])).rows[0];
    if(credit&&money(credit.credit_tender_cents)>0)
      await releaseReservedCreditForCheckout(client,orderId,money(credit.credit_tender_cents),actor);
    const reservations = await client.query<{ id:string; sku_id:string; quantity:number }>("SELECT id,sku_id,quantity FROM commerce_inventory_reservation WHERE order_id=$1 AND status='active' FOR UPDATE", [orderId]);
    for (const reservation of reservations.rows) {
      const inventory = await client.query<{reserved_quantity:number}>("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1 FOR UPDATE", [reservation.sku_id]);
      if (!inventory.rows[0] || inventory.rows[0].reserved_quantity < reservation.quantity) throw new DomainError("INVENTORY_RESERVATION_DRIFT", "库存预留状态不一致", 500);
      await client.query("UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity-$2,version=version+1,updated_by=$3,updated_at=$4 WHERE sku_id=$1", [reservation.sku_id,reservation.quantity,actor,now]);
      await client.query("UPDATE commerce_inventory_reservation SET status='released',released_at=CASE WHEN quantity>1 AND EXISTS(SELECT FROM catalog_sku s WHERE s.id=commerce_inventory_reservation.sku_id AND s.code~'^AIGERONG_V4_(0[1-6]|04_(SS|CC))$') THEN clock_timestamp() ELSE $2::timestamptz END,release_reason=$3 WHERE id=$1", [reservation.id,now,reason]);
    }
  }

  async cancel(memberId: string | undefined, principalId: string | undefined, orderIdInput: string, keyInput: string, input: Record<string, unknown>, traceId: string, now = new Date(), verifiedClose?: {attemptId:string;channelState:'CLOSED'|'ORDER_NOT_EXIST'}) {
    const owner=member(memberId); const actor=principal(principalId); const orderId=uuid(orderIdInput,"ORDER_ID_INVALID"); const idempotencyKey=key(keyInput);
    const normalized={operation:"commerce.order.cancel",actor,memberId:owner,orderId,expectedVersion:version(input.expectedVersion),reason:typeof input.reason==="string"?input.reason.trim():""};
    if (Array.from(normalized.reason).length<3 || Array.from(normalized.reason).length>500) throw new DomainError("ORDER_CANCEL_REASON_INVALID","请填写取消原因",422);
    const requestHash=hash(normalized);
    return transaction(this.pool,async client=>{
      await requireActiveMemberWithClient(client,owner);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`commerce-order-cancel:${actor}:${idempotencyKey}`]);
      const replay=await client.query<{request_hash:string;business_key:string;response_body:{orderId?:string;orderVersion?:number;status?:string}}>("SELECT request_hash,business_key,response_body FROM idempotency_operation WHERE principal_id=$1 AND operation='commerce.order.cancel' AND idempotency_key=$2",[actor,idempotencyKey]);
      if(replay.rows[0]&&replay.rows[0].request_hash!==requestHash)throw new DomainError("IDEMPOTENCY_CONFLICT","同一请求键不能用于不同取消请求",409);
      if(replay.rows[0]){
        const replayId=replay.rows[0].response_body.orderId;
        if(!replayId||replayId!==orderId||!replay.rows[0].business_key.startsWith(`${replayId}:`))throw new DomainError("IDEMPOTENCY_CONFLICT","同一请求键不能用于不同取消目标",409);
        const recorded=(await client.query<OrderRow>("SELECT * FROM commerce_order WHERE id=$1 AND member_id=$2",[replayId,owner])).rows[0];
        if(!recorded||recorded.status!=="cancelled"||recorded.version!==replay.rows[0].response_body.orderVersion)throw new DomainError("IDEMPOTENCY_RECORD_INVALID","订单取消重试记录不完整，请联系客服",500);
        return this.orderView(client,recorded);
      }
      const current=(await client.query<OrderRow>("SELECT * FROM commerce_order WHERE id=$1 AND member_id=$2 FOR UPDATE",[orderId,owner])).rows[0];
      if(!current)throw new DomainError("ORDER_NOT_FOUND","订单不存在",404);
      if(current.status!=="pending_payment")throw new DomainError("ORDER_NOT_CANCELLABLE","当前订单状态不可取消",409);
      const source=(await client.query<{transaction_source_kind:string}>(
        "SELECT transaction_source_kind FROM commerce_order WHERE id=$1",[orderId])).rows[0]?.transaction_source_kind;
      if(source==="verified_commerce"){
        const attempt=(await client.query<{id:string;state:string;first_dispatch_started_at:Date|null}>(
          "SELECT id,state,first_dispatch_started_at FROM commerce_payment_attempt WHERE order_id=$1 FOR UPDATE",[orderId])).rows[0];
        if(attempt?.state!=="closed"&&(!verifiedClose||attempt?.id!==verifiedClose.attemptId||attempt.state==="paid"||
          (verifiedClose.channelState==='ORDER_NOT_EXIST'&&(attempt.state!=='prepared'||attempt.first_dispatch_started_at!==null))))
          throw new DomainError("PAYMENT_CLOSE_REQUIRED","须先核对并关闭渠道原订单，才能取消",409);
      }
      if(current.version!==normalized.expectedVersion)throw new DomainError("ORDER_VERSION_CONFLICT","订单状态已变化，请刷新后重试",409);
      if(source==="verified_commerce"&&verifiedClose){
        await client.query(`UPDATE commerce_payment_attempt SET state='closed',request_lease_until=NULL,
          updated_at=clock_timestamp() WHERE id=$1 AND order_id=$2 AND state<>'closed'`,[verifiedClose.attemptId,orderId]);
      }
      await this.release(client,orderId,"USER_CANCELLED",now,actor);
      const updated=(await client.query<OrderRow>(`UPDATE commerce_order SET status='cancelled',cancelled_at=$2,terminal_reason=$3,version=version+1,updated_at=$2 WHERE id=$1 RETURNING *`,[orderId,now,normalized.reason])).rows[0]!;
      await client.query(`INSERT INTO commerce_order_transition(order_id,from_status,to_status,reason_code,actor_principal_id,order_version,occurred_at)
        VALUES($1,'pending_payment','cancelled','USER_CANCELLED',$2,$3,$4)`,[orderId,actor,updated.version,now]);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
        VALUES($1,'commerce.order.cancel','commerce_order',$2,'USER_CANCELLED',$3,$4,$5)`,[actor,orderId,{status:current.status,version:current.version},{status:updated.status,version:updated.version},traceId]);
      await enqueue(client,{eventType:"commerce.order.cancelled.v1",aggregateType:"commerce_order",aggregateId:orderId,aggregateVersion:updated.version,
        businessKey:`commerce-order:${orderId}:v${updated.version}`,payload:{orderId,status:"cancelled",reasonCode:"USER_CANCELLED"},occurredAt:now});
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,business_key,request_hash,response_status,response_body)
        VALUES($1,'commerce.order.cancel',$2,$3,$4,200,$5)`,[actor,idempotencyKey,`${orderId}:v${current.version}`,requestHash,{orderId,orderVersion:updated.version,status:updated.status}]);
      return this.orderView(client,updated);
    },"SERIALIZABLE");
  }

  async listMine(memberId: string | undefined, query: {limit?:unknown;cursor?:unknown},closedRights=false) {
    const owner=member(memberId),limit=pageLimit(query.limit),cursor=decodeCursor(query.cursor);
    return transaction(this.pool, async client => {
      await requireHistoricalMemberWithClient(client,owner,closedRights);
      return this.listPage(client, owner, limit, cursor);
    }, "REPEATABLE READ");
  }

  /** WeChat Order Center passes out_trade_no, never our internal UUID. Resolve
   * only an immutable payment attempt owned by this authenticated member in
   * this database and AppID. Disabled new checkout must not disable recovery. */
  async resolveMine(memberId:string|undefined, outTradeNo:unknown, closedRights=false) {
    const owner=member(memberId);
    const notFound=()=>new DomainError('ORDER_NOT_FOUND','订单不存在或不可访问',404);
    if(typeof outTradeNo!=='string'||!/^CM[0-9]{8}[A-Z0-9]{12}$/.test(outTradeNo))throw notFound();
    const binding=this.options.formalPayment??this.options.formalTestPayment??this.options.simulatedPayment;
    if(!binding||this.options.identityAppId&&binding.appId!==this.options.identityAppId)throw notFound();
    return transaction(this.pool,async client=>{
      await requireHistoricalMemberWithClient(client,owner,closedRights);
      const row=(await client.query<{id:string}>(`SELECT o.id FROM commerce_order o
        JOIN commerce_payment_attempt p ON p.order_id=o.id AND p.member_id=o.member_id
        WHERE p.out_trade_no=$1 AND o.order_number=p.out_trade_no AND o.member_id=$2
          AND p.app_id=$3 AND p.merchant_id=$4`,[outTradeNo,owner,binding.appId,binding.merchantId])).rows[0];
      if(!row)throw notFound();
      return {id:row.id};
    },'REPEATABLE READ');
  }

  async detailMine(memberId: string | undefined, orderIdInput: string,closedRights=false) {
    const owner=member(memberId),orderId=uuid(orderIdInput,"ORDER_ID_INVALID");
    return transaction(this.pool,async client=>{
      await requireHistoricalMemberWithClient(client,owner,closedRights);
      const row=(await client.query<OrderRow>("SELECT * FROM commerce_order WHERE id=$1 AND member_id=$2",[orderId,owner])).rows[0];
      if(!row)throw new DomainError("ORDER_NOT_FOUND","订单不存在",404);
      return this.orderView(client,row);
    },"REPEATABLE READ");
  }

  async managementList(memberId: string | undefined, query: {limit?:unknown;cursor?:unknown;stage?:unknown;from?:unknown;through?:unknown}) {
    await this.authority.require(memberId,"commerce.order.read");const stage=String(query.stage??'all'),dates=managementDates(query);
    if(!['all','pending_payment','payment_review','unshipped','shipped','completed','refunded','closed'].includes(stage))throw new DomainError('ORDER_FILTER_INVALID','请选择有效订单状态',422);
    const filter={stage,...dates,scope:pageScope(['management-orders',memberId,stage,dates])},limit=pageLimit(query.limit),cursor=decodeCursor(query.cursor,filter.scope);
    return transaction(this.pool, async client => {
      await this.authority.requireWithClient(client,memberId,"commerce.order.read");
      return this.listPage(client, null, limit, cursor,filter);
    }, "REPEATABLE READ");
  }

  async managementDetail(memberId: string | undefined, orderIdInput: string) {
    await this.authority.require(memberId,"commerce.order.read");const orderId=uuid(orderIdInput,"ORDER_ID_INVALID");
    return transaction(this.pool,async client=>{
      await this.authority.requireWithClient(client,memberId,"commerce.order.read");
      const row=(await client.query<OrderRow>("SELECT * FROM commerce_order WHERE id=$1",[orderId])).rows[0];
      if(!row)throw new DomainError("ORDER_NOT_FOUND","订单不存在",404);
      return this.orderView(client,row,"management");
    },"REPEATABLE READ");
  }
}

const expiredPaymentClosable=`(p.state='closed' OR (p.state IN ('prepared','unknown') AND p.first_dispatch_started_at IS NULL
  AND p.prepay_id IS NULL AND (p.request_lease_until IS NULL OR p.request_lease_until<=clock_timestamp())))`;

export async function expirePendingOrders(pool: pg.Pool, now = new Date(), limit = 50, verified = false): Promise<number> {
  const source=verified?'verified_commerce':'synthetic_nonproduction';
  const attempted:string[]=[];
  let expired=0;
  // Keep the payment check, inventory, benefits and outbox atomic for one
  // order. A broken reservation must never roll back another buyer's expiry.
  for(let index=0;index<limit;index++){
    let selected:{id:string;version:number;expiry_attempt_count:number}|undefined;
    try{
      const result=await transaction(pool,async client=>{
        const order=(await client.query<OrderRow & {expiry_attempt_count:number}>(`SELECT o.* FROM commerce_order o
          WHERE o.status='pending_payment' AND o.transaction_source_kind=$3 AND o.expires_at<=$1
            AND (o.expiry_retry_at IS NULL OR o.expiry_retry_at<=$1) AND NOT(o.id=ANY($2::uuid[]))
            ${verified?`AND EXISTS(SELECT 1 FROM commerce_payment_attempt p WHERE p.order_id=o.id AND ${expiredPaymentClosable})
              AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=o.id)`:''}
          ORDER BY o.expires_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,[now,attempted,source])).rows[0];
        if(!order)return null;
        selected=order;
        attempted.push(order.id);
        if(verified){
          const closable=(await client.query<{id:string;state:string}>(`SELECT p.id,p.state FROM commerce_payment_attempt p
            WHERE p.order_id=$1 AND ${expiredPaymentClosable}
              AND NOT EXISTS(SELECT 1 FROM commission_payment_inbox f WHERE f.order_id=$1) FOR UPDATE`,[order.id])).rows[0];
          if(!closable)return false;
          if(closable.state!=='closed')await client.query(`UPDATE commerce_payment_attempt SET state='closed',
            request_lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1`,[closable.id]);
          if(money(order.credit_tender_cents)>0)await releaseReservedCreditForCheckout(client,order.id,Number(order.credit_tender_cents),'worker:order-expiry');
        }
        await settleOrderPoints(client,order.id,'release',now);
        await settlePurchaseCoupon(client,order.id,'release',now);
        const reservations=await client.query<{id:string;sku_id:string;quantity:number}>("SELECT id,sku_id,quantity FROM commerce_inventory_reservation WHERE order_id=$1 AND status='active' FOR UPDATE",[order.id]);
        for(const reservation of reservations.rows){
          const inventory=await client.query<{reserved_quantity:number}>("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1 FOR UPDATE",[reservation.sku_id]);
          if(!inventory.rows[0]||inventory.rows[0].reserved_quantity<reservation.quantity)throw new DomainError("INVENTORY_RESERVATION_DRIFT","Inventory reservation drift",500);
          await client.query("UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity-$2,version=version+1,updated_by='worker:order-expiry',updated_at=$3 WHERE sku_id=$1",[reservation.sku_id,reservation.quantity,now]);
          await client.query("UPDATE commerce_inventory_reservation SET status='released',released_at=CASE WHEN quantity>1 AND EXISTS(SELECT FROM catalog_sku s WHERE s.id=commerce_inventory_reservation.sku_id AND s.code~'^AIGERONG_V4_(0[1-6]|04_(SS|CC))$') THEN clock_timestamp() ELSE $2::timestamptz END,release_reason='PAYMENT_WINDOW_EXPIRED' WHERE id=$1",[reservation.id,now]);
        }
        const nextVersion=order.version+1;
        await client.query("UPDATE commerce_order SET status='expired',expired_at=$2,terminal_reason='PAYMENT_WINDOW_EXPIRED',version=$3,updated_at=$2,expiry_retry_at=NULL,expiry_last_error_code=NULL WHERE id=$1",[order.id,now,nextVersion]);
        await client.query(`INSERT INTO commerce_order_transition(order_id,from_status,to_status,reason_code,actor_principal_id,order_version,occurred_at)
          VALUES($1,'pending_payment','expired','PAYMENT_WINDOW_EXPIRED','worker:order-expiry',$2,$3)`,[order.id,nextVersion,now]);
        await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
          VALUES('worker:order-expiry','commerce.order.expire','commerce_order',$1,'PAYMENT_WINDOW_EXPIRED',$2,$3,gen_random_uuid()::text)`,
          [order.id,{status:order.status,version:order.version},{status:"expired",version:nextVersion}]);
        await enqueue(client,{eventType:"commerce.order.expired.v1",aggregateType:"commerce_order",aggregateId:order.id,aggregateVersion:nextVersion,
          businessKey:`commerce-order:${order.id}:v${nextVersion}`,payload:{orderId:order.id,status:"expired",reasonCode:"PAYMENT_WINDOW_EXPIRED"},occurredAt:now});
        return true;
      },"READ COMMITTED",1);
      if(result===null)break;
      if(result)expired++;
    }catch(error){
      if(!selected)throw error;
      const code=error instanceof DomainError&&/^[A-Z0-9_]{3,80}$/.test(error.code)?error.code:"ORDER_EXPIRY_FAILED";
      // The failed transaction has rolled back. A concurrent payment,
      // cancellation, completed expiry or newer retry must win this race.
      const scheduled=await pool.query(`UPDATE commerce_order SET
          expiry_attempt_count=LEAST(1000,expiry_attempt_count+1),expiry_last_error_code=$4,
          expiry_retry_at=GREATEST($1::timestamptz,clock_timestamp())+
            make_interval(secs=>LEAST(3600,30*power(2,LEAST(expiry_attempt_count,7))))
        WHERE id=$2 AND version=$3 AND status='pending_payment' AND transaction_source_kind=$5
          AND expiry_attempt_count=$6 AND (expiry_retry_at IS NULL OR expiry_retry_at<=$1)`,
        [now,selected.id,selected.version,code,source,selected.expiry_attempt_count]);
      if(scheduled.rowCount)console.error("CISME_ORDER_EXPIRY_RETRY_SCHEDULED",code);
    }
  }
  return expired;
}
