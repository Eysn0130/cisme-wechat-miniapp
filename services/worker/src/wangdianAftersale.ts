import type pg from 'pg';
import { createHash } from 'node:crypto';
import { DomainError } from '@cisme/domain';
import type { WdtCall } from './wangdianClient.js';
import type { WdtTradeCheck } from './wangdianTrade.js';
import { cismeWdtV4PairMapping } from './wangdianProducts.js';

type Case = {
  id: string; version: number; kind: 'refund_only' | 'return_refund'; state: string; created_at: Date;
  shipped: boolean; exception_kind: string | null; return_carrier: string | null; return_tracking: string | null;
  amount_cents: string; total_cents: string; channel_state: string | null; confirmed_cents: string | null;
  lines: Array<{ line: number; claimed: number; ordered: number; product:string; sku:string; price:number }>;
};
type Row = Record<string, unknown>;
export type WdtAftersale = {
  caseId: string; version: number; refundNo: string; tid: string; shopId: string;
  inTransit: boolean;
  type: 1 | 2 | 4; status: 1 | 2 | 3 | 4 | 5 | 7; refundTime: string; refundFee?: string;
  lines: Array<{ oid: string; num: number; specNo: string }>;
  parcel?: { name: string; number: string };
};
type Receipt = 'pending' | 'partial' | 'received' | 'conflict';

function check(ok: unknown): asserts ok {
  if (!ok) throw new DomainError('WDT_AFTERSALE_MISMATCH', '请核对售后单和原发货明细', 409);
}
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,40}$/.test(v);
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown) => (typeof v === 'string' || Number.isSafeInteger(v)) && /^[1-9]\d{0,19}$/.test(String(v))
  ? String(v) : undefined;
const zero = (v: unknown) => v === 0 || v === '0';

function claimLines(row: Case, trade: WdtTradeCheck) {
  const selected: WdtAftersale['lines'] = [];
  check(row.lines.length && new Set(row.lines.map(line => line.line)).size === row.lines.length);
  for (const { line, claimed, ordered, product, sku, price } of row.lines) {
    const oid = trade.tid + '-' + line;
    const bought = trade.order_list.find(item => item.oid === oid);
    // Count sets from the immutable sale identity. A mixed pair has one B
    // component, while a same-item pair has two units on its primary OID.
    const sameKind=sku==='AIGERONG_V4_04_SS'||sku==='AIGERONG_V4_04_CC';
    if(product==='aigerong-v4-04'||sku?.startsWith('AIGERONG_V4_04')){
      check(product==='aigerong-v4-04' && price===19800 && (sku==='AIGERONG_V4_04'||sameKind));
      if(sameKind)check(bought?.spec_no===cismeWdtV4PairMapping[sku]!.specNo &&
        !trade.order_list.some(item=>item.oid.startsWith(oid+'B')));
    }
    const doubleEssence=product==='aigerong-v4-06'||sku==='AIGERONG_V4_06';
    check(!doubleEssence || (product==='aigerong-v4-06' && sku==='AIGERONG_V4_06' && price===29800));
    const units=doubleEssence||sameKind?2:1;
    check(Number.isSafeInteger(line) && line > 0 && bought && Number.isSafeInteger(ordered) && ordered*units === bought.num &&
      Number.isSafeInteger(claimed) && claimed > 0 && claimed <= ordered && identifier(bought.spec_no));
    selected.push({ oid, num: claimed*units, specNo: bought.spec_no });
    // Read the original pick identities, never today's catalog. B components
    // are part of the paid kit. G gifts are per unit, P gifts stop only if the
    // whole order is intercepted. Neither gift is owed on a physical return.
    for (const part of trade.order_list) {
      if (!part.oid.startsWith(oid)) continue;
      const suffix = part.oid.slice(oid.length);
      if (!suffix || /^\d/.test(suffix)) continue; // e.g. line 1 vs line 10
      check(/^[BGP][1-9]\d*$/.test(suffix) && identifier(part.oid) && identifier(part.spec_no)
        && Number.isSafeInteger(part.num) && part.num > 0);
      if (suffix[0] !== 'B' && row.shipped) continue;
      const perOrder = suffix[0] === 'P';
      if (perOrder && claimed !== ordered) continue;
      const ratio = perOrder ? part.num : part.num / ordered;
      check(Number.isSafeInteger(ratio) && ratio > 0);
      selected.push({ oid:part.oid, num:perOrder ? part.num : claimed * ratio, specNo:part.spec_no });
    }
  }
  return selected;
}

