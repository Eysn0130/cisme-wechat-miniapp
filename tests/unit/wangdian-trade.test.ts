import { describe, expect, it, vi } from 'vitest';
import {
  buildWdtTrade, pushWdtTrade, queryWdtTrade, type WdtLine, type WdtOrder, type WdtSku
} from '../../services/worker/src/wangdianTrade.js';

const tid = 'CM20261230ABCDEF123456';
const order: WdtOrder = {
  order_number: tid, status: 'paid', currency: 'CNY',
  created_at: new Date('2026-12-30T15:59:00Z'), paid_at: new Date('2026-12-30T16:00:10Z'),
  subtotal_cents: '39600', member_discount_cents: '2100', coupon_discount_cents: 2000,
  shipping_cents: '0', total_cents: '37500', credit_tender_cents: '0'
};
const line: WdtLine = {
  line_number: 1, sku_code: 'TEST', product_name: '测试商品', quantity: 2, unit_price_cents: 19800,
  line_subtotal_cents: '39600', line_discount_cents: '2100', line_total_cents: '37500', credit_tender_cents: '0'
};
const mapping: Record<string, WdtSku> = {
  TEST: { goodsId: 'test-product', specId: 'test-sku', specNo: 'TEST-001', gifts: [
    { goodsId: 'gift', specId: 'gift-sku', specNo: 'TEST-002', name: '测试赠品', quantity: 3 }
  ] }
};
const address = {
  recipientName: '测试收件人', phone: '00000000000', province: '江苏省',
  city: '测试市', district: '测试区', detail: '合成地址不投递', postalCode: 'PRIVATE-ZIP', nationalCode: 'PRIVATE-CODE'
};
const binding = {
  merchantOrderNumber: tid, payerTotalCents: 37499, verifiedDiscount: { paymentTotalCents: 37500, discountCents: 1 },
  payerOpenid: 'PRIVATE-OPENID', transactionId: 'PRIVATE-TRANSACTION'
};
const build = () => buildWdtTrade(order, [line], address, mapping, binding);

