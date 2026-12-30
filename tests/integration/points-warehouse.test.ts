import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {loadConfig} from '@cisme/config';
import {resetDatabase,testPool,TEST_DATABASE_URL} from '@cisme/testkit';
import {createApp} from '../../services/api/src/server';
import {createApiGatewayStorage} from '../../services/api/src/storage';
import {transaction} from '../../services/api/src/db';
import {aigerongCatalog} from '../../services/api/src/aigerongCatalog';
import {AuthorityService} from '../../services/api/src/authority';
import {DeliveryAddressService} from '../../services/api/src/deliveryAddress';
import {PointsGiftService} from '../../services/api/src/pointsGifts';
import {activePointPolicy,grantMemberPoints} from '../../services/api/src/pointsLedger';
import {pointsPortableRow,pointsPortableSpecs} from '../../services/api/src/pointsPrivacy';
import {reconcilePointWallets} from '../../services/api/src/pointsReconciliation';
import {pointsWarehouseTid} from '../../services/api/src/pointsWarehouse';
import type {WdtCall} from '../../services/worker/src/wangdianClient';
import {refreshWdtInventory} from '../../services/worker/src/wangdianInventory';
import {WdtPointsOrders} from '../../services/worker/src/wangdianPoints';
import {cismeWdtMapping,cismeWdtStockProducts,wdtV4DoubleKitSha256} from '../../services/worker/src/wangdianProducts';
import type {WdtShipment} from '../../services/worker/src/wangdianSync';
import {wdtBeijingTime,type WdtTrade} from '../../services/worker/src/wangdianTrade';

const pool=testPool();
const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'points-warehouse-test',
  UPLOAD_TOKEN_SECRET:'points-test-upload',OBJECT_STORAGE_DRIVER:'api_gateway',ALLOW_DEV_ADAPTERS:'true',
  CONTACT_ENCRYPTION_KEY:'19'.repeat(32),CONTACT_HASH_KEY:'29'.repeat(32),COMMERCE_ORDER_FLOW_ENABLED:'true'});
const addresses=new DeliveryAddressService(pool,config),authority=new AuthorityService(pool,'test');
const service=new PointsGiftService(pool,authority,addresses,'test');
const cfg={scope:'a'.repeat(64),shopId:'123',shopNo:'SYNTHETIC',warehouseNo:'TEST-WH',warehouseId:'100',
  startAt:new Date(Date.now()-86400000).toISOString(),appId:'points-test',merchantId:'1234567890',
  approvalReference:'synthetic-points',approvedKitSha256:wdtV4DoubleKitSha256,
  carriers:{'5':{erpName:'合成圆通',code:'YTO',name:'圆通速递'}}};
