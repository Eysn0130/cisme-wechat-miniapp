import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';
import { queryWdtTrade } from '../../services/worker/src/wangdianTrade.js';
import { queryWdtParcelHistory } from '../../services/worker/src/wangdianParcel.js';

const target = { shopId: '127', warehouseId: '24', warehouseNo: 'WH-1' };
const tid = 'CM20261230123456789012';
const tradeNo = 'JY-SYNTHETIC-001';
const trade = { tid, paid: '198.00', order_list: [
  { oid: tid + '-1', spec_no: 'P1', num: 1 }, { oid: tid + '-1G1', spec_no: 'P2', num: 3 }
] };
const shipment = { tradeId: '9111111111111111111', trackingNumber: '000000012345',
  logisticsType: '5', shippedAt: '2026-12-30T16:00:01.000Z' };
const scope = { shop_id: target.shopId, platform_id: 127, warehouse_id: target.warehouseId, src_tids: tid };
const items = trade.order_list.map(l => ({ src_tid: tid, src_oid: l.oid, spec_no: l.spec_no, num: l.num.toFixed(4) }));
const parcel = { logistics_no: shipment.trackingNumber, related_logistics_no: '', parent_child_flag: 0 };
const system = { ...scope, trade_id: shipment.tradeId, trade_no: tradeNo, trade_status: 95,
  warehouse_no: target.warehouseNo, refund_status: 0, paid: '198.0000', goods_list: items,
  logistics_no: shipment.trackingNumber, logistics_type: shipment.logisticsType,
  consign_time: '2026-12-31 00:00:01', logistics_list: [parcel] };
const extra = { trade_no: tradeNo, trade_id: shipment.tradeId, logistics_no: shipment.trackingNumber,
  cancel_status: 0, logistics_name: '合成快递' };
const cancel = { ...scope, src_order_no: tradeNo, status: 5, stockout_id: '9123456789012345678',
  details_list: items, logistics_no: '', modified: null, consign_time: null };
const empty = { code: 0, total_count: null, stockout_list: [] };
const load = (updates = {}, multi:unknown[] = [extra], cancellations:unknown[] = []) =>
  vi.fn<WdtCall>().mockResolvedValueOnce({code:0, trades:[{...system,...updates}]})
    .mockResolvedValueOnce({code:0, total_count:String(multi.length), logistics_multi_list:multi})
    .mockResolvedValueOnce(cancellations.length ? {code:0, total_count:cancellations.length,
      stockout_list:cancellations} : empty);
const check = (call:WdtCall) => queryWdtTrade(call, target.shopId, trade, target.warehouseNo, shipment, false,
  {warehouseId:target.warehouseId});
const history = (call:WdtCall) => queryWdtParcelHistory(call, target, trade, shipment.trackingNumber, shipment.shippedAt);