describe('Wangdiantong Y original order', () => {
  it('sends only fulfillment fields, immutable prices, quantities, and explicit per-unit gifts', () => {
    const trade = build();
    expect(trade).toMatchObject({
      tid, trade_status: 30, pay_status: 2, delivery_term: 1, paid: '374.99', post_amount: '0.00', cod_amount: '0.00',
      trade_time: '2026-12-30 23:59:00', pay_time: '2026-12-31 00:00:10',
      receiver_name: address.recipientName, receiver_mobile: address.phone, receiver_address: address.detail,
      receiver_province: address.province, receiver_city: address.city, receiver_district: address.district,
      order_list: [
        { oid: tid + '-1', goods_id: 'test-product', spec_id: 'test-sku', spec_no: 'TEST-001', goods_name: line.product_name,
          num: 2, status: 30, refund_status: 0, price: '198.00', discount: '1.00', share_discount: '20.01', adjust_amount: '0.00' },
        { oid: tid + '-1G1', spec_no: 'TEST-002', num: 6, price: '0.00', discount: '0.00', share_discount: '0.00' }
      ]
    });
    expect(JSON.stringify(trade)).not.toMatch(/PRIVATE-|is_auto_wms|wms_type|logistics_no|pay_account|pay_id/);
    expect(build()).toEqual(trade);
  });

  it('allocates a one-cent discount deterministically across lines, without applying coupons twice', () => {
    const split = { ...line, quantity: 1, line_subtotal_cents: '19800', line_discount_cents: '1050', line_total_cents: '18750' };
    const second = { ...split, line_number: 2 };
    const explicit = { TEST: { ...mapping.TEST!, gifts: [] } };
    const trade = buildWdtTrade(order, [second, split], address, explicit, binding);
    expect(trade.order_list.map(row => [row.oid, row.discount, row.share_discount])).toEqual([
      [tid + '-1', '0.50', '10.01'], [tid + '-2', '0.50', '10.00']
    ]);
    expect(trade).toEqual(buildWdtTrade(order, [split, second], address, explicit, binding));
  });

  it('keeps postage separate and accepts an exact full-price payment', () => {
    const trade = buildWdtTrade({ ...order, member_discount_cents: 0, coupon_discount_cents: 0,
      shipping_cents: 100, total_cents: 39700 }, [{ ...line, line_discount_cents: 0, line_total_cents: 39600 }],
    address, mapping, { merchantOrderNumber: tid, payerTotalCents: 39700 });
    expect([trade.post_amount, trade.paid, trade.order_list[0]!.share_discount]).toEqual(['1.00', '397.00', '0.00']);
  });

  it('blocks unpaid, mismatched or structurally invalid orders and never substitutes a missing gift policy', () => {
    for (const patch of [{ status: 'cancelled' }, { status: 'pending_payment' }, { paid_at: null }, { currency: 'USD' },
      { member_discount_cents: '' }, { total_cents: 37499 }, { coupon_discount_cents: 2200 }, { credit_tender_cents: 1 }]) {
      expect(() => buildWdtTrade({ ...order, ...patch }, [line], address, mapping, binding)).toThrow();
    }
    for (const patch of [{ quantity: 1 }, { line_number: 0 }, { line_total_cents: '37501' }, { sku_code: 'constructor' }]) {
      expect(() => buildWdtTrade(order, [{ ...line, ...patch }], address, mapping, binding)).toThrow();
    }
    expect(() => buildWdtTrade(order, [line, line], address, mapping, binding)).toThrow();
    expect(() => buildWdtTrade(order, [line], address, mapping, { ...binding, merchantOrderNumber: 'other' })).toThrow();
    expect(() => buildWdtTrade(order, [line], address, mapping, { ...binding, payerTotalCents: 37500 })).toThrow();
    expect(() => buildWdtTrade(order, [line], { ...address, phone: 'PRIVATE-invalid' }, mapping, binding))
      .toThrow(expect.objectContaining({ code: 'WDT_PHONE_INVALID' }));
    for (const invalid of [{}, { TEST: { ...mapping.TEST, gifts: undefined } },
      { TEST: { ...mapping.TEST, gifts: [{ ...mapping.TEST!.gifts[0], quantity: -1 }] } },
      { TEST: { ...mapping.TEST, specNo: 'bad code' } }]) {
      expect(() => buildWdtTrade(order, [line], address, invalid as Record<string, WdtSku>, binding)).toThrow();
    }
  });

  it('issues one strict push with one order, accepts only confirmed creation', async () => {
    const call = vi.fn().mockResolvedValue({ code: 0, message: '', new_count: 1, chg_count: 0 });
    const trade = build();
    await pushWdtTrade(call, '123', trade);
    expect(call).toHaveBeenCalledExactlyOnceWith('trade_push', { shop_id: '123', switch: '1', trade_list: JSON.stringify([trade]) });
    for (const result of [
      { code: 0, message: '[{"error":"PRIVATE-reason"}]', new_count: 0, chg_count: 0, error_count: 1 },
      { code: '0', error_count: '1', new_count: 1 }, { code: 0, new_count: 0, chg_count: 1 },
      { code: 0, new_count: 1, message: 'PRIVATE-reason' }, { code: 0, new_count: 1, errors: [{}] },
      { code: 0 }, { code: 1, new_count: 1 }
    ]) {
      const unconfirmed = vi.fn().mockResolvedValue(result);
      await expect(pushWdtTrade(unconfirmed, '123', trade)).rejects.toMatchObject({
        code: 'WDT_TRADE_UNCONFIRMED', message: expect.not.stringContaining('PRIVATE')
      });
      expect(unconfirmed).toHaveBeenCalledTimes(1);
    }
  });

  it('will not push more line IDs than the single-parcel logistics receipt can carry', () => {
    const gifts = Array.from({ length: 8 }, (_, i) => ({ ...mapping.TEST!.gifts[0]!, specNo: 'TEST-GIFT-' + i }));
    expect(() => buildWdtTrade(order, [line], address, { TEST: { ...mapping.TEST!, gifts } }, binding))
      .toThrow(expect.objectContaining({ code: 'WDT_OIDS_TOO_LONG' }));
  });
});

