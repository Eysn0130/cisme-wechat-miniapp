import type { WdtCall } from './wangdianClient.js';
import type { WdtTradeCheck } from './wangdianTrade.js';

type Row = Record<string, unknown>;
type ParcelTarget = { shopId: string; warehouseId: string; warehouseNo: string };
type ParcelReview = 'clear' | 'cancelled' | 'multiple' | 'conflict';
const row = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const scalar = (v: unknown) => typeof v === 'string' || Number.isSafeInteger(v) ? String(v) : '';
const zero = (v: unknown) => v === 0 || v === '0';
const id = (v: unknown) => /^[1-9]\d{0,19}$/.test(scalar(v));
const localTime = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const day = 86_400_000;

// A single parcel cannot require another page. Some Y responses return
// total_count:null together with a concrete empty list on the first page.
function singlePage(result: Row, field: string): Row[] | undefined {
  if (!zero(result.code) || (result.message !== undefined && result.message !== '') ||
      (result.error_count !== undefined && !zero(result.error_count)) ||
      (result.errors != null && (!Array.isArray(result.errors) || result.errors.length))) return;
  const list = result[field] === null && zero(result.total_count) ? [] : result[field];
  if (!Array.isArray(list) || list.length >= 100 || !list.every(row) ||
      (result.total_count != null && scalar(result.total_count) !== String(list.length))) return;
  return list;
}

function bound(record: Row, target: ParcelTarget, trade: WdtTradeCheck) {
  return scalar(record.platform_id) === '127' && scalar(record.shop_id) === target.shopId &&
    scalar(record.warehouse_id) === target.warehouseId && record.src_tids === trade.tid &&
    (record.warehouse_no === undefined || record.warehouse_no === target.warehouseNo);
}

function exactItems(list: unknown, trade: WdtTradeCheck) {
  if (!Array.isArray(list) || !list.length || list.length !== trade.order_list.length) return false;
  const expected = new Map(trade.order_list.map(line => [line.oid, line]));
  for (const item of list) {
    if (!row(item) || item.src_tid !== trade.tid || typeof item.src_oid !== 'string') return false;
    const line = expected.get(item.src_oid);
    if (!line || item.spec_no !== line.spec_no || !/^[1-9]\d{0,8}(?:\.0{1,6})?$/.test(scalar(item.num)) ||
        Number(item.num) !== line.num) return false;
    expected.delete(item.src_oid);
  }
  return !expected.size;
}

function validReference(target: ParcelTarget, trade: WdtTradeCheck, trackingNumber: string, shippedAt: string) {
  return /^[1-9]\d{0,9}$/.test(target.shopId) && (id(target.warehouseId) || target.warehouseId === '0') &&
    typeof target.warehouseNo === 'string' && !!target.warehouseNo.trim() && target.warehouseNo.length <= 40 &&
    /^(?:CM\d{8}[A-Z0-9]{12}|C[SP][A-F0-9]{32})$/.test(trade.tid) &&
    /^[A-Za-z0-9-]{6,64}$/.test(trackingNumber) && Number.isFinite(Date.parse(shippedAt)) &&
    new Date(shippedAt).toISOString() === shippedAt;
}

/** Query only the system trade already bound to this local order. A cancellation,
 * even with an empty waybill, requires human reconciliation before any reissue. */
