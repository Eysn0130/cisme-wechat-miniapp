import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  applyWdtStock, refreshWdtInventory, wdtInventoryPlan, type WdtInventoryTarget
} from '../../services/worker/src/wangdianInventory.js';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';
import { cismeWdtStockProducts } from '../../services/worker/src/wangdianProducts.js';
import { syncWdtStock } from '../../services/worker/src/wangdianSync.js';

vi.mock('../../services/api/src/db.js', () => ({
  transaction: (pool: pg.Pool, run: (client: pg.Pool) => unknown) => run(pool)
}));

// Keep the capacity algorithm independent of promotion changes. These
// synthetic kits share two components and use two small units per shampoo.
vi.mock('../../services/worker/src/wangdianProducts.js', async importOriginal => {
  const products = await importOriginal<typeof import('../../services/worker/src/wangdianProducts.js')>();
  const [a, b, c, sample] = products.cismeWdtStockProducts;
  return { ...products, cismeWdtMapping: {
    [a.specId]: { ...a, gifts: [{ ...b, quantity: 1 }, { ...sample, quantity: 2 }] },
    [c.specId]: { ...c, gifts: [{ ...a, quantity: 1 }, { ...b, quantity: 1 }] }
  } };
});

const [shampoo, conditioner, essence] = cismeWdtStockProducts;
const level = (code: string, onHand: number, reserved = 0, pending = 0) => ({
  code, stock_on_hand: onHand, reserved_quantity: reserved, pending, version: 5, sku_id: 'sku-' + code
});
const levels = () => [level(shampoo.specId, 8, 2), level(essence.specId, 6, 2)];
const limits = (a: number, b: number, c: number, gift = 100) =>
  new Map([[shampoo.specNo, a], [conditioner.specNo, b], [essence.specNo, c],
    [cismeWdtStockProducts[3].specNo, gift]] as const);
const target: WdtInventoryTarget = { env: 'test', shopId: '123', warehouseNo: 'W1', warehouseId: '10', actorId: 'operator' };
const live = { ...target, lowerOnly: true };
const event = { shopId: '123', recId: '1234567890123456789', goodsId: conditioner.goodsId,
  specId: conditioner.specId, syncStock: 9, stockChangeCount: 5 };
function warehouseRows() {
  return cismeWdtStockProducts.map((p, i) => ({
    warehouse_id: '10', warehouse_no: 'W1', spec_no: p.specNo, defect: 0, rec_id: '123456789012345670' + i,
    stock_num: '100.0000', available_num: '100.0000', modified: '2025-01-01 08:00:00',
    cost_price: 'PRIVATE', remark: 'PRIVATE'
  }));
}
const warehouse = (stocks: unknown[] = warehouseRows()) => vi.fn<WdtCall>().mockResolvedValue({
  code: 0, message: '', total_count: stocks.length, stocks
});

function database(authorized = true) {
  const saved = new Map<string, Record<string, unknown>>();
  const inventory = levels();
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes('SELECT * FROM commerce_wdt_stock')) return { rows: [...saved.values()] };
    if (sql.includes('INSERT INTO commerce_wdt_stock')) {
      const [, source, spec_no, rec_id, revision, available, observed_at, applied] = args;
      saved.set(String(source) + spec_no, { source, spec_no, rec_id, revision, available, observed_at, applied });
    } else if (sql.includes('FROM catalog_sku')) return { rows: structuredClone(inventory) };
    else if (sql.includes('FROM authority_grant')) return { rows: authorized ? [{ expires_at: null }] : [] };
    else if (sql.includes('UPDATE catalog_inventory_level')) {
      const current = inventory.find(l => l.sku_id === args[0])!;
      if (current.version !== args[3] || current.reserved_quantity > Number(args[1]) || current.stock_on_hand <= Number(args[1]))
        return { rows: [] };
      current.stock_on_hand = Number(args[1]);
      return { rows: [{ version: ++current.version, updated_at: new Date() }] };
    }
    return { rows: [] };
  });
  const pool = { query } as unknown as pg.Pool;
  return { pool, inventory, saved, query, sql: () => query.mock.calls.map(([s]) => s).join('\n') };
}

