import { deliveryParcel } from '../../api/src/deliveryCarrier.js';
import type { WdtCall } from './wangdianClient.js';

type RecordKey = { recId: string; shopId: string };
export type WdtShipment = RecordKey & {
  tid: string; oids: string[]; tradeId: string;
  trackingNumber: string; logisticsType: string; logisticsName: string; shippedAt: string;
};
export type WdtStock = RecordKey & {
  goodsId: string; specId: string; syncStock: number; stockChangeCount: number;
};
export type WdtSyncResult = {
  received: number; applied: number; acknowledged: number; skipped: number; failed: number;
};
type Row = Record<string, unknown>;
type Ack = { rec_id: string } & ({ status: 0 } | { syn_status: 1; sync_stock: number; stock_change_count: number });
type Apply<T> = (row: T) => Promise<boolean>;

function record(raw: unknown): raw is Row {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw);
}

// Even the Y examples use 19-digit IDs. Never round an unsafe number back into an ACK.
function id(value: unknown): string | undefined {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return;
  const text = String(value);
  return /^[1-9]\d{0,19}$/.test(text) ? text : undefined;
}

function externalId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,40}$/.test(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'string' && /^(0|[1-9]\d{0,10})$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
    ? value : undefined;
}

function consignTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return;
  const local = value.replace(' ', 'T');
  const instant = Date.parse(local + '+08:00');
  // Reject calendar normalization (e.g. Feb 30) before handing off to dispatch.
  if (!Number.isFinite(instant) || new Date(instant + 8 * 3_600_000).toISOString() !== local + '.000Z') return;
  return new Date(instant).toISOString();
}

function shipment(raw: Row, key: RecordKey): WdtShipment | undefined {
  if (id(raw.platform_id) !== '127' || nonNegativeInt(raw.is_need_sync) !== 1 ||
      nonNegativeInt(raw.sync_status) !== 0 || nonNegativeInt(raw.is_part_sync) !== 0) return;
  const tradeId = id(raw.trade_id);
  const logisticsType = id(raw.logistics_type);
  const shippedAt = consignTime(raw.consign_time);
  if (!tradeId || !logisticsType || !shippedAt || !externalId(raw.tid) ||
      typeof raw.oids !== 'string' || raw.oids.length > 208) return;
  const oids = raw.oids.split(',');
  if (!oids.every(externalId) || new Set(oids).size !== oids.length) return;
  const parcel = deliveryParcel({ carrierName: raw.logistics_name, trackingNumber: raw.logistics_no },
    { requireCode: false, trackingLimit: 64, problem: 'WDT_INVALID_PARCEL' });
  if (parcel.trackingNumber !== raw.logistics_no) return;
  return { ...key, tid: raw.tid, oids, tradeId, trackingNumber: parcel.trackingNumber,
    logisticsType, logisticsName: parcel.carrierName, shippedAt };
}

function stock(raw: Row, key: RecordKey): WdtStock | undefined {
  // The stock endpoint is self-operated only and normally omits platform_id.
  if (raw.platform_id !== undefined && id(raw.platform_id) !== '127') return;
  const syncStock = nonNegativeInt(raw.sync_stock);
  const stockChangeCount = nonNegativeInt(raw.stock_change_count);
  if (syncStock === undefined || stockChangeCount === undefined ||
      !externalId(raw.goods_id) || !externalId(raw.spec_id)) return;
  return { ...key, goodsId: raw.goods_id, specId: raw.spec_id, syncStock, stockChangeCount };
}

function duplicateKeys(values: Array<string | undefined>) {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return duplicates;
}

// R0 accepts one complete parcel per order. Detect split and merged orders
// before processing the first row, even if it claims to be a complete parcel.
function shipmentConflicts(rows: unknown[], shopId: string) {
  const pending = rows.filter(record).filter(r => id(r.shop_id) === shopId && id(r.platform_id) === '127'
    && nonNegativeInt(r.is_need_sync) === 1 && nonNegativeInt(r.sync_status) === 0);
  const tids = duplicateKeys(pending.map(r => externalId(r.tid) ? r.tid : undefined));
  const tradeIds = duplicateKeys(pending.map(r => id(r.trade_id)));
  const waybills = duplicateKeys(pending.map(r => typeof r.logistics_no === 'string' ? r.logistics_no : undefined));
  return (r: Row) => (externalId(r.tid) && tids.has(r.tid)) || tradeIds.has(id(r.trade_id) ?? '')
    || (typeof r.logistics_no === 'string' && waybills.has(r.logistics_no));
}

