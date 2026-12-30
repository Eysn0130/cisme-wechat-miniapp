import { describe, expect, it } from 'vitest';
import type { AppConfig } from '@cisme/config';
import { wdtProfile, verifyWdtCarriers } from '../../services/worker/src/wangdianRuntime.js';
import { cismeWdtMapping, cismeWdtStockProducts, wdtKitSha256 } from '../../services/worker/src/wangdianProducts.js';
import { wdtInventoryPlan } from '../../services/worker/src/wangdianInventory.js';

const binding={appId:'fixture-app',merchantId:'fixture-merchant'};
const config={env:'production',commerce:{fulfillment:binding}} as AppConfig;
const raw={...binding,environment:'production',mode:'live',actorId:'abcdefff-0001-4000-8111-111111111111',
  sid:'synthetic',appkey:'fake',appsecret:'fake',shopId:'111',shopName:'Test',shopNo:'TEST',warehouseId:'222',warehouseName:'Synthetic',warehouseType:3,warehouseNo:'W1',extWarehouseCode:'E1',
  startAt:'2026-12-30T00:00:00Z',expiresAt:'2027-01-01T00:00:00Z',approvalReference:'synthetic-owner',
  lowerOnly:false,routeVerified:true,approvedKitSha256:wdtKitSha256,
  carriers:{'1':{erpName:'测试快递',code:'TEST',name:'测试快递'}}};
function profile(patch:Record<string,unknown>={},env:AppConfig['env']='production'){
  return wdtProfile({...config,env},JSON.stringify({...raw,...patch}),Date.parse('2026-12-30T01:00:00Z'));
}

describe('WDT outbound activation and kit limits',()=>{
  it('binds merchant, app, shop, warehouse and reviewed kit to each live worker',()=>{
    expect(profile().scope).not.toBe(profile({shopId:'112'}).scope);
    expect(profile().scope).not.toBe(profile({warehouseNo:'W2'}).scope);
    expect(profile().scope).toBe(profile({appsecret:'rotated'}).scope);
    for(const patch of [{appId:'foreign'},{merchantId:'other'},{shopId:'0'},{warehouseType:0},{extWarehouseCode:''},
      {routeVerified:false},{approvedKitSha256:'stale'},{approvedKitSha256:undefined},{orderNumbers:[]},
      {carriers:{}},{expiresAt:raw.startAt},{mode:'observe',lowerOnly:true},{mode:'drain',lowerOnly:true},
      {environment:'test'},{interceptions:[{tid:'invalid',warehouseReceipt:'not-evidence'}]}]){
      expect(()=>profile(patch)).toThrow('WDT_PROFILE_INVALID');
    }
  });

  it('requires a single enabled type and exact carrier name before live operation',async()=>{
    const row={logistics_type:'1',logistics_name:'测试快递',status:1};
    const probe=(rows:unknown[])=>verifyWdtCarriers(async()=>({code:0,total_count:rows.length,logistics_list:rows}),raw.carriers);
    await expect(probe([row,{...row,logistics_name:'另一承运商'}])).resolves.toBeUndefined();
    for(const rows of [[],[row,row],[{...row,status:0}],[{...row,logistics_type:'2'}]]){
      await expect(probe(rows)).rejects.toThrow('WDT_CARRIER_DIRECTORY_MISMATCH');
    }
  });

  it('does not bridge production orders to test credentials or any staging identity',()=>{
    expect(()=>profile({},'staging')).toThrow();
    expect(()=>profile({},'test')).toThrow();
    expect(()=>profile({environment:'test'},'test')).toThrow();
    expect(profile({environment:'test',orderNumbers:['CM20261230123456789012']},'test').environment).toBe('test');
    expect(profile({mode:'drain',approvedKitSha256:undefined}).mode).toBe('drain');
    expect(profile({mode:'observe',routeVerified:false,carriers:{}}).mode).toBe('observe');
  });

  it('does not multiply shared gifts recursively or sell across a single depleted component',()=>{
    const levels=Object.keys(cismeWdtMapping).map(code=>({code,stock_on_hand:10,reserved_quantity:0,pending:0}));
    const available=new Map(cismeWdtStockProducts.map(v=>[v.specNo,100]));
    available.set('TEST-SPEC-6-1',2);
    const plan=wdtInventoryPlan(levels,available);
    expect([...plan.targets.values()]).toEqual([10,2]);
    available.set('TEST-SPEC-4-1',10);
    const [a,b]=[...wdtInventoryPlan(levels,available).targets.values()];
    expect(a!*2+b!*3).toBeLessThanOrEqual(10);
    available.set('TEST-SPEC-2-1',0);
    expect([...wdtInventoryPlan(levels,available).targets.values()]).toEqual([0,0]);
  });
});
