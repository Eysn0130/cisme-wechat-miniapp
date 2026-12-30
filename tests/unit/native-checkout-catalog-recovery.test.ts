import {readFileSync} from 'node:fs';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const m=vi.hoisted(()=>({catalog:vi.fn(),addresses:vi.fn(),runtime:vi.fn(),quote:vi.fn(),order:vi.fn(),authority:vi.fn(),management:vi.fn(),prepareShare:vi.fn()}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',shouldReduceMotion:()=>false}));
vi.mock('../../apps/miniprogram/services/share',()=>({prepareShareLink:async()=>'',prepareShareDetails:m.prepareShare,registerIncomingShare:vi.fn()}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogDetail:m.catalog,managementCatalog:m.management,centsToYuan:(n:number)=>(n/100).toFixed(2)}));
vi.mock('../../apps/miniprogram/services/orders',()=>({memberAddresses:m.addresses,orderRuntimeStatus:m.runtime,
 createCheckoutQuote:m.quote,createPendingOrder:m.order,clientOperationKey:()=> 'synthetic-operation',isolatedCreditSummary:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority',async(importOriginal)=>({...await importOriginal<object>(),authorityProjection:m.authority}));

let definition:any,app:any,wxMock:any,storage:Map<string,unknown>,pages:any[];
const ownerId='11111111-1111-4111-8111-111111111111';
const orderId='22222222-2222-4222-8222-222222222222';
const quoteId=(points=0)=>`33333333-3333-4333-8333-${String(points).padStart(12,'0')}`;
function mount(){return {...definition,data:structuredClone(definition.data),setData(patch:any,done?:()=>void){Object.assign(this.data,patch);done?.();}};}
async function checkout(query:Record<string,string>={product:'serum',sku:'sku',quantity:'2'}){
 await import('../../apps/miniprogram/pages/checkout/index');const page=mount();page.onLoad(query);page.visible=true;return page;
}
function deferred(){let resolve!:(value:any)=>void,reject!:(error:any)=>void;const promise=new Promise<any>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const product={publicationStatus:'published',qualificationStatus:'eligible',sellability:'purchasable',purchaseEnabled:true,inStock:true,variants:[{id:'sku',active:true,purchaseEnabled:true,inStock:true,availableQuantity:5,priceCents:1000}]};
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();storage=new Map();
 for(const fn of Object.values(m))fn.mockReset();
 app={globalData:{sessionToken:'member-a',privacyRightsToken:'',sessionStorageKey:'synthetic.session',apiBaseUrl:'https://synthetic.invalid'}};
 pages=[{route:'pages/checkout/index',options:{product:'serum',sku:'sku',quantity:'2'}}];
 vi.stubGlobal('getApp',()=>app);vi.stubGlobal('getCurrentPages',()=>pages);vi.stubGlobal('Page',(value:any)=>{definition=value;});
 wxMock={getStorageSync:(key:string)=>storage.get(key)||'',setStorageSync:vi.fn((key:string,value:unknown)=>storage.set(key,value)),
  removeStorageSync:vi.fn((key:string)=>storage.delete(key)),getStorageInfoSync:()=>({keys:[...storage.keys()]}),
  request:vi.fn((options:any)=>{
   if(new URL(options.url).pathname!=='/v1/me/profile')throw Error('Unexpected request: '+options.url);
   options.success({statusCode:200,data:{id:ownerId}});
   return {abort:vi.fn()};
  }),
  navigateTo:vi.fn(),navigateBack:vi.fn(),redirectTo:vi.fn(),reLaunch:vi.fn(),switchTab:vi.fn(),showToast:vi.fn(),hideShareMenu:vi.fn(),showShareMenu:vi.fn()};
 vi.stubGlobal('wx',wxMock);
 m.catalog.mockResolvedValue(product);m.addresses.mockResolvedValue({enabled:true,addresses:[{id:'address',version:1,isDefault:true}]});
 m.runtime.mockResolvedValue({version:1,scope:'disabled',currency:'CNY',orderFlowEnabled:false,paymentAvailable:false,paymentOnboarding:'IN_PROGRESS',
  isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 m.management.mockResolvedValue({items:[],nextCursor:null});
  (await import("../../apps/miniprogram/services/member-entry")).confirmMemberEntry(app.globalData.sessionToken);
});
afterEach(()=>vi.unstubAllGlobals());

it('uses the existing checkout route for a reward without reading or creating a cash order',async()=>{
 const page=await checkout({rewardVoucher:'11111111-1111-4111-8111-111111111111',from:'care'});page.onShow();
 expect(page.data).toMatchObject({rewardMode:true,rewardActive:true,rewardFromCare:true,product:null,quote:null});
 await page.confirmOrder();expect(m.catalog).not.toHaveBeenCalled();expect(m.runtime).not.toHaveBeenCalled();expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();
 page.onHide();expect(page.data.rewardActive).toBe(false);
});

describe('checkout distinguishes incomplete navigation from member authentication',()=>{
 it('recovers the back action when both navigation paths fail',async()=>{
  const page=await checkout();page.back();page.back();expect(wxMock.navigateBack).toHaveBeenCalledOnce();
  const first=wxMock.navigateBack.mock.calls[0][0];
  first.fail();const fallback=wxMock.redirectTo.mock.calls[0][0];
  expect(fallback.url).toBe('/pages/product/index?id=serum');
  fallback.fail?.();
  expect(page.data.navigating).toBe(false);
  page.back();expect(wxMock.navigateBack).toHaveBeenCalledTimes(2);
 });
 it('discards back recovery once the checkout owner has left',async()=>{
  const page=await checkout();page.back();page.onHide();
  wxMock.navigateBack.mock.calls[0][0].fail();
  expect(wxMock.redirectTo).not.toHaveBeenCalled();
 });
 it.each(['','../bad','UPPERCASE'])('does not request private or malformed public data for invalid product %j',async(code)=>{
  const page=await checkout({product:code});app.globalData.sessionToken='';page.onShow();
  expect(page.data).toMatchObject({loading:false,missingProduct:true,authenticationRequired:false,addresses:[],quote:null});
  expect(page.data.syncError).toContain('选择商品');expect(m.catalog).not.toHaveBeenCalled();expect(m.addresses).not.toHaveBeenCalled();
  expect(m.runtime).not.toHaveBeenCalled();expect(wxMock.navigateTo).not.toHaveBeenCalled();
  await page.retryLoad();expect(wxMock.switchTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:'/pages/shop/index'}));
  expect(m.order).not.toHaveBeenCalled();
 });
 it('keeps a public catalog 401 separate from a still-valid member session',async()=>{
  const page=await checkout();m.catalog.mockRejectedValue({status:401,code:'AUTH_REQUIRED',title:'Bearer session required'});
  await page.load();expect(page.data.authenticationRequired).toBe(false);expect(page.data.syncError).toContain('商品资料');
  expect(page.data.syncError).not.toContain('Bearer');expect(app.globalData.sessionToken).toBe('member-a');expect(wxMock.navigateTo).not.toHaveBeenCalled();
 });
 it.each(['AUTH_REQUIRED','AUTHENTICATION_REQUIRED'])('clears private checkout facts and offers an explicit recovery for %s',async(code)=>{
  const page=await checkout();page.setData({addresses:[{id:'private-address'}],quote:{id:'private-quote'},creditInput:'5.00',busy:false});
  m.addresses.mockImplementation(async()=>{app.globalData.sessionToken='';throw {status:401,code,title:'Bearer session required'};});
  await page.load();expect(page.data).toMatchObject({authenticationRequired:true,loading:false,busy:false,quote:null,addresses:[],creditInput:'',runtimeEnabled:false});
  expect(page.data.syncError).toContain('重新登录');expect(page.data.syncError).not.toContain('Bearer');expect(wxMock.navigateTo).not.toHaveBeenCalled();
  await page.retryLoad();await page.retryLoad();expect(wxMock.navigateTo).toHaveBeenCalledOnce();
  const api=await import('../../apps/miniprogram/services/api');
  const query=new URL('https://synthetic.invalid'+wxMock.navigateTo.mock.calls[0][0].url).searchParams;
  expect(api.consumeAuthReturnUrl(query.get('authFlow')!)).toBe('/pages/checkout/index?product=serum&sku=sku&quantity=2');
  expect(api.consumeAuthReturnUrl(query.get('authFlow')!)).toBe('/pages/home/index');
 });
 it('returns only a valid product visit on explicit re-login, without a prior member coupon or address',async()=>{
  const officerShare='a'.repeat(32),officerVisit='B-2026_abcdefghijklmn';
  for(const valid of [true,false]){
   app.globalData.sessionToken='member-a';
   const page=await checkout({product:'serum',sku:'sku',quantity:'2',coupon:orderId,officerShare,officerVisit:valid?officerVisit:officerVisit+'&x'});
   page.setData({couponId:orderId,addresses:[{id:'prior-address'}]});
   app.globalData.sessionToken='';page.showLoginRequired();await page.retryLoad();
   const api=await import('../../apps/miniprogram/services/api');
   const q=new URL('https://synthetic.invalid'+wxMock.navigateTo.mock.calls.at(-1)[0].url).searchParams;
   expect(api.consumeAuthReturnUrl(q.get('authFlow')!)).toBe('/pages/checkout/index?product=serum&sku=sku&quantity=2'+
    (valid?'&officerShare='+officerShare+'&officerVisit='+officerVisit:''));
   api.cancelAuthentication();page.onHide();
  }
 });
 it('honours cancellation on return, then permits an explicit fresh login',async()=>{
  const page=await checkout();app.globalData.sessionToken='';page.showLoginRequired();await page.retryLoad();
  const api=await import('../../apps/miniprogram/services/api');
  const query=new URL('https://synthetic.invalid'+wxMock.navigateTo.mock.calls[0][0].url).searchParams;
  api.cancelAuthentication(query.get('authFlow')!);api.suppressAuthenticationRedirectOnce('/pages/checkout/index');
  page.onShow();expect(wxMock.navigateTo).toHaveBeenCalledOnce();expect(page.data.loading).toBe(false);
  await page.retryLoad();expect(wxMock.navigateTo).toHaveBeenCalledTimes(2);expect(m.catalog).not.toHaveBeenCalled();
 });
 it.each(['hidden','other-member'])('does not apply a delayed auth failure to a %s page',async(change)=>{
  const page=await checkout();const read=deferred();m.addresses.mockReturnValue(read.promise);const pending=page.load();
  await vi.waitFor(()=>expect(m.addresses).toHaveBeenCalledOnce());
  if(change==='hidden')page.onHide();else app.globalData.sessionToken='member-b';
  read.reject({status:401,code:'AUTH_REQUIRED'});await pending;expect(page.data.authenticationRequired).toBe(false);expect(wxMock.navigateTo).not.toHaveBeenCalled();
 });
 it('does not let an older load auth error replace the latest completed projection',async()=>{
  const page=await checkout();const old=deferred();m.addresses.mockReturnValueOnce(old.promise);
  const pending=page.load();await vi.waitFor(()=>expect(m.addresses).toHaveBeenCalledOnce());
  await page.load();expect(page.data.addresses).toHaveLength(1);
  old.reject({status:401,code:'AUTH_REQUIRED'});await pending;
  expect(page.data).toMatchObject({authenticationRequired:false,loading:false,syncError:''});expect(page.data.addresses).toHaveLength(1);
 });
 it.each(['quote','order'])('recovers a private %s 401 without leaving a busy or reusable quote',async(action)=>{
  const page=await checkout();page.setData({loading:false,runtimeEnabled:true,product,selectedSku:product.variants[0],addresses:[{id:'address',version:1}],selectedAddressId:'address'});
  const rejected=async()=>{app.globalData.sessionToken='';throw {status:401,code:'AUTH_REQUIRED',title:'Bearer session required'};};
  if(action==='quote'){m.quote.mockImplementation(rejected);await page.requestQuote();}
  else {page.setData({quote:{id:quoteId(),item:{skuId:'sku'},quantity:2,unitPriceCents:1000,expiresAt:new Date(Date.now()+60000).toISOString(),serverTime:new Date().toISOString()}});m.order.mockImplementation(rejected);await page.confirmOrder();}
  expect(page.data).toMatchObject({authenticationRequired:true,busy:false,quote:null,addresses:[],runtimeEnabled:false});
  expect(page.data.syncError).toContain('重新登录');
 });
 it('retains the disabled commerce capability after normal loading and retry',async()=>{
  const page=await checkout();await page.load();await page.retryLoad();expect(page.data).toMatchObject({loading:false,runtimeEnabled:false,authenticationRequired:false});
  await page.requestQuote();expect(m.quote).not.toHaveBeenCalled();expect(m.order).not.toHaveBeenCalled();
 });
});

describe('explicit checkout points choice uses only a freshly confirmed server quote',()=>{
 function quote(points=0,maximum:number|undefined=850){return {id:quoteId(points),pointsSpent:points,pointsMaximum:maximum,
  subtotalCents:2000,memberDiscountCents:points,shippingCents:0,totalCents:2000-points,
  creditTenderCents:0,cashPayableCents:2000-points,quantity:2,unitPriceCents:1000,addressId:'address',addressVersion:1,item:{skuId:'sku'},
  expiresAt:new Date(Date.now()+60000).toISOString(),serverTime:new Date().toISOString()};}
 async function ready(){const page=await checkout();await page.load();page.setData({runtimeEnabled:true});
  m.quote.mockImplementation(async(body:any)=>quote(body.points??0));await page.requestQuote();return page;}
 const choose=(value:string)=>({detail:{value}});
 async function settled(page:any){await vi.waitFor(()=>expect(page.data.busy).toBe(false));}
 afterEach(()=>vi.clearAllTimers());
 it('masks stored phone numbers only in checkout and quotes the exact address even for matching phone suffixes',async()=>{
  const book=[{id:'other',version:3,phone:'+86 138-0000-1357'},{id:'address',version:1,phone:'13811111357',isDefault:true}];
  const source=structuredClone(book);
  m.addresses.mockResolvedValueOnce({enabled:true,addresses:book});
  const page=await ready();
  expect(book).toEqual(source);
  expect(page.data.addresses.map((a:any)=>a.phoneLabel)).toEqual(['138****1357','138****1357']);
  for(const entry of page.data.addresses)expect(entry).not.toHaveProperty('phone');
  expect(page.data.selectedAddressId).toBe('address');
  const quoteRequest=m.quote.mock.calls[0]![0];
  expect(quoteRequest).toMatchObject({addressId:'address',addressVersion:1});
  expect(quoteRequest).not.toHaveProperty('phoneLabel');
  expect(quoteRequest).not.toHaveProperty('phone');
  expect(m.order).not.toHaveBeenCalled();
  page.onUnload();
 });
 it('defaults to no points and reprices each explicit choice without creating an order',async()=>{
  const page=await ready();expect(m.quote.mock.calls[0]![0]).not.toHaveProperty('points');
  expect(page.data).toMatchObject({pointsInput:0,pointsMaximum:850,totalYuan:'20.00'});
  page.selectPoints(choose('use'));await settled(page);
  expect(m.quote.mock.calls[1]![0]).toMatchObject({points:850});expect(page.data).toMatchObject({pointsInput:850,totalYuan:'11.50'});
  page.selectPoints(choose('none'));await settled(page);
  expect(m.quote.mock.calls[2]![0]).not.toHaveProperty('points');expect(page.data).toMatchObject({pointsInput:0,totalYuan:'20.00'});
  expect(m.order).not.toHaveBeenCalled();page.onUnload();
 });
 it('clears the previous payable amount while repricing, blocks repeated input and then submits the latest quote',async()=>{
  const page=await ready(),read=deferred();m.quote.mockReturnValueOnce(read.promise);page.selectPoints(choose('use'));
  expect(page.data).toMatchObject({busy:true,quote:null,quoteView:{id:quoteId()},totalYuan:'',pointsInput:850,pointsMaximum:850});
  page.selectPoints(choose('none'));page.increase();await page.confirmOrder();expect(m.quote).toHaveBeenCalledTimes(2);expect(m.order).not.toHaveBeenCalled();
  read.resolve(quote(850));await settled(page);m.order.mockResolvedValue({id:orderId,lines:[]});await page.confirmOrder();
  expect(m.order).toHaveBeenCalledExactlyOnceWith(quoteId(850),expect.any(String));page.onUnload();
 });
 it('releases a rolled-back referral order without replaying the same quote or blocking the next checkout',async()=>{
  const page=await ready();
  m.order.mockRejectedValueOnce({status:503,code:'SHARING_TERMS_UNAVAILABLE'});
  await page.confirmOrder();
  expect(page.data).toMatchObject({busy:false,quote:null,recoveryQuoteId:'',error:expect.stringContaining('未创建订单')});
  expect(m.order).toHaveBeenCalledOnce();
  const {pendingCheckoutQuote}=await import('../../apps/miniprogram/services/commerce-command-recovery');
  expect(await pendingCheckoutQuote(page,()=>true)).toBeNull();
  page.onUnload();
 });
 it('recovers the recorded original order from another checkout after the response is lost',async()=>{
  const first=await ready();
  m.order.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'});
  await first.confirmOrder();
  expect(first.data.recoveryQuoteId).toBe(quoteId());
  first.onUnload();
  wxMock.request.mockImplementation((options:any)=>{
   const url=new URL(options.url);
   const data=url.pathname==='/v1/me/profile'?{id:ownerId}:{
    version:1,memberId:ownerId,kind:'checkout-order',status:'recorded',
    record:{id:orderId,state:'pending_payment',productCode:'serum'}};
   if(url.pathname!=='/v1/me/profile'){
    expect(url.pathname).toBe('/v1/me/commerce/command-receipts/checkout-order');
    expect(url.searchParams.get('objectId')).toBe(quoteId());
    expect(options.header['Idempotency-Key']).toBe('synthetic-operation');
   }
   options.success({statusCode:200,data});
   return {abort:vi.fn()};
  });
  const reopened=await checkout({product:'shampoo',sku:'different-sku'});
  await reopened.load();
  expect(reopened.data.recoveryQuoteId).toBe(quoteId());
  await reopened.confirmOrder();
  expect(m.order).toHaveBeenCalledOnce();
  expect(wxMock.redirectTo).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({url:'/pages/order-detail/index?id='+orderId}));
  expect(reopened.data.recoveryQuoteId).toBe('');
  reopened.onUnload();
 });
 it.each([0,undefined])('does not infer spendable points when the server returns %j',async(maximum)=>{
  const page=await ready();m.quote.mockResolvedValueOnce({...quote(),pointsMaximum:maximum});await page.requestQuote();
  const calls=m.quote.mock.calls.length;page.selectPoints(choose('use'));expect(m.quote).toHaveBeenCalledTimes(calls);
  expect(page.data.pointsInput).toBe(0);page.onUnload();
 });
 it.each(['POINTS_INSUFFICIENT','POINTS_DISCOUNT_UNAVAILABLE'])('leaves no spendable quote after %s and allows a fresh no-points choice',async(code)=>{
  const page=await ready();m.quote.mockRejectedValueOnce({code,title:'internal ledger details'});
  page.selectPoints(choose('use'));await settled(page);expect(page.data.quote).toBeNull();expect(page.data.quoteView).toBeNull();expect(page.data.error).toContain('积分');
  expect(page.data.error).not.toContain('internal');await page.confirmOrder();expect(m.order).not.toHaveBeenCalled();
  page.selectPoints(choose('none'));await settled(page);expect(page.data.quote.id).toBe(quoteId());page.onUnload();
 });
 it('requires a new quote after expiry or selection changes and clears private points on logout',async()=>{
  const page=await ready();page.setData({quoteExpired:true});page.selectPoints(choose('use'));expect(m.quote).toHaveBeenCalledTimes(1);
  page.refreshQuote();await settled(page);expect(page.data.pointsInput).toBe(0);
  page.selectPoints(choose('use'));await settled(page);page.increase();expect(page.data).toMatchObject({quote:null,pointsInput:0,pointsMaximum:null});
  page.setData({pointsMaximum:850,pointsInput:850});page.showLoginRequired();expect(page.data).toMatchObject({quote:null,pointsInput:0,pointsMaximum:null});page.onUnload();
 });
 it.each(['hidden','other-member'])('rejects a delayed reprice for a %s checkout',async(change)=>{
  const page=await ready(),read=deferred();m.quote.mockReturnValueOnce(read.promise);page.selectPoints(choose('use'));
  if(change==='hidden')page.onHide();else app.globalData.sessionToken='member-b';
  read.resolve(quote(850));await Promise.resolve();await Promise.resolve();
  expect(page.data.quote).toBeNull();expect(page.data.totalYuan).toBe('');expect(m.order).not.toHaveBeenCalled();page.onUnload();
 });
 it('keeps incompatible credit and unknown input from changing the selected points',async()=>{
  const page=await ready();page.selectPoints(choose('unexpected'));expect(m.quote).toHaveBeenCalledTimes(1);
  page.setData({creditInput:'1.00'});page.selectPoints(choose('use'));expect(m.quote).toHaveBeenCalledTimes(1);page.onUnload();
 });
 it('treats zero credit as no tender and still allows an explicit points choice',async()=>{
  const page=await ready();page.setData({creditInput:'0.00'});page.selectPoints(choose('use'));await settled(page);
  expect(m.quote.mock.calls[1]![0]).toMatchObject({points:850});expect(m.quote.mock.calls[1]![0]).not.toHaveProperty('creditCents');page.onUnload();
 });
});

describe('product selection, unavailable items and failed reads remain distinct',()=>{
 it.each(['','../bad'])('keeps invalid selection %j local and opens the directory without authentication',async(id)=>{
  await import('../../apps/miniprogram/pages/product/index');const page=mount();page.onLoad({id});await page.load();
  expect(page.data).toMatchObject({loading:false,item:null,errorKind:'selection',errorTitle:'先选一件商品'});
  expect(m.catalog).not.toHaveBeenCalled();expect(wxMock.navigateTo).not.toHaveBeenCalled();page.back();
  expect(wxMock.navigateBack).toHaveBeenCalledOnce();wxMock.navigateBack.mock.calls[0][0].fail();
  expect(wxMock.switchTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:'/pages/shop/index'}));expect(wxMock.navigateBack).toHaveBeenCalledOnce();
 });
 it.each([{error:{status:404,code:'CATALOG_PRODUCT_NOT_FOUND'},kind:'missing'},
  {error:new Error('offline'),kind:'load'}])('preserves $kind recovery for an actual selected product',async({error,kind})=>{
  await import('../../apps/miniprogram/pages/product/index');const page=mount();page.onLoad({id:'serum'});m.catalog.mockRejectedValue(error);await page.load();
  expect(m.catalog).toHaveBeenCalledExactlyOnceWith('serum',page);expect(page.data).toMatchObject({loading:false,item:null,errorKind:kind});
  expect(page.data.errorTitle).not.toBe('先选一件商品');expect(wxMock.navigateTo).not.toHaveBeenCalled();
 });
});

