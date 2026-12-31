import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@cisme/config';
import { wdtProfile, verifyWdtCarriers, wdtStockReady } from '../../services/worker/src/wangdianRuntime.js';
import { cismeWdtMapping, cismeWdtStockProducts, wdtKitSha256, wdtV4KitSha256, wdtV4DoubleKitSha256, wdtV4PairKitSha256, approvedV4Mapping } from '../../services/worker/src/wangdianProducts.js';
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
  it('can recover a stale shop ceiling during a shortfall without releasing exports in that cycle',async()=>{
    const clean={received:1,applied:1,acknowledged:1,skipped:0,failed:0};
    const poll=vi.fn().mockResolvedValue(clean);
    const shortfall='WDT_STOCK_COMMITTED_SHORTFALL', pending='WDT_STOCK_PENDING_DISPATCH';
    expect(await wdtStockReady([shortfall],poll)).toBe(false);
    expect(await wdtStockReady([shortfall,pending],poll)).toBe(false);
    expect(poll).toHaveBeenCalledTimes(2);
    for(const warning of ['WDT_STOCK_CONFLICT','WDT_STOCK_INCOMPLETE','WDT_STOCK_MAPPING_INCOMPLETE','unexpected'])
      expect(await wdtStockReady([shortfall,warning],poll)).toBe(false);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(await wdtStockReady([pending],poll)).toBe(true);
    expect(await wdtStockReady([shortfall])).toBe(false);
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    try {
      expect(await wdtStockReady([],async()=>({...clean,applied:0,acknowledged:0,skipped:1}))).toBe(false);
      expect(await wdtStockReady([],async()=>({...clean,acknowledged:0,failed:1}))).toBe(false);
    } finally { warn.mockRestore(); }
  });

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

  it('allows the V4 digest without creating a new route, store or history cutoff',()=>{
    const old=profile(), upgraded=profile({approvedKitSha256:wdtV4KitSha256});
    expect(upgraded).toEqual({...old,approvedKitSha256:wdtV4KitSha256});
    const pair=profile({approvedKitSha256:wdtV4DoubleKitSha256});
    expect(pair).toEqual({...old,approvedKitSha256:wdtV4DoubleKitSha256});
    expect(approvedV4Mapping(old.approvedKitSha256)).toBeUndefined();
    expect(approvedV4Mapping(upgraded.approvedKitSha256)?.AIGERONG_V4_06).toBeUndefined();
    expect(approvedV4Mapping(pair.approvedKitSha256)?.AIGERONG_V4_06?.offer?.primaryUnits).toBe(2);
    expect(profile({approvedKitSha256:wdtV4PairKitSha256})).toEqual({...old,approvedKitSha256:wdtV4PairKitSha256});
    for(const code of ['AIGERONG_V4_04_SS','AIGERONG_V4_04_CC']){
      expect(approvedV4Mapping(pair.approvedKitSha256)?.[code]).toBeUndefined();
      expect(approvedV4Mapping(wdtV4PairKitSha256)?.[code]?.offer?.primaryUnits).toBe(2);
    }
    expect(()=>profile({approvedKitSha256:wdtV4KitSha256.slice(0,-1)})).toThrow('WDT_PROFILE_INVALID');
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
