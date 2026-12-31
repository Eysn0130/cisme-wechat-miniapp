import { DomainError } from '@cisme/domain';
import { allocateDiscount } from '../../api/src/commissionPolicy.js';
import type { AddressPayload } from '../../api/src/deliveryAddress.js';
import type { ShippingBinding } from '../../api/src/wechatOrderShipping.js';
import type { WdtCall } from './wangdianClient.js';
import type { WdtShipment } from './wangdianSync.js';
import { inspectWdtParcel } from './wangdianParcel.js';

type Cents = string | number; // PostgreSQL bigint columns arrive as strings.
export type WdtOrder = {
  order_number: string; status: string; currency: string; created_at: Date; paid_at: Date | null;
  subtotal_cents: Cents; member_discount_cents: Cents; coupon_discount_cents: Cents;
  shipping_cents: Cents; total_cents: Cents; credit_tender_cents: Cents;
};
export type WdtLine = {
  line_number: number; sku_code: string; product_code?: string; product_name: string; quantity: number; unit_price_cents: number;
  line_subtotal_cents: Cents; line_discount_cents: Cents; line_total_cents: Cents; credit_tender_cents: Cents;
};
export type WdtRecipient = Pick<AddressPayload, 'recipientName' | 'phone' | 'province' | 'city' | 'district' | 'detail'>;
type Payment = Pick<ShippingBinding, 'merchantOrderNumber' | 'payerTotalCents' | 'verifiedDiscount'>;
type Product = { goodsId: string; specId: string; specNo: string };
type PickLine = Product & { name: string; quantity: number };
/** gifts is mandatory. [] explicitly means that CISME sends only the purchased SKU. */
export type WdtSku = Product & {
  gifts: readonly PickLine[];
  offer?: {
    productCode:string; unitPriceCents:number; primaryName:string; primaryUnits?:2;
    parts:readonly PickLine[]; giftBasis:'order'|'unit';
  };
};
type Item = {
  oid: string; goods_id: string; spec_id: string; spec_no: string; goods_name: string;
  num: number; status: 30; refund_status: 0; price: string;
  adjust_amount: string; discount: string; share_discount: string;
};

const code = /^[A-Za-z0-9._:-]{1,40}$/;
const orderNumber = /^CM\d{8}[A-Z0-9]{12}$/;
export const wdtSampleNumber = /^CS[A-F0-9]{32}$/;
export const wdtPointsNumber = /^CP[A-F0-9]{32}$/;
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new DomainError(reason, '云仓订单数据需核对', reason.endsWith('_UNCONFIRMED') ? 502 : 409);
}
function cents(value: Cents) {
  check((typeof value === 'number' || typeof value === 'string' && /^(0|[1-9]\d{0,9})$/.test(value))
    && Number.isSafeInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 9_900_000_000,
  'WDT_AMOUNT_INVALID');
  return Number(value);
}
function yuan(amount: number) {
  return Math.floor(amount / 100) + '.' + String(amount % 100).padStart(2, '0');
}
export function wdtBeijingTime(date: Date) {
  check(date instanceof Date && Number.isFinite(date.getTime()), 'WDT_TIME_INVALID');
  return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
}
function text(value: string, limit: number) {
  check(typeof value === 'string' && value.length > 0 && value === value.trim()
    && Array.from(value).length <= limit && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value),
  'WDT_TEXT_INVALID');
  return value;
}
export function wdtReceiver(address: WdtRecipient) {
  check(address && /^\+?\d{6,20}$/.test(address.phone), 'WDT_PHONE_INVALID');
  return {
    receiver_name: text(address.recipientName, 40), receiver_mobile: text(address.phone, 40),
    receiver_province: text(address.province, 40), receiver_city: text(address.city, 40),
    receiver_district: text(address.district, 40), receiver_address: text(address.detail, 256)
  };
}
function item(product: Product, oid: string, name: string, num: number,
  price: number, discount: number, shared: number): Item {
  check(product && [product.goodsId, product.specId, product.specNo, oid]
    .every(value => typeof value === 'string' && code.test(value)), 'WDT_SKU_INVALID');
  return { oid, goods_id: product.goodsId, spec_id: product.specId, spec_no: product.specNo,
    goods_name: text(name, 255), num, status: 30, refund_status: 0,
    price: yuan(price), adjust_amount: '0.00', discount: yuan(discount), share_discount: yuan(shared) };
}

/** Y trade_push.php. The caller obtains the immutable checkout rows and
 * shippingPayment().binding while holding the order lock. Never enqueue or
 * log the returned value: it includes the decrypted delivery snapshot. */
