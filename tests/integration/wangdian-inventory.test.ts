import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { resetDatabase, testPool } from '@cisme/testkit';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';
import { applyWdtStock, refreshWdtInventory, reviewWdtV4OpeningStock, reviewWdtV4DoubleStock, reviewWdtV4PairStock, type WdtInventoryTarget } from '../../services/worker/src/wangdianInventory.js';
import { transaction } from '../../services/api/src/db.js';
import { cismeWdtMapping, cismeWdtStockProducts, cismeWdtV4Mapping, wdtV4KitSha256, cismeWdtV4DoubleMapping, wdtV4DoubleKitSha256, cismeWdtV4PairMapping, wdtV4PairKitSha256 } from '../../services/worker/src/wangdianProducts.js';
import { syncWdtStock } from '../../services/worker/src/wangdianSync.js';

const pool = testPool();
const [shampoo, , essence, sample] = cismeWdtStockProducts;
const operator = randomUUID(), buyer = randomUUID(), product = randomUUID();
const shampooId = randomUUID(), essenceId = randomUUID();
const target: WdtInventoryTarget = {
  env: 'test', shopId: '101', warehouseId: '201', warehouseNo: 'TEST-WH',
  scope: '1'.repeat(64), actorId: operator, lowerOnly: true
};
const stock = {
  recId: '2423144444444444444', shopId: target.shopId, goodsId: sample.goodsId, specId: sample.specId,
  syncStock: 18, stockChangeCount: 41
};

function inventory(quantities: number[], modified = '2025-12-30 10:30:00') {
  return vi.fn<WdtCall>().mockResolvedValue({ code: 0, message: '', total_count: quantities.length,
    stocks: quantities.map((available, index) => ({
      spec_no: cismeWdtStockProducts[index]!.specNo, warehouse_no: target.warehouseNo, warehouse_id: target.warehouseId,
      rec_id: '242314444444444440' + index, defect: 0, modified, stock_num: '100.0000',
      available_num: available.toFixed(4), cost_price: 'PRIVATE', remark: 'PRIVATE'
    })) });
}

beforeEach(async () => {
  await resetDatabase(pool);
  await pool.query("INSERT INTO member(id,display_name) VALUES($1,'Stock operator fixture'),($2,'Stock buyer fixture')", [operator, buyer]);
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.inventory.manage','fixture','Inventory ceiling fixture','test','integration_fixture')`, [operator]);
  await pool.query(`INSERT INTO catalog_product(id,code,name,source_kind,qualification_status,publication_status,created_by,updated_by,published_at)
    VALUES($1,'stock-fixture','Stock fixture','admin','eligible','published','fixture','fixture',now())`, [product]);
  await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
    VALUES($1,$3,$4,'Shampoo','fixture','fixture'),($2,$3,$5,'Essence','fixture','fixture')`,
  [shampooId, essenceId, product, shampoo.specId, essence.specId]);
  await pool.query(`INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,reserved_quantity,updated_by)
    VALUES($1,8,2,'fixture'),($2,6,1,'fixture')`, [shampooId, essenceId]);
  // One paid but unshipped shampoo is already excluded from the local eight.
  // Only the remote component ceiling may be debited for it.
  const address = randomUUID(), quote = randomUUID(), order = randomUUID();
  await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,key_version,label,client_request_key)
    VALUES($1,$2,'test-encrypted',$3,'fixture','home','stock-address-fixture')`, [address, buyer, 'a'.repeat(64)]);
  await pool.query(`INSERT INTO commerce_checkout_quote(id,member_id,product_id,sku_id,address_id,address_version,quantity,
    currency,unit_price_cents,subtotal_cents,total_cents,pricing_rule_version,product_version,sku_version,price_version,
    status,idempotency_key,request_hash,expires_at,consumed_at)
    VALUES($1,$2,$3,$4,$5,1,1,'CNY',100,100,100,'stock-v1',1,1,1,'consumed','stock-order-fixture',$6,now()+interval '1 hour',now())`,
  [quote, buyer, product, shampooId, address, 'b'.repeat(64)]);
  await pool.query(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,
    subtotal_cents,total_cents,pricing_rule_version,expires_at,transaction_source_kind,paid_at,terminal_reason)
    VALUES($1,'CM20261230ABCD12345678',$2,$3,'paid','CNY',100,100,'stock-v1',now()+interval '1 hour','verified_commerce',now(),'WECHAT_PAY_VERIFIED')`,
  [order, buyer, quote]);
  await pool.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,
    sku_label,quantity,unit_price_cents,line_subtotal_cents,line_total_cents)
    VALUES($1,1,$2,$3,'stock-fixture','Stock fixture',$4,'Shampoo',1,100,100,100)`, [order, product, shampooId, shampoo.specId]);
}, 30_000);
afterAll(() => pool.end());

