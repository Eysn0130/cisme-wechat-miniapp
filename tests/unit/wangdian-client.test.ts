import { describe, expect, it, vi } from 'vitest';
import { createWdtClient, preflightWdt, type WdtCall } from '../../services/worker/src/wangdianClient.js';
import { runWdtCatalog } from '../../scripts/wangdian-catalog.js';
import { cismeWdtMapping, cismeWdtProducts, cismeWdtStockProducts, wdtKitSha256, wdtV4KitSha256 } from '../../services/worker/src/wangdianProducts.js';

// Public example from https://open.wangdian.cn/Y/open/guide?path=guide_signsf
const example = { environment: 'test', sid: 'test2', appkey: 'test2-xx', appsecret: '12345' } as const;
const clock = () => 1470042310999;

describe('Wangdiantong Y HTTP transport', () => {
  it('reproduces the public vector and sends only a signed form to the Y test host', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 0 }));
    await createWdtClient(example, fetcher, clock)('trade_query', {
      page_no: '0', end_time: '2016-08-01 13:00:00', start_time: '2016-08-01 12:00:00', page_size: '40'
    });
    const [url, request] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://openapi.ali.huice.cc/openapi/trade_query.php');
    expect(request).toMatchObject({
      method: 'POST', redirect: 'error', signal: expect.any(AbortSignal), credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    const form = new URLSearchParams(String(request!.body));
    expect(form.get('timestamp')).toBe('1470042310');
    expect(form.get('sign')).toBe('ad4e6fe037ea6e3ba4768317be9d1309');
    expect(form.has('appsecret')).toBe(false);
  });

  it('signs the exact ASCII-escaped JSON before encoding and leaves batch errors for per-item handling', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: '0', error_count: 1 }));
    const call = createWdtClient({ ...example, environment: 'production' }, fetcher, clock);
    const fields = { trade_list: '[{"remark":"中国 +&;="}]' };
    expect(await call('trade_push', fields)).toEqual({ code: '0', error_count: 1 });
    const [url, request] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://openapi.huice.com/openapi/trade_push.php');
    const form = new URLSearchParams(String(request!.body));
    expect(form.get('trade_list')).toBe('[{"remark":"\\u4e2d\\u56fd +&;="}]');
    expect(JSON.parse(form.get('trade_list')!)).toEqual(JSON.parse(fields.trade_list));
    expect(form.get('sign')).toBe('241a93721729a31bd08a3f600a92c979');
  });

  it('escapes all Y JSON fields without changing existing escapes, numeric IDs or decimal tokens', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0 }));
    const call = createWdtClient(example, fetcher, clock);
    for (const [method, key] of Object.entries({
      trade_push: 'trade_list', sales_refund_push: 'api_refund_list', api_goodsspec_push: 'api_goods_info',
      logistics_sync_ack: 'logistics_list', api_goods_stock_change_ack: 'stock_sync_list'
    })) {
      const raw = '{"rec_id":9123456789012345678,"amount":1.2000,"name":"𠮷\\u4e2d国"}';
      await call(method, { [key]: raw });
      const value = new URLSearchParams(String(fetcher.mock.calls.at(-1)![1]!.body)).get(key);
      expect(value).toBe('{"rec_id":9123456789012345678,"amount":1.2000,"name":"\\ud842\\udfb7\\u4e2d\\u56fd"}');
      expect(JSON.parse(value!).name).toBe('𠮷中国');
    }
  });

  it('counts Unicode code points for ordinary Chinese query parameters', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0 }));
    await createWdtClient(example, fetcher, clock)('goods_query', { spec_no: '𠮷中国' });
    const form = new URLSearchParams(String(fetcher.mock.calls[0]![1]!.body));
    expect(form.get('spec_no')).toBe('𠮷中国');
    expect(form.get('sign')).toBe('40d90c34417ff6f02ad7ec91979856f2');
  });

  it('retains exact record identifiers without rewriting text or ordinary numbers', async () => {
    const raw = '{"code":0,"trades":[{"rec_id":9123456789012345678,"logistics_no":"00123","quantity":3.5},{"rec_id":"9123456789012345679"}]}';
    const call = createWdtClient(example, async () => new Response(raw));
    expect(await call('logistics_sync_query', {})).toEqual({
      code: 0, trades: [{ rec_id: '9123456789012345678', logistics_no: '00123', quantity: 3.5 }, { rec_id: '9123456789012345679' }]
    });
  });

  it('permits Y multiple parcel and cancelled shipment queries', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0 }));
    const call = createWdtClient(example, fetcher, clock);
    for (const method of ['logistics_multi_query', 'stockout_order_query_trade_cancel']) {
      await call(method, {});
      expect(fetcher.mock.calls.at(-1)![0]).toBe('https://openapi.ali.huice.cc/openapi/' + method + '.php');
    }
  });

  it('rejects credential overrides, unsupported endpoints, unsafe configuration and oversized requests before I/O', async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() => createWdtClient({ ...example, environment: 'unexpected' as 'test' }, fetcher)).toThrow();
    expect(() => createWdtClient({ ...example, appsecret: '' }, fetcher)).toThrow();
    const call = createWdtClient(example, fetcher);
    for (const method of ['../trade_push', 'trade_push.php', 'order_audit', 'https://invalid.invalid']) {
      await expect(call(method, {})).rejects.toMatchObject({ code: 'WDT_REQUEST_INVALID' });
    }
    for (const key of ['sid', 'appkey', 'appsecret', 'timestamp', 'sign', 'sign[]', 'SID', 'sid ']) {
      await expect(call('shop', { [key]: 'secret' })).rejects.toMatchObject({ code: 'WDT_REQUEST_INVALID' });
    }
    await expect(call('trade_push', { trade_list: JSON.stringify(['中'.repeat(140000)]) })).rejects.toMatchObject({ code: 'WDT_REQUEST_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('bounds chunked responses and cancels the reader even with a misleading header', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { c.enqueue(new Uint8Array(256 * 1024)); }, cancel() { cancelled = true; }
    });
    const call = createWdtClient(example, async () => new Response(stream, { headers: { 'Content-Length': '10' } }));
    await expect(call('goods_query', {})).rejects.toMatchObject({ code: 'WDT_RESPONSE_INVALID' });
    expect(cancelled).toBe(true);
  });

  it('does not expose peer errors or retry a write with uncertain outcome', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('private-transport-detail'))
      .mockResolvedValueOnce(new Response('private-body', { status: 302 }))
      .mockResolvedValueOnce(new Response('private-body', { status: 502 }))
      .mockResolvedValueOnce(new Response('private-invalid-json'))
      .mockResolvedValueOnce(new Response('{"code":0,"rec_id":1e1000}'))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ message: 'private-message' }))
      .mockResolvedValueOnce(Response.json({ code: 1020, message: 'private-message' }));
    const call = createWdtClient(example, fetcher);
    const expected = ['WDT_TRANSPORT_FAILED', ...Array(6).fill('WDT_RESPONSE_INVALID'), 'WDT_REQUEST_REJECTED'];
    for (const code of expected) {
      const failure = await call('trade_push', {}).catch((e: Error) => e);
      expect(failure).toMatchObject({ code });
      expect(String(failure)).not.toContain('private-');
      expect(failure).not.toHaveProperty('cause');
    }
    expect(fetcher).toHaveBeenCalledTimes(expected.length);
  });
});

