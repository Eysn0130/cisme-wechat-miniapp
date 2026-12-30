import { describe, expect, it, vi } from 'vitest';
import {
  applyWdtSampleShipment, buildWdtSampleTrade, pushWdtSampleOnce, wdtSampleTid,
  type WdtSampleRequest, type WdtSampleReservation
} from '../../services/worker/src/wangdianSamples.js';
import type { WdtShipment } from '../../services/worker/src/wangdianSync.js';
import { pushWdtTrade } from '../../services/worker/src/wangdianTrade.js';

const source: WdtSampleRequest = {
  requestNo: 'SYNTHETIC-SAMPLE-001', status: 'approved', createdAt: new Date('2026-12-30T00:00:00Z'),
  approvedAt: new Date('2026-12-30T01:00:00Z'), totalCents: 0, shippingCents: 0,
  items: [{ sku: 'AIGERONG_MOISTURE_10', quantity: 2 }, { sku: 'AIGERONG_CONDITIONER_10', quantity: 1 }]
};
const target = { shopId: '123', warehouseNo: 'TEST' };
const address = {
  recipientName: '合成收件人', phone: '00000000000', province: '江苏省',
  city: '测试市', district: '测试区', detail: '合成地址不投递', nationalCode: '320000', openid: 'PRIVATE-OPENID'
};
const trade = buildWdtSampleTrade(source, address);
const tid = trade.tid;
const missing = { code: 0, message: '', total_count: 0, trades: null };
const entry: WdtSampleReservation = {
  ...target, requestNo: source.requestNo, check: { tid, paid: '0.00',
    order_list: trade.order_list.map(({ oid, num, spec_no }) => ({ oid, num, spec_no })) }
};
const row: WdtShipment = {
  tid, shopId: '123', recId: '123456', tradeId: '9007199254740993000', oids: [tid + '-2', tid + '-1'],
  trackingNumber: 'TEST-00001', logisticsType: '5', logisticsName: '合成快递', shippedAt: '2026-12-30T02:00:00.000Z'
};
const remote = {
  src_tids: tid, shop_id: '123', platform_id: '127', warehouse_no: 'TEST', trade_id: row.tradeId,
  trade_status: 95, refund_status: 0, paid: '0.0000', consign_time: '2026-12-30 10:00:00',
  logistics_no: row.trackingNumber, logistics_type: row.logisticsType,
  logistics_list: [{ logistics_no: row.trackingNumber, parent_child_flag: 0, related_logistics_no: '' }],
  goods_list: trade.order_list.map(line => ({ src_tid: tid, src_oid: line.oid, spec_no: line.spec_no, num: line.num }))
};

