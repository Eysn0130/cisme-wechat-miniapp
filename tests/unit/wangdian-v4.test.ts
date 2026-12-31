import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildWdtTrade, type WdtLine, type WdtOrder, type WdtTradeCheck } from '../../services/worker/src/wangdianTrade.js';
import { loadWdtAftersales } from '../../services/worker/src/wangdianAftersale.js';
import {
  cismeWdtMapping, cismeWdtProducts, cismeWdtV4Mapping, cismeWdtV4DoubleMapping,
  wdtKitSha256, wdtV4KitSha256, wdtV4DoubleKitSha256, cismeWdtV4PairMapping, wdtV4PairKitSha256
} from '../../services/worker/src/wangdianProducts.js';
import { wdtInventoryPlan } from '../../services/worker/src/wangdianInventory.js';

const tid='CM20261231TEST12345678';
const receiver={recipientName:'合成测试',phone:'00000000000',province:'上海市',city:'上海市',district:'示例区',detail:'合成地址'};
function fixture(id:string, price:number, quantity=1, override:Partial<WdtLine>={}) {
  const gross=price*quantity;
  const order:WdtOrder={order_number:tid,status:'paid',currency:'CNY',created_at:new Date('2026-12-31T00:00:00Z'),
    paid_at:new Date('2026-12-31T00:05:00Z'),subtotal_cents:gross,member_discount_cents:0,coupon_discount_cents:0,
    shipping_cents:0,total_cents:gross,credit_tender_cents:0};
  const line:WdtLine={line_number:1,sku_code:'AIGERONG_V4_'+id,product_code:'aigerong-v4-'+id,product_name:'合成商品',
    unit_price_cents:price,quantity,line_subtotal_cents:gross,line_discount_cents:0,line_total_cents:gross,
    credit_tender_cents:0,...override};
  return {order,line,payment:{merchantOrderNumber:tid,payerTotalCents:gross}};
}
function buy(id:string, price:number, quantity=1, override:Partial<WdtLine>={},mapping=cismeWdtV4Mapping) {
  const {order,line,payment}=fixture(id,price,quantity,override);
  return buildWdtTrade(order,[line],receiver,mapping,payment);
}
const actual=(rows:readonly {spec_no:string;num:number}[])=>cismeWdtProducts.map(p=>
  rows.filter(r=>r.spec_no===p.specNo).reduce((q,r)=>q+r.num,0));