async function levels() {
  const result = await pool.query(`SELECT stock_on_hand,reserved_quantity,version FROM catalog_inventory_level
    WHERE sku_id IN ($1,$2) ORDER BY (sku_id=$1) DESC`, [shampooId, essenceId]);
  return result.rows.map(row => [row.stock_on_hand, row.reserved_quantity, row.version]);
}
async function evidence() {
  return (await pool.query(`SELECT
    (SELECT count(*)::int FROM commerce_wdt_stock) snapshots,
    (SELECT count(*)::int FROM catalog_inventory_adjustment WHERE reason='WDT_STOCK_CEILING') adjustments,
    (SELECT count(*)::int FROM audit_log WHERE reason_code='WDT_STOCK_CEILING' AND principal_id=$1) audits,
    (SELECT count(*)::int FROM outbox_event WHERE event_type='catalog.inventory.adjusted.v1') events`,
  ['member:' + operator])).rows[0];
}

it('rolls back snapshot and quota writes without an inventory grant, and keeps observation mode read-only for the catalog', async () => {
  const call = inventory([50, 50, 40, 18, 18, 20]);
  const denied = { ...target, actorId: buyer };
  await expect(refreshWdtInventory(pool, call, denied)).rejects.toMatchObject({ code: 'CAPABILITY_REQUIRED' });
  expect(await evidence()).toEqual({ snapshots: 0, adjustments: 0, audits: 0, events: 0 });
  const observed = await refreshWdtInventory(pool, call, { ...target, lowerOnly: false });
  expect(observed.warnings).toContain('WDT_STOCK_LOWER_REQUIRED');
  await expect(applyWdtStock(pool, denied, stock)).rejects.toMatchObject({ code: 'CAPABILITY_REQUIRED' });
  expect(await levels()).toEqual([[8, 2, 1], [6, 1, 1]]);
  expect(await evidence()).toEqual({ snapshots: 6, adjustments: 0, audits: 0, events: 0 });
});