describe('CISME catalog operator', () => {
  const preview = ['--config', '/synthetic/profile'];
  const apply = [...preview, '--apply', '--approval-file', '/synthetic/grant'];
  const mockTime = () => Date.parse('2026-12-30T12:00:00+08:00');
  const approval = (plan: Awaited<ReturnType<typeof runWdtCatalog>>) => ({
    mode: 'wangdian-catalog-create', planSha256: 'planSha256' in plan ? plan.planSha256 : undefined,
    approvalReference: 'synthetic-approval', expiresAt: '2026-12-31T00:00:00Z'
  });
  const matched = cismeWdtProducts.map((p, i) => ({
    shop_id: '101', platform_id: 127, api_goods_id: p.goodsId, api_spec_id: p.specId,
    is_deleted: 0, status: 1, outer_id: '', spec_outer_id: p.specNo, match_target_type: 1,
    merchant_no: p.specNo, match_target_id: String(i + 10), syn_switch: 0
  }));

  function fixture() {
    const profile = { ...example, shopId: '101', warehouseNo: 'W-1', warehouseType: 0, mapping: cismeWdtMapping };
    const state = {
      rows: [] as typeof matched, newCount: 6, errors: [] as unknown[], deny: false,
      incomplete: false, missingSystem: false, updateReadback: true, windows: [] as string[][], writes: [] as string[]
    };
    const fetcher: typeof fetch = async (url, request) => {
      const form = new URLSearchParams(String(request?.body));
      const method = new URL(String(url)).pathname.split('/').at(-1);
      if (method === 'shop.php') return Response.json({ code: 0, shoplist: [{
        shop_id: 101, platform_id: 127, auth_state: 1, is_disabled: false, delete_flag: false, created: '2026-11-30 12:00:00'
      }] });
      if (method === 'warehouse_query.php') return Response.json({ code: 0, warehouses: [{
        warehouse_id: '0', warehouse_no: 'W-1', is_disabled: 0, warehouse_type: 0
      }] });
      if (method === 'goods_query.php') {
        const i = cismeWdtStockProducts.findIndex(p => p.specNo === form.get('spec_no'));
        if (i < 0 || state.missingSystem) return Response.json({ code: 0, goods_list: [], total_count: 0 });
        return Response.json({ code: 0, total_count: 1, goods_list: [{
          deleted: 0, spec_list: [{ deleted: 0, spec_id: String(i + 10), spec_no: form.get('spec_no') }]
        }] });
      }
      if (method === 'vip_api_goods_query.php') {
        state.windows.push([form.get('start_time')!, form.get('end_time')!]);
        if (state.deny) return Response.json({ code: 4001, message: 'private-data' });
        const list = form.get('start_time')!.startsWith('2026-12-30') ? state.rows : [];
        return Response.json({ code: 0, total_count: list.length + Number(state.incomplete), goods_list: list });
      }
      if (method !== 'api_goodsspec_push.php') throw Error('Unexpected request');
      state.writes.push(form.get('api_goods_info')!);
      if (state.updateReadback) state.rows = matched;
      return Response.json({ code: 0, message: 'OK', new_count: state.newCount, chg_count: 0, errors: state.errors });
    };
    const run = (args = preview, grant: unknown = {}, patch = {}) => runWdtCatalog(args,
      path => JSON.stringify(path === preview[1] ? { ...profile, ...patch } : grant), fetcher, mockTime);
    return { state, run };
  }

  it('exposes the V4 approval fingerprint only on complete read-only reconciliation',async()=>{
    const {run,state}=fixture();
    expect(await run()).not.toHaveProperty('v4KitSha256');
    state.rows=matched;
    expect(await run()).toMatchObject({status:'matched',kitSha256:wdtKitSha256,v4KitSha256:wdtV4KitSha256});
    expect(await run(apply)).not.toHaveProperty('v4KitSha256');
    state.missingSystem=true;
    expect(await run()).not.toHaveProperty('v4KitSha256');
    expect(state.writes).toEqual([]);
  });

  it('keeps legacy gifts nonrecursive and the conditioner off the legacy storefront', () => {
    expect(Object.entries(cismeWdtMapping).map(([sku, p]) => [sku, p.specNo, p.gifts.map(g => [g.specNo, g.quantity])])).toEqual([
      ['AIGERONG_MOISTURE_280', 'TEST-SPEC-1-1', [['TEST-SPEC-2-1', 1], ['TEST-SPEC-4-1', 2], ['TEST-SPEC-5-1', 2]]],
      ['AIGERONG_SCALP_ESSENCE_100', 'TEST-SPEC-3-1', [['TEST-SPEC-1-1', 1], ['TEST-SPEC-2-1', 1], ['TEST-SPEC-4-1', 3], ['TEST-SPEC-5-1', 3], ['TEST-SPEC-6-1', 1]]]
    ]);
    expect(cismeWdtProducts.map(p => p.specId)).toEqual(['AIGERONG_MOISTURE_280', 'AIGERONG_CONDITIONER_280',
      'AIGERONG_SCALP_ESSENCE_100', 'AIGERONG_MOISTURE_10', 'AIGERONG_CONDITIONER_10', 'AIGERONG_HAIR_TOWEL']);
    expect(cismeWdtStockProducts.map(p => p.specNo)).toEqual([1, 2, 3, 4, 5, 6].map(n => 'TEST-SPEC-' + n + '-1'));
  });

  it('previews without writes across bounded, contiguous Shanghai windows and verifies a single approved batch', async () => {
    const { run, state } = fixture();
    const plan = await run();
    expect(plan.status).toBe('preview');
    expect(plan.system).toHaveLength(6);
    expect(plan.system[5]).toEqual({ specNo: 'TEST-SPEC-6-1', found: true, platformEligible: true });
    expect(JSON.stringify(plan)).not.toMatch(/test2|appsecret|private-/);
    expect(state.windows).toEqual([
      ['2026-11-30 00:00:00', '2026-12-29 23:59:59'], ['2026-12-30 00:00:00', '2026-12-30 12:00:00']
    ]);
    expect(state.writes).toHaveLength(0);
    const verified = await run(apply, approval(plan));
    expect(verified).toMatchObject({ status: 'verified', created: 6 });
    expect('inventory' in verified && verified.inventory.map(i => i.stockSync)).toEqual(Array(6).fill('off'));
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]).not.toMatch(/price|stock_num|[一-龥]/);
    expect(JSON.parse(state.writes[0]!)).toEqual({ platform_id: 127, shop_id: '101',
      goods_list: cismeWdtProducts.map(p => ({ goods_id: p.goodsId, spec_id: p.specId, goods_no: p.goodsId,
        spec_no: p.specNo, goods_name: p.name, spec_name: p.size, status: 1 })) });
    expect((await run(apply, approval(plan))).status).toBe('matched');
    expect(state.writes).toHaveLength(1);
  });

  it('does not overwrite a valid automatic mapping with an empty outer_id', async () => {
    const { run, state } = fixture();
    state.rows = matched.slice(0, 3);
    state.newCount = 3;
    const plan = await run();
    expect((await run(apply, approval(plan))).status).toBe('verified');
    expect(JSON.parse(state.writes[0]!).goods_list.map((g: { spec_no: string }) => g.spec_no)).toEqual(['TEST-SPEC-4-1', 'TEST-SPEC-5-1', 'TEST-SPEC-6-1']);
  });

  it('blocks missing or stale approval, wrong target, late start, and overrides of approved SKU mappings', async () => {
    const { run, state } = fixture();
    const grant = approval(await run());
    await expect(run([...preview, '--apply'])).rejects.toThrow();
    await expect(run([...preview, '--since', '2026-12-01'])).rejects.toThrow();
    await expect(run(apply, grant, { mapping: {} })).rejects.toThrow();
    await expect(run(apply, grant, { environment: 'production' })).rejects.toThrow();
    await expect(run(apply, { ...grant, expiresAt: '2020-01-01' })).rejects.toThrow();
    state.rows = matched.slice(0, 1);
    await expect(run(apply, grant)).rejects.toThrow();
    expect(state.writes).toHaveLength(0);
  });

  it('never interprets disabled, partial, ambiguous or unreadable rows as missing', async () => {
    for (const patch of [{ deny: true }, { incomplete: true }, { missingSystem: true }, { rows: [...matched, ...matched] },
      { rows: [{ ...matched[0]!, is_deleted: 1 }] }, { rows: [{ ...matched[0]!, merchant_no: 'other' }] },
      { rows: [{ ...matched[0]!, match_target_id: '999' }] }, { rows: [{ ...matched[0]!, shop_id: '999' }] }]) {
      const { run, state } = fixture();
      Object.assign(state, patch);
      const plan = await run();
      expect(plan.status).toBe('blocked');
      expect(JSON.stringify(plan)).not.toContain('private-');
      await expect(run(apply, approval(plan))).rejects.toThrow();
      expect(state.writes).toHaveLength(0);
    }
  });

  it('never retries or reports success for mixed batch results or unverified readback', async () => {
    for (const patch of [{ newCount: 2 }, { errors: [{ error: 'private-error' }] }, { updateReadback: false }]) {
      const { run, state } = fixture();
      Object.assign(state, patch);
      await expect(run(apply, approval(await run()))).rejects.toMatchObject({ code: 'WDT_CATALOG_WRITE_UNCONFIRMED' });
      expect(state.writes).toHaveLength(1);
    }
  });
});