describe('Wangdiantong Y reconciliation', () => {
  const trade = build();
  const shipment = {
    tradeId: '9007199254740993001', trackingNumber: 'SYNTHETIC-001', logisticsType: '5', shippedAt: '2026-12-31T01:00:00.000Z'
  };
  const remote = {
    shop_id: '123', platform_id: 127, src_tids: tid, warehouse_no: 'WAREHOUSE', trade_status: 55,
    paid: '374.9900', refund_status: 0, trade_id: shipment.tradeId,
    goods_list: trade.order_list.map(row => ({ src_tid: tid, src_oid: row.oid, num: row.num.toFixed(4), spec_no: row.spec_no }))
  };
  const parcel = { parent_child_flag: 0, related_logistics_no: '', logistics_no: shipment.trackingNumber };
  const sent = { ...remote, trade_status: 95, logistics_type: '5', logistics_no: shipment.trackingNumber,
    consign_time: '2026-12-31 09:00:00', logistics_list: [parcel] };
  const query = (trades: unknown[], expected?: typeof shipment) => queryWdtTrade(
    async () => ({ code: 0, trades }), '123', trade, 'WAREHOUSE', expected);

  it('rechecks the same trade after ERP rerouting and requires exact physical quantities and carrier',async()=>{
    const goods_list=remote.goods_list.map(line=>({...line,num:Number(line.num).toFixed(6)}));
    const candidate={...remote,warehouse_id:'5',trade_status:30,goods_list};
    const read=(patch:object)=>queryWdtTrade(async()=>({code:0,trades:[{...candidate,...patch}]}),
      '123',trade,'WAREHOUSE',undefined,false,{warehouseId:'5'});
    expect(await read({warehouse_no:'WRONG'})).toBe('conflict');
    expect(await read({warehouse_id:6})).toBe('conflict');
    expect(await read({})).toBe('matched');
    expect(await read({goods_list:goods_list.map(l=>({...l,num:'1.000001'}))})).toBe('conflict');
    expect(await queryWdtTrade(async()=>({code:0,trades:[{...sent,logistics_name:'Another carrier'}]}),
      '123',trade,'WAREHOUSE',{...shipment,logisticsName:'Expected carrier'})).toBe('conflict');
  });

  it('never resends on missing, ambiguous, cancelled or unsuccessful lookups', async () => {
    const call = vi.fn().mockResolvedValue({ code: '0', message: '', trades: [] });
    expect(await queryWdtTrade(call, '123', trade)).toBe('missing');
    expect(call).toHaveBeenCalledExactlyOnceWith('trade_query', { shop_id: '123', src_tid: tid });
    expect(await query([remote])).toBe('matched');
    expect(await query([{ ...remote, trade_status: 5 }])).toBe('cancelled');
    await expect(queryWdtTrade(async () => ({ code: 1, trades: [] }), '123', trade)).rejects.toMatchObject({ code: 'WDT_QUERY_UNCONFIRMED' });
    await expect(queryWdtTrade(async () => ({ code: 0 }), '123', trade)).rejects.toMatchObject({ code: 'WDT_QUERY_UNCONFIRMED' });
  });

  it('keeps a submitted interception traceable without admitting a parcel on refund hold', async () => {
    const held = { ...remote, refund_status: 1, goods_list:remote.goods_list.map(line=>({...line,refund_status:2})) };
    const lookup = async()=>({code:0,trades:[held]});
    expect(await queryWdtTrade(lookup,'123',trade,'WAREHOUSE')).toBe('conflict');
    expect(await queryWdtTrade(lookup,'123',trade,'WAREHOUSE',undefined,true)).toBe('matched');
    expect(await queryWdtTrade(lookup,'123',trade,'OTHER',undefined,true)).toBe('conflict');
    const sentHold={...sent,refund_status:1};
    expect(await queryWdtTrade(async()=>({code:0,trades:[sentHold]}),
      '123',trade,'WAREHOUSE',undefined,true)).toBe('refund_hold');
    expect(await queryWdtTrade(async()=>({code:0,trades:[{...sentHold,paid:'0.00'}]}),
      '123',trade,'WAREHOUSE',undefined,true)).toBe('conflict');
    expect(await queryWdtTrade(async()=>({code:0,trades:[{...sent,refund_status:1}]}),
      '123',trade,'WAREHOUSE',shipment,true)).toBe('conflict');
  });

  it('recognizes a null empty set only when the response explicitly confirms zero records', async () => {
    const empty = { code: 0, message: '', total_count: 0, trades: null };
    for (const total_count of [0, '0']) {
      expect(await queryWdtTrade(async () => ({ ...empty, total_count }), '123', trade)).toBe('missing');
    }
    for (const patch of [{ code: 1 }, { message: 'invalid' }, { total_count: 1 }, { total_count: undefined },
      { trades: undefined }, { trades: {} }, { error_count: 1 }]) {
      await expect(queryWdtTrade(async () => ({ ...empty, ...patch }), '123', trade))
        .rejects.toMatchObject({ code: 'WDT_QUERY_UNCONFIRMED' });
    }
  });

  it('rejects wrong warehouse, merged/split orders, duplicated or changed lines, and unexpected state', async () => {
    expect(await query([remote, remote])).toBe('conflict');
    for (const patch of [
      { shop_id: '999' }, { platform_id: 128 }, { src_tids: tid + ',OTHER' }, { paid: '374.9901' }, { refund_status: 1 },
      { trade_status: 4 }, { trade_status: 53 }, { trade_status: 10 }, { trade_status: 96 }, { warehouse_no: 'other' },
      { goods_list: [remote.goods_list[0], remote.goods_list[0]] }, { goods_list: remote.goods_list.slice(0, 1) },
      { goods_list: remote.goods_list.map(row => ({ ...row, num: '2.0010' })) },
      { goods_list: remote.goods_list.map(row => ({ ...row, spec_no: 'OTHER' })) }
    ]) expect(await query([{ ...remote, ...patch }])).toBe('conflict');
  });

  it('requires one dispatched parcel matching the warehouse event, including its exact trade id and time', async () => {
    expect(await query([sent], shipment)).toBe('shipped');
    for (const patch of [
      { trade_id: '9007199254740993002' }, { trade_status: 55 }, { logistics_type: '6' }, { logistics_no: 'OTHER' },
      { consign_time: '2026-12-31 09:00:01' }, { logistics_list: [] }, { logistics_list: [parcel, parcel] },
      { logistics_list: [{ ...parcel, parent_child_flag: 1 }] }, { logistics_list: [{ ...parcel, related_logistics_no: 'OTHER' }] }
    ]) expect(await query([{ ...sent, ...patch }], shipment)).toBe('conflict');
  });
});
