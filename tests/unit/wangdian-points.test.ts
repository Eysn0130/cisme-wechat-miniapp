import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { AuthorityService } from '../../services/api/src/authority.js';
import type { DeliveryAddressService } from '../../services/api/src/deliveryAddress.js';
import { pointsWarehouseTid } from '../../services/api/src/pointsWarehouse.js';
import type { WdtCall } from '../../services/worker/src/wangdianClient.js';
import { refreshWdtInventory, wdtInventoryPlan } from '../../services/worker/src/wangdianInventory.js';
import { buildWdtPointsTrade, WdtPointsOrders } from '../../services/worker/src/wangdianPoints.js';
import { cismeWdtProducts, cismeWdtV4DoubleMapping, wdtV4KitSha256, wdtV4DoubleKitSha256, wdtV4PairKitSha256 }
  from '../../services/worker/src/wangdianProducts.js';
import { pushWdtTrade, wdtBeijingTime } from '../../services/worker/src/wangdianTrade.js';

vi.mock('../../services/api/src/db.js',()=>({
  transaction:(pool:pg.Pool,run:(db:pg.Pool)=>unknown)=>run(pool)
}));

const id='01111111-aaaa-4bbb-8000-123456789012', tid=pointsWarehouseTid(id);
const approval=wdtV4DoubleKitSha256;
const recipient={recipientName:'合成收件人',phone:'00000000000',province:'江苏省',provinceCode:'320000',nationalCode:'320000',
  city:'合成市',district:'测试区',detail:'合成地址不投递',postalCode:'',cityCode:'',districtCode:''};
function request(index:string,cashPriceCents:number,quantity=1){
  return {id,created_at:new Date(Date.now()-3600_000),sku_code:'AIGERONG_V4_'+index,product_code:'aigerong-v4-'+index,
    quantity,points_cost:quantity*123,item_snapshot:{cashPriceCents,unitPoints:123}};
}
const a=request('05',32800,2);
const trade=buildWdtPointsTrade(a,recipient,approval);
const expected={paid:trade.paid,tid,order_list:trade.order_list.map(({oid,num,spec_no})=>({oid,num,spec_no}))};
const sent=new Date(Math.floor(Date.now()/1000)*1000-10000);
const cfg={scope:'a'.repeat(64),startAt:new Date(+a.created_at-1000).toISOString(),warehouseNo:'TEST-W',warehouseId:'66',
  shopId:'123',actorId:'test',approvalReference:'test',appId:'app',merchantId:'merchant',approvedKitSha256:approval,
  carriers:{'9':{name:'合成快递',erpName:'合成快递',code:'TEST'}}};
const parcel={tid,recId:'800000004321',tradeId:'515',trackingNumber:'TEST-000000',logisticsType:'9',logisticsName:'合成快递',
  shopId:'123',shippedAt:sent.toISOString(),oids:trade.order_list.map(l=>l.oid)};
const remote={src_tids:tid,shop_id:cfg.shopId,platform_id:'127',warehouse_no:cfg.warehouseNo,warehouse_id:cfg.warehouseId,
  trade_id:parcel.tradeId,trade_no:'TEST-555',trade_status:95,refund_status:0,paid:'0.0000',consign_time:wdtBeijingTime(sent),
  logistics_no:parcel.trackingNumber,logistics_type:parcel.logisticsType,logistics_name:parcel.logisticsName,
  logistics_list:[{logistics_no:parcel.trackingNumber,parent_child_flag:0,related_logistics_no:''}],
  goods_list:trade.order_list.map(l=>({src_tid:tid,src_oid:l.oid,spec_no:l.spec_no,num:l.num}))};