describe('read-only ERP preflight', () => {
  const target = { shopId: '101', warehouseNo: 'W-1', warehouseType: 3, extWarehouseCode: 'EXT-1' } as const;
  const shop = { shop_id: 101, platform_id: 127, auth_state: '1', is_disabled: false, delete_flag: false, contact: 'private-name' };
  const warehouse = { warehouse_id: '9123456789012345678', warehouse_no: 'W-1', is_disabled: '0', warehouse_type: 3,
    ext_warehouse_code: 'EXT-1', mobile: 'private-mobile' };
  const response = (shoplist: unknown[], warehouses: unknown[]) => vi.fn<WdtCall>()
    .mockResolvedValueOnce({ code: 0, shoplist, total_count: shoplist.length })
    .mockResolvedValueOnce({ code: '0', warehouses, total_count: String(warehouses.length) });

  it('queries only the intended IDs and discards all contact fields', async () => {
    const call = response([shop], [warehouse]);
    expect(await preflightWdt(call, target)).toEqual({
      shopId: '101', warehouseNo: 'W-1', warehouseId: '9123456789012345678', warehouseType: 3
    });
    expect(call.mock.calls).toEqual([
      ['shop', { shop_id: '101', platform_id: '127', is_disabled: '0' }],
      ['warehouse_query', { warehouse_no: 'W-1', is_disabled: '0' }]
    ]);
  });

  it('rejects absent, ambiguous, disabled or unauthorized stores before querying a warehouse', async () => {
    for (const rows of [[], [shop, shop], [{ ...shop, shop_id: '102' }], [{ ...shop, platform_id: 0 }],
      [{ ...shop, auth_state: 2 }], [{ ...shop, is_disabled: true }], [{ ...shop, delete_flag: true }]]) {
      const call = response(rows, [warehouse]);
      await expect(preflightWdt(call, target)).rejects.toMatchObject({ code: 'WDT_SHOP_MISMATCH' });
      expect(call).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects missing or mismatched warehouse and external cloud warehouse codes', async () => {
    for (const rows of [[], [warehouse, warehouse], [{ ...warehouse, warehouse_no: 'W-2' }],
      [{ ...warehouse, warehouse_type: 4 }], [{ ...warehouse, is_disabled: 1 }], [{ ...warehouse, ext_warehouse_code: '' }]]) {
      await expect(preflightWdt(response([shop], rows), target)).rejects.toMatchObject({ code: 'WDT_WAREHOUSE_MISMATCH' });
    }
  });

  it('accepts the sandbox default warehouse id zero only for an enabled ordinary warehouse', async () => {
    const standard = { ...warehouse, warehouse_id: '0', warehouse_type: 0 };
    const expected = { shopId: '101', warehouseNo: 'W-1', warehouseType: 0 } as const;
    expect(await preflightWdt(response([shop], [standard]), expected)).toEqual({ ...expected, warehouseId: '0' });
    for (const row of [{ ...standard, is_disabled: 1 }, { ...warehouse, warehouse_id: '0' }]) {
      await expect(preflightWdt(response([shop], [row]), { shopId: '101', warehouseNo: 'W-1' }))
        .rejects.toMatchObject({ code: 'WDT_WAREHOUSE_MISMATCH' });
    }
  });
});