describe('V4 paid warehouse picks',()=>{
  it('preserves the exact synthetic five-offer grant and all six original warehouse bindings',()=>{
    // Digest of the pre-upgrade TEST-SPEC fixtures only, never a live approval.
    expect(wdtV4KitSha256).toBe('b133a208be61e0048e54d25c1f2fe2a3fc244373bc40248e315fb28e72215913');
    expect(wdtV4DoubleKitSha256).toBe('158de2f63abc06d3c322bf331628cef2577e4e0a5c91b5191e236e39916aea41');
    expect(new Set([wdtKitSha256,wdtV4KitSha256,wdtV4DoubleKitSha256,wdtV4PairKitSha256]).size).toBe(4);
    expect(cismeWdtV4PairMapping).toMatchObject(cismeWdtV4DoubleMapping);
    expect(cismeWdtProducts).toHaveLength(6);
    expect(cismeWdtV4DoubleMapping).toMatchObject(cismeWdtV4Mapping);
    expect(()=>buy('07',3990,1,{},cismeWdtV4DoubleMapping)).toThrow();
    expect(()=>buy('06',29800,1,{product_code:'aigerong-scalp-repair-essence-100'},cismeWdtV4DoubleMapping)).toThrow();
  });
  it.each(['SS','CC'])('sends two bottles per %s set plus a single gift pack per order',kind=>{
    const sku_code='AIGERONG_V4_04_'+kind;
    for(const quantity of [1,2,99]){
      const trade=buy('04',19800,quantity,{sku_code},cismeWdtV4PairMapping);
      expect(trade.paid).toBe((198*quantity).toFixed(2));
      expect(actual(trade.order_list)).toEqual([kind==='SS'?2*quantity:0,kind==='CC'?2*quantity:0,0,3,3,0]);
      expect(trade.order_list.map(r=>[r.oid,r.price,r.num])).toEqual([
        [tid+'-1','99.00',2*quantity],[tid+'-1P1','0.00',3],[tid+'-1P2','0.00',3]
      ]);
    }
    expect(()=>buy('04',19800,1,{sku_code},cismeWdtV4DoubleMapping)).toThrow();
    expect(()=>buy('02',19800,1,{sku_code},cismeWdtV4PairMapping)).toThrow();
    expect(()=>buy('04',12800,1,{sku_code},cismeWdtV4PairMapping)).toThrow();
    const {order,line,payment}=fixture('04',19800,1,{sku_code});
    const reduced=buildWdtTrade({...order,member_discount_cents:2850,coupon_discount_cents:2000,total_cents:16950},
      [{...line,line_discount_cents:2850,line_total_cents:16950}],receiver,cismeWdtV4PairMapping,
      {...payment,payerTotalCents:16750,verifiedDiscount:{paymentTotalCents:16950,discountCents:200}});
    expect(reduced.paid).toBe('167.50');
    expect(reduced.order_list[0]).toMatchObject({num:2,price:'99.00',discount:'8.50',share_discount:'22.00'});
  });
  it.each([1,2,99])('sends %d double sets as a single priced spec line plus one pair of sample lines',quantity=>{
    const trade=buy('06',29800,quantity,{},cismeWdtV4DoubleMapping);
    expect(trade.paid).toBe((298*quantity).toFixed(2));
    expect(actual(trade.order_list)).toEqual([0,0,2*quantity,5,5,0]);
    expect(trade.order_list.map(r=>[r.oid,r.price,r.num])).toEqual([
      [tid+'-1','149.00',quantity*2],[tid+'-1P1','0.00',5],[tid+'-1P2','0.00',5]
    ]);
    expect(new Set(trade.order_list.map(r=>r.spec_no)).size).toBe(3);
    expect(trade.order_list.reduce((sum,r)=>sum+Number(r.price)*r.num,0)).toEqual(298*quantity);
  });
  it('keeps all discounts at line level when a pair is split into bottles',()=>{
    const {order,line,payment}=fixture('06',29800,2);
    const trade=buildWdtTrade({...order,member_discount_cents:101,total_cents:59499},
      [{...line,line_discount_cents:101,line_total_cents:59499}],receiver,cismeWdtV4DoubleMapping,
      {...payment,payerTotalCents:59498,verifiedDiscount:{paymentTotalCents:59499,discountCents:1}});
    expect(trade.paid).toBe('594.98');
    expect(trade.order_list[0]).toMatchObject({price:'149.00',num:4,discount:'1.01',share_discount:'0.01'});
    const single=fixture('06',29800).line;
    expect(()=>buildWdtTrade(order,[single,{...single,line_number:2}],receiver,cismeWdtV4DoubleMapping,payment)).toThrow();
  });
  it.each([
    ['01',16800,[0,0,1,3,3,0],[0,0,2,3,3,0]],
    ['02',12800,[1,0,0,2,2,0],[2,0,0,2,2,0]],
    ['03',12800,[0,1,0,2,2,0],[0,2,0,2,2,0]],
    ['04',19800,[1,1,0,3,3,0],[2,2,0,3,3,0]],
    ['05',32800,[1,1,1,4,4,1],[2,2,2,4,4,1]]
  ] as const)('expands %s into verified individual warehouse products', (id,price,one,two)=>{
    expect(actual(buy(id,price).order_list)).toEqual(one);
    const trade=buy(id,price,2);
    expect(buy(id,price,2,{},cismeWdtV4DoubleMapping)).toEqual(trade);
    expect(buy(id,price,2,{},cismeWdtV4PairMapping)).toEqual(trade);
    expect(actual(trade.order_list)).toEqual(two);
    expect(trade.paid).toBe((price*2/100).toFixed(2));
    expect(trade.order_list.reduce((sum,r)=>sum+Number(r.price)*r.num,0)).toBe(price*2/100);
    expect(new Set(trade.order_list.map(r=>r.oid)).size).toBe(trade.order_list.length);
    expect(trade.order_list.map(r=>r.oid).join(',').length).toBeLessThanOrEqual(208);
    expect(trade.order_list.every(r=>cismeWdtProducts.some(p=>p.specNo===r.spec_no &&
      p.specId===r.spec_id&&p.goodsId===r.goods_id&&p.name===r.goods_name))).toBe(true);
  });
  it('retains the original legacy order promise even across a policy change',()=>{
    expect(wdtV4KitSha256).not.toEqual(wdtKitSha256);
    for(const [sku,code,price,expected] of [
      ['AIGERONG_MOISTURE_280','aigerong-moisture-shampoo-280',19800,[2,2,0,4,4,0]],
      ['AIGERONG_SCALP_ESSENCE_100','aigerong-scalp-repair-essence-100',29800,[2,2,2,6,6,2]]
    ] as const){
      const purchase=(mapping:typeof cismeWdtMapping)=>buy('00',price,2,{sku_code:sku,product_code:code},mapping);
      const legacy=purchase(cismeWdtMapping);
      expect(actual(legacy.order_list)).toEqual(expected);
      expect(purchase(cismeWdtV4Mapping)).toEqual(legacy);
    }
  });
  it('does not infer bundles from an equal price, stale profile, duplicate or missing warehouse bindings',()=>{
    expect(()=>buy('04',19800,1,{},cismeWdtMapping)).toThrow();
    expect(()=>buy('05',29800)).toThrow();
    expect(()=>buy('02',12800,1,{sku_code:'AIGERONG_V4_03'})).toThrow();
    expect(()=>buy('02',12800,1,{sku_code:'AIGERONG_MOISTURE_280'})).toThrow();
    expect(()=>buy('06',29800)).toThrow();
    expect(()=>buy('07',3990)).toThrow();
    const sku=cismeWdtV4Mapping.AIGERONG_V4_05!;
    expect(()=>buy('05',32800,1,{}, {AIGERONG_V4_05:{...sku,gifts:sku.offer!.parts}})).toThrow();
  });
  it('preserves net amount and refuses ambiguous duplicate promotional lines',()=>{
    const {order,line,payment}=fixture('05',32800,2);
    const trade=buildWdtTrade({...order,member_discount_cents:101,total_cents:65499},
      [{...line,line_discount_cents:101,line_total_cents:65499}],receiver,cismeWdtV4Mapping,
      {...payment,payerTotalCents:65498,verifiedDiscount:{paymentTotalCents:65499,discountCents:1}});
    expect(trade.paid).toBe('654.98');
    expect(trade.order_list[0]).toMatchObject({price:'328.00',num:2,discount:'1.01',share_discount:'0.01'});
    const single=fixture('05',32800).line;
    expect(()=>buildWdtTrade(order,[single,{...single,line_number:2}],receiver,cismeWdtV4Mapping,payment)).toThrow();
  });
});