describe('single-parcel ERP shipment checks',()=>{
  beforeEach(()=>{ vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-30T16:01:15Z')); });
  afterEach(()=>{ vi.useRealTimers(); });

  it('queries by the exact scoped system number and Shanghai wall clock before admitting a shipment',async()=>{
    const call=load();
    expect(await check(call)).toBe('shipped');
    expect(call.mock.calls).toEqual([
      ['trade_query',{shop_id:target.shopId,src_tid:tid}],
      ['logistics_multi_query',{trade_no:tradeNo,page_no:'0',page_size:'100'}],
      ['stockout_order_query_trade_cancel',{src_order_no:tradeNo,shop_id:target.shopId,warehouse_no:target.warehouseNo,
        start_time:'2026-12-31 00:00:01',end_time:'2026-12-31 00:01:15',page_no:'0',page_size:'100'}]
    ]);
    expect(await history(load())).toBe('clear');
    expect(await history(load({},[]))).toBe('clear');
  });

  it('detects extra parcels and unresolved waybill differences even with a single primary number',async()=>{
    const multiple=[extra,{...extra,logistics_no:'000000012346'}];
    expect(await check(load({},multiple))).toBe('conflict');
    expect(await history(load({},multiple))).toBe('multiple');
    expect(await check(load({logistics_id:'100'},[{...extra,logistics_id:'101'}]))).toBe('conflict');
    expect(await check(load({logistics_list:[{...parcel,cancel_status:1}]}))).toBe('conflict');
    for(const patch of [{trade_no:'OTHER'},{trade_id:'9'},{shop_id:'321'},{warehouse_id:'9'},
      {cancel_status:1},{logistics_no:'12345'},{trade_id:9111111111111111111}]){
      expect(await history(load({},[{...extra,...patch}]))).toBe('conflict');
    }
  });

  it('accepts decimal Y payments but not a changed amount or a coerced value',async()=>{
    const paid = { ...trade, paid:'197.98' };
    for(const [amount,state] of [[197.98,'clear'],['197.9800','clear'],[197.99,'conflict'],[['197.98'],'conflict']] as const) {
      const actual=await queryWdtParcelHistory(load({paid:amount}),target,paid,shipment.trackingNumber,shipment.shippedAt);
      expect(actual).toBe(state);
    }
  });

  it('blocks revoked shipments without inferring a replacement or issuing another command',async()=>{
    expect(await check(load({},[extra],[cancel]))).toBe('conflict');
    const call=load({trade_status:30,consign_time:null,logistics_list:[],logistics_no:''},[],[cancel]);
    expect(await history(call)).toBe('cancelled');
    expect(call.mock.calls.map(c=>c[0])).toEqual(['trade_query','logistics_multi_query','stockout_order_query_trade_cancel']);
    for(const patch of [{src_order_no:'JY-OTHER'},{status:95},{src_tids:tid+',EXTRA'},
      {shop_id:'999'},{warehouse_id:'99'},{platform_id:1},{logistics_no:'OTHER'},{details_list:[items[0],items[0]]},
      {details_list:items.slice(1)},{details_list:items.map(x=>({...x,num:'0.1'}))}]){
      expect(await history(load({},[extra],[{...cancel,...patch}]))).toBe('conflict');
    }
  });

  it('rejects crossed store, wrong warehouse and ambiguous original orders before secondary reads',async()=>{
    for(const patch of [{warehouse_no:'OTHER'},{warehouse_id:'25'},{shop_id:'other'},{trade_no:'JY-A,JY-B'},
      {trade_no:''},{trade_id:9111111111111111111},{paid:'101.00'},{src_tids:'another'},{goods_list:items.slice(1)}]){
      const call=load(patch);
      expect(await history(call)).toBe('conflict');
      expect(call).toHaveBeenCalledOnce();
    }
    expect(await history(load({consign_time:'2026-12-31 00:00:00'}))).toBe('conflict');
    expect(await history(load({logistics_no:'000000012346'}))).toBe('conflict');
    expect(await history(load({logistics_list:[{...parcel,parent_child_flag:1}]}))).toBe('conflict');
  });

  it('fails closed on null, incomplete pages, HTTP failures and silent business errors',async()=>{
    for(const answer of [{code:0,stockout_list:null,total_count:null},{code:0,stockout_list:[],total_count:1},
      {code:0,stockout_list:[],error_count:1},{code:0,stockout_list:[],message:'private error'},{code:1,stockout_list:[]}]){
      const call=vi.fn<WdtCall>().mockResolvedValueOnce({code:0,trades:[system]})
        .mockResolvedValueOnce({code:0,logistics_multi_list:[extra]}).mockResolvedValueOnce(answer);
      expect(await check(call)).toBe('conflict');
    }
    const unavailable=vi.fn<WdtCall>().mockResolvedValueOnce({code:0,trades:[system]})
      .mockRejectedValueOnce(Error('timeout'));
    await expect(check(unavailable)).rejects.toThrow('timeout');
    expect(unavailable).toHaveBeenCalledTimes(2);
  });

  it('bounds older callbacks to 72 hours and splits contiguous closed query windows',async()=>{
    vi.setSystemTime(new Date('2027-01-01T16:00:01Z'));
    const call=load().mockResolvedValueOnce(empty).mockResolvedValueOnce({code:0,stockout_list:[cancel]});
    expect(await history(call)).toBe('cancelled');
    expect(call.mock.calls.slice(2).map(([,p])=>[p.start_time,p.end_time])).toEqual([
      ['2026-12-31 00:00:01','2027-01-01 00:00:00'],['2027-01-01 00:00:01','2027-01-02 00:00:00'],
      ['2027-01-02 00:00:01','2027-01-02 00:00:01']
    ]);
    vi.setSystemTime(new Date('2027-01-02T16:00:02Z'));
    const old=load();
    expect(await history(old)).toBe('conflict');
    expect(old).toHaveBeenCalledOnce();
  });
});