function receiving(options:{remote?:Record<string,unknown>;marker?:Record<string,unknown>;duplicate?:boolean;cancelled?:boolean}={}){
  const applied=options.marker?.state==='shipped';
  const data={...a,...(applied?{carrier_code:'TEST',carrier_name:parcel.logisticsName,tracking_number:parcel.trackingNumber}:{}),
    item_snapshot:{...a.item_snapshot,productCode:a.product_code,wdt:{v:1,tid,expected,scope:cfg.scope,
    startAt:cfg.startAt,skuCode:a.sku_code,productCode:a.product_code,state:'accepted',...options.marker}}};
  const query=vi.fn(async(sql:string)=>{
    if(sql.includes('SELECT g.*'))return {rows:[data]};
    return {rows:[],rowCount:sql.includes('UNION ALL')&&options.duplicate?1:0};
  });
  const call=vi.fn<WdtCall>(async method=>{
    if(method==='trade_query')return {code:0,trades:[{...remote,...options.remote}]};
    if(method==='logistics_multi_query')return {code:0,logistics_multi_list:[]};
    if(method==='stockout_order_query_trade_cancel')return {code:0,stockout_list:options.cancelled?[{
      ...remote,status:5,src_order_no:remote.trade_no,details_list:remote.goods_list}]:[]};
    throw Error('unexpected '+method);
  });
  const worker=new WdtPointsOrders({query} as unknown as pg.Pool,cfg,call,
    {requireWithClient:vi.fn()} as unknown as AuthorityService,{} as DeliveryAddressService);
  return {worker,call,writes:()=>query.mock.calls.filter(([sql])=>/UPDATE member_points_redemption|INSERT INTO/.test(sql))};
}