it('uses all six physical SKUs once across both real kit mappings and records each downward adjustment atomically', async () => {
  const quantities = (code: string) => {
    const kit = cismeWdtMapping[code]!;
    return cismeWdtStockProducts.map(p => kit.specNo === p.specNo ? 1 :
      kit.gifts.find(g => g.specNo === p.specNo)?.quantity ?? 0);
  };
  expect(quantities(shampoo.specId)).toEqual([1, 1, 0, 2, 2, 0]);
  expect(quantities(essence.specId)).toEqual([1, 1, 1, 3, 3, 1]);
  const call = inventory([50, 50, 40, 18, 18, 20]);
  const first = await refreshWdtInventory(pool, call, target);
  expect(first).toEqual({ observed: 6, lowered: 2, warnings: ['WDT_STOCK_PENDING_DISPATCH'] });
  expect(await levels()).toEqual([[4, 2, 2], [2, 1, 2]]);
  const stored = (await pool.query('SELECT * FROM commerce_wdt_stock ORDER BY spec_no')).rows;
  expect(stored.map(row => row.spec_no)).toEqual(cismeWdtStockProducts.map(p => p.specNo));
  expect(JSON.stringify(stored)).not.toContain('PRIVATE');
  const journal = await pool.query(`SELECT j.before_quantity,j.after_quantity,j.delta FROM catalog_inventory_adjustment j
    JOIN audit_log a ON a.object_id=j.sku_id AND a.after_state->>'adjustmentId'=j.id::text
    JOIN outbox_event e ON e.aggregate_id=j.sku_id AND e.payload->>'adjustmentId'=j.id::text
    WHERE j.adjusted_by=$1 AND j.reason='WDT_STOCK_CEILING' ORDER BY j.before_quantity DESC`, ['member:' + operator]);
  expect(journal.rows).toEqual([
    { before_quantity: 8, after_quantity: 4, delta: -4 },
    { before_quantity: 6, after_quantity: 2, delta: -4 }
  ]);
  await refreshWdtInventory(pool, call, target);
  const restock = inventory([100, 100, 100, 100, 100, 100], '2025-12-30 10:35:00');
  expect((await refreshWdtInventory(pool, restock, target)).lowered).toEqual(0);
  expect(await evidence()).toEqual({ snapshots: 6, adjustments: 2, audits: 2, events: 2 });
  const shortage = await refreshWdtInventory(pool, inventory([50, 50, 40, 18, 18, 0], '2025-12-30 10:40:00'), target);
  expect(shortage.warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
  expect(await levels()).toEqual([[4, 2, 2], [1, 1, 3]]);
});

it('commits before ACK and serializes concurrent delivery, stale counters and replays without consuming inventory twice', async () => {
  await refreshWdtInventory(pool, inventory([100, 100, 100, 100, 100, 100]), target);
  const call = vi.fn<WdtCall>(async (method, fields) => {
    if (method === 'api_goods_stock_change_query') return {
      code: 0, current_count: 1, stock_change_list: [{ shop_id: target.shopId, rec_id: stock.recId, goods_id: stock.goodsId,
        spec_id: stock.specId, sync_stock: stock.syncStock, stock_change_count: stock.stockChangeCount }]
    };
    if (method !== 'api_goods_stock_change_ack' || !fields.stock_sync_list) throw new Error('Unexpected external action');
    const saved = (await pool.query('SELECT revision,applied FROM commerce_wdt_stock WHERE source=$1 AND rec_id=$2',
      ['shop', stock.recId])).rows[0];
    return { code: saved?.applied && saved.revision === '41' ? 0 : 1 };
  });
  const poll = () => syncWdtStock(call, target.shopId, row => applyWdtStock(pool, target, row));
  const results = await Promise.all([poll(), poll()]);
  expect(results.map(result => result.acknowledged)).toEqual([1, 1]);
  expect(await levels()).toEqual([[4, 2, 2], [2, 1, 2]]);
  expect(await applyWdtStock(pool, target, { ...stock, stockChangeCount: 40, syncStock: 0 })).toBe(false);
  expect(await applyWdtStock(pool, target, { ...stock, syncStock: 0 })).toBe(false);
  expect(await applyWdtStock(pool, target, { ...stock, stockChangeCount: 42, syncStock: 100 })).toBe(true);
  expect(await levels()).toEqual([[4, 2, 2], [2, 1, 2]]);
  expect(await evidence()).toEqual({ snapshots: 7, adjustments: 2, audits: 2, events: 2 });
});

it('uses the approved V4 composition while preserving unshipped and reserved legacy orders',async()=>{
  const approved={...target,approvedKitSha256:wdtV4KitSha256};
  const call=inventory([20,9,20,100,100,20]);
  const incomplete=await refreshWdtInventory(pool,call,approved);
  expect(incomplete.warnings).toContain('WDT_STOCK_MAPPING_INCOMPLETE');
  expect(incomplete.lowered).toBe(0);
  // Retire only the unreserved old quotas. Existing reservations (2+1) plus
  // the paid but unshipped legacy order still consume four conditioners.
  await pool.query('UPDATE catalog_sku SET active=false WHERE id=ANY($1::uuid[])',[[shampooId,essenceId]]);
  const ids=new Map<string,string>();
  for(const [code,sku] of Object.entries(cismeWdtV4Mapping)){
    if(!sku.offer)continue;
    const id=randomUUID();
    ids.set(code,id);
    await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
      VALUES($1,$2,$3,$3,'fixture','fixture')`,[id,product,code]);
    await pool.query(`INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by)
      VALUES($1,0,'fixture')`,[id]);
  }
  const caps=Object.fromEntries([...ids.keys()].map(code=>[code,code==='AIGERONG_V4_05'?10:0]));
  const review=()=>transaction(pool,db=>reviewWdtV4OpeningStock(db,approved,caps),'SERIALIZABLE');
  const opening=await review();
  expect(opening.targets.get('AIGERONG_V4_05')).toBe(5);
  expect(opening.targets.get(shampoo.specId)).toBe(2);
  expect(opening.targets.get(essence.specId)).toBe(1);
  expect(await levels()).toEqual([[8,2,1],[6,1,1]]);
  expect((await evidence()).adjustments).toBe(0);
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=10,version=2 WHERE sku_id=$1',[ids.get('AIGERONG_V4_05')]);
  await expect(review()).rejects.toThrow('WDT_OPENING_ALREADY_ALLOCATED');
  const plan=await refreshWdtInventory(pool,call,approved);
  expect(plan).toEqual({observed:6,lowered:3,warnings:['WDT_STOCK_PENDING_DISPATCH']});
  expect((await pool.query('SELECT stock_on_hand FROM catalog_inventory_level WHERE sku_id=$1',
    [ids.get('AIGERONG_V4_05')])).rows[0].stock_on_hand).toBe(5);
  expect((await levels()).map(([n,r])=>[n,r])).toEqual([[2,2],[1,1]]);
  expect((await refreshWdtInventory(pool,call,approved)).lowered).toBe(0);
  // Cancellation frees a hold but must not give an unpublished SKU a quota.
  await pool.query('UPDATE catalog_inventory_level SET reserved_quantity=1,version=version+1 WHERE sku_id=$1',[shampooId]);
  expect((await refreshWdtInventory(pool,call,approved)).lowered).toBe(1);
  expect((await levels()).map(([n,r])=>[n,r])).toEqual([[1,1],[1,1]]);
  await pool.query("UPDATE commerce_wdt_stock SET observed_at=now()-interval '6 minutes'");
  await expect(review()).rejects.toThrow('WDT_STOCK_WAREHOUSE_INCOMPLETE');
});

it('admits SS and CC together under a new grant, retaining the mixed SKU and all existing physical holds',async()=>{
  const current={...target,approvedKitSha256:wdtV4DoubleKitSha256};
  const next={...target,approvedKitSha256:wdtV4PairKitSha256};
  const mixed='AIGERONG_V4_04',ss=mixed+'_SS',cc=mixed+'_CC',ids=new Map<string,string>();
  const caps:Record<string,number>={[ss]:4,[cc]:4};
  await pool.query('UPDATE catalog_sku SET active=false WHERE id=ANY($1::uuid[])',[[shampooId,essenceId]]);
  for(const [code,sku] of Object.entries(cismeWdtV4PairMapping)){
    if(!sku.offer)continue;
    const id=randomUUID();
    ids.set(code,id);
    await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
      VALUES($1,$2,$3,$3,'fixture','fixture')`,[id,product,code]);
    await pool.query(`INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by)
      VALUES($1,$2,'fixture')`,[id,code===mixed?4:0]);
  }
  const review=(t:WdtInventoryTarget,proposed=caps)=>transaction(pool,db=>reviewWdtV4PairStock(db,t,proposed),'SERIALIZABLE');
  await expect(review(current)).rejects.toThrow('WDT_OPENING_PLAN_INVALID');
  for(const bad of [{[ss]:4},{...caps,[cc]:-1},{...caps,[ss]:1.2},{...caps,[mixed]:4}])
    await expect(review(next,bad)).rejects.toThrow('WDT_OPENING_PLAN_INVALID');
  await expect(review(next)).rejects.toThrow('WDT_STOCK_WAREHOUSE_INCOMPLETE');
  const call=inventory([16,16,100,100,100,100]);
  expect((await refreshWdtInventory(pool,call,current)).warnings).toEqual(['WDT_STOCK_PENDING_DISPATCH']);
  await transaction(pool,async db=>{
    const plan=await reviewWdtV4PairStock(db,next,caps);
    expect(plan.targets.size).toBe(10);
    for(const code of [mixed,ss,cc]){
      expect(plan.targets.get(code)).toBe(4);
      await db.query(`UPDATE catalog_inventory_level SET stock_on_hand=$2,version=version+1
        WHERE sku_id=$1`,[ids.get(code),plan.targets.get(code)]);
    }
  },'SERIALIZABLE');
  await expect(review(next)).rejects.toThrow('WDT_OPENING_ALREADY_ALLOCATED');
  expect((await refreshWdtInventory(pool,call,current)).warnings).toContain('WDT_STOCK_MAPPING_INCOMPLETE');
  expect((await refreshWdtInventory(pool,call,next)).lowered).toBe(0);
  // Four legacy holds consume one of each bottle per set. Six of each remain.
  const tight=inventory([10,10,100,100,100,100],'2025-12-30 10:45:00');
  expect((await refreshWdtInventory(pool,tight,next)).lowered).toBe(3);
  const rows=(await pool.query(`SELECT s.code,i.stock_on_hand FROM catalog_sku s
    JOIN catalog_inventory_level i ON i.sku_id=s.id WHERE s.code=ANY($1::text[])`,[[mixed,ss,cc]])).rows;
  const remaining=Object.fromEntries(rows.map(row=>[row.code,row.stock_on_hand]));
  for(const code of [ss,cc]){
    expect(remaining[code]).toBeGreaterThan(0);
    expect(remaining[mixed]+2*remaining[code]).toBeLessThanOrEqual(6);
  }
  expect((await evidence()).snapshots).toBe(6);
});