async function claim(trade:WdtTradeCheck,claimed:number,shipped:boolean,product='aigerong-v4-05',sku='AIGERONG_V4_05'){
  const price=product==='aigerong-v4-04'?19800:product==='aigerong-v4-06'?29800:32800;
  const row={id:'fixture',version:1,created_at:new Date('2026-12-31T03:00:00Z'),state:'requested',
    amount_cents:String(claimed*price),total_cents:String(2*price),shipped,kind:shipped?'return_refund':'refund_only',
    lines:[{line:1,claimed,ordered:2,product,sku,price}],return_tracking:null,return_carrier:null,channel_state:null};
  const pool={query:vi.fn().mockResolvedValue({rows:[row]})} as unknown as pg.Pool;
  const [request]=await loadWdtAftersales(pool,'123','order',trade);
  return actual(request!.lines.map(l=>({spec_no:l.specNo,num:l.num})));
}
it.each([
  ['AIGERONG_V4_04',1,1],['AIGERONG_V4_04_SS',2,0],['AIGERONG_V4_04_CC',0,2]
] as const)('returns only the purchased %s bottles and intercepts gifts only on full cancellation',async(sku,s,c)=>{
  const trade=buy('04',19800,2,{sku_code:sku},cismeWdtV4PairMapping);
  const product='aigerong-v4-04';
  expect(await claim(trade,1,true,product,sku)).toEqual([s,c,0,0,0,0]);
  expect(await claim(trade,2,true,product,sku)).toEqual([2*s,2*c,0,0,0,0]);
  expect(await claim(trade,1,false,product,sku)).toEqual([s,c,0,0,0,0]);
  expect(await claim(trade,2,false,product,sku)).toEqual([2*s,2*c,0,3,3,0]);
  const wrong=sku.endsWith('SS')?'AIGERONG_V4_04_CC':'AIGERONG_V4_04_SS';
  await expect(claim(trade,1,true,product,wrong)).rejects.toThrow();
  await expect(claim(trade,1,true,'aigerong-v4-05',sku)).rejects.toThrow();
});
it('returns two bottles per selected set, rejects contradictory original line identities, and retains the other set’s gifts',async()=>{
  const trade=buy('06',29800,2,{},cismeWdtV4DoubleMapping);
  const product='aigerong-v4-06', sku='AIGERONG_V4_06';
  expect(await claim(trade,1,true,product,sku)).toEqual([0,0,2,0,0,0]);
  expect(await claim(trade,2,true,product,sku)).toEqual([0,0,4,0,0,0]);
  expect(await claim(trade,1,false,product,sku)).toEqual([0,0,2,0,0,0]);
  expect(await claim(trade,2,false,product,sku)).toEqual([0,0,4,5,5,0]);
  await expect(claim(trade,1,true,product,'AIGERONG_SCALP_ESSENCE_100')).rejects.toThrow();
  await expect(claim(trade,1,true,'aigerong-v4-05',sku)).rejects.toThrow();
  const corrupt=trade.order_list.map(r=>r.oid.endsWith('-1')?{...r,num:2}:r);
  await expect(claim({...trade,order_list:corrupt},1,true,product,sku)).rejects.toThrow();
});
it('requires all paid components on return, never gifts, and stops gifts on a full pre-shipment intercept',async()=>{
  const trade=buy('05',32800,2);
  expect(await claim(trade,1,true)).toEqual([1,1,1,0,0,0]);
  expect(await claim(trade,2,true)).toEqual([2,2,2,0,0,0]);
  expect(await claim(trade,1,false)).toEqual([1,1,1,0,0,0]);
  expect(await claim(trade,2,false)).toEqual([2,2,2,4,4,1]);
  const corrupt=trade.order_list.map(r=>r.oid.endsWith('B1')?{...r,num:3}:r);
  await expect(claim({...trade,order_list:corrupt},1,true)).rejects.toThrow();
});

