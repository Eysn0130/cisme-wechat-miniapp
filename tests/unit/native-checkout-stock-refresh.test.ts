import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({catalog:vi.fn(),addresses:vi.fn(),runtime:vi.fn(),quote:vi.fn(),key:vi.fn(),order:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,retainMemberSnapshot:()=>true}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogDetail:m.catalog,centsToYuan:(n:number)=>(n/100).toFixed(2)}));
vi.mock('../../apps/miniprogram/services/orders',()=>({clientOperationKey:m.key,createCheckoutQuote:m.quote,createPendingOrder:m.order,
  isolatedCreditSummary:vi.fn(),memberAddresses:m.addresses,orderRuntimeStatus:m.runtime}));
let view:any;
beforeEach(()=>{
 vi.resetModules();vi.clearAllMocks();m.key.mockReset();m.quote.mockReset();vi.useFakeTimers();
 vi.stubGlobal('getApp',()=>({globalData:{sessionToken:'owner'}}));
 vi.stubGlobal('wx',{getStorageSync:()=>''});
 vi.stubGlobal('Page',(def:any)=>{view={...def,data:structuredClone(def.data),setData(p:any){Object.assign(this.data,p);}};});
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
it('invalidates the old two-item quote when foreground stock clamps the visible quantity to one',async()=>{
 await import('../../apps/miniprogram/pages/checkout/index');
 const expires=new Date(Date.now()+60_000).toISOString(),now=new Date().toISOString();
 view.mounted=true;view.visible=true;
 view.setData({productCode:'fixture',requestedSkuId:'sku',quantity:2,selectedAddressId:'address',
  quote:{id:'old-two-items',item:{skuId:'sku'},quantity:2,addressId:'address',addressVersion:1,creditTenderCents:0,expiresAt:expires,serverTime:now},
  quoteKey:'old-quote'});
 m.catalog.mockResolvedValue({variants:[{id:'sku',active:true,availableQuantity:1,priceCents:1000}]});
 m.addresses.mockResolvedValue({enabled:true,addresses:[{id:'address',version:1,isDefault:true}]});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,
  paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
  isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 await view.load();expect(view.data.quantity).toBe(1);expect(view.data.quote).toBeNull();
 expect(view.data.error).toContain('库存已变化');
});
it.each(['unchanged','address version','address replaced','stock','price'])('binds interrupted quote retries to the original selection on %s',async change=>{
 await import('../../apps/miniprogram/pages/checkout/index');
 const sku={id:'sku',active:true,availableQuantity:2,priceCents:1000};
 const address={id:'address',version:1,isDefault:true};
 const currentAddress=change==='address replaced'?{...address,id:'another-address'}:change==='address version'?{...address,version:2}:address;
 const currentSku=change==='stock'?{...sku,availableQuantity:1}:change==='price'?{...sku,priceCents:1200}:sku;
 m.catalog.mockResolvedValue({variants:[currentSku]});
 m.addresses.mockResolvedValue({enabled:true,addresses:[currentAddress]});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,
   paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
   isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 const serverTime=new Date().toISOString(),expiresAt=new Date(Date.now()+60_000).toISOString();
 let resolveFirst!:(value:any)=>void;
 m.key.mockReturnValueOnce('original').mockReturnValueOnce('revised');
 m.quote.mockImplementationOnce(()=>new Promise(resolve=>{resolveFirst=resolve})).mockResolvedValueOnce({id:'visible',serverTime,expiresAt});
 view.mounted=true;view.visible=true;
 view.setData({productCode:'fixture',requestedSkuId:'sku',selectedSku:sku,quantity:2,addresses:[address],selectedAddressId:address.id,
  runtimeEnabled:true,loading:false,sessionToken:'owner'});
 const first=view.requestQuote();
 expect(m.quote.mock.calls[0]?.[1]).toBe('original');
 view.onHide();view.onShow();await vi.advanceTimersByTimeAsync(0);
 expect(view.data.loading).toBe(false);
 await view.requestQuote();
 expect(m.quote).toHaveBeenCalledTimes(2);
 expect(m.quote.mock.calls[1]?.[1]).toBe(change==='unchanged'?'original':'revised');
 expect(m.quote.mock.calls[1]?.[0]).toMatchObject({addressId:currentAddress.id,addressVersion:currentAddress.version,quantity:currentSku.availableQuantity});
 resolveFirst({id:'late',serverTime,expiresAt});await first;
 expect(view.data.quote.id).toBe('visible');
 expect(m.order).not.toHaveBeenCalled();
 view.onUnload();
});