const customer='/v1/me/points/redemptions',manager='/v1/management/points/redemptions';
const reason='隔离环境履约验证',manual={reason,expectedVersion:1,carrierCode:'YTO',carrierName:'圆通速递',trackingNumber:'YT00000000000000'};
type Actor={memberId:string;sessionToken:string};
let app:Awaited<ReturnType<typeof createApp>>,buyer:Actor,operator:Actor,other:Actor;
let address:{id:string;version:number},policyVersion:string;
let actorIndex=0,sequence=0;
const skus=aigerongCatalog.map(()=>randomUUID());
async function actor():Promise<Actor>{
  const r=await app.inject({method:'POST',url:'/v1/identity/dev',remoteAddress:'192.0.2.'+(++actorIndex),
    payload:{externalUserId:randomUUID(),displayName:'合成积分会员',
      consents:[{documentType:'privacy',version:'fixture-v1'},{documentType:'terms',version:'fixture-v1'}]}});
  expect(r.statusCode,r.body).toBe(200);
  return r.json();
}
async function api(a:Actor,url:string,payload?:object,status=200,key=randomUUID()){
  const r=await app.inject({url,headers:{authorization:'Bearer '+a.sessionToken,'idempotency-key':key},
    ...(payload?{method:'POST' as const,payload}:{method:'GET' as const})});
  expect(r.statusCode,r.body).toBe(status);
  expect(r.body).not.toMatch(/"wdt"|approvalReference|actorId|address_hmac|encrypted_address|nextCheckAt/);
  return r.json();
}
function request(index:number,quantity=2){
  return {skuId:skus[index]!,offerVersion:1,expectedPoints:101,policyVersion,quantity,
    addressId:address.id,addressVersion:address.version};
}
const balance=async()=>Number((await pool.query('SELECT available FROM points_projection WHERE member_id=$1',[buyer.memberId])).rows[0].available);
const stock=async(index:number)=>Number((await pool.query('SELECT stock_on_hand FROM catalog_inventory_level WHERE sku_id=$1',[skus[index]])).rows[0].stock_on_hand);
const marker=async(id:string)=>(await pool.query("SELECT item_snapshot->'wdt' AS value FROM member_points_redemption WHERE id=$1",[id])).rows[0].value;
function worker(id:string,call:WdtCall){
  return new WdtPointsOrders(pool,{...cfg,actorId:operator.memberId,orderNumbers:[pointsWarehouseTid(id)]},call,authority,addresses);
}
// A single in-memory ERP order. No network, real shipping labels or payment APIs.
function erp(){
  let trade:WdtTrade,parcel:WdtShipment,sends=0;
  const call:WdtCall=async(method,fields)=>{
    if(method==='trade_push'){
      expect(++sends).toBe(1);
      expect(fields.shop_id).toBe(cfg.shopId);
      trade=JSON.parse(fields.trade_list!)[0];
      const n=++sequence;
      parcel={recId:String(10000+n),tradeId:String(20000+n),shopId:cfg.shopId,tid:trade.tid,
        oids:trade.order_list.map(l=>l.oid),logisticsType:'5',logisticsName:'合成圆通',
        trackingNumber:'YT'+String(n).padStart(14,'0'),shippedAt:new Date(Math.floor(Date.now()/1000)*1000).toISOString()};
      return {code:0,new_count:1,chg_count:0};
    }
    if(method==='trade_query'){
      if(!trade)return {code:0,total_count:0,trades:[]};
      expect(fields.src_tid).toBe(trade.tid);
      return {code:0,total_count:1,trades:[{platform_id:127,shop_id:cfg.shopId,warehouse_id:cfg.warehouseId,
        warehouse_no:cfg.warehouseNo,src_tids:trade.tid,trade_no:'T'+parcel.tradeId,trade_id:parcel.tradeId,
        trade_status:95,refund_status:0,paid:trade.paid,logistics_type:parcel.logisticsType,logistics_name:parcel.logisticsName,
        logistics_no:parcel.trackingNumber,consign_time:wdtBeijingTime(new Date(parcel.shippedAt)),
        logistics_list:[{logistics_no:parcel.trackingNumber,related_logistics_no:'',parent_child_flag:0}],
        goods_list:trade.order_list.map(l=>({src_tid:trade.tid,src_oid:l.oid,spec_no:l.spec_no,num:l.num}))}]};
    }
    if(method==='logistics_multi_query')return {code:0,total_count:0,logistics_multi_list:[]};
    if(method==='stockout_order_query_trade_cancel')return {code:0,total_count:0,stockout_list:[]};
    throw Error('Unexpected ERP request '+method);
  };
  return {call,get trade(){return trade;},get parcel(){return parcel;},get sends(){return sends;}};
}

