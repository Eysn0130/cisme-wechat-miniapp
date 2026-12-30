import {it,expect,vi} from 'vitest';
import {originalTrade,originalAftersale} from '../../services/worker/src/wangdianOriginal.js';
import type {WdtAftersale} from '../../services/worker/src/wangdianAftersale.js';

const shop={shopId:'111',shopNo:'SYNTHETIC'};
const tid='CM20261230TEST00000001',oid=tid+'-1',line={oid,spec_no:'TEST-SKU',num:2};
const order={tid,paid:'100.00',order_list:[line]};
const header={tid,shop_id:111,shop_no:shop.shopNo,platform_id:127};
const detail={...line,tid,platform_id:127,status:'30',refund_status:0,num:'2.0000'};
const accepted={...header,trade_status:30,pay_status:2,paid:'100.0000',refund_status:0,goods_list:[detail]};
const call=(v:unknown)=>vi.fn(async()=>({code:0,message:'',trade_list:[v],total_count:1}));
it('checks original orders at the bound shop without accepting a missing or ambiguous acknowledgement',async()=>{
  const lookup=call(accepted);
  expect(await originalTrade(lookup,shop,tid)).toBe('exists');
  expect(await originalTrade(lookup,shop,tid,order)).toBe('accepted');
  expect(lookup).toHaveBeenCalledWith('vip_api_trade_query',expect.objectContaining({tid,shop_id:'111'}));
  expect(await originalTrade(async()=>({code:0,message:'',total_count:0,trade_list:null}),shop,tid)).toBe('missing');
  expect(await originalTrade(async()=>({code:0,message:'',error_list:[{}],total_count:0,trade_list:null}),shop,tid)).toBe('conflict');
  for(const patch of [{tid:'other'},{shop_id:'222'},{platform_id:'123'},{shop_no:'other'},{paid:'100.0001'},
    {trade_status:50},{pay_status:1},{refund_status:1},{goods_list:[]},{goods_list:[detail,detail]},
    ...[{oid:'other'},{tid:'other'},{spec_no:'other'},{num:'1.0000'},{refund_status:2}].map(row=>({goods_list:[{...detail,...row}]}))])
    expect(await originalTrade(call({...accepted,...patch}),shop,tid,order)).toBe('conflict');
});
it('binds loss recovery to the exact refund, lines, amount, time, carrier and original waybill',async()=>{
  const item:WdtAftersale={tid,shopId:shop.shopId,caseId:'test',version:2,inTransit:true,refundNo:'CA0001',type:2,status:4,
    refundTime:'2026-12-30 11:12:13',refundFee:'68.00',parcel:{name:'测试',number:'TEST123456'},
    lines:[{oid,specNo:line.spec_no,num:1}]};
  const refundLine={...detail,refund_no:item.refundNo,status:4,num:'1.00'};
  const refund={...header,refund_no:item.refundNo,type:2,status:4,refund_time:item.refundTime,
    refund_amount:'68.0000',logistics_name:'测试',logistics_no:'TEST123456',goods_list:[refundLine]};
  const lookup=call(refund);
  expect(await originalAftersale(lookup,shop,item)).toBe(true);
  expect(lookup).toHaveBeenCalledWith('vip_api_refund_query',expect.objectContaining({refund_no:item.refundNo,shop_id:'111'}));
  for(const patch of [{refund_no:'other'},{tid:'other'},{shop_id:2},{type:1},{status:5},{refund_time:''},{refund_amount:'68.01'},
    {logistics_name:''},{logistics_no:'other'},{goods_list:[{...refundLine,num:2}]},{goods_list:[{...refundLine,refund_no:'other'}]}])
    expect(await originalAftersale(call({...refund,...patch}),shop,item)).toBe(false);
});
