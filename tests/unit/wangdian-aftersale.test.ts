import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { loadWdtAftersales, pushWdtAftersale, queryWdtReturn } from '../../services/worker/src/wangdianAftersale.js';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';
import { guardWarehousePickup } from '../../services/api/src/aftersalePickup.js';
import type { DbClient } from '../../services/api/src/db.js';

const target = {warehouseNo:'A',warehouseId:'100',shopNo:'TEST-SHOP'};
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
    await expect(pushWdtAftersale(call, item, '')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    await pushWdtAftersale(call, item, target.shopNo);
    expect(call).toHaveBeenCalledExactlyOnceWith('sales_refund_push', {
      switch: '1', api_refund_list: expect.any(String)
    });
    const body = call.mock.calls[0]![1].api_refund_list!;
    expect(body).not.toContain('PRIVATE');
    expect(JSON.parse(body)).toEqual([{
      platform_id: 127, shop_id: '123', shop_no: target.shopNo, tid, refund_no: item.refundNo, buyer_nick: 'CISME-' + tid,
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
    await pushWdtAftersale(call, item, target.shopNo);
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
      await expect(pushWdtAftersale(call, item, target.shopNo)).rejects.toMatchObject({ code: 'WDT_AFTERSALE_UNCONFIRMED' });
      expect(call).toHaveBeenCalledOnce();
    }
  });
});

const receiptFixture = async () => {
  const item = await load(returning);
  const returned = {platform_id: 127, tid, oid: tid + '-1', spec_no:'TEST-1', order_id:'501',
    src_no:item.refundNo,refund_num:'2.0000',stockin_num:'2.0000'};
  const refund = {
    refund_order_list: [returned],
    refund_id: '2768505661460316165', refund_no: 'RT01', src_no: item.refundNo, tid, shop_id: '123', platform_id: '127',
    process_status: 80, type: 2, shop_no: target.shopNo, return_warehouse_no: 'A', return_warehouse_id: '100', stockin_status: 3
  };
  const detail = {
    rec_id: '2759193026864611334', stockin_id: '2759193026822668294', tid, oid: tid + '-1',
    src_order_detail_id:'501', num: '2.000000', spec_no: 'TEST-1', platform_id: '127', stock_type: 2
  };
  const receipt = {
    status: 80, stockin_id: detail.stockin_id, src_order_no: refund.refund_no, refund_id: refund.refund_id,
    shop_id: '123', platform_id: '127', warehouse_id:'100', warehouse_no: 'A', logistics_no: returning.return_tracking, details_list: [detail]
  };
  const call = (r = {}, s = {}) => vi.fn<WdtCall>()
    .mockResolvedValueOnce({ code: 0, total_count: 1, refunds: [{ ...refund, ...r }] })
    .mockResolvedValueOnce({ code: 0, total_count: 1, stockin_list: [{ ...receipt, ...s }] });
  return { item, call, detail, returned, receipt, refund };
};