export async function inspectWdtParcel(call: WdtCall, target: ParcelTarget, trade: WdtTradeCheck,
  remote: Row, trackingNumber: string, shippedAt: string): Promise<ParcelReview> {
  if (!validReference(target, trade, trackingNumber, shippedAt) || !bound(remote, target, trade) ||
      remote.warehouse_no !== target.warehouseNo || !exactItems(remote.goods_list, trade) ||
      !id(remote.trade_id) || typeof remote.trade_no !== 'string' || !/^[A-Za-z0-9._:-]{1,40}$/.test(remote.trade_no))
    return 'conflict';
  const tradeNo = remote.trade_no;
  const sent = Math.floor(Date.parse(shippedAt) / 1000) * 1000;
  const now = Math.floor(Date.now() / 1000) * 1000;
  if (sent > now || now - sent > 3 * day) return 'conflict';

  const multi = singlePage(await call('logistics_multi_query', {
    trade_no: tradeNo, page_no: '0', page_size: '100'
  }), 'logistics_multi_list');
  if (!multi || multi.some(p => p.trade_no !== tradeNo ||
      (p.trade_id !== undefined && scalar(p.trade_id) !== scalar(remote.trade_id)) ||
      (p.shop_id !== undefined && scalar(p.shop_id) !== target.shopId) ||
      (p.warehouse_id !== undefined && scalar(p.warehouse_id) !== target.warehouseId))) return 'conflict';

  // Y requires both time fields even with src_order_no. Keep each interval
  // bounded and inclusive. Never fall back to a tenant-wide time scan.
  for (let start = sent; start <= now; start += day) {
    const result = await call('stockout_order_query_trade_cancel', {
      src_order_no: tradeNo, shop_id: target.shopId, warehouse_no: target.warehouseNo,
      start_time: localTime(start), end_time: localTime(Math.min(start + day - 1000, now)),
      page_no: '0', page_size: '100'
    });
    const cancelled = singlePage(result, 'stockout_list');
    if (!cancelled) return 'conflict';
    for (const c of cancelled) {
      if (!bound(c, target, trade) || c.src_order_no !== tradeNo || scalar(c.status) !== '5' ||
          !exactItems(c.details_list, trade) || (c.consign_time && c.consign_time !== localTime(sent)) ||
          (c.logistics_no && c.logistics_no !== trackingNumber)) return 'conflict';
    }
    if (cancelled.length) return 'cancelled';
  }

  if (multi.length > 1 || (Array.isArray(remote.logistics_list) && remote.logistics_list.length > 1)) return 'multiple';
  if (multi.some(p => p.logistics_no !== trackingNumber ||
      (remote.logistics_id != null && p.logistics_id != null &&
        (!id(p.logistics_id) || scalar(remote.logistics_id) !== scalar(p.logistics_id))) ||
      (p.cancel_status !== undefined && !zero(p.cancel_status)))) return 'conflict';
  const parcels = remote.logistics_list;
  if (scalar(remote.trade_status) !== '95' || remote.logistics_no !== trackingNumber ||
      remote.consign_time !== localTime(sent) || !Array.isArray(parcels) || parcels.length !== 1 ||
      !row(parcels[0]) || parcels[0].logistics_no !== trackingNumber ||
      (parcels[0].cancel_status !== undefined && !zero(parcels[0].cancel_status)) ||
      parcels[0].related_logistics_no !== '' || !zero(parcels[0].parent_child_flag)) return 'conflict';
  return 'clear';
}

/** Re-check a recently accepted dispatch. Returns status only, never creates
 * a second shipment, rewrites a tracking number or acknowledges an event. */
export async function queryWdtParcelHistory(call: WdtCall, target: ParcelTarget, trade: WdtTradeCheck,
  trackingNumber: string, shippedAt: string): Promise<ParcelReview> {
  if (!validReference(target, trade, trackingNumber, shippedAt)) return 'conflict';
  const result = await call('trade_query', { shop_id: target.shopId, src_tid: trade.tid });
  const rows = singlePage(result, 'trades');
  const remote = rows?.[0];
  if (!remote || rows?.length !== 1 || (typeof remote.paid !== 'string' && typeof remote.paid !== 'number') ||
      !/^\d{1,10}(?:\.\d{1,4})?$/.test(String(remote.paid)) ||
      Number(remote.paid) !== Number(trade.paid)) return 'conflict';
  return inspectWdtParcel(call, target, trade, remote, trackingNumber, shippedAt);
}