function successCount(response: Row, batch: Ack[]) {
  const errors = response.errors ?? [];
  if (nonNegativeInt(response.code) !== 0 || !Array.isArray(errors) ||
      (response.error_count !== undefined && nonNegativeInt(response.error_count) !== errors.length)) return 0;
  const pending = new Set(batch.map(row => row.rec_id));
  for (const error of errors) {
    const recId = record(error) && id(error.rec_id);
    // An unattributable failure makes the entire ACK batch uncertain.
    if (!recId || !pending.delete(recId)) return 0;
  }
  return pending.size;
}

/** One bounded poll. The callback must check the local mapping and return true
 * only after durable apply (or a verified replay). ACK loss can redeliver rows. */
async function poll<T extends RecordKey>(
  call: WdtCall, shopId: string, lane: 'logistics' | 'stock',
  parse: (raw: Row, key: RecordKey) => T | undefined, apply: Apply<T>, ack: (value: T) => Ack
): Promise<WdtSyncResult> {
  if (typeof shopId !== 'string' || !/^[1-9]\d{0,9}$/.test(shopId)) throw new Error('WDT_SYNC_SHOP_INVALID');
  const logistics = lane === 'logistics';
  const method = logistics ? 'logistics_sync' : 'api_goods_stock_change';
  const response = await call(method + '_query', { shop_id: shopId, limit: '100' });
  // Y sandbox returns null for the stock count only when the list is empty.
  const emptyStock = !logistics && response.current_count === null &&
    Array.isArray(response.stock_change_list) && response.stock_change_list.length === 0;
  const count = emptyStock ? 0 : nonNegativeInt(logistics ? response.total_count : response.current_count);
  const rows: unknown = logistics && count === 0 && response.trades == null ? [] :
    response[logistics ? 'trades' : 'stock_change_list'];
  if (nonNegativeInt(response.code) !== 0 || !Array.isArray(rows) || rows.length > 100 ||
      count === undefined || (logistics ? count < rows.length : count !== rows.length))
    throw new Error('WDT_SYNC_QUERY_INVALID');

  const result = { received: rows.length, applied: 0, acknowledged: 0, skipped: 0, failed: 0 };
  const acks: Ack[] = [];
  const duplicateIds = duplicateKeys(rows.filter(record).map(r => id(r.rec_id)));
  const conflict = logistics ? shipmentConflicts(rows, shopId) : undefined;
  for (const raw of rows as unknown[]) {
    try {
      if (!record(raw)) { result.skipped++; continue; }
      const recId = id(raw.rec_id);
      if (!recId || duplicateIds.has(recId) || id(raw.shop_id) !== shopId || conflict?.(raw)) {
        result.skipped++;
        continue;
      }
      const value = parse(raw, { recId, shopId });
      if (!value) { result.skipped++; continue; }
      const receipt = ack(value);
      if (await apply(value) !== true) { result.skipped++; continue; }
      result.applied++;
      acks.push(receipt);
    } catch {
      result.failed++;
    }
  }
  // Y limits logistics ACKs to 50. Do not include raw errors, addresses or waybills in receipts.
  const size = logistics ? 50 : 100;
  for (let offset = 0; offset < acks.length; offset += size) {
    const batch = acks.slice(offset, offset + size);
    try {
      const response = await call(method + '_ack', {
        [logistics ? 'logistics_list' : 'stock_sync_list']: JSON.stringify(batch)
      });
      result.acknowledged += successCount(response, batch);
    } catch {
      // Keep the locally applied rows for an idempotent replay on the next poll.
    }
  }
  result.failed += result.applied - result.acknowledged;
  return result;
}

export function syncWdtLogistics(call: WdtCall, shopId: string, apply: Apply<WdtShipment>) {
  return poll(call, shopId, 'logistics', shipment, apply, row => ({ rec_id: row.recId, status: 0 }));
}

export function syncWdtStock(call: WdtCall, shopId: string, apply: Apply<WdtStock>) {
  return poll(call, shopId, 'stock', stock, apply, row => ({
    rec_id: row.recId, sync_stock: row.syncStock, stock_change_count: row.stockChangeCount, syn_status: 1
  }));
}
