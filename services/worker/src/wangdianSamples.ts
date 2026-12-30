import { createHash } from 'node:crypto';
import { DomainError } from '@cisme/domain';
import type { AddressPayload } from '../../api/src/deliveryAddress.js';
import { launchFulfillmentPolicy } from '../../api/src/fulfillmentPolicy.js';
import type { WdtCall } from './wangdianClient.js';
import { cismeWdtProducts } from './wangdianProducts.js';
import type { WdtShipment } from './wangdianSync.js';
import {
  pushWdtTrade, queryWdtTrade, wdtBeijingTime, wdtReceiver, wdtSampleNumber,
  type WdtRecipient, type WdtTrade, type WdtTradeCheck
} from './wangdianTrade.js';

// Permanent line positions: a conditioner-only request still uses line 2.
const sampleCodes = ['AIGERONG_MOISTURE_10', 'AIGERONG_CONDITIONER_10'] as const;
type SampleRecipient = WdtRecipient & Partial<Pick<AddressPayload, 'provinceCode' | 'nationalCode'>>;
export type WdtSampleRequest = {
  requestNo: string; status: 'approved'; createdAt: Date; approvedAt: Date;
  totalCents: 0; shippingCents: 0;
  items: readonly { sku: typeof sampleCodes[number]; quantity: number }[];
};
function requireSample(ok: unknown): asserts ok {
  if (!ok) throw new DomainError('WDT_SAMPLE_INVALID', '请核对小样申请、规格与数量', 409);
}

/** Stable per business request, never per retry, address, member or item. */
export function wdtSampleTid(requestNo: string) {
  requireSample(typeof requestNo === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestNo));
  return 'CS' + createHash('sha256').update('cisme:sample:' + requestNo).digest('hex').slice(0, 32).toUpperCase();
}

/** Only for a separately approved, immutable 10mL sample request. Never infer
 * these quantities from travel rewards, points, care answers, or paid gifts. */
export function buildWdtSampleTrade(source: WdtSampleRequest, address: SampleRecipient): WdtTrade {
  requireSample(source?.status === 'approved' && source.totalCents === 0 && source.shippingCents === 0
    && Array.isArray(source.items) && source.items.length > 0 && source.items.length <= sampleCodes.length
    && source.items.every(row => row && sampleCodes.includes(row.sku))
    && source.createdAt instanceof Date && source.approvedAt instanceof Date && source.approvedAt >= source.createdAt);
  const tid = wdtSampleTid(source.requestNo);
  const receiver = wdtReceiver(address);
  launchFulfillmentPolicy({ province: receiver.receiver_province, provinceCode: address.provinceCode ?? '',
    nationalCode: address.nationalCode ?? '' });
  const selected = new Map(source.items.map(row => [row.sku, row.quantity]));
  requireSample(selected.size === source.items.length);
  const lines: WdtTrade['order_list'] = [];
  for (const [index, sku] of sampleCodes.entries()) {
    if (!selected.has(sku)) continue;
    const quantity = selected.get(sku);
    const product = cismeWdtProducts.find(p => p.specId === sku && p.goodsId === sku && p.size === '10mL');
    requireSample(product && typeof quantity === 'number' && Number.isInteger(quantity) && quantity > 0 && quantity <= 99);
    lines.push({
      oid: tid + '-' + (index + 1), goods_id: product.goodsId, spec_id: product.specId,
      spec_no: product.specNo, goods_name: product.name, num: quantity, status: 30, refund_status: 0,
      price: '0.00', adjust_amount: '0.00', discount: '0.00', share_discount: '0.00'
    });
  }
  requireSample(lines.length === selected.size);
  // The ERP paid flag releases a zero-due order. Approval is its settlement
  // time only for this interface. It creates no WeChat payment or commission.
  return {
    tid, trade_time: wdtBeijingTime(source.createdAt), pay_time: wdtBeijingTime(source.approvedAt),
    trade_status: 30, pay_status: 2, delivery_term: 1, buyer_nick: 'CISME-' + tid,
    ...receiver, post_amount: '0.00', cod_amount: '0.00', paid: '0.00', order_list: lines
  };
}

type Target = { shopId: string; warehouseNo: string };
export type WdtSampleReservation = Target & { requestNo: string; check: WdtTradeCheck };

/** reserve must atomically verify the locked approval and its sealed address,
 * exclude manual dispatch/cancellation and commit a unique requestNo before
 * returning true. An unknown result keeps that reservation for reconciliation. */
export async function pushWdtSampleOnce(call: WdtCall, target: Target, source: WdtSampleRequest,
  address: SampleRecipient, reserve: (entry: WdtSampleReservation) => Promise<boolean>) {
  const trade = buildWdtSampleTrade(source, address);
  const { shopId, warehouseNo } = target;
  requireSample(typeof shopId === 'string' && /^[1-9]\d{0,9}$/.test(shopId)
    && typeof warehouseNo === 'string' && warehouseNo.trim() && warehouseNo.length <= 40);
  const check: WdtTradeCheck = { tid: trade.tid, paid: trade.paid,
    order_list: trade.order_list.map(({ oid, spec_no, num }) => ({ oid, spec_no, num })) };
  const entry = { shopId, warehouseNo, requestNo: source.requestNo, check };
  if (await reserve(entry) !== true) return 'held';
  const observed = await queryWdtTrade(call, shopId, check, warehouseNo);
  if (observed !== 'missing') return observed;
  await pushWdtTrade(call, shopId, trade);
  return 'submitted';
}

/** syncWdtLogistics ACKs true only. The owner must recheck the reservation
 * and commit a single matching shipment or a verified replay before returning true. */
export async function applyWdtSampleShipment(call: WdtCall, shipment: WdtShipment,
  lookup: (tid: string) => Promise<WdtSampleReservation | undefined>,
  commit: (entry: WdtSampleReservation, row: WdtShipment) => Promise<boolean>) {
  if (!wdtSampleNumber.test(shipment.tid)) return false;
  const entry = await lookup(shipment.tid);
  if (!entry || entry.shopId !== shipment.shopId || !entry.warehouseNo
    || wdtSampleTid(entry.requestNo) !== shipment.tid || entry.check.tid !== shipment.tid || entry.check.paid !== '0.00')
    return false;
  const lines = entry.check.order_list;
  if (!lines.length || lines.length > sampleCodes.length || shipment.oids.length !== lines.length
    || new Set(shipment.oids).size !== lines.length || new Set(lines.map(row => row.oid)).size !== lines.length) return false;
  for (const row of lines) {
    const index = sampleCodes.findIndex((_, i) => row.oid === shipment.tid + '-' + (i + 1));
    if (index < 0 || !shipment.oids.includes(row.oid) || !Number.isInteger(row.num) || row.num < 1 || row.num > 99
      || !cismeWdtProducts.some(p => p.specId === sampleCodes[index] && p.size === '10mL' && p.specNo === row.spec_no))
      return false;
  }
  if (await queryWdtTrade(call, entry.shopId, entry.check, entry.warehouseNo, shipment) !== 'shipped') return false;
  return await commit(entry, shipment) === true;
}