function project(row: Case, shopId: string, trade: WdtTradeCheck): WdtAftersale {
  const type = !row.shipped ? 1 : row.kind === 'refund_only' || (row.exception_kind && !row.return_tracking) ? 4 : 2;
  const confirmed = row.channel_state === 'succeeded';
  check(!confirmed || (row.state === 'refund_pending' && row.confirmed_cents !== null));
  let status: WdtAftersale['status'];
  switch (row.state) {
    case 'cancelled': status = 1; break;
    case 'rejected': status = 7; break;
    case 'requested': case 'need_info': status = 2; break;
    case 'awaiting_instruction': case 'awaiting_return': status = type === 2 ? 3 : 2; break;
    case 'return_in_transit': case 'return_received': case 'quality_checked':
      check(type === 2 && row.return_tracking);
      status = 4;
      break;
    case 'refund_pending': case 'refund_exception_approved':
      status = confirmed ? 5 : type === 2 && row.return_tracking ? 4 : 2;
      break;
    default: throw new DomainError('WDT_AFTERSALE_STATE_UNKNOWN', '请核对售后进度', 409);
  }
  const refundNo = 'CA' + createHash('sha256').update(trade.tid + ':' + row.id).digest('hex').slice(0, 32);
  const refundTime = new Date(row.created_at.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const item: WdtAftersale = { caseId: row.id, version: row.version, refundNo, tid: trade.tid,
    shopId, type, status, refundTime, inTransit: row.state === 'return_in_transit', lines: claimLines(row, trade) };
  // Channel discounts can change cash returned. Omit the optional amount
  // until the applied payment-channel fact is available in that case.
  const yuan = (cents: number) => Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
  const fee = confirmed ? row.confirmed_cents : yuan(Number(row.total_cents)) === trade.paid ? row.amount_cents : null;
  if (fee !== null) {
    check(/^\d{1,10}$/.test(fee) && Number(fee) <= Number(row.amount_cents) && Number(row.amount_cents) <= Number(row.total_cents));
    item.refundFee = yuan(Number(fee));
  }
  if (row.return_tracking || row.return_carrier) {
    check(type === 2 && row.return_tracking && /^[A-Za-z0-9-]{6,40}$/.test(row.return_tracking) &&
      row.return_carrier && row.return_carrier.trim() === row.return_carrier && row.return_carrier.length <= 40 &&
      !/[\u0000-\u001f\u007f]/u.test(row.return_carrier));
    item.parcel = { name: row.return_carrier, number: row.return_tracking };
  }
  return item;
}

/** Only explicit member claims linked to the paid order. Use dispatch state at
 * claim creation so a later shipment cannot silently reclassify a cancelled request.
 * The result can contain a return waybill and must stay out of logs and job payloads. */
export async function loadWdtAftersales(pool: pg.Pool, shopId: string, orderId: string, trade: WdtTradeCheck) {
  check(/^[1-9]\d{0,9}$/.test(shopId) && /^CM\d{8}[A-Z0-9]{12}$/.test(trade.tid) &&
    new Set(trade.order_list.map(row => row.oid)).size === trade.order_list.length);
  const { rows } = await pool.query<Case>(`SELECT c.id,c.version,c.kind,c.state,c.created_at,c.exception_kind,
    c.return_carrier,c.return_tracking,c.amount_cents,o.total_cents,i.state AS channel_state,
    f.payer_refund_cents AS confirmed_cents,
    (EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id AND s.created_at<=c.created_at)
      OR EXISTS(SELECT 1 FROM commerce_shipping_sync s WHERE s.order_id=o.id AND s.created_at<=c.created_at)) AS shipped,
    (SELECT jsonb_agg(jsonb_build_object('line',l.line_number,'claimed',entry->'quantity','ordered',l.quantity,
      'product',l.product_code,'sku',l.sku_code,'price',l.unit_price_cents)
      ORDER BY l.line_number) FROM jsonb_array_elements(c.lines) AS claims(entry)
      LEFT JOIN commerce_order_line l ON l.order_id=o.id AND l.id::text=(entry->>'lineId')) AS lines
    FROM commerce_aftersale_case c
    JOIN commerce_order o ON o.id=c.order_id AND o.member_id=c.member_id
    JOIN commerce_aftersale_event e ON e.case_id=c.id AND e.action='request' AND e.case_version=1 AND e.actor_member_id=c.member_id
    LEFT JOIN commission_refund_intent i ON i.request_id=c.refund_request_id AND i.order_id=o.id
    LEFT JOIN commission_refund_inbox f ON f.refund_intent_id=i.id AND f.state='applied' AND f.refund_status='SUCCESS'
    WHERE o.id=$1 AND o.order_number=$2 AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
    ORDER BY c.created_at,c.id`, [orderId, trade.tid]);
  return rows.map(row => project(row, shopId, trade));
}

function successful(result: Row) {
  return zero(result.code) && (result.error_count === undefined || zero(result.error_count)) &&
    (result.errors === undefined || Array.isArray(result.errors) && !result.errors.length) &&
    (result.error_list == null || Array.isArray(result.error_list) && !result.error_list.length);
}

/** Acknowledges an ERP application/update only. No refund or physical intercept
 * can be inferred from a successful sales_refund_push response. */
export async function pushWdtAftersale(call: WdtCall, item: WdtAftersale, shopNo: string): Promise<void> {
  // Y gives shop_no priority over shop_id. Use only the preflighted pair.
  check(typeof shopNo === 'string' && !!shopNo.trim() && shopNo.trim() === shopNo && shopNo.length <= 50);
  const payload = {
    platform_id: 127, shop_id: item.shopId, shop_no: shopNo, tid: item.tid, refund_no: item.refundNo,
    type: item.type, status: item.status, refund_time: item.refundTime, buyer_nick: 'CISME-' + item.tid,
    refund_fee: item.refundFee, logistics_name: item.parcel?.name, logistics_no: item.parcel?.number,
    order_list: item.lines.map(({ oid, num }) => ({ oid, num }))
  };
  const result = await call('sales_refund_push', { switch: '1', api_refund_list: JSON.stringify([payload]) });
  const count = (value: unknown) => value === undefined || zero(value) ? 0 : value === 1 || value === '1' ? 1 : NaN;
  if (!successful(result) || result.message || count(result.new_count) + count(result.chg_count) !== 1)
    throw new DomainError('WDT_AFTERSALE_UNCONFIRMED', '云仓售后单待核对', 502);
}

/** Read-only evidence. A completed receipt includes unsellable units and never
 * implies that stock is available, quality inspection passed or money moved. */
export async function queryWdtReturn(call: WdtCall, item: WdtAftersale,
  target: {warehouseNo:string; warehouseId:string; shopNo:string}): Promise<Receipt> {
  const { warehouseNo, warehouseId, shopNo } = target;
  if (item.type !== 2 || !warehouseNo.trim() || warehouseNo.length > 40 || !id(warehouseId) || !shopNo.trim()) return 'conflict';
  if (item.status !== 4 && item.status !== 5) return 'pending';
  if (!item.parcel?.number || !item.lines.length) return 'conflict';
  const response = await call('refund_query', { shop_ids: item.shopId, src_no: item.refundNo, page_no: '0', page_size: '2' });
  if (!successful(response) || response.message) return 'conflict';
  if (response.refunds === null && zero(response.total_count)) return 'pending';
  if (!Array.isArray(response.refunds)) return 'conflict';
  if (!response.refunds.length && zero(response.total_count)) return 'pending';
  const refund: unknown = response.refunds[0];
  if (response.refunds.length !== 1 || id(response.total_count) !== '1' || !record(refund) ||
      refund.src_no !== item.refundNo || id(refund.shop_id) !== item.shopId || refund.shop_no !== shopNo ||
      id(refund.platform_id) !== '127' ||
      refund.tid !== item.tid || id(refund.type) !== '2' || !identifier(refund.refund_no) || !id(refund.refund_id) ||
      !['20','35','60','70','80','90'].includes(id(refund.process_status) ?? '') ||
      (refund.return_warehouse_no && refund.return_warehouse_no !== warehouseNo) ||
      (refund.return_logistics_no && refund.return_logistics_no !== item.parcel?.number)) return 'conflict';
  if (['20','35','60'].includes(String(refund.process_status))) return 'pending';
  const partial = id(refund.process_status) === '70';
  if (refund.return_warehouse_no !== warehouseNo || id(refund.return_warehouse_id) !== warehouseId ||
      id(refund.stockin_status) !== (partial ? '2' : '3') ||
      !Array.isArray(refund.refund_order_list) || refund.refund_order_list.length !== item.lines.length) return 'conflict';
  // Join the platform line to the ERP return detail, then to each actual
  // stock-in detail. One line can be received across several batches.
  const left = new Map(item.lines.map(line => [line.oid, { ...line, remaining: 0, returnId: '' }]));
  const returnIds = new Set<string>();
  for (const detail of refund.refund_order_list) {
    if (!record(detail) || detail.tid !== item.tid || id(detail.platform_id) !== '127' ||
        detail.src_no !== item.refundNo || !identifier(detail.oid)) return 'conflict';
    const line = left.get(detail.oid), returnId = id(detail.order_id);
    if (!line || line.returnId || line.specNo !== detail.spec_no || !returnId || returnIds.has(returnId) ||
        quantity(detail.refund_num) !== line.num) return 'conflict';
    const received = quantity(detail.stockin_num);
    if (received === undefined || received > line.num) return 'conflict';
    returnIds.add(returnId);
    line.returnId = returnId;
    line.remaining = received;
  }
  if (left.size !== item.lines.length || partial !== [...left.values()].some(line => line.remaining < line.num))
    return 'conflict';

  const result = await call('stockin_order_query_refund', { src_order_no: refund.refund_no, warehouse_no: warehouseNo,
    status: '80', page_no: '0', page_size: '100' });
  const list = result.stockin_list;
  if (!successful(result) || result.message) return 'conflict';
  if (zero(result.total_count) && (list === null || Array.isArray(list) && !list.length)) return 'pending';
  if (!Array.isArray(list) || !list.length || list.length > 100 ||
      id(result.total_count) !== String(list.length)) return 'conflict';
  const receipts = new Set<string>(), details = new Set<string>();
  for (const entry of list) {
    if (!record(entry) || id(entry.status) !== '80' || entry.src_order_no !== refund.refund_no ||
        id(entry.refund_id) !== id(refund.refund_id) || id(entry.shop_id) !== item.shopId ||
        id(entry.platform_id) !== '127' || id(entry.warehouse_id) !== warehouseId ||
        (entry.warehouse_no && entry.warehouse_no !== warehouseNo) ||
        (entry.logistics_no && entry.logistics_no !== item.parcel.number) ||
        (refund.return_logistics_no !== item.parcel.number && entry.logistics_no !== item.parcel.number) ||
        !Array.isArray(entry.details_list) || !entry.details_list.length) return 'conflict';
    const stockinId = id(entry.stockin_id);
    if (!stockinId || receipts.has(stockinId)) return 'conflict';
    receipts.add(stockinId);
    for (const line of entry.details_list) {
      if (!record(line) || (line.stockin_id != null && id(line.stockin_id) !== stockinId) || id(line.platform_id) !== '127' ||
          line.tid !== item.tid || !identifier(line.oid)) return 'conflict';
      const expected = left.get(line.oid), detailId = id(line.rec_id);
      const received = quantity(line.num);
      if (!expected || expected.specNo !== line.spec_no || !detailId || details.has(detailId) ||
          expected.returnId !== id(line.src_order_detail_id) || !received || received > expected.remaining) return 'conflict';
      details.add(detailId);
      expected.remaining -= received;
    }
  }
  if ([...left.values()].some(line => line.remaining !== 0)) return 'conflict';
  return partial ? 'partial' : 'received';
}

function quantity(value: unknown) {
  if ((typeof value === 'number' || typeof value === 'string') && /^(0|[1-9]\d{0,8})(?:\.0{1,6})?$/.test(String(value)))
    return Number(value);
}
