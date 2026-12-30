import { describe, expect, it, vi } from 'vitest';
import { syncWdtLogistics, syncWdtStock } from '../../services/worker/src/wangdianSync.js';
import { createWdtClient, type WdtCall } from '../../services/worker/src/wangdianClient.js';

const shop = '123';
const recordId = '2754327482516635662';
const shipment = {
  rec_id: recordId, shop_id: shop, platform_id: 127, tid: 'CM01', trade_id: '2778958322735251459',
  logistics_no: '001234567890', logistics_name: '京东快递', logistics_type: 5,
  consign_time: '2026-01-01 01:02:03', oids: 'CM01-1,CM01-2', is_part_sync: '0',
  is_need_sync: 1, sync_status: 0
};
const stock = {
  rec_id: recordId, shop_id: shop, goods_id: 'shampoo', spec_id: 'S001', sync_stock: '0', stock_change_count: '8'
};
const shipments = (rows: unknown[]) => ({ code: 0, trades: rows, total_count: rows.length });
const stocks = (rows: unknown[]) => ({ code: '0', stock_change_list: rows, current_count: rows.length });

describe('Wangdiantong Y logistics synchronization', () => {
  it('converts Beijing shipment time, keeps leading zeroes and waits for the local commit before ACK', async () => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(shipments([shipment])).mockResolvedValueOnce({ code: 0 });
    let commit!: (value: boolean) => void;
    const apply = vi.fn().mockReturnValue(new Promise<boolean>(resolve => { commit = resolve; }));
    const pending = syncWdtLogistics(call, shop, apply);
    await Promise.resolve();
    expect(call).toHaveBeenCalledExactlyOnceWith('logistics_sync_query', { shop_id: shop, limit: '100' });
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      recId: recordId, shopId: shop, tid: 'CM01', tradeId: shipment.trade_id, oids: ['CM01-1', 'CM01-2'],
      logisticsType: '5', logisticsName: '京东快递', trackingNumber: '001234567890',
      shippedAt: '2025-12-31T17:02:03.000Z'
    });
    commit(true);
    const result = await pending;
    expect(result).toEqual({ received: 1, applied: 1, acknowledged: 1, skipped: 0, failed: 0 });
    expect(call).toHaveBeenNthCalledWith(2, 'logistics_sync_ack', {
      logistics_list: JSON.stringify([{ rec_id: recordId, status: 0 }])
    });
  });

  it('isolates malformed, foreign, split, conflicting and completed shipments', async () => {
    const rows: unknown[] = [
      { shop_id: '124' }, { platform_id: 1 }, { is_need_sync: '0' }, { sync_status: 3 },
      { is_part_sync: 1 }, { is_part_sync: null }, { rec_id: Number(recordId) }, { trade_id: Number(recordId) },
      { oids: 'L1,L1' }, { oids: 'L1,' }, { oids: null }, { tid: '  ' }, { logistics_no: '1' },
      { logistics_no: '123456,789012' }, { logistics_no: 123456789 }, { logistics_type: '' },
      { consign_time: '2026-02-29 08:10:00' }, { consign_time: '2026-01-01T08:10:00Z' },
      { tid: 'CM88' }, { tid: 'CM88', is_part_sync: '1' }, { rec_id: '91' }, { rec_id: '91' },
      { trade_id: '92' }, { trade_id: 92 }, { logistics_no: '008899' }, { logistics_no: '008899' }
    ].map((change, index) => ({ ...shipment, rec_id: index + 1, tid: 'CM' + index,
      logistics_no: '123456' + index, trade_id: index + 1, ...change }));
    rows.push(null, [], false);
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(shipments(rows));
    const apply = vi.fn().mockResolvedValue(true);
    const result = await syncWdtLogistics(call, shop, apply);
    expect(result.received).toEqual(rows.length);
    expect(result.skipped + result.failed).toEqual(rows.length);
    expect(apply).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
  });

  it('applies other orders after a local exception and never acknowledges a non-true callback', async () => {
    const rows = [1, 2, 3, 4].map(index => ({
      ...shipment, rec_id: index, tid: 'T' + index, trade_id: index, oids: 'T' + index + '-1', logistics_no: '123456' + index
    }));
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(shipments(rows)).mockResolvedValueOnce({ code: 0, errors: [] });
    const apply = vi.fn().mockRejectedValueOnce(new Error('not committed'))
      .mockResolvedValueOnce(false).mockResolvedValueOnce('yes').mockResolvedValueOnce(true);
    expect(await syncWdtLogistics(call, shop, apply))
      .toEqual({ received: 4, applied: 1, acknowledged: 1, skipped: 2, failed: 1 });
    expect(call).toHaveBeenLastCalledWith('logistics_sync_ack', {
      logistics_list: JSON.stringify([{ rec_id: '4', status: 0 }])
    });
  });

  it('splits ACKs at 50 and counts an uncertain batch and individual errors separately', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      ...shipment, rec_id: i + 1, tid: 'T' + i, trade_id: i + 1, oids: 'T' + i + '-1', logistics_no: '123456' + i
    }));
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(shipments(rows))
      .mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ code: 0, errors: [{ rec_id: 70 }] });
    const result = await syncWdtLogistics(call, shop, async () => true);
    expect(result).toEqual({ received: 100, applied: 100, acknowledged: 49, skipped: 0, failed: 51 });
    for (const [, fields] of call.mock.calls.slice(1)) expect(JSON.parse(fields.logistics_list!)).toHaveLength(50);
  });

  it('allows an omitted empty logistics list and rejects invalid shop or upstream state', async () => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce({ code: 0, total_count: 0 })
      .mockResolvedValueOnce({ code: 1007, total_count: 0, message: 'upstream detail' })
      .mockResolvedValueOnce({ code: 0, total_count: 1 });
    const apply = vi.fn();
    await expect(syncWdtLogistics(call, '', apply)).rejects.toThrow('WDT_SYNC_SHOP_INVALID');
    expect(call).not.toHaveBeenCalled();
    expect((await syncWdtLogistics(call, shop, apply)).received).toEqual(0);
    await expect(syncWdtLogistics(call, shop, apply)).rejects.toThrow('WDT_SYNC_QUERY_INVALID');
    await expect(syncWdtLogistics(call, shop, apply)).rejects.toThrow('WDT_SYNC_QUERY_INVALID');
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('Wangdiantong Y stock synchronization', () => {
  it('accepts the sandbox null count only alongside an explicitly empty stock list', async () => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce({ code: 0, message: '', stock_change_list: [], current_count: null })
      .mockResolvedValueOnce({ ...stocks([stock]), current_count: null })
      .mockResolvedValueOnce({ code: 0, current_count: null })
      .mockResolvedValueOnce({ code: 0, stock_change_list: [] });
    const apply = vi.fn();
    expect(await syncWdtStock(call, shop, apply))
      .toEqual({ received: 0, applied: 0, acknowledged: 0, skipped: 0, failed: 0 });
    for (let i = 0; i < 3; i++)
      await expect(syncWdtStock(call, shop, apply)).rejects.toThrow('WDT_SYNC_QUERY_INVALID');
    expect(apply).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('passes an unquoted 19-digit ID through the actual JSON decoder and signed form without rounding', async () => {
    const raw = JSON.stringify(stocks([stock])).replace('"' + recordId + '"', recordId);
    const fakeFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(raw))
      .mockResolvedValueOnce(new Response('{"code":0,"errors":[]}'));
    const call = createWdtClient({ environment: 'test', appkey: 'demo', appsecret: 'demo', sid: 'demo' }, fakeFetch);
    const result = await syncWdtStock(call, shop, async () => true);
    expect(result.acknowledged).toEqual(1);
    const form = new URLSearchParams(String(fakeFetch.mock.calls[1]?.[1]?.body));
    expect(JSON.parse(form.get('stock_sync_list')!)[0].rec_id).toEqual(recordId);
  });

  it('returns absolute stock including zero and its exact version with the opposite success flag', async () => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(stocks([stock])).mockResolvedValueOnce({ code: '0', errors: [] });
    const apply = vi.fn().mockResolvedValue(true);
    const result = await syncWdtStock(call, shop, apply);
    expect(result).toEqual({ received: 1, applied: 1, acknowledged: 1, skipped: 0, failed: 0 });
    expect(call).toHaveBeenNthCalledWith(1, 'api_goods_stock_change_query', { shop_id: shop, limit: '100' });
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      recId: recordId, shopId: shop, goodsId: 'shampoo', specId: 'S001', syncStock: 0, stockChangeCount: 8
    });
    expect(call).toHaveBeenNthCalledWith(2, 'api_goods_stock_change_ack', {
      stock_sync_list: JSON.stringify([{ rec_id: recordId, sync_stock: 0, stock_change_count: 8, syn_status: 1 }])
    });
  });

  it('does not infer shop, product, variant, stock or version from missing or unsafe data', async () => {
    const rows = [
      { shop_id: '234' }, { platform_id: '126' }, { spec_id: '' }, { goods_id: ['shampoo'] },
      { sync_stock: -1 }, { sync_stock: 1.2 }, { sync_stock: 2_147_483_648 }, { sync_stock: false },
      { stock_change_count: null }, { stock_change_count: '1e8' }, { rec_id: Number(recordId) }
    ].map((change, index) => ({ ...stock, rec_id: index + 1, ...change }));
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(stocks(rows));
    const apply = vi.fn().mockResolvedValue(true);
    expect((await syncWdtStock(call, shop, apply)).skipped).toEqual(rows.length);
    expect(apply).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
  });

  it.each([
    { code: 2090 }, { code: 0, errors: [{ rec_id: recordId }] }, { code: 0, errors: [{ rec_id: '999' }] },
    { code: 0, errors: [{ rec_id: Number(recordId) }] }, { code: 0, error_count: 1 }, { code: 0, errors: {} }
  ])('does not report an ACK as confirmed after %j', async response => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce(stocks([stock])).mockResolvedValueOnce(response);
    expect(await syncWdtStock(call, shop, async () => true))
      .toEqual({ received: 1, applied: 1, acknowledged: 0, skipped: 0, failed: 1 });
  });

  it('rejects incomplete stock snapshots before any writes', async () => {
    const call = vi.fn<WdtCall>().mockResolvedValueOnce({ ...stocks([stock]), current_count: 2 });
    const apply = vi.fn();
    await expect(syncWdtStock(call, shop, apply)).rejects.toThrow('WDT_SYNC_QUERY_INVALID');
    expect(apply).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
  });
});