describe('catalog list permission and product creation remain separate',()=>{
 it.each(['commerce.qualification.manage','commerce.inventory.manage','commerce.product.manage'])('keeps %s list access while projecting creation separately',async(capability)=>{
  m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:[capability]});
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();await page.onShow();
  expect(m.management).toHaveBeenCalledOnce();expect(page.data.canCreate).toBe(capability==='commerce.product.manage');page.create();
  expect(wxMock.navigateTo).toHaveBeenCalledTimes(capability==='commerce.product.manage'?1:0);
 });
 it('rechecks authority on retry instead of fetching an unauthorized catalog',async()=>{
  m.authority.mockResolvedValueOnce({version:1,managementAvailable:true,capabilities:['support.read']}).mockResolvedValueOnce({version:1,managementAvailable:true,capabilities:['commerce.inventory.manage']}).mockResolvedValueOnce({version:1,managementAvailable:true,capabilities:['support.read']});
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();await page.onShow();expect(m.management).not.toHaveBeenCalled();
  await page.load();expect(m.management).toHaveBeenCalledOnce();await page.load();expect(m.management).toHaveBeenCalledOnce();
  expect(m.authority).toHaveBeenCalledTimes(3);expect(page.data).toMatchObject({items:[],canCreate:false,loading:false});
 });
 it('drops a stale permission result and prevents creation after account replacement',async()=>{
  const permission=deferred();m.authority.mockReturnValueOnce(permission.promise).mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.product.manage']});
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();const old=page.onShow();app.globalData.sessionToken='member-b';
  permission.resolve({capabilities:['commerce.product.manage']});await old;expect(m.management).not.toHaveBeenCalled();expect(page.data.canCreate).toBe(false);
  await page.onShow();expect(page.data.canCreate).toBe(true);app.globalData.sessionToken='member-c';page.create();expect(wxMock.navigateTo).not.toHaveBeenCalled();expect(page.data.canCreate).toBe(false);
 });
 it('does not restore creation from a permission response arriving after hide',async()=>{
  const permission=deferred();m.authority.mockReturnValue(permission.promise);
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();const pending=page.onShow();page.onHide();permission.resolve({capabilities:['commerce.product.manage']});await pending;
  expect(page.data.canCreate).toBe(false);expect(m.management).not.toHaveBeenCalled();page.create();expect(wxMock.navigateTo).not.toHaveBeenCalled();
 });
 it('blocks stale catalog pagination and navigation on an account change and clears its private rows',async()=>{
  m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.product.manage']});
  m.management.mockResolvedValue({items:[{productId:'qa-product',name:'合成商品',image:null,price:19800,qualificationStatus:'eligible',publicationStatus:'published'}],nextCursor:'next-page'});
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();await page.onShow();expect(page.data.items).toHaveLength(1);
  app.globalData.sessionToken='member-b';await page.loadMore();page.open({currentTarget:{dataset:{id:'qa-product'}}});
  expect(m.management).toHaveBeenCalledOnce();expect(wxMock.navigateTo).not.toHaveBeenCalled();expect(page.data).toMatchObject({items:[],nextCursor:null,canCreate:false});
 });
 it('opens only a row from the current authorized catalog and deduplicates overlapping pages',async()=>{
  const product={productId:'qa-product',name:'合成商品',image:null,price:19800,qualificationStatus:'eligible',publicationStatus:'published'};
  m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.product.manage']});
  m.management.mockResolvedValueOnce({items:[product],nextCursor:'next-page'}).mockResolvedValueOnce({items:[product,{...product,productId:'qa-two'}],nextCursor:null});
  await import('../../apps/miniprogram/pages/management-catalog/index');const page=mount();await page.onShow();await page.loadMore();
  expect(page.data.items.map((r:any)=>r.productId)).toEqual(['qa-product','qa-two']);
  page.open({currentTarget:{dataset:{id:'forged-id'}}});expect(wxMock.navigateTo).not.toHaveBeenCalled();
  page.open({currentTarget:{dataset:{id:'qa-two'}}});expect(wxMock.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management-product/index?id=qa-two'}));
 });
 it('renders only the creation action for product managers and an honest empty list otherwise',()=>{
  const source=readFileSync('apps/miniprogram/pages/management-catalog/index.wxml','utf8');
  expect(source).toContain('<button wx:if="{{canCreate}}"');expect(source).toContain('当前没有可查看的商品。');
  expect(readFileSync('apps/miniprogram/pages/checkout/index.wxml','utf8')).toContain("missingProduct?'查看商品':authenticationRequired?'重新登录' : ''");
 });
});

