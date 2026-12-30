import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { loadWdtAftersales, pushWdtAftersale, queryWdtReturn } from '../../services/worker/src/wangdianAftersale.js';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';

const tid = 'CM20261230ABCDEF123456';
const trade = { tid, paid: '300.00', order_list: [
  { oid: tid + '-1', spec_no: 'TEST-1', num: 2 }, { oid: tid + '-1G1', spec_no: 'TEST-G', num: 6 }
] };
const claim = {
  id: 'PRIVATE-CASE', version: 1, created_at: new Date('2026-12-30T16:11:12Z'), state: 'requested',
  amount_cents: '30000', total_cents: '30000', shipped: false, kind: 'refund_only', exception_kind: null,
  lines: [{ line: 1, claimed: 2, ordered: 2 }], return_tracking: null, return_carrier: null,
  channel_state: null, confirmed_cents: null, reason: 'PRIVATE-NOTE', member_id: 'PRIVATE-MEMBER'
};
const returning = {
  shipped: true, kind: 'return_refund', state: 'return_in_transit', return_tracking: '0012345678', return_carrier: '京东快递'
};
const pool = (rows: unknown[]) => ({ query: vi.fn().mockResolvedValue({ rows }) }) as unknown as pg.Pool;
async function load(change: Record<string, unknown> = {}, original = trade) {
  return (await loadWdtAftersales(pool([{ ...claim, ...change }]), '123', 'test-order', original))[0]!;
}

describe('Y aftersale applications', () => {
  it('requires a member claim and an existing order and sends only mapped lines for interception', async () => {
    const db = pool([]);
    expect(await loadWdtAftersales(db, '123', 'test-order', trade)).toEqual([]);
    expect(db.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("e.action='request'"), ['test-order', tid]);
    const item = await load();
    const call = vi.fn<WdtCall>().mockResolvedValue({ code: 0, message: '', new_count: 1, chg_count: 0, error_list: null });
    await pushWdtAftersale(call, item);
    expect(call).toHaveBeenCalledExactlyOnceWith('sales_refund_push', {
      switch: '1', api_refund_list: expect.any(String)
    });
    const body = call.mock.calls[0]![1].api_refund_list!;
    expect(body).not.toContain('PRIVATE');
    expect(JSON.parse(body)).toEqual([{
      platform_id: 127, shop_id: '123', tid, refund_no: item.refundNo, buyer_nick: 'CISME-' + tid,
      type: 1, status: 2, refund_time: '2026-12-31 00:11:12', refund_fee: '300.00',
      order_list: [{ oid: tid + '-1', num: 2 }, { oid: tid + '-1G1', num: 6 }]
    }]);
    const changed = await load({ version: 2, state: 'cancelled' });
    expect(changed).toMatchObject({ refundNo: item.refundNo, status: 1, type: 1 });
    expect((await load({ id: 'PRIVATE-OTHER' })).refundNo).not.toEqual(item.refundNo);
  });

  it('maps claimed quantities, physical returns and post-shipment exceptions without assuming a gift return', async () => {
    const half = { amount_cents: '15000', lines: [{ line: 1, claimed: 1, ordered: 2 }] };
    expect((await load(half)).lines.map(line => line.num)).toEqual([1, 3]);
    const item = await load({ ...returning, ...half });
    expect(item).toMatchObject({ type: 2, status: 4, lines: [{ oid: tid + '-1', num: 1 }] });
    const call = vi.fn<WdtCall>().mockResolvedValue({ code: '0', new_count: '0', chg_count: '1' });
    await pushWdtAftersale(call, item);
    expect(JSON.parse(call.mock.calls[0]![1].api_refund_list!)).toMatchObject([{
      refund_fee: '150.00', logistics_name: '京东快递', logistics_no: '0012345678'
    }]);
    expect(await load({ shipped: true, state: 'refund_exception_approved', exception_kind: 'delivery_issue' }))
      .toMatchObject({ type: 4, status: 2 });
    expect(await load({ shipped: true, kind: 'return_refund', state: 'awaiting_return' }))
      .toMatchObject({ type: 2, status: 3 });
    expect(await load({ state: 'rejected' })).toMatchObject({ type: 1, status: 7 });
  });

  it('requires an applied refund fact before status 5 and never infers a discounted cash amount', async () => {
    const paid = { ...trade, paid: '298.99' };
    const pending = await load({ ...returning, state: 'refund_pending', channel_state: 'prepared' }, paid);
    expect(pending.status).toEqual(4);
    expect(pending.refundFee).toBeUndefined();
    await expect(load({ state: 'refund_pending', channel_state: 'succeeded' }, paid)).rejects.toThrow();
    const done = await load({ ...returning, state: 'refund_pending', channel_state: 'succeeded', confirmed_cents: '29899' }, paid);
    expect(done).toMatchObject({ refundNo: pending.refundNo, status: 5, refundFee: '298.99' });
  });

  it('holds inconsistent quantities, unmapped claims, unknown states and incomplete waybills', async () => {
    for (const change of [
      { lines: [] }, { lines: [{ line: 2, claimed: 1, ordered: 1 }] },
      { lines: [{ line: 1, claimed: 3, ordered: 2 }] }, { lines: [...claim.lines, ...claim.lines] },
      { ...returning, return_carrier: null }, { ...returning, return_tracking: '1'.repeat(41) },
      { state: 'unknown' }, { state: 'quality_checked' }
    ]) await expect(load(change)).rejects.toThrow();
    await expect(load({}, { ...trade, order_list: [trade.order_list[0]!, { ...trade.order_list[1]!, num: 5 }] })).rejects.toThrow();
  });

  it('does not retry, reveal vendor errors, or accept a batch envelope without a confirmed row', async () => {
    const item = await load();
    for (const result of [
      { code: 0, new_count: 1, error_list: [{ message: 'PRIVATE' }] },
      { code: 0, new_count: 1, error_list: 'unknown' }, { code: 0, new_count: 0, error_list: null },
      { code: 0, new_count: 1, chg_count: 1 }, { code: 0, new_count: 0, chg_count: 0 },
      { code: 0, new_count: 1, error_count: 1 }, { code: 5040, message: 'PRIVATE' }
    ]) {
      const call = vi.fn<WdtCall>().mockResolvedValue(result);
      await expect(pushWdtAftersale(call, item)).rejects.toMatchObject({ code: 'WDT_AFTERSALE_UNCONFIRMED' });
      expect(call).toHaveBeenCalledOnce();
    }
  });
});

