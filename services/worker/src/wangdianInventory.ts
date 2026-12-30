import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppEnvironment } from '@cisme/config';
import { AuthorityService } from '../../api/src/authority.js';
import { transaction, type DbClient } from '../../api/src/db.js';
import { enqueue } from '../../api/src/outbox.js';
import type { WdtCall } from './wangdianClient.js';
import { cismeWdtMapping, cismeWdtProducts, cismeWdtStockProducts } from './wangdianProducts.js';
import type { WdtStock } from './wangdianSync.js';

export type WdtInventoryTarget = {
  env: AppEnvironment; shopId: string; warehouseId: string; warehouseNo: string;
  lowerOnly?: boolean; actorId?: string; scope?: string;
};
type Snapshot = {
  source: 'warehouse' | 'shop'; spec_no: string; rec_id: string; revision: string;
  available: number; applied: boolean; observed_at: Date;
};
type Level = { code: string; stock_on_hand: number; reserved_quantity: number; pending: number };
type LockedLevel = Level & { sku_id: string; version: number };
type Report = { observed: number; lowered: number; warnings: string[] };
const numberId = (v: unknown) => (typeof v === 'string' || Number.isSafeInteger(v)) && /^[1-9]\d{0,19}$/.test(String(v))
  ? String(v) : undefined;
const zero = (value: unknown) => value === 0 || value === '0';
const codes = Object.keys(cismeWdtMapping);
const specs = cismeWdtStockProducts.map(p => p.specNo);
const components = Object.values(cismeWdtMapping).flatMap(sku => [sku.specNo, ...sku.gifts.map(gift => gift.specNo)]);
const required = [...new Set(components)];
const physicalCodes = cismeWdtStockProducts.filter(p => required.includes(p.specNo)).map(p => p.specId);

function scope(target: WdtInventoryTarget) {
  if ((target.scope !== undefined && !/^[a-f0-9]{64}$/.test(target.scope)) ||
      (target.env === 'production' && !target.scope) ||
      typeof target.warehouseId !== 'string' || !numberId(target.warehouseId) ||
      typeof target.shopId !== 'string' || !/^[1-9]\d{0,9}$/.test(target.shopId) ||
      !target.warehouseNo.trim() || target.warehouseNo.length > 40) throw new Error('WDT_INVENTORY_TARGET_INVALID');
  return createHash('sha256').update(JSON.stringify(
    [target.scope, target.env, target.shopId, target.warehouseId, target.warehouseNo])).digest('hex');
}

// This catalog sells whole physical units. Do not round a fractional conversion.
function units(value: unknown) {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d{1,10}(?:\.0{1,6})?$/.test(String(value))
    || Number(value) > 2_147_483_647) return;
  return Number(value);
}