it('positions product details under the current header after the gallery has scrolled',async()=>{
 await import('../../apps/miniprogram/pages/product/index');
 const page=mount();page.visible=true;
 const query={
  select:vi.fn(()=>({boundingClientRect:vi.fn()})),
  selectViewport:vi.fn(()=>({scrollOffset:vi.fn()})),
  exec:(finished:(boxes:unknown[])=>void)=>finished([{bottom:120},{top:398.5},{scrollTop:510}]),
 };
 wxMock.createSelectorQuery=()=>query;
 wxMock.pageScrollTo=vi.fn();
 page.jumpAnchor({detail:{value:'details'}});
 expect(query.selectViewport).toHaveBeenCalledOnce();
 expect(wxMock.pageScrollTo).toHaveBeenCalledExactlyOnceWith({scrollTop:788.5,duration:0});
 expect(page.data.anchor).toBe('details');
});

it('uses the authorized product link and the same cover for chat and Timeline',async()=>{
 const code='aigerong-scalp-repair-essence-100',imageUrl='/pages/product/assets/product2-share.jpg';
 const reshare='b'.repeat(32),ordinary='c'.repeat(32);
 m.catalog.mockResolvedValue({id:'serum-id',code,name:'合成头皮精华',sourceKind:'admin',price:29800,
  image:null,purchaseEnabled:true,variants:[]});
 m.prepareShare.mockResolvedValue({shareId:ordinary,officerShareId:reshare});
 wxMock.showShareMenu.mockImplementation((options:any)=>options.success?.({}));
 await import('../../apps/miniprogram/pages/product/index');
 const page=mount();page.onLoad({id:code,shareTimeline:'1'});page.visible=true;
 await page.load();
 const query=`id=${code}&share_id=${ordinary}&officer_share=${reshare}`;
 expect(wxMock.showShareMenu).toHaveBeenCalledWith(expect.objectContaining({menus:['shareAppMessage','shareTimeline']}));
 expect(wxMock.showToast).toHaveBeenCalledWith(expect.objectContaining({title:expect.stringContaining('分享到朋友圈')}));
 expect(page.onShareTimeline()).toMatchObject({query,imageUrl});
 expect(page.onShareAppMessage()).toMatchObject({path:'/pages/product/index?'+query,imageUrl});
 app.globalData.sessionToken='member-b';
 expect(page.onShareTimeline()).toEqual({title:'头皮紧致修护精华液',query:'id='+code});
 page.onUnload();
});


