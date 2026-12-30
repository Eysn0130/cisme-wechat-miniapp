import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({catalog:vi.fn(),addresses:vi.fn(),runtime:vi.fn(),quote:vi.fn(),key:vi.fn(),order:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,retainMemberSnapshot:()=>true}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogDetail:m.catalog,centsToYuan:(n:number)=>(n/100).toFixed(2)}));
vi.mock('../../apps/miniprogram/services/orders',()=>({clientOperationKey:m.key,createCheckoutQuote:m.quote,createPendingOrder:m.order,
  isolatedCreditSummary:vi.fn(),memberAddresses:m.addresses,orderRuntimeStatus:m.runtime}));
let view:any;
const sale={publicationStatus:'published',qualificationStatus:'eligible',sellability:'purchasable',purchaseEnabled:true,inStock:true};
const live={id:'sku',active:true,inStock:true,purchaseEnabled:true,availableQuantity:2,priceCents:1000};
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
 m.catalog.mockResolvedValue({...sale,variants:[{...live,availableQuantity:1}]});
 m.addresses.mockResolvedValue({enabled:true,addresses:[{id:'address',version:1,isDefault:true}]});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,
  paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
  isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 await view.load();expect(view.data.quantity).toBe(1);expect(view.data.quote).toBeNull();
 expect(view.data.error).toContain('库存已变化');
});
it.each(['unchanged','address version','address replaced','stock','price'])('binds interrupted quote retries to the original selection on %s',async change=>{
 await import('../../apps/miniprogram/pages/checkout/index');
 const sku={...live};
 const address={id:'address',version:1,isDefault:true};
 const currentAddress=change==='address replaced'?{...address,id:'another-address'}:change==='address version'?{...address,version:2}:address;
 const currentSku=change==='stock'?{...sku,availableQuantity:1}:change==='price'?{...sku,priceCents:1200}:sku;
 m.catalog.mockResolvedValue({...sale,variants:[currentSku]});
 m.addresses.mockResolvedValue({enabled:true,addresses:[currentAddress]});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,
   paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
   isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 const serverTime=new Date().toISOString(),expiresAt=new Date(Date.now()+60_000).toISOString();
 let resolveFirst!:(value:any)=>void;
 m.key.mockReturnValueOnce('original').mockReturnValueOnce('revised');
 m.quote.mockImplementationOnce(()=>new Promise(resolve=>{resolveFirst=resolve})).mockResolvedValueOnce({id:'visible',serverTime,expiresAt,item:{skuId:sku.id},quantity:currentSku.availableQuantity,unitPriceCents:currentSku.priceCents});
 view.mounted=true;view.visible=true;
 view.setData({productCode:'fixture',requestedSkuId:'sku',product:{...sale,variants:[sku]},selectedSku:sku,quantity:2,addresses:[address],selectedAddressId:address.id,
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
async function retained(){
 await import('../../apps/miniprogram/pages/checkout/index');
 const address={id:'address',version:1,isDefault:true};
 const quote={id:'old-one',item:{skuId:live.id},addressId:address.id,addressVersion:1,quantity:1,unitPriceCents:1000,creditTenderCents:0,
   serverTime:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()};
 view.mounted=true;view.visible=true;
 view.setData({productCode:'fixture',requestedSkuId:live.id,quantity:1,selectedAddressId:address.id,addresses:[address],
  product:{...sale,variants:[live]},selectedSku:live,quote,quoteView:quote,quoteKey:'old-key',totalYuan:'10.00',
  quoteClock:{expiresAtMs:Date.now()+60000,serverOffsetMs:0},runtimeEnabled:true,loading:false});
 m.addresses.mockResolvedValue({enabled:true,addresses:[address]});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,
   paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
   isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
}
it.each([
 ['unpublished',{publicationStatus:'unpublished'},{}],['blocked',{qualificationStatus:'blocked'},{}],
 ['product disabled',{purchaseEnabled:false},{}],['browse only',{sellability:'browse_only'},{}],
 ['out of stock',{sellability:'out_of_stock'},{}],['unavailable',{inStock:false},{}],
 ['SKU retired',{},{active:false}],['SKU disabled',{},{purchaseEnabled:false}],['no stock',{},{inStock:false}],
 ['zero',{},{availableQuantity:0}],['malformed',{},{availableQuantity:0.5}],['missing',{},{availableQuantity:undefined}]
] as const)('removes a retained one-item quote and blocks writes on %s',async(_,product,sku)=>{
 await retained();
 m.catalog.mockResolvedValue({...sale,...product,variants:[{...live,...sku}]});
 await view.load();
 expect(view.data).toMatchObject({selectedSku:null,quote:null,quoteView:null,quoteClock:null,quoteKey:'',totalYuan:''});
 view.selectSku({currentTarget:{dataset:{id:live.id}}});
 expect(view.data.selectedSku).toBeNull();
 await view.requestQuote();await view.confirmOrder();
 expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();
 view.onUnload();
});
it('does not silently replace the sold-out selection with the next SKU',async()=>{
 await retained();view.setData({couponId:'held-coupon',couponState:'ready'});
 m.catalog.mockResolvedValue({...sale,inStock:false,variants:[{...live,inStock:false,purchaseEnabled:false,availableQuantity:0},{...live,id:'alternate'}]});
 await view.load();expect(view.data.selectedSku).toBeNull();
 view.selectSku({currentTarget:{dataset:{id:'alternate'}}});
 expect(view.data.selectedSku.id).toBe('alternate');expect(view.data.couponId).toBe('held-coupon');
 expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();view.onUnload();
});
it('drops the retained quote after a public product disappears and never calls checkout commands',async()=>{
 await retained();m.catalog.mockRejectedValueOnce({status:404});
 await view.load();expect(view.data.quote).toBeNull();expect(view.data.syncError).toContain('不可售');
 await view.requestQuote();await view.confirmOrder();expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();view.onUnload();
});
it.each(['quote','order'])('checks visible selection again before a %s command',async(mode)=>{
 await retained();view.setData({quantity:3});
 if(mode==='quote')await view.requestQuote();else await view.confirmOrder();
 expect(view.data.quote).toBeNull();expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();view.onUnload();
});
it('rejects a stale response when the quantity changes while a quote is pending',async()=>{
 await retained();view.invalidateQuote();
 let finish!:(quote:unknown)=>void;
 m.quote.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));
 const waiting=view.requestQuote();
 view.setData({quantity:2});finish({item:{skuId:live.id},quantity:1,unitPriceCents:live.priceCents});await waiting;
 expect(view.data.quote).toBeNull();expect(view.data.busy).toBe(false);expect(m.order).not.toHaveBeenCalled();view.onUnload();
});
it('keeps server stock refusal separate from a recoverable order result',async()=>{
 await retained();view.invalidateQuote();
 m.quote.mockRejectedValueOnce({code:'INVENTORY_NOT_AVAILABLE'});
 await view.requestQuote();
 expect(view.data).toMatchObject({quote:null,quoteView:null,quoteKey:'',selectedSku:null,recoveryQuoteId:''});
 expect(view.data.syncError).toContain('库存不足');
 await view.requestQuote();await view.confirmOrder();
 expect(m.quote).toHaveBeenCalledTimes(1);expect(m.order).not.toHaveBeenCalled();view.onUnload();
});