beforeAll(async()=>{
  await resetDatabase(pool);
  app=await createApp({pool,config,storage:createApiGatewayStorage(config)});
  buyer=await actor();operator=await actor();other=await actor();
  for(const capability of ['commerce.fulfillment.manage','commerce.product.manage','commerce.inventory.manage'])
    await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
      VALUES($1,$2,'fixture','合成积分履约验证','test','integration_fixture')`,[operator.memberId,capability]);
  address=await addresses.create(buyer.memberId,randomUUID(),{recipientName:'合成会员',phone:'13800001234',
    province:'上海市',city:'上海市',district:'浦东新区',detail:'合成测试路12号',postalCode:'200000',nationalCode:'310115',
    provinceCode:'310000',cityCode:'310100',districtCode:'310115',label:'home',isDefault:true});
  const policy=(await activePointPolicy(pool))!;
  policyVersion=policy.version;
  await transaction(pool,c=>grantMemberPoints(c,{owner:buyer.memberId,sourceType:'fixture',sourceId:randomUUID(),
    component:'base',amount:100000,policy,now:new Date()}));
  for(const [index,p] of aigerongCatalog.entries()){
    const id=randomUUID(),sku=skus[index]!;
    await pool.query(`INSERT INTO catalog_product(id,code,name,subtitle,description,source_kind,qualification_status,
      publication_status,created_by,updated_by,published_at,shopping_points_multiplier,points_discount_enabled)
      VALUES($1,$2,$3,$4,$5,'admin','eligible','published','fixture','fixture',now(),1,true)`,[id,p.code,p.name,p.subtitle,p.description]);
    await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by,points_redeemable,points_price)
      VALUES($1,$2,$3,$4,'fixture','fixture',true,101)`,[sku,id,p.sku.code,p.sku.label]);
    if(index===0)for(const code of Object.keys(cismeWdtMapping)){
      const old=randomUUID();
      await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by,active)
        VALUES($1,$2,$3,'旧规格','fixture','fixture',false)`,[old,id,code]);
      await pool.query("INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by) VALUES($1,0,'fixture')",[old]);
    }
    await pool.query("INSERT INTO catalog_price(sku_id,amount_cents,created_by,updated_by) VALUES($1,$2,'fixture','fixture')",[sku,p.sku.priceCents]);
    await pool.query("INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by) VALUES($1,$2,'fixture')",[sku,p.stockMapped?100:0]);
  }
  await pool.query('INSERT INTO commerce_wdt_route(scope,start_at) VALUES($1,$2)',[cfg.scope,cfg.startAt]);
},30_000);
afterAll(async()=>{await app?.close();await pool.end();});

it('does not admit new production redemptions without a route or backfill a legacy order on replay',async()=>{
  const key=randomUUID(),args=request(1),before=await balance(),inventory=await stock(1);
  const guarded=new PointsGiftService(pool,authority,addresses,'production');
  await pool.query('DELETE FROM commerce_wdt_route WHERE scope=$1',[cfg.scope]);
  let id:string;
  try{
    await expect(guarded.redeem(buyer.memberId,key,args)).rejects.toMatchObject({code:'POINTS_WAREHOUSE_UNAVAILABLE'});
    expect(await balance()).toBe(before);
    expect(await stock(1)).toBe(inventory);
    const legacy=await service.redeem(buyer.memberId,key,args);
    expect(legacy).toMatchObject({warehouseManaged:false,canCancel:true,replayed:false});
    id=legacy.id;
  }finally{
    await pool.query('INSERT INTO commerce_wdt_route(scope,start_at) VALUES($1,$2)',[cfg.scope,cfg.startAt]);
  }
  expect(await guarded.redeem(buyer.memberId,key,args)).toMatchObject({id,warehouseManaged:false,replayed:true});
  expect(await marker(id)).toBeNull();
  expect(await worker(id,async()=>{throw Error('Historical order queried');}).exportNext()).toBe(false);
  expect(await api(operator,manager+'/'+id+'/ship',manual)).toMatchObject({state:'shipped',warehouseManaged:false});
  expect(await balance()).toBe(before-202);
});

it('gates offers, protects queue authority and restores a cancelled redemption exactly once',async()=>{
  const offers=await api(buyer,'/v1/me/points/gifts');
  expect(offers.items).toHaveLength(6);
  for(const p of aigerongCatalog.slice(0,6))
    expect(offers.items).toContainEqual(expect.objectContaining({productCode:p.code,points:101,image:null}));
  expect((await service.managementOffers(operator.memberId)).items).toContainEqual(expect.objectContaining({
    productCode:aigerongCatalog[5].code,image:expect.stringMatching(/06\/cover\.jpg$/)}));
  expect((await api(buyer,customer,request(6),409)).code).toBe('POINTS_GIFT_UNAVAILABLE');
  await api(buyer,customer,{...request(0),wdt:{state:'queued'}},422);
  const key=randomUUID(),args=request(5),before=await balance(),inventory=await stock(5);
  const pair=await Promise.all([api(buyer,customer,args,200,key),api(buyer,customer,args,200,key)]);
  const id=pair[0].id;
  expect(pair.map(g=>g.replayed).sort()).toEqual([false,true]);
  for(const gift of pair)expect(gift).toMatchObject({id,state:'placed',warehouseManaged:true,canCancel:true,pointsCost:202,
    item:{productCode:aigerongCatalog[5].code,image:null}});
  expect(await balance()).toBe(before-202);
  expect(await stock(5)).toBe(inventory-2);
  expect((await api(buyer,customer,request(5,1),409,key)).code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await api(buyer,'/v1/me/points/commands/'+key)).toMatchObject({status:'found',record:{id,canCancel:true}});
  expect((await api(other,customer)).items).toEqual([]);
  await api(other,customer+'/'+id+'/cancel',{reason,expectedVersion:1},404);
  await api(buyer,manager+'/'+id+'/ship',manual,403);
  expect((await api(operator,manager+'/'+id+'/ship',manual,409)).code).toBe('POINTS_WAREHOUSE_MANAGED');
  const cancelKey=randomUUID();
  const cancel=()=>api(buyer,customer+'/'+id+'/cancel',{reason,expectedVersion:1},200,cancelKey);
  const w=worker(id,async method=>{
    expect(method).toBe('trade_query');
    const results=await Promise.all([cancel(),cancel()]);
    for(const r of results)expect(r).toMatchObject({state:'cancelled',canCancel:false,version:2});
    return {code:0,total_count:0,trades:[]};
  });
  expect(await w.exportNext()).toBe(false);
  expect(await balance()).toBe(before);
  expect(await stock(5)).toBe(inventory);
  const listed=(await api(buyer,'/v1/me/points/gifts')).items;
  expect(listed).toContainEqual(expect.objectContaining({skuId:skus[5],availableQuantity:inventory-2}));
  expect((await api(buyer,customer,request(5,inventory-1),409)).code).toBe('POINTS_GIFT_SOLD_OUT');
  expect(await balance()).toBe(before);
});

it('exports only the ordered 01–06 components and applies one verified parcel even across simultaneous callbacks',async()=>{
  const recipes=[[0,0,1],[1,0,0],[0,1,0],[1,1,0],[1,1,1],[0,0,2]];
  for(const [index,units] of recipes.entries()){
    const before=await balance(),inventory=await stock(index),bridge=erp(),key=randomUUID();
    const gift=await api(buyer,customer,request(index),200,key);
    const w=worker(gift.id,bridge.call);
    expect((await Promise.all([w.exportNext(),w.exportNext()])).sort()).toEqual([false,true]);
    expect(await marker(gift.id)).toMatchObject({state:'accepted',scope:cfg.scope,startAt:cfg.startAt});
    const {trade,parcel}=bridge;
    expect(trade).toMatchObject({tid:pointsWarehouseTid(gift.id),paid:'0.00',post_amount:'0.00',receiver_name:'合成会员'});
    const picks=cismeWdtStockProducts.map(p=>trade.order_list.find(l=>l.spec_no===p.specNo)?.num??0);
    expect(picks).toEqual([...units.map(n=>2*n),0,0,0]);
    expect(trade.order_list).toHaveLength(units.filter(Boolean).length);
    expect(trade.order_list.every(l=>l.price==='0.00')).toBe(true);
    expect(await w.receive({...parcel,oids:parcel.oids.slice(1)})).toBe(false);
    expect(await w.receive({...parcel,logisticsName:'其他承运商'})).toBe(false);
    expect(await w.receive({...parcel,trackingNumber:'YT99999999999999'})).toBe(false);
    expect((await api(buyer,customer+'/'+gift.id+'/cancel',{expectedVersion:1,reason},409)).code).toBe('POINTS_WAREHOUSE_LOCKED');
    expect(await Promise.all([w.receive(parcel),w.receive(parcel)])).toEqual([true,true]);
    expect(await w.exportNext()).toBe(false);
    expect(bridge.sends).toBe(1);
    const shipped={id:gift.id,state:'shipped',version:2,warehouseManaged:true,canCancel:false,
      carrierName:'圆通速递',carrierCode:'YTO',trackingNumber:parcel.trackingNumber};
    expect(await api(buyer,'/v1/me/points/commands/'+key)).toMatchObject({status:'found',record:shipped});
    expect((await api(buyer,customer)).items).toContainEqual(expect.objectContaining(shipped));
    const managed=(await api(operator,manager+'?redemptionId='+gift.id)).items;
    expect(managed).toHaveLength(1);
    expect(managed[0]).toMatchObject({...shipped,address:{recipientName:'合成会员'}});
    await api(other,customer+'/'+gift.id+'/tracking?version=2',undefined,404);
    expect(await stock(index)).toBe(inventory-2);
    expect(await balance()).toBe(before-202);
    expect((await pool.query("SELECT FROM member_points_redemption_event WHERE redemption_id=$1 AND action='ship'",[gift.id])).rowCount).toBe(1);
  }
  const sql=pointsPortableSpecs.find(s=>s.collection==='redemptions')!.sql;
  const rows=(await pool.query(sql,[buyer.memberId])).rows;
  expect(rows.some(r=>r.item_snapshot.wdt?.expected)).toBe(true);
  for(const row of rows){
    const copy=pointsPortableRow(config,addresses,'redemptions',row);
    expect(JSON.stringify(copy)).not.toMatch(/"wdt"|actorId|approvalReference|encrypted_address|address_hmac/);
  }
  expect((await pool.query('SELECT FROM commerce_order WHERE member_id=$1',[buyer.memberId])).rowCount).toBe(0);
  expect((await reconcilePointWallets(pool)).mismatches).toBe(0);
},30_000);

it('locks cancellation at remote submission, then resolves a lost response by reading back without resending',async()=>{
  const before=await balance(),inventory=await stock(4),bridge=erp();
  const gift=await api(buyer,customer,request(4)),path='/'+gift.id+'/';
  const w=worker(gift.id,async(method,fields)=>{
    const result=await bridge.call(method,fields);
    if(method==='trade_push'){
      expect((await marker(gift.id)).state).toBe('sending');
      expect((await api(buyer,customer+path+'cancel',{reason,expectedVersion:1},409)).code).toBe('POINTS_WAREHOUSE_LOCKED');
      throw Error('synthetic response lost');
    }
    return result;
  });
  await expect(w.exportNext()).rejects.toThrow('synthetic response lost');
  expect((await marker(gift.id)).state).toBe('unknown');
  expect((await api(operator,manager+path+'ship',manual,409)).code).toBe('POINTS_WAREHOUSE_MANAGED');
  expect((await api(buyer,customer+path+'cancel',{reason,expectedVersion:1},409)).code).toBe('POINTS_WAREHOUSE_LOCKED');
  expect(await w.exportNext()).toBe(false);
  expect(await w.reconcileOne()).toBe(true);
  expect(await marker(gift.id)).toMatchObject({state:'shipped',recId:'T'+bridge.parcel.tradeId});
  expect(await w.receive(bridge.parcel)).toBe(true);
  expect((await marker(gift.id)).recId).toBe(bridge.parcel.recId);
  expect(bridge.sends).toBe(1);
  expect(await balance()).toBe(before-202);
  await api(buyer,customer+path+'receive',{reason,expectedVersion:2});
  await api(buyer,customer+path+'request_return',{reason,expectedVersion:3});
  await api(other,manager+path+'return_received',{reason,expectedVersion:4},403);
  const key=randomUUID();
  for(let i=0;i<2;i++)
    expect(await api(operator,manager+path+'return_received',{reason,expectedVersion:4},200,key)).toMatchObject({state:'returned',version:5});
  expect(await w.receive(bridge.parcel)).toBe(true);
  expect(await balance()).toBe(before);
  expect(await stock(4)).toBe(inventory-2);
  expect((await reconcilePointWallets(pool)).mismatches).toBe(0);
});

it('reserves the pending double-essence bodies but no samples when reconciling a complete stock snapshot',async()=>{
  const gift=await api(buyer,customer,request(5));
  const levels=await Promise.all([0,1,2,3,4,5].map(stock));
  const samples=levels.reduce((total,count,i)=>total+count*[3,2,2,3,4,5][i]!,0);
  const essence=levels[0]!+levels[4]!+2*levels[5]!;
  const target={...cfg,env:'test' as const,actorId:operator.memberId,lowerOnly:true};
  const snapshot=(available:number,modified:string):WdtCall=>async()=>({code:0,total_count:6,
    stocks:[10000,10000,available,samples,samples,10000].map((n,i)=>({spec_no:cismeWdtStockProducts[i]!.specNo,
      warehouse_id:cfg.warehouseId,warehouse_no:cfg.warehouseNo,rec_id:'9090'+i,defect:0,modified,stock_num:'10000',available_num:n}))});
  // The two kits need four additional essence bottles. All available samples
  // have already been reserved for ordinary orders against the rest of stock.
  const full=await refreshWdtInventory(pool,snapshot(essence+4,'2025-01-01 00:00:00'),target);
  expect(full).toEqual({observed:6,lowered:0,warnings:['WDT_STOCK_PENDING_DISPATCH']});
  const short=await refreshWdtInventory(pool,snapshot(essence+3,'2025-01-01 00:00:01'),target);
  expect(short.lowered).toBe(3);
  expect(await stock(5)).toBeLessThan(levels[5]!);
  expect((await marker(gift.id)).state).toBe('queued');
});
