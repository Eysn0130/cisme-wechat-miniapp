import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buildWdtTrade, type WdtLine, type WdtOrder, type WdtTradeCheck } from '../../services/worker/src/wangdianTrade.js';
import { loadWdtAftersales } from '../../services/worker/src/wangdianAftersale.js';
import { cismeWdtMapping, cismeWdtProducts, cismeWdtV4Mapping, wdtKitSha256, wdtV4KitSha256 } from '../../services/worker/src/wangdianProducts.js';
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
  it.each([
    ['01',16800,[0,0,1,3,3,0],[0,0,2,3,3,0]],
    ['02',12800,[1,0,0,2,2,0],[2,0,0,2,2,0]],
    ['03',12800,[0,1,0,2,2,0],[0,2,0,2,2,0]],
    ['04',19800,[1,1,0,3,3,0],[2,2,0,3,3,0]],
    ['05',32800,[1,1,1,4,4,1],[2,2,2,4,4,1]]
  ] as const)('expands %s into verified individual warehouse products', (id,price,one,two)=>{
    expect(actual(buy(id,price).order_list)).toEqual(one);
    const trade=buy(id,price,2);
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

async function claim(trade:WdtTradeCheck,claimed:number,shipped:boolean){
  const row={id:'fixture',version:1,created_at:new Date('2026-12-31T03:00:00Z'),state:'requested',
    amount_cents:String(claimed*32800),total_cents:'65600',shipped,kind:shipped?'return_refund':'refund_only',
    lines:[{line:1,claimed,ordered:2}],return_tracking:null,return_carrier:null,channel_state:null};
  const pool={query:vi.fn().mockResolvedValue({rows:[row]})} as unknown as pg.Pool;
  const [request]=await loadWdtAftersales(pool,'123','order',trade);
  return actual(request!.lines.map(l=>({spec_no:l.specNo,num:l.num})));
}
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
  const inventory=(limits:number[])=>new Map(cismeWdtProducts.map((p,i)=>[p.specNo,limits[i]!]));
  const levels=()=>Object.keys(cismeWdtV4Mapping).map(code=>({code,stock_on_hand:8,reserved_quantity:0,pending:0}));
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