export function buildWdtTrade(order: WdtOrder, lines: readonly WdtLine[], address: WdtRecipient,
  mapping: Readonly<Record<string, WdtSku>>, payment: Payment) {
  const tid = order.order_number;
  check(order.status === 'paid' && order.currency === 'CNY' && typeof tid === 'string' && orderNumber.test(tid)
    && order.paid_at && payment?.merchantOrderNumber === tid, 'WDT_ORDER_INVALID');
  const tradeTime = wdtBeijingTime(order.created_at), payTime = wdtBeijingTime(order.paid_at);
  check(payTime >= tradeTime, 'WDT_TIME_INVALID');
  const subtotal = cents(order.subtotal_cents), discount = cents(order.member_discount_cents);
  const coupon = cents(order.coupon_discount_cents), shipping = cents(order.shipping_cents);
  const total = cents(order.total_cents), paid = cents(payment.payerTotalCents);
  const proof = payment.verifiedDiscount;
  const channelDiscount = proof === undefined ? 0 : cents(proof.discountCents);
  // Credits currently exist only in isolated checkout and have no approved ERP tender.
  check(cents(order.credit_tender_cents) === 0 && coupon <= discount && discount < subtotal
    && total === subtotal - discount + shipping && paid + channelDiscount === total
    && (!proof || (channelDiscount > 0 && proof.paymentTotalCents === total && shipping === 0)),
  'WDT_PAYMENT_MISMATCH');
  check(lines.length > 0 && lines.length <= 100
    && new Set(lines.map(line => line.line_number)).size === lines.length, 'WDT_LINES_INVALID');
  const rows = [...lines].sort((a, b) => a.line_number - b.line_number).map(line => {
    const n = line.line_number, gross = cents(line.line_subtotal_cents);
    const off = cents(line.line_discount_cents), net = cents(line.line_total_cents);
    check(Number.isInteger(n) && n >= 1 && n <= 100 && Number.isInteger(line.quantity)
      && line.quantity >= 1 && line.quantity <= 99 && cents(line.unit_price_cents) > 0
      && gross === line.quantity * line.unit_price_cents && gross - off === net
      && cents(line.credit_tender_cents) === 0, 'WDT_LINE_MISMATCH');
    return { line, gross, off, net, lineId: tid + '-' + n };
  });
  check(rows.reduce((s, r) => s + r.gross, 0) === subtotal
    && rows.reduce((s, r) => s + r.off, 0) === discount, 'WDT_LINES_MISMATCH');
  // Coupon is already inside the line discounts. Separate it for ERP reporting,
  // then allocate only the additional verified channel discount on the net value.
  const coupons = coupon && allocateDiscount(rows.map(r => ({ lineId: r.lineId, merchandiseCents: r.off })), coupon);
  const channel = channelDiscount && allocateDiscount(rows.map(r => ({ lineId: r.lineId, merchandiseCents: r.net })), channelDiscount);
  const items: Item[] = [];
  for (const [index, { line, off, lineId }] of rows.entries()) {
    const sku = Object.hasOwn(mapping, line.sku_code) && mapping[line.sku_code];
    check(sku && Array.isArray(sku.gifts), 'WDT_MAPPING_REQUIRED');
    const offer = sku.offer;
    if (offer) {
      // Checkout sells a single SKU in a chosen quantity. Refuse a mixed
      // promotion rather than silently applying several order-level gifts.
      check(rows.length === 1 && line.product_code === offer.productCode
        && line.unit_price_cents === offer.unitPriceCents, 'WDT_OFFER_MISMATCH');
    } else {
      check(!line.product_code?.startsWith('aigerong-v4-')
        && !line.sku_code.startsWith('AIGERONG_V4_'), 'WDT_OFFER_MISMATCH');
    }
    const couponPart = coupons && coupons[index]!.allocatedDiscountCents;
    const channelPart = channel && channel[index]!.allocatedDiscountCents;
    // Charge the bundle once. Extra purchased components have zero *additional*
    // price, but their B identities require them on physical returns. Persist
    // gift basis in the OID too, so claims use the original picks after upgrades.
    // Multiple bottles of the same spec share one OID. Keep line-level
    // discounts intact and require exact integer cents per physical unit.
    const units = offer?.primaryUnits ?? 1;
    check(Number.isSafeInteger(units) && units>0 && line.unit_price_cents%units===0, 'WDT_OFFER_MISMATCH');
    items.push(item(sku, lineId, offer?.primaryName ?? line.product_name, line.quantity*units, line.unit_price_cents/units,
      off - couponPart, couponPart + channelPart));
    const seen = new Set([sku.specNo]);
    const add = (parts:readonly PickLine[], kind:'B'|'G'|'P') => {
      check(items.length + parts.length <= 200, 'WDT_TOO_MANY_ITEMS');
      for (const [i, part] of parts.entries()) {
        check(part && Number.isInteger(part.quantity) && part.quantity > 0 && part.quantity <= 99
          && !seen.has(part.specNo), 'WDT_GIFT_INVALID');
        seen.add(part.specNo);
        const num = part.quantity * (kind === 'P' ? 1 : line.quantity);
        items.push(item(part, lineId + kind + (i + 1), part.name, num, 0, 0, 0));
      }
    };
    if (offer) add(offer.parts,'B');
    add(sku.gifts,offer?.giftBasis==='order'?'P':'G');
  }
  // logistics_sync_query.oids is varchar(208). The current one-parcel worker
  // must be able to verify the entire set of line IDs in a single receipt.
  check(items.map(row => row.oid).join(',').length <= 208, 'WDT_OIDS_TOO_LONG');
  return {
    tid, trade_status: 30, pay_status: 2, delivery_term: 1, trade_time: tradeTime, pay_time: payTime,
    buyer_nick: 'CISME-' + tid, ...wdtReceiver(address),
    post_amount: yuan(shipping), cod_amount: '0.00', paid: yuan(paid), order_list: items
  };
}
export type WdtTrade = ReturnType<typeof buildWdtTrade>;
export type WdtTradeCheck = Pick<WdtTrade, 'tid' | 'paid'> & {
  order_list: readonly Pick<Item, 'oid' | 'spec_no' | 'num'>[];
};
function zero(value: unknown) { return value === 0 || value === '0'; }
function success(result: Record<string, unknown>) {
  return zero(result.code) && (result.message === '' || result.message === undefined)
    && (result.error_count === undefined || zero(result.error_count))
    && (result.errors === undefined || Array.isArray(result.errors) && !result.errors.length);
}
function validateTarget(shopId: string, {tid, paid}: WdtTradeCheck) {
  check(typeof shopId === 'string' && /^[1-9]\d{0,9}$/.test(shopId)
    && typeof tid === 'string' && (orderNumber.test(tid) ||
      (wdtSampleNumber.test(tid) || wdtPointsNumber.test(tid)) && paid === '0.00'),
  'WDT_TARGET_INVALID');
}