describe('Y warehouse receipt evidence', () => {
  it('accepts a physical kit only after all paid pieces are present in the linked receipt',async()=>{
    const {call,detail,returned}=await receiptFixture();
    const kit={...trade,order_list:[
      trade.order_list[0]!,{oid:tid+'-1B1',spec_no:'TEST-2',num:2},{oid:tid+'-1B2',spec_no:'TEST-3',num:2},
      {oid:tid+'-1P1',spec_no:'TEST-TOWEL',num:1}
    ]};
    const item=await load(returning,kit);
    expect(item.lines.map(l=>l.specNo)).toEqual(['TEST-1','TEST-2','TEST-3']);
    const refund_order_list=item.lines.map((l,i)=>({...returned,oid:l.oid,spec_no:l.specNo,order_id:String(501+i)}));
    const details_list=item.lines.map((l,i)=>({...detail,oid:l.oid,spec_no:l.specNo,rec_id:String(601+i),
      src_order_detail_id:String(501+i)}));
    expect(await queryWdtReturn(call({refund_order_list},{details_list}),item,target)).toBe('received');
    expect(await queryWdtReturn(call({refund_order_list},{details_list:details_list.slice(0,2)}),item,target))
      .toBe('conflict');
    const gift={...details_list[2],oid:tid+'-1P1',spec_no:'TEST-TOWEL'};
    expect(await queryWdtReturn(call({refund_order_list},{details_list:[...details_list.slice(0,2),gift]}),item,target))
      .toBe('conflict');
  });
  it('holds unresolved courier pickups even after stock-in, preserving independent manual returns',async()=>{
    const row={id:'return-case',return_tracking:'TEST-WAYBILL',shipped_instruction_version:1};
    const pickup={instruction_version:1,waybill_code:row.return_tracking,state:'collected',provider_status:'430'};
    const guard=(rows:unknown[])=>guardWarehousePickup(pool(rows) as unknown as DbClient,row);
    for(const change of [{instruction_version:2},{waybill_code:'OTHER'},{state:'uncertain'},
      {provider_status:'530'},{provider_status:'480'},{provider_status:'500'},{provider_status:null}])
      await expect(guard([{...pickup,...change}])).rejects.toMatchObject({code:'WDT_RETURN_REVIEW'});
    await expect(guard([])).resolves.toBeUndefined();
    await expect(guard([pickup])).resolves.toBeUndefined();
    await expect(guard([{...pickup,state:'delivered',provider_status:'510'}])).resolves.toBeUndefined();
  });
  it('rejects missing and contradictory receipt, waybill and linked refund-line evidence', async () => {
    const { item, call, detail, returned } = await receiptFixture();
    expect(item.inTransit).toBe(true);
    expect((await load({...returning,state:'return_received'})).inTransit).toBe(false);
    for (const patch of [{stockin_status:undefined},{shop_no:'OTHER'},{return_warehouse_id:'101'},
      {refund_order_list:[]}, ...[{order_id:'502'},{stockin_num:1},{refund_num:3},{spec_no:'OTHER'},{src_no:'OTHER'}].map(
        change=>({refund_order_list:[{...returned,...change}]}))])
      expect(await queryWdtReturn(call(patch),item,target)).toBe('conflict');
    for (const patch of [{logistics_no:''},{warehouse_id:'101'},{platform_id:'9'},
      {details_list:[{...detail,src_order_detail_id:'502'}]}])
      expect(await queryWdtReturn(call({},patch),item,target)).toBe('conflict');
    expect(await queryWdtReturn(call({return_logistics_no:returning.return_tracking},{logistics_no:''}),item,target))
      .toBe('received');
    expect(await queryWdtReturn(call({return_logistics_no:returning.return_tracking},{logistics_no:'OTHER'}),item,target))
      .toBe('conflict');
  });

  it('accepts a split return only when stock-in details sum to the confirmed quantities',async()=>{
    const {item,detail,receipt,refund}=await receiptFixture();
    const batch=(id:string)=>({...receipt,stockin_id:id,details_list:[{...detail,stockin_id:id,rec_id:id+'5',num:'1.000000'}]});
    const read=vi.fn<WdtCall>()
      .mockResolvedValueOnce({code:0,total_count:1,refunds:[{...refund,process_status:90}]})
      .mockResolvedValueOnce({code:0,total_count:2,stockin_list:[batch('12'),batch('13')]});
    expect(await queryWdtReturn(read,item,target)).toBe('received');
  });

  it('distinguishes explicit empty Y results from ambiguous responses and failed requests',async()=>{
    const {item,refund}=await receiptFixture();
    for(const empty of [[],null]){
      expect(await queryWdtReturn(async()=>({code:0,total_count:'0',refunds:empty}),item,target)).toEqual('pending');
      const stock=vi.fn<WdtCall>().mockResolvedValueOnce({code:0,total_count:1,refunds:[refund]})
        .mockResolvedValueOnce({code:0,total_count:0,stockin_list:empty});
      expect(await queryWdtReturn(stock,item,target)).toBe('pending');
    }
    expect(await queryWdtReturn(async()=>({code:0,total_count:null,refunds:null}),item,target)).toBe('conflict');
    expect(await queryWdtReturn(async()=>({code:0,message:'failure',total_count:0,refunds:null}),item,target)).toBe('conflict');
  });
  it('checks the corresponding shop, platform, return warehouse and exact order lines without any writes', async () => {
    const { item, call } = await receiptFixture();
    const request = call();
    expect(await queryWdtReturn(request, item, target)).toEqual('received');
    expect(request.mock.calls).toEqual([
      ['refund_query', { shop_ids: '123', src_no: item.refundNo, page_no: '0', page_size: '2' }],
      ['stockin_order_query_refund', { src_order_no: 'RT01', warehouse_no: 'A', status: '80', page_no: '0', page_size: '100' }]
    ]);
    expect(await queryWdtReturn(call({}, { warehouse_no: undefined, warehouse_id: '100' }), item, target)).toEqual('received');
  });

  it('keeps distinct pending, partial and contradictory responses', async () => {
    const { item, call, detail, returned } = await receiptFixture();
    const request = call({ process_status: 60, stockin_status: 1 });
    expect(await queryWdtReturn(request, item, target)).toEqual('pending');
    expect(request).toHaveBeenCalledOnce();
    const one = { details_list: [{ ...detail, num: '1.0000' }] };
    expect(await queryWdtReturn(call({ process_status: 70, stockin_status: 2, refund_order_list:[{...returned, stockin_num:'1.0000'}] }, one), item, target)).toEqual('partial');
    expect(await queryWdtReturn(call({}, one), item, target)).toEqual('conflict');
    for (const refund of [{ src_no: 'other' }, { platform_id: 1 }, { shop_id: '124' }, { tid: 'other' },
      { process_status: 10 }, { return_warehouse_no: 'B' }, { return_logistics_no: 'other' }])
      expect(await queryWdtReturn(call(refund), item, target)).toEqual('conflict');
    for (const receipt of [{ status: 30 }, { refund_id: '1' }, { warehouse_no: 'B' }, { shop_id: '124' },
      { warehouse_no: undefined, warehouse_id: '99' }, { details_list: [detail, detail] },
      ...[{ oid: 'wrong' }, { tid: 'other' }, { spec_no: 'other' }, { num: '1.5' }, { num: 3 }].map(change =>
        ({ details_list: [{ ...detail, ...change }] }))])
      expect(await queryWdtReturn(call({}, receipt), item, target)).toEqual('conflict');
  });
});