it('opens 06 once, sharing the same six components with the live five offers and their legacy holds',async()=>{
  const current={...target,approvedKitSha256:wdtV4KitSha256};
  const next={...target,approvedKitSha256:wdtV4DoubleKitSha256};
  const one='AIGERONG_V4_01', two='AIGERONG_V4_06', ids=new Map<string,string>();
  await pool.query('UPDATE catalog_sku SET active=false WHERE id=ANY($1::uuid[])',[[shampooId,essenceId]]);
  for(const [code,sku] of Object.entries(cismeWdtV4DoubleMapping)){
    if(!sku.offer)continue;
    const id=randomUUID();
    ids.set(code,id);
    await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
      VALUES($1,$2,$3,$3,'fixture','fixture')`,[id,product,code]);
    await pool.query(`INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by)
      VALUES($1,$2,'fixture')`,[id,code===one?4:0]);
  }
  const review=(t:WdtInventoryTarget,cap=10)=>transaction(pool,db=>reviewWdtV4DoubleStock(db,t,cap),'SERIALIZABLE');
  await expect(review(current)).rejects.toThrow('WDT_OPENING_PLAN_INVALID');
  await expect(review(next,-1)).rejects.toThrow('WDT_OPENING_PLAN_INVALID');
  await expect(review(next)).rejects.toThrow('WDT_STOCK_WAREHOUSE_INCOMPLETE');
  const call=inventory([100,100,13,100,100,100]);
  expect((await refreshWdtInventory(pool,call,current)).warnings).toEqual(['WDT_STOCK_PENDING_DISPATCH']);
  const plan=await review(next);
  // 13 physical bottles, one reserved for legacy. Allocate 12 proportionally
  // to four single offers and ten two-bottle offers, retaining the old hold.
  expect(plan.targets.size).toBe(8);
  expect(plan.targets.get(essence.specId)).toBe(1);
  expect(plan.targets.get(one)).toBe(2);
  expect(plan.targets.get(two)).toBe(5);
  const read=async()=> (await pool.query(`SELECT stock_on_hand FROM catalog_inventory_level
    WHERE sku_id IN ($1,$2) ORDER BY (sku_id=$1) DESC`,[ids.get(one),ids.get(two)])).rows.map(r=>r.stock_on_hand);
  expect(await read()).toEqual([4,0]);
  await transaction(pool,async db=>{
    const locked=await reviewWdtV4DoubleStock(db,next,10);
    for(const code of [one,two])await db.query(`UPDATE catalog_inventory_level SET stock_on_hand=$2,version=version+1
      WHERE sku_id=$1`,[ids.get(code),locked.targets.get(code)]);
  },'SERIALIZABLE');
  await expect(review(next)).rejects.toThrow('WDT_OPENING_ALREADY_ALLOCATED');
  expect((await refreshWdtInventory(pool,call,next)).lowered).toBe(0);
  expect(await read()).toEqual([2,5]);
  const tighter=inventory([100,100,7,100,100,100],'2025-12-30 10:45:00');
  expect((await refreshWdtInventory(pool,tighter,next)).lowered).toBe(2);
  expect(await read()).toEqual([1,2]);
  expect((await evidence()).snapshots).toBe(6);
});