describe('shared WDT physical stock', () => {
  it('allocates shared shampoo and conditioner once and retains the full reservation floor', () => {
    expect([...wdtInventoryPlan(levels(), limits(9, 100, 100)).targets.values()]).toEqual([5, 4]);
    expect([...wdtInventoryPlan(levels(), limits(100, 9, 100)).targets.values()]).toEqual([5, 4]);
    expect([...wdtInventoryPlan(levels(), limits(11, 11, 3)).targets.values()]).toEqual([8, 3]);
    expect([...wdtInventoryPlan(levels(), limits(100, 100, 100, 7)).targets.values()]).toEqual([3, 6]);
    const held = wdtInventoryPlan(levels(), limits(1, 1, 1));
    expect([...held.targets.values()]).toEqual([2, 2]);
    expect(held.warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
  });

  it('deducts unconfirmed paid quantities only against the warehouse ceiling', () => {
    const paid = [level(shampoo.specId, 8, 2, 2), level(essence.specId, 6, 2, 3)];
    expect([...wdtInventoryPlan(paid, limits(19, 19, 9)).targets.values()]).toEqual([8, 6]);
    const result = wdtInventoryPlan(paid, limits(14, 14, 9));
    expect([...result.targets.values()]).toEqual([5, 4]);
    expect(result.warnings).toContain('WDT_STOCK_PENDING_DISPATCH');
    expect(wdtInventoryPlan(paid, new Map()).targets.size).toEqual(0);
    expect(wdtInventoryPlan([paid[0]!], limits(14, 14, 9)).targets.size).toEqual(0);
  });

  it('never increases a local quota and never assigns a shared component twice', () => {
    for (let stock = 4; stock <= 19; stock++) {
      for (let cap = 2; cap <= 9; cap++) {
        const result = wdtInventoryPlan(levels(), limits(stock, 14, cap)).targets;
        const a = result.get(shampoo.specId)!, b = result.get(essence.specId)!;
        expect(a >= 2 && a <= 8 && b >= 2 && b <= Math.min(6, cap) && a + b <= Math.min(14, stock)).toEqual(true);
      }
    }
  });
});

describe('WDT stock snapshots and guarded reductions', () => {
  it('treats the sandbox null stock list with an explicit zero count as unknown inventory, never zero units', async () => {
    const db = database(), call = vi.fn<WdtCall>()
      .mockResolvedValueOnce({ code: 0, message: '', total_count: 0, stocks: null })
      .mockResolvedValueOnce({ code: 0, message: '', total_count: 1, stocks: null });
    const missing = await refreshWdtInventory(db.pool, call, live);
    expect(missing).toMatchObject({ observed: 0, lowered: 0 });
    expect(missing.warnings).toContain('WDT_STOCK_WAREHOUSE_INCOMPLETE');
    expect(db.saved.size).toEqual(0);
    expect(db.sql()).not.toContain('UPDATE catalog_inventory_level');
    await expect(refreshWdtInventory(db.pool, call, live)).rejects.toThrow('WDT_STOCK_QUERY_INVALID');
  });

  it('requires a verified merchant scope in production and rejects incomplete response envelopes', async () => {
    const db = database(), call = warehouse();
    await expect(refreshWdtInventory(db.pool, call, { ...target, env: 'production' })).rejects.toThrow('WDT_INVENTORY_TARGET_INVALID');
    expect(call).not.toHaveBeenCalled();
    const invalid = vi.fn<WdtCall>().mockResolvedValue({ code: 0, total_count: 6, stocks: warehouseRows(), errors: [{ code: 9 }] });
    await expect(refreshWdtInventory(db.pool, invalid, live)).rejects.toThrow('WDT_STOCK_QUERY_INVALID');
    expect(db.query).not.toHaveBeenCalled();
  });

  it('queries exactly the six verified codes, saves only inventory fields and defaults to a discrepancy preview', async () => {
    const db = database(), rows = warehouseRows();
    rows[1]!.available_num = '9.0000';
    const call = warehouse(rows);
    expect(await refreshWdtInventory(db.pool, call, target)).toEqual({
      observed: 6, lowered: 0, warnings: ['WDT_STOCK_LOWER_REQUIRED']
    });
    expect(call).toHaveBeenCalledExactlyOnceWith('stock_query', {
      warehouse_no: 'W1', defect: '0', spec_no_list: JSON.stringify(cismeWdtStockProducts.map(p => p.specNo)),
      page_no: '0', page_size: '100'
    });
    expect(db.saved.size).toEqual(6);
    expect(db.saved.get('warehouse' + conditioner.specNo)).toMatchObject({
      available: 9, rec_id: '1234567890123456701', revision: '1735689600'
    });
    expect(JSON.stringify(db.query.mock.calls)).not.toContain('PRIVATE');
    expect(db.sql()).not.toMatch(/UPDATE catalog_inventory_level/);
  });

  it('checks authority, keeps adjustment history and emits the existing event only for actual reductions', async () => {
    const db = database(), rows = warehouseRows();
    rows[0]!.available_num = '9';
    const call = warehouse(rows);
    expect((await refreshWdtInventory(db.pool, call, live)).lowered).toEqual(2);
    expect(db.inventory.map(l => l.stock_on_hand)).toEqual([5, 4]);
    expect(JSON.stringify(db.query.mock.calls)).toContain('commerce.inventory.manage');
    for (const sql of ['INSERT INTO catalog_inventory_adjustment', 'INSERT INTO audit_log', 'INSERT INTO outbox_event'])
      expect(db.query.mock.calls.filter(([s]) => s.includes(sql))).toHaveLength(2);
    expect((await refreshWdtInventory(db.pool, call, live)).lowered).toEqual(0);
    for (const row of rows) { row.available_num = '100'; row.modified = '2025-01-01 08:01:00'; }
    expect((await refreshWdtInventory(db.pool, call, live)).lowered).toEqual(0);
    expect(db.inventory.map(l => l.stock_on_hand)).toEqual([5, 4]);
    const denied = database(false);
    await expect(refreshWdtInventory(denied.pool, call, live)).rejects.toMatchObject({ code: 'CAPABILITY_REQUIRED' });
    expect(denied.sql()).not.toContain('UPDATE catalog_inventory_level');
  });

  it('rejects foreign, defective, duplicated, invalid and non-unit quantities without lowering', async () => {
    for (const change of [{ warehouse_no: 'W2' }, { warehouse_id: '12' }, { defect: 1 },
      { spec_no: 'other' }, { spec_no: conditioner.specNo }, { rec_id: '1234567890123456701' },
      { available_num: '0.5000' }, { available_num: '-1' }, { available_num: '101' },
      { virtual_num: '20' }, { modified: '2025-02-30 05:00:00' }]) {
      const db = database(), rows = warehouseRows();
      rows[0]!.available_num = '1';
      Object.assign(rows[0]!, change);
      expect((await refreshWdtInventory(db.pool, warehouse(rows), live)).warnings).toContain('WDT_STOCK_CONFLICT');
      expect(db.sql()).not.toContain('UPDATE catalog_inventory_level');
    }
  });

  it('does not overwrite newer warehouse snapshots or accept inconsistent same-revision observations', async () => {
    const db = database();
    await refreshWdtInventory(db.pool, warehouse(), live);
    for(const r of db.saved.values())r.observed_at=new Date(Date.now()-60000);
    for (const modified of ['2024-01-01 00:00:00', '2025-01-01 08:00:00']) {
      const rows = warehouseRows();
      Object.assign(rows[0]!, { modified, available_num: '0' });
      const call=warehouse().mockResolvedValueOnce({code:0,message:'',total_count:rows.length,stocks:rows});
      expect((await refreshWdtInventory(db.pool, call, live)).warnings).toContain('WDT_STOCK_CONFLICT');
      expect(call).toHaveBeenCalledTimes(modified.startsWith('2024')?1:2);
      expect(db.saved.get('warehouse' + shampoo.specNo)?.available).toEqual(100);
      expect(db.sql()).not.toContain('UPDATE catalog_inventory_level');
    }
  });

  it('confirms changed availability at unchanged ERP modification time twice without increasing store stock',async()=>{
    const db=database();
    await refreshWdtInventory(db.pool,warehouse(),live);
    const rows=warehouseRows();
    for(const free of [9,100]){
      for(const r of db.saved.values())r.observed_at=new Date(Date.now()-60000);
      rows[0]!.available_num=String(free);
      const call=warehouse([...rows].reverse()).mockResolvedValueOnce({code:0,message:'',total_count:rows.length,stocks:rows});
      const result=await refreshWdtInventory(db.pool,call,live);
      expect(call).toHaveBeenCalledTimes(2);
      expect(result.warnings).not.toContain('WDT_STOCK_CONFLICT');
      expect(db.saved.get('warehouse'+shampoo.specNo)?.available).toBe(free);
      expect(db.inventory.reduce((sum,l)=>sum+l.stock_on_hand,0)).toBe(9);
    }
  });

  it('locks and compares again after confirmation, never overwriting a concurrent warehouse read',async()=>{
    const db=database();
    await refreshWdtInventory(db.pool,warehouse(),live);
    db.query.mockClear();
    for(const r of db.saved.values())r.observed_at=new Date(Date.now()-60000);
    const rows=warehouseRows();
    for(const row of rows)row.available_num='9';
    const response={code:0,message:'',total_count:rows.length,stocks:rows};
    const call=vi.fn<WdtCall>().mockResolvedValueOnce(response).mockImplementationOnce(async()=>{
      expect(db.sql()).not.toContain('INSERT INTO commerce_wdt_stock');
      // A separate worker has committed a later read while this worker was
      // outside the transaction waiting for the confirming ERP response.
      for(const r of db.saved.values()){
        r.observed_at=new Date(Date.now()+1000);
        r.available=50;
      }
      return response;
    });
    const result=await refreshWdtInventory(db.pool,call,live);
    expect(result.warnings).toContain('WDT_STOCK_CONFLICT');
    expect(call).toHaveBeenCalledTimes(2);
    expect(db.query.mock.calls.filter(([sql])=>sql.includes('pg_advisory_xact_lock'))).toHaveLength(2);
    expect([...db.saved.values()].every(row=>row.available===50)).toBe(true);
    expect(db.sql()).not.toMatch(/INSERT INTO commerce_wdt_stock|UPDATE catalog_inventory_level/);
  });

  it('preserves a concurrent shop ceiling while confirming a full warehouse snapshot',async()=>{
    const db=database();
    await refreshWdtInventory(db.pool,warehouse(),live);
    for(const r of db.saved.values())r.observed_at=new Date(Date.now()-60000);
    const rows=warehouseRows();
    for(const row of rows)row.available_num='90';
    const response={code:0,message:'',total_count:rows.length,stocks:rows};
    const call=vi.fn<WdtCall>().mockResolvedValueOnce(response).mockImplementationOnce(async()=>{
      expect(await applyWdtStock(db.pool,live,{...event,syncStock:3})).toBe(false);
      return response;
    });
    const report=await refreshWdtInventory(db.pool,call,live);
    expect(report.warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
    expect(db.saved.get('shop'+conditioner.specNo)).toMatchObject({available:3,applied:false});
    expect(db.inventory.map(l=>l.stock_on_hand)).toEqual([2,2]);
  });

  it('lowers to the reserved floor but withholds the ACK until commitments are covered',async()=>{
    const db=database();
    await refreshWdtInventory(db.pool,warehouse(),live);
    const poll=async(syncStock:number,revision:number)=>{
      const call=vi.fn<WdtCall>().mockResolvedValueOnce({code:0,current_count:1,stock_change_list:[{
        rec_id:event.recId,shop_id:event.shopId,goods_id:event.goodsId,spec_id:event.specId,
        sync_stock:syncStock,stock_change_count:revision
      }]}).mockResolvedValueOnce({code:0,success_count:1});
      const result=await syncWdtStock(call,event.shopId,item=>applyWdtStock(db.pool,live,item));
      expect(call.mock.calls.map(([method])=>method)).toEqual(result.acknowledged
        ? ['api_goods_stock_change_query','api_goods_stock_change_ack'] : ['api_goods_stock_change_query']);
      return result;
    };
    expect(await poll(3,5)).toMatchObject({skipped:1,acknowledged:0});
    expect(db.inventory.map(l=>l.stock_on_hand)).toEqual([2,2]);
    expect(db.saved.get('shop'+conditioner.specNo)).toMatchObject({revision:'5',available:3,applied:false});
    for(const [count,version] of [[3,5],[100,4],[100,5]] as const)
      expect(await poll(count,version)).toMatchObject({skipped:1,acknowledged:0});
    expect(await poll(9,6)).toMatchObject({skipped:0,acknowledged:1});
    expect(db.saved.get('shop'+conditioner.specNo)).toMatchObject({revision:'6',available:9,applied:true});
    expect(db.inventory.map(l=>l.stock_on_hand)).toEqual([2,2]);
  });

  it('ACKs only a committed callback or its exact replay and never an older version or remapped record', async () => {
    const db = database();
    expect(await applyWdtStock(db.pool, live, event)).toBe(false);
    await refreshWdtInventory(db.pool, warehouse(), live);
    expect(await applyWdtStock(db.pool, live, event)).toBe(true);
    expect(await applyWdtStock(db.pool, target, event)).toBe(false);
    expect(db.inventory.map(l => l.stock_on_hand)).toEqual([5, 4]);
    expect(await applyWdtStock(db.pool, live, event)).toBe(true);
    for (const change of [{ shopId: '1' }, { stockChangeCount: 4 }, { syncStock: 8 },
      { recId: '2' }, { specId: essence.specId }, { goodsId: 'unknown' }])
      expect(await applyWdtStock(db.pool, live, { ...event, ...change })).toBe(false);
    expect(db.saved.get('shop' + conditioner.specNo)).toMatchObject({ revision: '5', available: 9, applied: true });
    expect(db.query.mock.calls.filter(([s]) => s.includes('UPDATE catalog_inventory_level'))).toHaveLength(2);
    expect(await applyWdtStock(db.pool, live, { ...event, stockChangeCount: 6, syncStock: 100 })).toBe(true);
    expect(db.inventory.map(l => l.stock_on_hand)).toEqual([5, 4]);
  });

  it('does not acknowledge an uncommitted preview or mix an expired warehouse sample into the sale limits', async () => {
    const db = database();
    await refreshWdtInventory(db.pool, warehouse(), target);
    expect(await applyWdtStock(db.pool, target, event)).toBe(false);
    for (const snapshot of db.saved.values()) snapshot.observed_at = new Date(0);
    expect(await applyWdtStock(db.pool, live, event)).toBe(false);
    expect(db.sql()).not.toContain('UPDATE catalog_inventory_level');
  });
});