describe('V4 and historical inventory share physical ceilings',()=>{
  it('charges two serum bottles for reserved and paid pairs and five sachets per committed order',()=>{
    const pair='AIGERONG_V4_06';
    const rows=Object.keys(cismeWdtV4DoubleMapping).map(code=>({code,stock_on_hand:code===pair?10:0,
      reserved_quantity:code===pair?3:0,pending:code===pair?2:0,...(code===pair?{reservedOrders:1,pendingOrders:1}:{})}));
    const plan=(bottles:number,samples:number)=>wdtInventoryPlan(rows,
      inventory([0,0,bottles,samples,samples,0]),cismeWdtV4DoubleMapping);
    expect(plan(14,100).targets.get(pair)).toBe(5);
    expect(plan(100,15).targets.get(pair)).toBe(4);
    expect(plan(9,100).warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
    expect(plan(100,9).warnings).toContain('WDT_STOCK_COMMITTED_SHORTFALL');
  });
  const inventory=(limits:number[])=>new Map(cismeWdtProducts.map((p,i)=>[p.specNo,limits[i]!]));
  const levels=()=>Object.keys(cismeWdtV4Mapping).map(code=>({code,stock_on_hand:8,reserved_quantity:0,pending:0}));
  it('shares all six material ceilings across ten offers, including grouped and body-only holds',()=>{
    const rows=Object.keys(cismeWdtV4PairMapping).map(code=>{
      const alias=code.endsWith('_SS')||code.endsWith('_CC');
      return {code,stock_on_hand:8,reserved_quantity:alias?2:0,reservedOrders:alias?1:0,
        pending:alias?3:0,pendingBodyOnly:alias?1:0,pendingOrders:alias?1:0};
    });
    for(let n=0;n<=32;n++){
      const available=inventory([10+n,10+2*n,8,12+3*n,12+n,5]);
      const plan=wdtInventoryPlan(rows,available,cismeWdtV4PairMapping);
      expect(plan.warnings).toEqual(['WDT_STOCK_PENDING_DISPATCH']);
      expect(plan.targets.size).toBe(10);
      const sold=new Map<string,number>();
      for(const row of rows){
        const sku=cismeWdtV4PairMapping[row.code]!,target=plan.targets.get(row.code)!;
        expect(target).toBeGreaterThanOrEqual(row.reserved_quantity);
        expect(target).toBeLessThanOrEqual(row.stock_on_hand);
        const bodies=target+row.pending;
        const packs=target-row.reserved_quantity+row.pendingOrders+row.reservedOrders;
        for(const part of [{specNo:sku.specNo,quantity:sku.offer?.primaryUnits??1},...(sku.offer?.parts??[])])
          sold.set(part.specNo,(sold.get(part.specNo)??0)+bodies*part.quantity);
        for(const part of sku.gifts)
          sold.set(part.specNo,(sold.get(part.specNo)??0)+packs*part.quantity);
      }
      for(const [spec,used] of sold)expect(used).toBeLessThanOrEqual(available.get(spec)!);
    }
    expect(wdtInventoryPlan(rows,inventory([9,10,8,12,12,5]),cismeWdtV4PairMapping).warnings)
      .toContain('WDT_STOCK_COMMITTED_SHORTFALL');
  });
  it('does not assign the same bottle, sachet or towel twice across seven offers',()=>{
    for (let n=1;n<=32;n++){
      const available=inventory([n,11,7,48,n*3,4]);
      const plan=wdtInventoryPlan(levels(),available,cismeWdtV4Mapping);
      expect(plan.targets.size).toBe(7);
      const sold=new Map<string,number>();
      for(const [code,units] of plan.targets){
        const sku=cismeWdtV4Mapping[code]!;
        for(const part of [{specNo:sku.specNo,quantity:1},...(sku.offer?.parts??[]),...sku.gifts]){
          sold.set(part.specNo,(sold.get(part.specNo)??0)+units*part.quantity);
        }
      }
      for(const [spec,used] of sold)expect(used).toBeLessThanOrEqual(available.get(spec)!);
    }
  });
  it('holds a single gift set per committed order and a conservative set per unsold unit',()=>{
    const code='AIGERONG_V4_05';
    const held=levels().map(l=>l.code===code?{...l,reserved_quantity:3,reservedOrders:1,pending:2,pendingOrders:1}
      :{...l,stock_on_hand:0});
    const plan=wdtInventoryPlan(held,inventory([8,8,8,16,16,4]),cismeWdtV4Mapping);
    expect(plan.warnings).toEqual(['WDT_STOCK_PENDING_DISPATCH']);
    expect(plan.targets.get(code)).toBe(5);
    const incomplete=wdtInventoryPlan(held.slice(1),inventory([8,8,8,16,16,4]),cismeWdtV4Mapping);
    expect(incomplete.targets.size).toBe(0);
  });
});