const receiptFixture = async () => {
  const item = await load(returning);
  const refund = {
    refund_id: '2768505661460316165', refund_no: 'RT01', src_no: item.refundNo, tid, shop_id: '123', platform_id: '127',
    process_status: 80, type: 2, return_warehouse_no: 'A', return_warehouse_id: '100', stockin_status: 3
  };
  const detail = {
    rec_id: '2759193026864611334', stockin_id: '2759193026822668294', tid, oid: tid + '-1',
    num: '2.000000', spec_no: 'TEST-1', platform_id: '127', stock_type: 2
  };
  const receipt = {
    status: 80, stockin_id: detail.stockin_id, src_order_no: refund.refund_no, refund_id: refund.refund_id,
    shop_id: '123', warehouse_no: 'A', logistics_no: returning.return_tracking, details_list: [detail]
  };
  const call = (r = {}, s = {}) => vi.fn<WdtCall>()
    .mockResolvedValueOnce({ code: 0, total_count: 1, refunds: [{ ...refund, ...r }] })
    .mockResolvedValueOnce({ code: 0, total_count: 1, stockin_list: [{ ...receipt, ...s }] });
  return { item, call, detail };
};

describe('Y warehouse receipt evidence', () => {
  it('checks the corresponding shop, platform, return warehouse and exact order lines without any writes', async () => {
    const { item, call } = await receiptFixture();
    const request = call();
    expect(await queryWdtReturn(request, item, 'A')).toEqual('received');
    expect(request.mock.calls).toEqual([
      ['refund_query', { shop_ids: '123', src_no: item.refundNo, page_no: '0', page_size: '2' }],
      ['stockin_order_query_refund', { src_order_no: 'RT01', warehouse_no: 'A', status: '80', page_no: '0', page_size: '100' }]
    ]);
    expect(await queryWdtReturn(call({}, { warehouse_no: undefined, warehouse_id: '100' }), item, 'A')).toEqual('received');
  });

  it('keeps distinct pending, partial and contradictory responses', async () => {
    const { item, call, detail } = await receiptFixture();
    const request = call({ process_status: 60, stockin_status: 1 });
    expect(await queryWdtReturn(request, item, 'A')).toEqual('pending');
    expect(request).toHaveBeenCalledOnce();
    const one = { details_list: [{ ...detail, num: '1.0000' }] };
    expect(await queryWdtReturn(call({ process_status: 70, stockin_status: 2 }, one), item, 'A')).toEqual('partial');
    expect(await queryWdtReturn(call({}, one), item, 'A')).toEqual('conflict');
    for (const refund of [{ src_no: 'other' }, { platform_id: 1 }, { shop_id: '124' }, { tid: 'other' },
      { process_status: 10 }, { return_warehouse_no: 'B' }, { return_logistics_no: 'other' }])
      expect(await queryWdtReturn(call(refund), item, 'A')).toEqual('conflict');
    for (const receipt of [{ status: 30 }, { refund_id: '1' }, { warehouse_no: 'B' }, { shop_id: '124' },
      { warehouse_no: undefined, warehouse_id: '99' }, { details_list: [detail, detail] },
      ...[{ oid: 'wrong' }, { tid: 'other' }, { spec_no: 'other' }, { num: '1.5' }, { num: 3 }].map(change =>
        ({ details_list: [{ ...detail, ...change }] }))])
      expect(await queryWdtReturn(call({}, receipt), item, 'A')).toEqual('conflict');
  });
});
