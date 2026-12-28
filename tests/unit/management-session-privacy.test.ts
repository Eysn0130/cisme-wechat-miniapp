import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const m=vi.hoisted(()=>({token:'operator-a',revision:1,authority:vi.fn(),order:vi.fn(),shipment:vi.fn(),request:vi.fn(),cancel:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,downloadPrivateMedia:vi.fn()}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:m.cancel,pageRead:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority,hasCapability:(p:any,c:string)=>p?.capabilities.includes(c)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',shouldReduceMotion:()=>false}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>m.revision}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({centsToYuan:(n:number)=>(n/100).toFixed(2)}));
vi.mock('../../apps/miniprogram/pages/management-order-detail/shipment',()=>({managementOrder:m.order,managementShipment:m.shipment}));
vi.mock('../../apps/miniprogram/services/orders',()=>({
  clientOperationKey:()=> 'finance-key',orderPaymentReviewLabel:()=>null,
  orderRuntimeStatus:async()=>({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,paymentAvailable:true,
    paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,isolatedMoneyOperationsAvailable:false,
    isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false})
}));

let page:any,session:typeof import('../../apps/miniprogram/services/session-rejection');
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const order={id,version:1,status:'paid',createdAt:'2026-12-20T09:00:00Z',address:null,lines:[],totalCents:9800,cashPayableCents:9800,creditTenderCents:0};
const parcel={id:'synthetic',version:1,orderId:id,logisticsState:'shipped',trackingNumber:'TEST123',
  deliveryAddress:{recipientName:'合成收件人',phone:'synthetic',province:'上海',city:'上海',district:'合成区',detail:'示例路'}};
const row={id:'refund',orderId:id,amountCents:9800,version:1};
const grant={version:1,managementAvailable:true,capabilities:['commerce.order.read','commerce.fulfillment.manage','commerce.refund.approve']};
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
const deferred=()=>{
  let resolve!:(value:any)=>void,reject!:(error:any)=>void;
  const promise=new Promise<any>((done,fail)=>{resolve=done;reject=fail;});
  return {resolve,reject,promise};
};
beforeEach(async()=>{
  vi.useFakeTimers();vi.resetModules();vi.resetAllMocks();m.token='operator-a';m.revision=1;
  vi.stubGlobal('getApp',()=>({globalData:{sessionToken:m.token,apiBaseUrl:'https://isolated.invalid'}}));
  vi.stubGlobal('wx',{navigateBack:vi.fn(),switchTab:vi.fn(),redirectTo:vi.fn(),navigateTo:vi.fn(),
    showModal:vi.fn().mockResolvedValue({confirm:true,content:'合成处理依据'}),removeStorageSync:vi.fn(),setStorageSync:vi.fn()});
  vi.stubGlobal('Page',(definition:any)=>{
    page={...definition,data:structuredClone(definition.data),setData(patch:object){Object.assign(this.data,patch);}};
  });
  m.authority.mockResolvedValue(grant);
  m.order.mockResolvedValue(order);
  m.shipment.mockResolvedValue(parcel);
  m.request.mockResolvedValue({items:[row],totalCount:2,nextCursor:'cursor'});
  session=await import('../../apps/miniprogram/services/session-rejection');
});
afterEach(()=>{
  page?.onUnload();
  vi.useRealTimers();vi.unstubAllGlobals();
});
async function mount(name:string){
  if(name==='orders')await import('../../apps/miniprogram/pages/management-order-detail/index');
  else await import('../../apps/miniprogram/pages/management-finance/index');
  page.onLoad({id});await page.onShow();await flush();
}
async function revoke(){
  const rejection={token:m.token,revision:m.revision,environment:session.requestEnvironment(),mayRedirect:false};
  m.token='';m.revision++;
  session.recordSessionRejection(rejection);
  await flush();
}
function expectNoSideEffects(){
  for(const fn of [wx.navigateBack,wx.redirectTo,wx.switchTab,wx.navigateTo,wx.setStorageSync,wx.removeStorageSync])
    expect(fn).not.toHaveBeenCalled();
}

describe.each(['orders','finance'])('management session privacy %s',name=>{
  it('clears data on a matching sibling rejection while another request is in flight',async()=>{
    await mount(name);
    const late=deferred(),abort=vi.fn();
    if(name==='orders'){
      expect(page.data.deliveryAddress.detail).toBe('示例路');
      page.caseImageRead={jobs:new Map([['media',abort]])};
      page.setData({caseReason:'合成售后原因',caseImages:[{localPath:'private'}],form:{trackingNumber:'TEST123'}});
      m.order.mockReturnValueOnce(late.promise);
    }else{
      expect(page.data.items[0].id).toBe('refund');
      page.setData({cycle:{id:'cycle'},cycleDecisionKeys:{payee:'retry-key'},actionStatus:'旧核对结果'});
      m.request.mockReturnValueOnce(late.promise);
    }
    const pending=name==='orders'?page.recheckOrder():page.loadMore();
    await revoke();
    expect(page.data.error).toBeTruthy();
    if(name==='orders'){
      expect(page.data).toMatchObject({order:null,shipment:null,deliveryAddress:null,canReadShipment:false,canDispatch:false,
        caseImages:[],caseReason:'',form:{trackingNumber:''},dispatchBusy:false,loading:false,refreshing:false});
      expect(abort).toHaveBeenCalledOnce();expect(page.refreshTimer).toBeNull();expect(m.cancel).toHaveBeenCalledWith(page);
      late.resolve({...order,version:2});
    }else{
      expect(page.data).toMatchObject({items:[],nextCursor:null,totalCount:0,cycle:null,cycleDecisionKeys:{},authority:null,
        canReadOrders:false,loadingMore:false,loading:false,moneyEnabled:false,actionStatus:'',busy:false});
      late.resolve({items:[row],nextCursor:null,totalCount:2});
    }
    await pending;
    if(name==='orders')expect(page.data.order).toBeNull();else expect(page.data.items).toEqual([]);
    expectNoSideEffects();
  });

  it('discards a rejection from a prior page lifetime without clearing a new operator',async()=>{
    await mount(name);
    const late=deferred();
    if(name==='orders')m.order.mockReturnValueOnce(late.promise);else m.request.mockReturnValueOnce(late.promise);
    const work=name==='orders'?page.recheckOrder():page.loadMore();
    page.onHide();m.token='operator-b';m.revision++;
    await page.onShow();await flush();
    late.reject({status:401,code:'AUTH_REVOKED'});
    await work;
    expect(page.data.error).toBe('');
    if(name==='orders')expect(page.data.deliveryAddress.detail).toBe('示例路');
    else expect(page.data.items[0].id).toBe('refund');
    expectNoSideEffects();
  });

  it('removes data on a rejected read after the token has already been dropped',async()=>{
    await mount(name);
    const late=deferred();
    if(name==='orders')m.order.mockReturnValueOnce(late.promise);else m.request.mockReturnValueOnce(late.promise);
    const work=name==='orders'?page.recheckOrder():page.loadMore();
    m.token='';m.revision++;late.reject({status:401,code:'AUTH_REVOKED'});
    await work;
    if(name==='orders')expect(page.data.order).toBeNull();
    else expect(page.data).toMatchObject({items:[],nextCursor:null,loadingMore:false});
    expectNoSideEffects();
  });
});

it('rechecks order privileges in place and resumes polling only after authorization',async()=>{
  m.authority.mockResolvedValueOnce({...grant,capabilities:[]});
  await mount('orders');
  expect(page.data.order).toBeNull();expect(m.order).not.toHaveBeenCalled();
  expect(page.refreshTimer).toBeNull();
  await page.load();
  expect(page.data.order.id).toBe(id);expect(page.refreshTimer).not.toBeNull();
  expectNoSideEffects();
});

it('distinguishes a finance permission denial from a self-review conflict',async()=>{
  await mount('finance');
  const input={currentTarget:{dataset:{id:'refund',decision:'approve'}}};
  m.request.mockRejectedValueOnce({status:403,code:'SELF_REVIEW_FORBIDDEN',title:'不能复核本人申请'});
  await page.decide(input);
  expect(page.data.items).toHaveLength(1);
  expect(page.data.actionError).toBe('不能复核本人申请');
  m.request.mockRejectedValueOnce({status:403,code:'CAPABILITY_REQUIRED'});
  await page.decide(input);
  expect(page.data).toMatchObject({authority:null,items:[],canReadOrders:false,errorRetryable:true,busy:false});
  expectNoSideEffects();
});

it('retains the cycle retry key on an unknown result and drops a stale confirmation before submitting',async()=>{
  await mount('finance');
  page.setData({section:'cycles',sections:[{id:'cycles'}],cycle:{id:'cycle',members:[{memberId:'payee',grossLabel:'100.00',orderCount:1}]}});
  m.request.mockRejectedValueOnce({status:503});
  await page.approveCycleMember({currentTarget:{dataset:{member:'payee'}}});
  expect(page.data.cycleDecisionKeys).toEqual({'cycle:payee':'finance-key'});
  const modal=deferred();
  vi.mocked(wx.showModal).mockImplementationOnce(()=>modal.promise);
  const work=page.prepareCycle();
  page.onHide();m.token='operator-b';m.revision++;
  await page.onShow();await flush();m.request.mockClear();
  modal.resolve({confirm:true});await work;await flush();
  expect(m.request).not.toHaveBeenCalled();
  expectNoSideEffects();
});
