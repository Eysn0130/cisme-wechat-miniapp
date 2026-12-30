// tsx scripts/wangdian-catalog.ts --config /protected/profile.json [--since YYYY-MM-DD]
// Add --apply --approval-file /protected/grant.json only after reviewing planSha256.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { protectedText } from '@cisme/config';
import { DomainError } from '@cisme/domain';
import { createWdtClient, preflightWdt, type WdtCall, type WdtCredentials } from '../services/worker/src/wangdianClient.js';
import { cismeWdtMapping, cismeWdtStockProducts, wdtKitSha256, wdtV4KitSha256, wdtBindingsConfigured } from '../services/worker/src/wangdianProducts.js';
import {check,compare,eq,goods,inventorySwitches,ok,platformGoods,record,systemSpec,type Row} from '../services/worker/src/wangdianCatalog.js';
import type { WdtSku } from '../services/worker/src/wangdianTrade.js';

type Profile = WdtCredentials & {
  shopId: string; warehouseNo: string; warehouseType: 0 | 2 | 3 | 4;
  mapping?: Record<string, WdtSku>;
};
export async function runWdtCatalog(args: string[], read = protectedText, fetcher: typeof fetch = fetch, now = Date.now) {
  const { values } = parseArgs({ args, options: {
    config: { type: 'string' }, since: { type: 'string' }, apply: { type: 'boolean' }, 'approval-file': { type: 'string' }
  } });
  const grantPath = values['approval-file'];
  check(values.config && !!grantPath === !!values.apply, 'WDT_CATALOG_ARGUMENTS_INVALID');
  const config: Profile = JSON.parse(read(values.config));
  check(config && (config.environment!=='production'||wdtBindingsConfigured) && typeof config.shopId === 'string' && typeof config.warehouseNo === 'string' &&
    [0, 2, 3, 4].includes(config.warehouseType) &&
    (config.mapping === undefined || isDeepStrictEqual(config.mapping, cismeWdtMapping)), 'WDT_CATALOG_PROFILE_INVALID');
  const call = createWdtClient(config, fetcher, now);
  const target = await preflightWdt(call, config);
  const created = target.shopCreated?.slice(0, 10);
  const since = values.since ?? created;
  check(since && (!created || since === created), 'WDT_SHOP_CREATION_DATE_REQUIRED');
  const ids: (string | null)[] = [];
  for (const p of cismeWdtStockProducts) ids.push(await systemSpec(call, p.specNo));
  const system = cismeWdtStockProducts.map((p, i) => ({
    specNo: p.specNo, found: !!ids[i], platformEligible: goods.some(g => g.spec_no === p.specNo)
  }));
  const scope = { kitSha256: wdtKitSha256, environment: config.environment, shopId: target.shopId, warehouseNo: target.warehouseNo, since, system };
  let rows: Row[];
  try {
    rows = await platformGoods(call, target.shopId, since, now());
  } catch (error) {
    if (values.apply) throw error;
    return { ...scope, status: 'blocked', reason: failureCode(error), goods };
  }
  const state = compare(rows, ids);
  const inventory = inventorySwitches(rows);
  const plan = goods.map((g, i) => ({ ...g, action: state[i], stockSync: inventory[i]!.stockSync }));
  if (state.some(s => s === 'conflict' || s === 'system_missing')) {
    check(!values.apply, 'WDT_CATALOG_CONFLICT');
    return { ...scope, status: 'blocked', plan };
  }
  const create = goods.filter((_, i) => state[i] === 'create');
  // Only a readback of the complete six physical bindings can supply the V4
  // pick-list fingerprint. Updating the live grant remains a separate action.
  if (!create.length) return { ...scope, status: 'matched', plan,
    ...(!values.apply ? {v4KitSha256:wdtV4KitSha256} : {}) };
  const planSha256 = createHash('sha256').update(JSON.stringify({
    ...scope, sid: config.sid, target, ids, plan, mapping: cismeWdtMapping
  })).digest('hex');
  if (!values.apply) return { ...scope, status: 'preview', plan, planSha256 };
  const grant: unknown = JSON.parse(read(grantPath!));
  check(record(grant) && grant.mode === 'wangdian-catalog-create' && grant.planSha256 === planSha256 &&
    typeof grant.approvalReference === 'string' && grant.approvalReference.trim().length >= 8 &&
    typeof grant.expiresAt === 'string' && Date.parse(grant.expiresAt) > now(), 'WDT_CATALOG_APPROVAL_INVALID');
  // Only create previously absent platform rows, never send price or stock.
  // A timeout or a mixed batch cannot authorize a retry or a second push.
  try {
    const result = await call('api_goodsspec_push', { api_goods_info: JSON.stringify({
      platform_id: 127, shop_id: target.shopId, goods_list: create
    }) });
    check(ok(result) && eq(result.new_count, create.length) && eq(result.chg_count, 0), 'WDT_CATALOG_WRITE_UNCONFIRMED');
    rows = await platformGoods(call, target.shopId, since, now());
    check(compare(rows, ids).every(s => s === 'matched'), 'WDT_CATALOG_WRITE_UNCONFIRMED');
  } catch {
    throw new DomainError('WDT_CATALOG_WRITE_UNCONFIRMED', '请先只读复核平台货品匹配结果', 502);
  }
  return { ...scope, status: 'verified', created: create.length, planSha256, inventory: inventorySwitches(rows) };
}

function failureCode(error: unknown) {
  return error instanceof DomainError && /^WDT_[A-Z_]+$/.test(error.code) ? error.code : 'WDT_CATALOG_NOT_VERIFIED';
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runWdtCatalog(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.status === 'blocked') process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', code: failureCode(error) }));
    process.exitCode = 1;
  }
}
