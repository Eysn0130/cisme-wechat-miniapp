import { DomainError } from '@cisme/domain';
import type { WdtCall } from './wangdianClient.js';
import { cismeWdtProducts,cismeWdtStockProducts } from './wangdianProducts.js';

type Row = Record<string, unknown>;
const day = 86_400_000;
const shanghai = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const eq = (v: unknown, n: number) => v === n || v === String(n);
function check(value: unknown, code: string): asserts value {
  if (!value) throw new DomainError(code, '请核对旺店通平台货品', 409);
}
function ok(r: Row) {
  return eq(r.code, 0) && (r.errors === undefined || Array.isArray(r.errors) && !r.errors.length)
    && (r.error_count === undefined || eq(r.error_count, 0));
}

// The Y platform catalog is incremental. Never infer absence from a partial
// page, a recent-only query, or a failure of the value-added query permission.
async function platformGoods(call: WdtCall, shopId: string, since: string, end: number) {
  const start = Date.parse(since + 'T00:00:00+08:00');
  check(Number.isFinite(start) && shanghai(start).slice(0, 10) === since && start <= end &&
    end - start < 120 * 30 * day, 'WDT_CATALOG_WINDOW_INVALID');
  const rows: Row[] = [];
  for (let ms = start; ms <= end; ms += 30 * day) {
    const result = await call('vip_api_goods_query', {
      shop_id: shopId, start_time: shanghai(ms), end_time: shanghai(Math.min(end, ms + 30 * day - 1000)),
      page_no: '0', page_size: '500'
    });
    const list = result.goods_list===null && eq(result.total_count,0) ? [] : result.goods_list;
    check(ok(result) && Array.isArray(list) && list.length < 500 &&
      (result.total_count === undefined || eq(result.total_count, list.length)) &&
      list.every(r => record(r) && eq(r.platform_id, 127) && eq(r.shop_id, Number(shopId)) &&
        typeof r.api_goods_id === 'string' && typeof r.api_spec_id === 'string' && typeof r.spec_outer_id === 'string'),
    'WDT_CATALOG_INCOMPLETE');
    rows.push(...list);
  }
  return rows;
}

const goods = cismeWdtProducts.map(p => ({
  goods_id: p.goodsId, spec_id: p.specId, goods_no: p.goodsId, spec_no: p.specNo,
  goods_name: p.name, spec_name: p.size, status: 1
}));

async function systemSpec(call: WdtCall, specNo: string) {
  const result = await call('goods_query', { spec_no: specNo, hide_deleted: '1', page_no: '0', page_size: '2' });
  if (ok(result) && eq(result.total_count, 0) && result.goods_list === null) return null;
  const rows = result.goods_list;
  check(ok(result) && Array.isArray(rows) && eq(result.total_count, rows.length), 'WDT_SYSTEM_GOODS_UNVERIFIED');
  if (rows.length !== 1 || !record(rows[0]) || !eq(rows[0].deleted, 0) || !Array.isArray(rows[0].spec_list)) return null;
  const specs = rows[0].spec_list.filter((s: unknown) => record(s) && s.spec_no === specNo && eq(s.deleted, 0));
  const expected = cismeWdtStockProducts.find(p=>p.specNo===specNo);
  if (!expected || (expected.barcode && specs[0]?.barcode!==expected.barcode))return null;
  const id: unknown = specs[0]?.spec_id;
  return specs.length === 1 && (typeof id === 'string' || typeof id === 'number') &&
    /^[1-9]\d{0,19}$/.test(String(id)) ? String(id) : null;
}

function compare(rows: Row[], ids: (string | null)[]) {
  return goods.map((g, i) => {
    const found = rows.filter(r => r.api_goods_id === g.goods_id || r.api_spec_id === g.spec_id ||
      r.spec_outer_id === g.spec_no || r.merchant_no === g.spec_no);
    const r = found[0];
    if (!ids[i]) return 'system_missing';
    if (!r) return 'create';
    return found.length === 1 && eq(r.is_deleted, 0) && eq(r.status, 1) && eq(r.match_target_type, 1) &&
      // The sandbox creates a platform row with empty outer_id on first trade.
      r.api_goods_id === g.goods_id && r.api_spec_id === g.spec_id && (r.outer_id === g.goods_no || r.outer_id === '') &&
      r.spec_outer_id === g.spec_no && r.merchant_no === g.spec_no && String(r.match_target_id) === ids[i]
      ? 'matched' : 'conflict';
  });
}

function inventorySwitches(rows: Row[]) {
  return goods.map(g => {
    const matches = rows.filter(r => r.api_goods_id === g.goods_id && r.api_spec_id === g.spec_id);
    const flag = matches.length === 1 ? matches[0]?.syn_switch : undefined;
    return { specNo: g.spec_no, stockSync: eq(flag, 1) ? 'on' : eq(flag, 0) ? 'off' : 'unknown' };
  });
}


export {check,compare,eq,goods,inventorySwitches,ok,platformGoods,record,systemSpec,type Row};

export async function verifyWdtMappings(call:WdtCall,shopId:string,created:string){
  const ids=[];
  for(const item of cismeWdtProducts)ids.push(await systemSpec(call,item.specNo));
  const rows=await platformGoods(call,shopId,created.slice(0,10),Date.now());
  check(compare(rows,ids).every(s=>s==='matched'),'WDT_CATALOG_NOT_MATCHED');
  return inventorySwitches(rows);
}