it.each(['aigerong-moisture-shampoo-280','aigerong-scalp-repair-essence-100'])(
 'rotates the three photos for %s after three seconds and resumes after direct interaction',async code=>{
  await import('../../apps/miniprogram/pages/product/index');
  const {approvedCommerceContent}=await import('../../apps/miniprogram/pages/product/product-details');
  vi.useFakeTimers();
  try{
   const page=mount();
   page.visible=true;
   page.syncAnchor=vi.fn();
   page.present(null,approvedCommerceContent(code),'',1);
   const load=(index:number)=>page.galleryImageLoad({currentTarget:{dataset:{index,src:page.data.gallery[index].src}}});
   const finish=(current:number)=>page.galleryFinish({detail:{current}});
   load(0);
   vi.advanceTimersByTime(3000);
   expect(page.data.galleryIndex).toBe(0);
   load(1);load(2);
   vi.advanceTimersByTime(2999);
   expect(page.data.galleryIndex).toBe(0);
   vi.advanceTimersByTime(1);
   expect(page.data.galleryIndex).toBe(1);
   finish(1);
   page.galleryTouchStart();
   vi.advanceTimersByTime(6000);
   expect(page.data.galleryIndex).toBe(1);
   page.galleryChange({detail:{current:2,source:'touch'}});
   page.galleryTouchEnd();
   finish(2);
   vi.advanceTimersByTime(2999);
   expect(page.data.galleryIndex).toBe(2);
   vi.advanceTimersByTime(1);
   expect(page.data.galleryIndex).toBe(0);
   finish(0);
   vi.advanceTimersByTime(2500);
   page.selectGallery({currentTarget:{dataset:{index:0}}});
   vi.advanceTimersByTime(2999);
   expect(page.data.galleryIndex).toBe(0);
   vi.advanceTimersByTime(1);
   expect(page.data.galleryIndex).toBe(1);
   finish(1);
   page.galleryRotation.configure({inViewport:false});
   vi.advanceTimersByTime(6000);
   expect(page.data.galleryIndex).toBe(1);
   page.galleryRotation.configure({inViewport:true});
   page.onHide();
   vi.advanceTimersByTime(6000);
   expect(page.data.galleryIndex).toBe(1);
   page.onUnload();
   expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
 });

it('distinguishes an unavailable address book from a successful empty address list',async()=>{
 const page=await checkout();
 page.loadCoupons=vi.fn().mockResolvedValue(undefined);
 m.addresses.mockResolvedValueOnce({enabled:false,addresses:[]}).mockResolvedValueOnce({enabled:true,addresses:[]});
 await page.load();
 expect(page.data.syncError).toContain('收货地址暂时无法使用');
 expect(page.data.addresses).toEqual([]);
 expect(m.order).not.toHaveBeenCalled();
 await page.load();
 expect(page.data).toMatchObject({loading:false,addresses:[],syncError:''});
 const template=readFileSync('apps/miniprogram/components/checkout-addresses/template.wxml','utf8');
 expect(template).toContain('<view wx:elif="{{!loading && !syncError}}" class="state">{{addressEmptyCopy');
});