describe('zero-due WDT points redemptions',()=>{
  it.each(['SS','CC'])('honours explicit %s choices only with the added grant, without gifts',kind=>{
    const pair={...request('04',19800,3),sku_code:'AIGERONG_V4_04_'+kind};
    const body=buildWdtPointsTrade(pair,recipient,wdtV4PairKitSha256);
    expect(body.order_list).toHaveLength(1);
    expect(body.order_list[0]).toMatchObject({num:6,price:'0.00',spec_no:cismeWdtProducts[kind==='SS'?0:1]!.specNo});
    expect(()=>buildWdtPointsTrade(pair,recipient,approval)).toThrow();
    expect(()=>buildWdtPointsTrade({...pair,product_code:'aigerong-v4-02'},recipient,wdtV4PairKitSha256)).toThrow();
    const original=request('04',19800,3);
    expect(buildWdtPointsTrade(original,recipient,wdtV4PairKitSha256)).toEqual(buildWdtPointsTrade(original,recipient,approval));
  });
  it.each([
    ['01',16800,[0,0,1,0,0,0]],['02',12800,[1,0,0,0,0,0]],['03',12800,[0,1,0,0,0,0]],
    ['04',19800,[1,1,0,0,0,0]],['05',32800,[1,1,1,0,0,0]],['06',29800,[0,0,2,0,0,0]]
  ] as const)('maps %s body only, including custom point costs and multiple units',(index,price,counts)=>{
    for(const n of [1,2,99]){
      const result=buildWdtPointsTrade(request(index,price,n),recipient,approval);
      expect(result.tid).toBe('CP01111111AAAA4BBB8000123456789012');
      expect(result).toMatchObject({paid:'0.00',cod_amount:'0.00',post_amount:'0.00'});
      expect(result.pay_time).toBe(result.trade_time);
      expect(JSON.stringify(result)).not.toMatch(/pay_id|pay_account|unitPoints|points_cost|member_id/);
      expect(cismeWdtProducts.map(p=>result.order_list.find(l=>l.spec_no===p.specNo)?.num??0))
        .toEqual(counts.map(v=>n*v));
      expect(result.order_list).toHaveLength(counts.filter(Boolean).length);
      for(const [i,line] of result.order_list.entries())
        expect(line).toMatchObject({oid:tid+'-'+(i+1),price:'0.00',discount:'0.00',share_discount:'0.00',adjust_amount:'0.00'});
    }
  });

  it('rejects missing approval, invalid binding, amount drift, unavailable travel kit and nonzero amounts',async()=>{
    for(const patch of [{quantity:0},{quantity:0.5},{quantity:100},{points_cost:0},{points_cost:247},
      {item_snapshot:{unitPoints:123,cashPriceCents:29800}},request('07',3990),
      {...request('02',12800),product_code:'aigerong-v4-03'}])
      expect(()=>buildWdtPointsTrade({...a,...patch},recipient,approval)).toThrow();
    expect(()=>buildWdtPointsTrade(a,recipient,'')).toThrow();
    expect(()=>buildWdtPointsTrade(request('06',29800),recipient,wdtV4KitSha256)).toThrow();
    expect(()=>buildWdtPointsTrade(a,{...recipient,province:'澳门'},approval)).toThrow();
    const call=vi.fn<WdtCall>();
    for(const patch of [{paid:'1.00'},{post_amount:'0.01'},{cod_amount:'0.01'},
      {order_list:[{...trade.order_list[0]!,price:'1.00'}]}])
      await expect(pushWdtTrade(call,cfg.shopId,{...trade,...patch})).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps full bottles reserved for points, paid and historical orders while omitting only the new gift sets',()=>{
    const map=cismeWdtV4DoubleMapping;
    const levels=Object.keys(map).map(code=>({code,stock_on_hand:0,reserved_quantity:0,pending:0}));
    const triple=levels.find(l=>l.code.endsWith('V4_05'))!, pair=levels.find(l=>l.code.endsWith('V4_06'))!;
    Object.assign(triple,{pending:3,pendingBodyOnly:2,pendingOrders:1});
    Object.assign(pair,{pending:2,pendingBodyOnly:2,pendingOrders:0});
    const run=(counts:number[])=>wdtInventoryPlan(levels,new Map(cismeWdtProducts.map((p,i)=>[p.specNo,counts[i]!])),map);
    expect(run([3,3,7,4,4,1]).warnings).toEqual(['WDT_STOCK_PENDING_DISPATCH']);
    for(const counts of [[3,3,6,4,4,1],[2,3,7,4,4,1],[3,2,7,4,4,1],[3,3,7,3,4,1],[3,3,7,4,4,0]])
      expect(run(counts).warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
    Object.assign(pair,{pendingBodyOnly:0,pendingOrders:2});
    expect(run([3,3,7,4,4,1]).warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
    Object.assign(pair,{pendingBodyOnly:3,pendingOrders:0});
    expect(run([3,3,7,4,4,1]).targets.size).toBe(0);
  });

  it('commits the claim before sending and never POSTs again after a lost response',async()=>{
    const marker={v:1,tid,scope:cfg.scope,startAt:cfg.startAt,skuCode:a.sku_code,productCode:a.product_code,state:'queued'};
    const row={...a,item_snapshot:{...a.item_snapshot,productCode:a.product_code,wdt:marker}};
    const query=vi.fn(async(sql:string,args:unknown[])=>{
      const empty={rows:[],rowCount:0};
      if(sql.includes('WITH candidate'))return (marker.state==='queued')===sql.includes("='queued'")
        ?{rows:[structuredClone(row)],rowCount:1}:empty;
      if(sql.includes('SELECT g.*'))return marker.state==='queued'?{rows:[structuredClone(row)],rowCount:1}:empty;
      if(sql.includes('member_points_gift_allocation'))return {rows:[{}],rowCount:1};
      if(sql.includes('UPDATE member_points_redemption')){
        Object.assign(marker,args[1]);
        return {rows:[],rowCount:1};
      }
      throw Error('unexpected database operation');
    });
    const call=vi.fn<WdtCall>(async method=>{
      if(method==='trade_query')return {code:0,message:'',total_count:0,trades:null};
      expect(method).toBe('trade_push');
      expect(marker).toMatchObject({state:'sending',expected});
      expect(JSON.stringify(marker)).not.toMatch(/recipient|phone|receiver|合成地址/);
      throw Error('synthetic timeout');
    });
    const worker=new WdtPointsOrders({query} as unknown as pg.Pool,cfg,call,
      {requireWithClient:vi.fn()} as unknown as AuthorityService,
      {openOrderSnapshot:()=>recipient} as unknown as DeliveryAddressService);
    await expect(worker.exportNext()).rejects.toThrow('synthetic timeout');
    expect(marker.state).toBe('unknown');
    expect(await worker.exportNext()).toBe(false);
    await expect(worker.reconcileOne()).rejects.toThrow('WDT_POINTS_REVIEW_REQUIRED');
    expect(await worker.exportNext()).toBe(false);
    expect(call.mock.calls.map(([method])=>method)).toEqual(['trade_query','trade_push','trade_query']);
    expect(JSON.stringify(query.mock.calls)).not.toContain('合成地址');
  });

  it.each(['AIGERONG_V4_06','AIGERONG_V4_04_SS','AIGERONG_V4_04_CC'])(
    'rejects a rolled-back approval when %s has stock or an outstanding points dispatch',async code=>{
    const previous=code==='AIGERONG_V4_06'?wdtV4KitSha256:wdtV4DoubleKitSha256;
    const stocks=cismeWdtProducts.map((p,i)=>({spec_no:p.specNo,warehouse_id:cfg.warehouseId,
      stock_num:99,available_num:99,modified:'2025-01-01 08:00:00',rec_id:String(i+1),defect:0}));
    for(const [stock,held] of [[0,0],[1,0],[0,1]] as const){
      const query=async(sql:string,args:unknown[])=>{
        if(sql.includes('FROM catalog_sku s JOIN catalog_inventory_level')){
          const codes=args[0] as string[];
          expect(codes).toContain(code);
          return {rows:codes.map(c=>({code:c,sku_id:c,stock_on_hand:c===code?stock:0,reserved_quantity:0}))};
        }
        if(sql.includes('FROM member_points_redemption')&&held)
          return {rows:[{sku_id:code,quantity:'1',orders:'0',body_only:'1'}]};
        return {rows:[]};
      };
      const outcome=await refreshWdtInventory({query} as unknown as pg.Pool,
        async()=>({code:0,total_count:stocks.length,stocks}),{...cfg,env:'test',approvedKitSha256:previous});
      expect(outcome.warnings).toEqual(stock||held?['WDT_STOCK_MAPPING_INCOMPLETE']:[]);
    }
  });

  it('rejects partial or changed receipts, revoked shipments, foreign shops, conflicting keys and altered projections',async()=>{
    for(const patch of [{shopId:'321'},{tid:'CS'+tid.slice(2)},{tradeId:'516'},{recId:'T516'},
      {logisticsName:'OTHER'},{trackingNumber:'OTHER-123'},{oids:[tid+'-1']},{oids:[tid+'-2',tid+'-2',tid+'-3']}]){
      const test=receiving();
      expect(await test.worker.receive({...parcel,...patch})).toBe(false);
      expect(test.writes()).toHaveLength(0);
    }
    for(const patch of [{shop_id:'321'},{paid:1},{warehouse_no:'OTHER'},{warehouse_id:'123'},{trade_status:30},
      {logistics_name:'OTHER'},{consign_time:'2026-01-01 10:00:00'},{logistics_list:[]},
      {goods_list:remote.goods_list.map(l=>({...l,num:1}))}]){
      const test=receiving({remote:patch});
      expect(await test.worker.receive(parcel)).toBe(false);
      expect(test.writes()).toHaveLength(0);
    }
    for(const test of [receiving({duplicate:true}),receiving({cancelled:true})]){
      expect(await test.worker.receive(parcel)).toBe(false);
      expect(test.writes()).toHaveLength(0);
    }
    for(const marker of [{expected:{...expected,order_list:[]}},{scope:'b'.repeat(64)},{skuCode:'AIGERONG_V4_06'}]){
      const test=receiving({marker});
      await expect(test.worker.receive(parcel)).rejects.toThrow('WDT_POINTS_INVALID');
      expect(test.call).not.toHaveBeenCalled();
    }
  });

  it('commits the redemption and its event only after the complete single-parcel review',async()=>{
    const test=receiving();
    expect(await test.worker.receive(parcel)).toBe(true);
    expect(test.call.mock.calls.map(([method])=>method)).toEqual([
      'trade_query','logistics_multi_query','stockout_order_query_trade_cancel']);
    expect(test.writes()).toHaveLength(2);
  });

  it('allows only a matching replay or a one-time direct-to-queue receipt upgrade',async()=>{
    const marker={state:'shipped',tradeId:parcel.tradeId,recId:parcel.recId,shippedAt:parcel.shippedAt,logisticsType:'9'};
    const same=receiving({marker});
    expect(await same.worker.receive(parcel)).toBe(true);
    expect(same.writes()).toHaveLength(0);
    const recovered=receiving({marker:{...marker,recId:'T'+parcel.tradeId}});
    expect(await recovered.worker.receive(parcel)).toBe(true);
    expect(recovered.writes()).toHaveLength(1);
    expect(recovered.writes()[0]![0]).not.toContain('version=version+1');
    for(const patch of [{recId:'234'},{recId:''},{tradeId:'516'},{shippedAt:'invalid'},{logisticsType:'12'}]){
      const changed=receiving({marker:{...marker,...patch}});
      expect(await changed.worker.receive(parcel)).toBe(false);
      expect(changed.writes()).toHaveLength(0);
    }
  });
});