describe('10mL sample fulfillment', () => {
  it('uses stable sample-only IDs, quantities and zero amounts, independent of input order', () => {
    expect(tid).toMatch(/^CS[A-F0-9]{32}$/);
    expect(tid).toBe(wdtSampleTid(source.requestNo));
    expect(wdtSampleTid(source.requestNo + '-2')).not.toBe(tid);
    expect(buildWdtSampleTrade({ ...source, items: [...source.items].reverse() }, address)).toEqual(trade);
    expect(trade).toMatchObject({
      paid: '0.00', post_amount: '0.00', cod_amount: '0.00', pay_time: '2026-12-30 09:00:00',
      order_list: [
        { oid: tid + '-1', spec_no: 'TEST-SPEC-4-1', price: '0.00', num: 2 },
        { oid: tid + '-2', spec_no: 'TEST-SPEC-5-1', price: '0.00', num: 1 }
      ]
    });
    const conditioner = buildWdtSampleTrade({ ...source, items: [source.items[1]!] }, address);
    expect(conditioner.order_list).toEqual([trade.order_list[1]]);
    expect(JSON.stringify(trade)).not.toMatch(/PRIVATE|SYNTHETIC-SAMPLE|nationalCode|pay_id|pay_account/);
  });

  it('rejects travel bundles, old serum, unapproved, malformed, misaddressed or paid requests', async () => {
    for (const patch of [
      { requestNo: '' }, { status: 'pending' }, { status: 'cancelled' }, { totalCents: 1 }, { shippingCents: 1 },
      { approvedAt: new Date(0) }, { items: [] }, { items: [source.items[0], source.items[0]] },
      ...['TRAVEL_SERUM_10', 'conditioner100', 'moisture100', 'dandruff50', 'AIGERONG_MOISTURE_280']
        .map(sku => ({ items: [{ sku, quantity: 1 }] })),
      ...[0, -1, 1.5, '1', 100].map(quantity => ({ items: [{ ...source.items[0], quantity }] }))
    ]) expect(() => buildWdtSampleTrade({ ...source, ...patch } as WdtSampleRequest, address))
      .toThrow(expect.objectContaining({ code: 'WDT_SAMPLE_INVALID' }));
    expect(() => buildWdtSampleTrade(source, { ...address, district: '' })).toThrow();
    expect(() => buildWdtSampleTrade(source, { ...address, nationalCode: '110000' })).toThrow();
    const call = vi.fn();
    await expect(pushWdtTrade(call, target.shopId, { ...trade, paid: '1.00' })).rejects.toThrow();
    await expect(pushWdtTrade(call, target.shopId, { ...trade, cod_amount: '1.00' })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it('reserves a minimal projection before creating the ERP order, never writes on a losing claim', async () => {
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce({ code: 0, new_count: 1 });
    const reserve = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await Promise.all([pushWdtSampleOnce(call, target, source, address, reserve),
      pushWdtSampleOnce(call, target, source, address, reserve)])).toEqual(['submitted', 'held']);
    expect(reserve.mock.calls[0]![0]).toEqual(entry);
    expect(call.mock.calls.map(c => c[0])).toEqual(['trade_query', 'trade_push']);
    expect(JSON.parse(call.mock.calls[1]![1].trade_list)).toEqual([trade]);
  });

  it('reconciles a prior order and leaves an uncertain attempt held', async () => {
    const found = vi.fn().mockResolvedValue({ code: 0, trades: [remote] });
    expect(await pushWdtSampleOnce(found, target, source, address, async () => true)).toBe('shipped');
    expect(found).toHaveBeenCalledTimes(1);
    const lost = vi.fn().mockResolvedValueOnce(missing).mockRejectedValueOnce(new Error('timeout'));
    await expect(pushWdtSampleOnce(lost, target, source, address, async () => true)).rejects.toThrow('timeout');
    expect(await pushWdtSampleOnce(lost, target, source, address, async () => false)).toBe('held');
    expect(lost).toHaveBeenCalledTimes(2);
  });

  it('confirms a complete shipment only after a successful local commit or verified replay', async () => {
    const call = vi.fn().mockResolvedValue({ code: 0, trades: [remote] });
    const lookup = vi.fn().mockResolvedValue(entry);
    const commit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await applyWdtSampleShipment(call, row, lookup, commit)).toBe(false);
    expect(await applyWdtSampleShipment(call, row, lookup, commit)).toBe(true);
    expect(commit).toHaveBeenCalledWith(entry, row);
    expect(lookup).toHaveBeenCalledWith(tid);
  });

  it('refuses cross-shop, foreign, partial, changed and unrecognized shipments without committing', async () => {
    const call = vi.fn().mockResolvedValue({ code: 0, trades: [{ ...remote, warehouse_no: 'OTHER' }] });
    const commit = vi.fn();
    for (const patch of [{ tid: 'CR20261230000000000001' }, { shopId: '456' }, { oids: [tid + '-1'] },
      { oids: [tid + '-1', tid + '-1'] }, { oids: [tid + '-2', tid + '-3'] }, {}]) {
      expect(await applyWdtSampleShipment(call, { ...row, ...patch }, async () => entry, commit)).toBe(false);
    }
    expect(await applyWdtSampleShipment(call, row, async () => undefined, commit)).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });
});