function warehouseRow(value: unknown, target: WdtInventoryTarget, at: Date): Snapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const recordId = numberId(row.rec_id);
  // Some Y responses omit warehouse_no. The caller must resolve this ID
  // against the configured warehouse number with preflightWdt first.
  if (numberId(row.warehouse_id) !== target.warehouseId ||
      (row.warehouse_no !== undefined && row.warehouse_no !== target.warehouseNo) ||
      typeof row.spec_no !== 'string' || !specs.includes(row.spec_no) || !recordId || !zero(row.defect) ||
      typeof row.modified !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.modified)) return;
  const modified = Date.parse(row.modified.replace(' ', 'T') + '+08:00');
  if (!Number.isFinite(modified) || modified < 0 || modified > at.getTime() + 300_000 ||
      new Date(modified + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ') !== row.modified) return;
  const available = units(row.available_num), physical = units(row.stock_num);
  if (available === undefined || physical === undefined || available > physical ||
      (row.virtual_num !== undefined && units(row.virtual_num) !== 0)) return;
  return { source: 'warehouse', spec_no: row.spec_no, rec_id: recordId, revision: String(modified / 1000),
    available, observed_at: at, applied: false };
}

/** Allocate each physical component once across the actual paid SKU plus
 * its per-unit gifts. Individual limits precede shared limits. Already paid
 * units reduce only the ERP ceiling, never the already-debited local level. */
export function wdtInventoryPlan(levels: Level[], available: ReadonlyMap<string, number>) {
  const warnings = new Set<string>();
  const targets = new Map<string, number>();
  if (levels.length !== codes.length || codes.some(code => levels.filter(l => l.code === code).length !== 1) ||
      levels.some(l => units(l.stock_on_hand) === undefined || units(l.reserved_quantity) === undefined ||
        units(l.pending) === undefined || l.stock_on_hand < l.reserved_quantity) ||
      required.some(spec => units(available.get(spec)) === undefined))
    return { targets, warnings: ['WDT_STOCK_MAPPING_INCOMPLETE'] };
  const needs = new Map<string, Array<{ code: string; perUnit: number }>>();
  for (const level of levels) {
    const sku = cismeWdtMapping[level.code]!;
    if (level.pending) warnings.add('WDT_STOCK_PENDING_DISPATCH');
    targets.set(level.code, level.stock_on_hand - level.reserved_quantity);
    for (const part of [{ specNo: sku.specNo, quantity: 1 }, ...sku.gifts]) {
      const uses = needs.get(part.specNo) ?? [];
      if (uses.some(u => u.code === level.code) || !Number.isSafeInteger(part.quantity) || part.quantity < 1)
        return { targets: new Map<string, number>(), warnings: ['WDT_STOCK_MAPPING_CONFLICT'] };
      uses.push({ code: level.code, perUnit: part.quantity });
      needs.set(part.specNo, uses);
    }
  }
  for (const [spec, uses] of [...needs].sort((a, b) => a[1].length - b[1].length)) {
    let capacity = available.get(spec)!;
    for (const use of uses) {
      const level = levels.find(l => l.code === use.code)!;
      capacity -= (level.reserved_quantity + level.pending) * use.perUnit;
    }
    if (capacity < 0) warnings.add('WDT_STOCK_COMMITTED_SHORTFALL');
    capacity = Math.max(capacity, 0);
    const demand = uses.reduce((sum, u) => sum + targets.get(u.code)! * u.perUnit, 0);
    if (demand <= capacity) continue;
    // Preserve the local mix without assigning the entire shared stock to
    // each SKU. Integer division leaves at most rounding remainders unsold.
    for (const use of uses)
      targets.set(use.code, Number(BigInt(targets.get(use.code)!) * BigInt(capacity) / BigInt(demand)));
  }
  for (const level of levels) targets.set(level.code, targets.get(level.code)! + level.reserved_quantity);
  return { targets, warnings: [...warnings] };
}

async function lockSnapshots(client: DbClient, key: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['wdt-stock:' + key]);
  return (await client.query<Snapshot>('SELECT * FROM commerce_wdt_stock WHERE scope=$1 FOR UPDATE', [key])).rows;
}

function compare(rows: Snapshot[], next: Snapshot) {
  const previous = rows.find(r => r.source === next.source && r.spec_no === next.spec_no);
  if (rows.some(r => r.source === next.source && r.rec_id === next.rec_id && r.spec_no !== next.spec_no)) return 'conflict';
  if (!previous) return 'new';
  if (previous.rec_id !== next.rec_id || Number(previous.revision) > Number(next.revision) ||
      (next.source === 'warehouse' && previous.observed_at > next.observed_at)) return 'conflict';
  if (previous.revision !== next.revision) return 'new';
  return previous.available !== next.available ? 'conflict' : previous.applied ? 'applied' : 'replay';
}

async function save(client: DbClient, key: string, row: Snapshot) {
  await client.query(`INSERT INTO commerce_wdt_stock(scope,source,spec_no,rec_id,revision,available,observed_at,applied)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(scope,source,spec_no) DO UPDATE SET revision=excluded.revision,available=excluded.available,
      observed_at=excluded.observed_at,applied=excluded.applied`,
  [key, row.source, row.spec_no, row.rec_id, row.revision, row.available, row.observed_at, row.applied]);
}