/** One attempt only. Even code=0 can carry per-order errors in message.
 * A change count means an existing tid may have been updated; reconcile first. */
export async function pushWdtTrade(call: WdtCall, shopId: string, trade: WdtTrade): Promise<void> {
  validateTarget(shopId, trade);
  if (wdtSampleNumber.test(trade.tid) || wdtPointsNumber.test(trade.tid)) {
    check(trade.post_amount === '0.00' && trade.cod_amount === '0.00' && trade.order_list.length > 0
      && trade.order_list.every(line => line.oid.startsWith(trade.tid + '-') && line.price === '0.00'
        && line.adjust_amount === '0.00' && line.share_discount === '0.00' && line.discount === '0.00'),
    'WDT_SAMPLE_AMOUNT_INVALID');
  }
  const result = await call('trade_push', { shop_id: shopId, switch: '1', trade_list: JSON.stringify([trade]) });
  check(success(result) && (result.new_count === 1 || result.new_count === '1')
    && (result.chg_count === undefined || zero(result.chg_count)), 'WDT_TRADE_UNCONFIRMED');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function scalar(value: unknown) {
  return typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
}
function decimal(value: unknown, expected: string | number) {
  return (typeof value === 'string' || typeof value === 'number')
    && /^\d{1,10}(\.\d{1,4})?$/.test(String(value)) && Number(value) === Number(expected);
}
export type WdtTradeState = 'missing' | 'conflict' | 'matched' | 'shipped' | 'cancelled' | 'refund_hold';
/** Y trade_query.php returns system orders. Missing after a push does not
 * exclude a pending platform order and is never permission to resubmit. */
export async function queryWdtTrade(call: WdtCall, shopId: string, trade: WdtTradeCheck,
  warehouseNo?: string, shipment?: Pick<WdtShipment, 'tradeId' | 'trackingNumber' | 'shippedAt' | 'logisticsType'> &
    Partial<Pick<WdtShipment,'logisticsName'>>,
  submittedAftersale=false, parcelCheck?: { warehouseId: string; onShipped?:(row: WdtShipment)=>void }): Promise<WdtTradeState> {
  validateTarget(shopId, trade);
  const result = await call('trade_query', { shop_id: shopId, src_tid: trade.tid });
  check(success(result), 'WDT_QUERY_UNCONFIRMED');
  // Some Y responses serialize the empty set as null. This is conclusive
  // only with an explicit zero count and no upstream diagnostic.
  if (result.trades === null && zero(result.total_count) && result.message === '') return 'missing';
  check(Array.isArray(result.trades), 'WDT_QUERY_UNCONFIRMED');
  if (result.total_count !== undefined && scalar(result.total_count) !== String(result.trades.length)) return 'conflict';
  if (!result.trades.length) return 'missing';
  const remote: unknown = result.trades[0];
  if (result.trades.length !== 1 || !record(remote) || remote.src_tids !== trade.tid
    || scalar(remote.shop_id) !== shopId || scalar(remote.platform_id) !== '127'
    || (warehouseNo !== undefined && remote.warehouse_no !== warehouseNo)
    || (parcelCheck && remote.warehouse_id !== undefined && scalar(remote.warehouse_id) !== parcelCheck.warehouseId)
    || !decimal(remote.paid, trade.paid) || !Array.isArray(remote.goods_list)
    || !trade.order_list.length || remote.goods_list.length !== trade.order_list.length) return 'conflict';
  const status = scalar(remote.trade_status);
  if (shipment?.logisticsName && remote.logistics_name !== undefined && remote.logistics_name !== shipment.logisticsName)
    return 'conflict';
  if (wdtPointsNumber.test(trade.tid) && shipment &&
      (!shipment.logisticsName || remote.logistics_name !== shipment.logisticsName)) return 'conflict';
  // A submitted return changes both header and line refund flags. This
  // exception can keep polling a pending intercept, never validate shipping.
  const pendingRefund = submittedAftersale && !shipment && scalar(remote.refund_status)==='1';
  const expected = new Map(trade.order_list.map(line => [line.oid, line]));
  for (const row of remote.goods_list) {
    if (!record(row) || row.src_tid !== trade.tid || typeof row.src_oid !== 'string') return 'conflict';
    const line = expected.get(row.src_oid);
    // Goods quantities may use six decimal places. Only integral units are sold.
    if (!line || row.spec_no !== line.spec_no || !/^[1-9]\d{0,8}(?:\.0{1,6})?$/.test(scalar(row.num))
      || Number(row.num)!==line.num
      || (row.platform_id !== undefined && scalar(row.platform_id) !== '127')
      || (status !== '5' && row.refund_status !== undefined && !['0', '1'].includes(scalar(row.refund_status))
        && !(pendingRefund && ['2','3','4'].includes(scalar(row.refund_status))))
      || (row.trade_status !== undefined && scalar(row.trade_status) !== (status === '95' ? '1' : '0'))) return 'conflict';
    expected.delete(row.src_oid);
  }
  if (shipment && (scalar(remote.trade_id) !== shipment.tradeId || status !== '95'
    || remote.logistics_no !== shipment.trackingNumber || scalar(remote.logistics_type) !== shipment.logisticsType
    || remote.consign_time !== wdtBeijingTime(new Date(shipment.shippedAt)))) return 'conflict';
  if (status === '5') return 'cancelled'; // 4 is recoverable. Neither confirms a physical intercept.
  // Never release a parcel on a refund hold. A strictly matched trade can
  // still receive the withdrawal of its own previously accepted claim.
  if (pendingRefund && status==='95') return 'refund_hold';
  if (!zero(remote.refund_status) && !pendingRefund) return 'conflict';
  if (status === '95') {
    if (!Array.isArray(remote.logistics_list) || remote.logistics_list.length !== 1) return 'conflict';
    const parcel: unknown = remote.logistics_list[0];
    if (!record(parcel) || !zero(parcel.parent_child_flag) || parcel.related_logistics_no !== ''
      || typeof remote.logistics_no !== 'string' || !remote.logistics_no
      || parcel.logistics_no !== remote.logistics_no) return 'conflict';
    if(parcelCheck && !shipment && parcelCheck.onShipped){
      if(typeof remote.consign_time!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(remote.consign_time) ||
        !/^[1-9]\d{0,19}$/.test(scalar(remote.trade_id)) || !/^[1-9]\d*$/.test(scalar(remote.logistics_type)) ||
        typeof remote.logistics_name!=='string'|| !/^[A-Za-z0-9-]{6,64}$/.test(remote.logistics_no))return 'conflict';
      const sent=new Date(remote.consign_time.replace(' ','T')+'+08:00');
      if(!Number.isFinite(+sent)||wdtBeijingTime(sent)!==remote.consign_time)return 'conflict';
      parcelCheck.onShipped({tid:trade.tid,shopId,recId:'T'+scalar(remote.trade_id),tradeId:scalar(remote.trade_id),
        shippedAt:sent.toISOString(),logisticsType:scalar(remote.logistics_type),logisticsName:remote.logistics_name,
        trackingNumber:remote.logistics_no,oids:trade.order_list.map(line=>line.oid)});
    }
    if (parcelCheck && shipment && (!warehouseNo || await inspectWdtParcel(call,
      { shopId, warehouseNo, warehouseId: parcelCheck.warehouseId }, trade, remote,
      shipment.trackingNumber, shipment.shippedAt) !== 'clear')) return 'conflict';
    return 'shipped';
  }
  return ['30', '35', '50', '51', '52', '55'].includes(status) ? 'matched' : 'conflict';
}
