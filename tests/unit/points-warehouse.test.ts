import {expect,it,vi} from 'vitest';
import type {DbClient} from '../../services/api/src/db';
import {isPointsWarehouseBinding,pointsBodyOnly,pointsWarehouseSeed,pointsWarehouseTid,pointsWarehouseView,publicPointsItem} from '../../services/api/src/pointsWarehouse';
import {pointsPortableRow} from '../../services/api/src/pointsPrivacy';
import {aigerongCatalog} from '../../services/api/src/aigerongCatalog';

const id='67f0354e-380b-4738-bf2f-3d5f50559d69',scope='b'.repeat(64);
const startAt='2026-12-31T00:00:00.000Z',now=new Date(startAt);
const offer={product_code:'aigerong-v4-06',sku_code:'AIGERONG_V4_06',unit_price_cents:29800};
const marker={v:1,scope,startAt,tid:pointsWarehouseTid(id),state:'queued',productCode:offer.product_code,skuCode:offer.sku_code};
function redemption(patch:Record<string,unknown>={}){
  return {id,state:'placed',created_at:now,item_snapshot:{cashPriceCents:29800,productCode:offer.product_code,wdt:{...marker,...patch}}};
}
it('enrols only the six approved, sellable recipes on creation, without querying a route for unrelated gifts',async()=>{
  const query=vi.fn().mockResolvedValue({rows:[{scope,start_at:now}]}),db={query} as unknown as DbClient;
  expect(aigerongCatalog.filter(o=>pointsBodyOnly(o.code)).map(o=>o.id)).toEqual(['01','02','03','04','05','06']);
  expect(await pointsWarehouseSeed(db,'production',id,{...offer,product_code:'old-gift'},now)).toEqual({});
  expect(query).not.toHaveBeenCalled();
  await expect(pointsWarehouseSeed(db,'production',id,{...offer,unit_price_cents:1},now)).rejects.toMatchObject({code:'POINTS_GIFT_UNAVAILABLE'});
  expect(await pointsWarehouseSeed(db,'production',id,offer,now)).toEqual({wdt:marker});
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]![1]).toEqual([now]);
  expect(marker.tid).toEqual('CP67F0354E380B4738BF2F3D5F50559D69');
});
it('preserves the exact 04 choice and never infers two identical bottles from the price',async()=>{
  const query=vi.fn().mockResolvedValue({rows:[{scope,start_at:now}]}),db={query} as unknown as DbClient;
  const pair={product_code:'aigerong-v4-04',unit_price_cents:19800};
  for(const sku_code of ['','AIGERONG_V4_04_SC','AIGERONG_V4_02'])
    await expect(pointsWarehouseSeed(db,'production',id,{...pair,sku_code},now)).rejects.toMatchObject({code:'POINTS_GIFT_UNAVAILABLE'});
  expect(query).not.toHaveBeenCalled();
  for(const sku_code of ['AIGERONG_V4_04','AIGERONG_V4_04_SS','AIGERONG_V4_04_CC']){
    const seed=await pointsWarehouseSeed(db,'production',id,{...pair,sku_code},now);
    expect(seed).toEqual({wdt:{...marker,productCode:pair.product_code,skuCode:sku_code}});
    const item_snapshot={cashPriceCents:19800,productCode:pair.product_code,...seed};
    expect(isPointsWarehouseBinding({id,created_at:now,item_snapshot},scope,startAt)).toBe(true);
  }
});
it('fails closed on absent production routing while retaining standalone fixture support',async()=>{
  const db={query:vi.fn().mockResolvedValue({rows:[]})} as unknown as DbClient;
  await expect(pointsWarehouseSeed(db,'production',id,offer,now)).rejects.toMatchObject({code:'POINTS_WAREHOUSE_UNAVAILABLE'});
  expect(await pointsWarehouseSeed(db,'test',id,offer,now)).toEqual({});
});
it('requires the exact route, time, trade number, SKU, and immutable merchandise price',()=>{
  expect(isPointsWarehouseBinding(redemption(),scope,'2026-12-31T08:00:00+08:00')).toBe(true);
  for(const patch of [{v:2},{tid:'CP'+'A'.repeat(32)},{scope:'bad-scope'},{startAt:'invalid'},{skuCode:'AIGERONG_V4_05'},{productCode:'aigerong-v4-05'}]){
    expect(isPointsWarehouseBinding(redemption(patch),scope,startAt)).toBe(false);
    expect(pointsWarehouseView(redemption(patch))).toEqual({warehouseManaged:true,canCancel:false});
  }
  expect(isPointsWarehouseBinding(redemption(),'c'.repeat(64),startAt)).toBe(false);
  expect(isPointsWarehouseBinding({...redemption(),created_at:new Date(+now-1)},scope,startAt)).toBe(false);
  expect(isPointsWarehouseBinding({...redemption(),item_snapshot:{...redemption().item_snapshot,cashPriceCents:1}},scope,startAt)).toBe(false);
});
it('reserves cancellation for truly queued or legacy unshipped redemptions',()=>{
  expect(pointsWarehouseView(redemption())).toEqual({warehouseManaged:true,canCancel:true});
  expect(pointsWarehouseView({...redemption(),item_snapshot:{}})).toEqual({warehouseManaged:false,canCancel:true});
  expect(pointsWarehouseView(redemption({expected:{}})).canCancel).toBe(false);
  for(const state of ['sending','unknown','accepted','matched','conflict','shipped','bad']){
    expect(pointsWarehouseView(redemption({state}))).toEqual({warehouseManaged:true,canCancel:false});
  }
  for(const state of ['shipped','received','return_requested','returned','cancelled'])
    expect(pointsWarehouseView({...redemption(),state}).canCancel).toBe(false);
  expect(pointsWarehouseView({...redemption(),item_snapshot:{wdt:null}})).toEqual({warehouseManaged:true,canCancel:false});
});
it('omits all private warehouse fields in member data and privacy copies',()=>{
  const raw=redemption({expected:{spec_no:'private'},actorId:'internal',approvalReference:'internal'});
  const safe=publicPointsItem(raw.item_snapshot);
  expect(safe).toEqual({cashPriceCents:29800,productCode:'aigerong-v4-06'});
  expect(raw.item_snapshot.wdt).toBeDefined();
  const copy=pointsPortableRow({} as never,{openOrderSnapshot:()=>({})} as never,'redemptions',raw);
  expect(copy.item_snapshot).toEqual(safe);
});