async function lower(client: DbClient, actor: string, level: LockedLevel, after: number) {
  const adjustmentId = randomUUID(), principal = 'member:' + actor;
  const delta = after - level.stock_on_hand;
  const key = 'wdt-stock:' + level.sku_id + ':' + level.version;
  const result = await client.query<{ version: number; updated_at: Date }>(`UPDATE catalog_inventory_level SET
    stock_on_hand=$2,version=version+1,updated_by=$3,updated_at=clock_timestamp()
    WHERE sku_id=$1 AND version=$4 AND stock_on_hand>$2 AND reserved_quantity<=$2 RETURNING version,updated_at`,
  [level.sku_id, after, principal, level.version]);
  const updated = result.rows[0];
  if (!updated) throw new Error('WDT_STOCK_LEVEL_CHANGED');
  await client.query(`INSERT INTO catalog_inventory_adjustment(id,sku_id,delta,before_quantity,after_quantity,reason,adjusted_by,idempotency_key)
    VALUES($1,$2,$3,$4,$5,'WDT_STOCK_CEILING',$6,$7)`, [adjustmentId, level.sku_id, delta, level.stock_on_hand, after, principal, key]);
  await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id)
    VALUES($1,'catalog.inventory.adjust','catalog_sku',$2,'WDT_STOCK_CEILING',$3,$4,$5)`, [principal, level.sku_id,
    { quantity: level.stock_on_hand, version: level.version }, { quantity: after, version: updated.version, adjustmentId }, key]);
  await enqueue(client, { eventType: 'catalog.inventory.adjusted.v1', aggregateType: 'catalog_sku', aggregateId: level.sku_id,
    aggregateVersion: updated.version, businessKey: 'catalog-inventory:' + adjustmentId, occurredAt: updated.updated_at,
    payload: { skuId: level.sku_id, adjustmentId, delta, afterQuantity: after } });
}

async function reconcile(client: DbClient, pool: pg.Pool, target: WdtInventoryTarget, rows: Snapshot[], report: Report) {
  const physical = rows.filter(r => r.source === 'warehouse' && required.includes(r.spec_no));
  const at = physical[0]?.observed_at;
  if (!at || physical.length !== required.length || physical.some(r => r.observed_at.getTime() !== at.getTime())
    || Math.abs(Date.now() - at.getTime()) > 300_000) {
    report.warnings.push('WDT_STOCK_WAREHOUSE_INCOMPLETE');
    return false;
  }
  const available = new Map(physical.map(row => [row.spec_no, row.available]));
  for (const row of rows) if (row.source === 'shop' && available.has(row.spec_no))
    available.set(row.spec_no, Math.min(available.get(row.spec_no)!, row.available));
  const levels = (await client.query<LockedLevel>(`SELECT s.code,i.sku_id,i.version,i.stock_on_hand,i.reserved_quantity
    FROM catalog_sku s JOIN catalog_inventory_level i ON i.sku_id=s.id
    WHERE s.code=ANY($1::text[]) OR (s.code=ANY($2::text[]) AND i.stock_on_hand>0)
    ORDER BY i.sku_id FOR UPDATE OF i`, [codes, physicalCodes])).rows;
  // Read after locking levels. Concurrent reservations, payments and point
  // redemptions use these same rows. Don't release an outbound hold for a
  // shipment that happened after the external observation began.
  const pending = (await client.query<{ sku_id: string; quantity: string }>(`SELECT sku_id,sum(quantity) AS quantity FROM (
    SELECT l.sku_id,l.quantity FROM commerce_order_line l JOIN commerce_order o ON o.id=l.order_id
    WHERE l.sku_id=ANY($1::uuid[]) AND o.status='paid' AND o.transaction_source_kind='verified_commerce'
      AND NOT EXISTS(SELECT 1 FROM commerce_shipment s WHERE s.order_id=o.id AND s.created_at<=$2)
      AND NOT EXISTS(SELECT 1 FROM commerce_wdt_trade w WHERE w.order_id=o.id AND w.state='intercepted')
      AND NOT EXISTS(SELECT 1 FROM commission_refund_intent i WHERE i.order_id=o.id AND i.state='succeeded'
        AND i.refund_cents=o.total_cents)
    UNION ALL
    SELECT sku_id,quantity FROM member_points_redemption WHERE sku_id=ANY($1::uuid[])
      AND (state='placed' OR (state IN ('shipped','received','return_requested') AND updated_at>$2))
    ) held GROUP BY sku_id`, [levels.map(l => l.sku_id), at])).rows;
  for (const level of levels) level.pending = Number(pending.find(row => row.sku_id === level.sku_id)?.quantity ?? 0);
  const plan = wdtInventoryPlan(levels, available);
  report.warnings.push(...plan.warnings);
  if (!plan.targets.size) return false;
  const changes = levels.filter(l => plan.targets.get(l.code)! < l.stock_on_hand);
  if (target.lowerOnly !== true) {
    if (changes.length) report.warnings.push('WDT_STOCK_LOWER_REQUIRED');
    return false;
  }
  const authority = new AuthorityService(pool, target.env);
  const actor = await authority.requireWithClient(client, target.actorId, 'commerce.inventory.manage');
  for (const level of changes) await lower(client, actor, level, plan.targets.get(level.code)!);
  if (changes.length) await authority.requireWithClient(client, actor, 'commerce.inventory.manage');
  report.lowered = changes.length;
  return true;
}

/** One physical snapshot, no external writes. No costs, customer records,
 * supplier details, or warehouse contacts are persisted. */
export async function refreshWdtInventory(pool: pg.Pool, call: WdtCall, target: WdtInventoryTarget): Promise<Report> {
  const key = scope(target), at = new Date();
  const response = await call('stock_query', { warehouse_no: target.warehouseNo, spec_no_list: JSON.stringify(specs),
    defect: '0', page_no: '0', page_size: '100' });
  // Confirmed empty result in the Y sandbox. Missing records do not mean
  // that warehouse stock or the local selling limit has dropped to zero.
  const rows = zero(response.total_count) && response.stocks === null && response.message === '' ? [] : response.stocks;
  if (!zero(response.code) || (response.error_count !== undefined && !zero(response.error_count)) ||
      (response.errors != null && (!Array.isArray(response.errors) || response.errors.length)) ||
      !Array.isArray(rows) || rows.length > specs.length ||
      units(response.total_count) !== rows.length || response.message) throw new Error('WDT_STOCK_QUERY_INVALID');
  const snapshots = rows.map(row => warehouseRow(row, target, at));
  return transaction(pool, async client => {
    const saved = await lockSnapshots(client, key);
    const report: Report = { observed: 0, lowered: 0, warnings: [] };
    const verified: Snapshot[] = [];
    for (const row of snapshots) {
      if (!row || snapshots.filter(r => r?.spec_no === row.spec_no || r?.rec_id === row.rec_id).length !== 1 ||
          compare(saved, row) === 'conflict') {
        report.warnings.push('WDT_STOCK_CONFLICT');
        continue;
      }
      await save(client, key, row);
      verified.push(row);
    }
    report.observed = verified.length;
    if (verified.length !== specs.length) report.warnings.push('WDT_STOCK_INCOMPLETE');
    if (verified.length === snapshots.length)
      await reconcile(client, pool, target, [...verified, ...saved.filter(row => row.source === 'shop')], report);
    return report;
  });
}

/** Pass this to syncWdtStock. A lower-only bound is the store's effective
 * policy. Do not ACK a missing mapping, stale revision or read-only preview. */
export async function applyWdtStock(pool: pg.Pool, target: WdtInventoryTarget, stock: WdtStock): Promise<boolean> {
  const key = scope(target);
  const product = cismeWdtProducts.find(p => p.goodsId === stock.goodsId && p.specId === stock.specId);
  if (!product || stock.shopId !== target.shopId || !numberId(stock.recId) ||
      units(stock.syncStock) !== stock.syncStock || units(stock.stockChangeCount) !== stock.stockChangeCount) return false;
  const row: Snapshot = { source: 'shop', spec_no: product.specNo, rec_id: stock.recId, revision: String(stock.stockChangeCount),
    available: stock.syncStock, observed_at: new Date(), applied: false };
  return transaction(pool, async client => {
    const saved = await lockSnapshots(client, key);
    const state = compare(saved, row);
    if (state === 'conflict') return false;
    if (state === 'applied') return target.lowerOnly === true;
    const latest = saved.filter(r => r.source !== 'shop' || r.spec_no !== row.spec_no);
    const applied = await reconcile(client, pool, target, [...latest, row], { observed: 1, lowered: 0, warnings: [] });
    await save(client, key, { ...row, applied });
    return applied;
  });
}
