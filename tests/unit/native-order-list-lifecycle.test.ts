import { beforeEach, describe, expect, it, vi } from "vitest";
const m=vi.hoisted(()=>({token:"member-a",request:vi.fn()}));
vi.mock("../../apps/miniprogram/services/api",()=>({request:m.request,requireMemberAccess:()=>Boolean(m.token),
 historicalCommerceToken:()=>m.token,historicalCommerceClosed:()=>false,requireHistoricalCommerceAccess:()=>Boolean(m.token),
 retainMemberSnapshot:()=>true,clearAuthenticationRedirectSuppression:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>""}));
const later=()=>{let resolve!:(x:any)=>void,reject!:(x:any)=>void;const promise=new Promise<any>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
let page:any,read:ReturnType<typeof later>,authority:ReturnType<typeof later>,aborts:Map<string,ReturnType<typeof vi.fn>>;
const item={id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",status:"paid",totalCents:1234,createdAt:"2026-09-21T00:00:00Z",orderNumber:"SYNTHETIC",lines:[{productName:"合成商品",skuLabel:"规格",quantity:1}]};
const grant={version:1,managementAvailable:true,capabilities:["commerce.order.read"]};
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();m.token="member-a";read=later();authority=later();aborts=new Map();
  m.request.mockImplementation((options:any)=>{const abort=vi.fn();aborts.set(options.path,abort);options.registerAbort?.(abort);return options.path==="/v1/me/authority"?authority.promise:read.promise;});
  (globalThis as any).getApp=()=>({globalData:{sessionToken:m.token}});
  (globalThis as any).wx={showToast:vi.fn(),navigateBack:vi.fn(),navigateTo:vi.fn(),redirectTo:vi.fn(),switchTab:vi.fn()};
  (globalThis as any).Page=(def:any)=>{page={...def,data:structuredClone(def.data),setData(p:any){Object.assign(this.data,p);}};};
});
describe.each(["orders","management-orders"])("owned list reads: %s",name=>{
  const path=()=>name==="orders"?"/v1/me/orders?limit=20":"/v1/management/commerce/orders?limit=20&stage=all";
  const load=async()=>{if(name==="orders")await import("../../apps/miniprogram/pages/orders/index");else await import("../../apps/miniprogram/pages/management-orders/index");void page.onShow();authority.resolve(grant);await flush();};
  it("cancels its outstanding list read on hide and ignores its response",async()=>{await load();page.onHide();const aborted=aborts.get(path())?.mock.calls.length??0;read.resolve({items:[item],nextCursor:null});await flush();expect(aborted).toBe(1);expect(page.data.items).toEqual([]);});
  it("does not start retry or pagination while hidden",async()=>{await load();read.resolve({items:[item],nextCursor:"cursor"});await flush();page.onHide();m.request.mockClear();await page.load();await page.loadMore();expect(m.request).not.toHaveBeenCalled();});
  it("retains last verified display while refreshing but closes navigation until fresh facts",async()=>{await load();read.resolve({items:[item],nextCursor:null});await flush();read=later();void page.onShow();await flush();expect(page.data.items[0]?.totalYuan).toBe("12.34");page.open({currentTarget:{dataset:{id:item.id}}});expect(wx.navigateTo).not.toHaveBeenCalled();read.reject(new Error("synthetic unavailable"));await flush();expect(page.data.items[0]?.totalYuan).toBe("12.34");expect(page.data.error).not.toBe("");});
  it("clears retained sensitive display on forbidden refresh",async()=>{await load();read.resolve({items:[item],nextCursor:null});await flush();read=later();void page.onShow();await flush();read.reject({status:403,title:"synthetic revoked"});await flush();expect(page.data.items).toEqual([]);expect(page.data.nextCursor).toBeNull();});
  it.each(["refresh","more"])("clears the old list when the transport dropped the token before a 401 during %s",async kind=>{
    await load();read.resolve({items:[item],nextCursor:"cursor",totalCount:2});await flush();
    read=later();const request=kind==="more"?page.loadMore():page.onShow();await flush();
    expect(page.data.items[0].orderNumber).toBe("SYNTHETIC");
    m.token="";read.reject({status:401,code:"AUTH_REVOKED"});await request;
    expect(page.data).toMatchObject({coreReady:false,hasSnapshot:false,items:[],nextCursor:null,loading:false,refreshing:false,loadingMore:false});
    if(name==="management-orders")expect(page.data).toMatchObject({totalCount:null,canRewards:false,canAftersale:false});
    expect(page.data.error).toBeTruthy();
  });
  it("ignores an old 401 after a different operator has already loaded a fresh list",async()=>{
    await load();const old=read;page.onHide();m.token="member-b";read=later();
    const fresh=page.onShow();await flush();read.resolve({items:[{...item,orderNumber:"FRESH"}],nextCursor:null});await fresh;
    old.reject({status:401,code:"AUTH_REVOKED"});await flush();
    expect(page.data).toMatchObject({coreReady:true,hasSnapshot:true,items:[{orderNumber:"FRESH"}],error:""});
  });
  it("blocks navigation immediately after account change even before onShow",async()=>{await load();read.resolve({items:[item],nextCursor:null});await flush();m.token="member-b";page.open({currentTarget:{dataset:{id:item.id}}});expect(wx.navigateTo).not.toHaveBeenCalled();});
  it("ignores an old page after unload and allows fresh reads after show",async()=>{await load();const old=read;page.onUnload();read=later();void page.onShow();await flush();old.resolve({items:[item],nextCursor:"obsolete"});await flush();expect(page.data.items).toEqual([]);read.resolve({items:[{...item,orderNumber:"FRESH"}],nextCursor:null});await flush();expect(page.data.items[0].orderNumber).toBe("FRESH");});
  it("keeps the explicit paid display instead of an internal state label",async()=>{await load();read.resolve({items:[item],nextCursor:null});await flush();expect(page.data.items[0].statusLabel).toBe(name==="management-orders"?"待发货":"已付款");});
});
it("hidden management authority denial cannot navigate the newly visible page",async()=>{await import("../../apps/miniprogram/pages/management-orders/index");void page.onShow();page.onHide();authority.reject({status:403});await flush();expect(wx.navigateBack).not.toHaveBeenCalled();expect(m.request.mock.calls.filter(([o])=>o.path.startsWith("/v1/management/"))).toHaveLength(0);});

it('uses the ordered product for the thumbnail and separates payer amounts from order totals',async()=>{
 await import('../../apps/miniprogram/pages/orders/index');
 const lines=[{productName:'洗发露',productCode:'aigerong-moisture-shampoo-280',image:'/assets/commerce/product2-glass-v4b.jpg',quantity:1}];
 const [paid,due]=page.normalize([{...item,lines,actualPaidCents:900,payerRefundCents:300},{...item,lines,status:'pending_payment',cashPayableCents:1000}]);
 expect(paid).toMatchObject({amountLabel:'实付',amountYuan:'9.00',refundYuan:'3.00',products:[{image:'/pages/orders/assets/order-product-1.jpg'}]});
 expect(due).toMatchObject({amountLabel:'待付',amountYuan:'10.00'});
});

it('keeps fulfillment, complaints and refund facts without exposing internal receipt labels',async()=>{
  await import('../../apps/miniprogram/pages/orders/index');
  const receipt=(status:string,inComplaint=false)=>({...item,fulfillmentState:'shipped',
    wechatReceipt:{status,inComplaint,label:status==='shipped'?'微信显示已发货':'微信状态需人工核对'}});
  const rows=page.normalize(['shipped','settlement_pending','unknown','unverified','confirmed'].map(status=>receipt(status)));
  for(const row of rows)expect(row).toMatchObject({statusLabel:'已发货',receiptHint:''});
  expect(JSON.stringify(rows)).not.toMatch(/微信显示|需人工核对/);
  const [issue,external,settled]=page.normalize([{...receipt('unknown',true),fulfillmentState:'exception'},receipt('refunded'),
    {...receipt('refunded'),refundedCents:1234,payerRefundCents:1234}]);
  expect(issue).toMatchObject({statusLabel:'物流异常',receiptHint:'交易争议处理中'});
  expect(external).toMatchObject({receiptHint:'微信支付已退款',refundYuan:''});
  expect(settled).toMatchObject({statusLabel:'已退款',refundYuan:'12.34',receiptHint:''});
});

describe('visible buyer shipment updates',()=>{
  const show=async()=>{
    await import('../../apps/miniprogram/pages/orders/index');
    const onNetworkStatusChange=vi.fn();
    Object.assign(wx,{onNetworkStatusChange,offNetworkStatusChange:vi.fn()});
    read.resolve({items:[{...item,fulfillmentState:'unshipped'}],nextCursor:'p2'});
    await page.onShow();
    return onNetworkStatusChange.mock.calls[0]![0] as (event:{isConnected:boolean})=>void;
  };
  it('updates every loaded page on reconnect without dropping existing rows or replaying a command',async()=>{
    vi.useFakeTimers();
    try{
      const network=await show();
      const second={...item,id:'other-order',orderNumber:'SECOND'};
      read=later();read.resolve({items:[second],nextCursor:null});await page.loadMore();
      network({isConnected:false});
      await vi.advanceTimersByTimeAsync(150_000);expect(m.request).toHaveBeenCalledTimes(2);
      const pending=later();
      m.request.mockResolvedValueOnce({items:[{...item,fulfillmentState:'shipped'}],nextCursor:'fresh-2'})
        .mockReturnValueOnce(pending.promise);
      network({isConnected:true});await vi.advanceTimersByTimeAsync(250);
      expect(page.data.items.map((row:any)=>row.orderNumber)).toEqual(['SYNTHETIC','SECOND']);
      expect(page.canOpen()).toBe(true);
      pending.resolve({items:[{...second,fulfillmentState:'delivered'}],nextCursor:null});await flush();
      expect(page.data.items.map((row:any)=>row.statusLabel)).toEqual(['已发货','已签收']);
      expect(m.request.mock.calls.map(([o])=>o.path)).toEqual(['','&cursor=p2','','&cursor=fresh-2'].map(q=>'/v1/me/orders?limit=20'+q));
      expect(m.request.mock.calls.every(([o])=>(o.method??'GET')==='GET')).toBe(true);
      page.onHide();
      expect(wx.offNetworkStatusChange).toHaveBeenCalledWith(network);
      await vi.advanceTimersByTimeAsync(150_000);expect(m.request).toHaveBeenCalledTimes(4);
    }finally{page.onUnload();vi.useRealTimers();}
  });
  it('keeps the old snapshot during a transient outage, then clears it if the read is denied',async()=>{
    vi.useFakeTimers();
    try{
      await show();
      m.request.mockRejectedValueOnce({status:503}).mockRejectedValueOnce({status:403});
      await vi.advanceTimersByTimeAsync(120_000);
      expect(page.data).toMatchObject({items:[{id:item.id}],coreReady:true,error:'订单暂未更新。'});
      await vi.advanceTimersByTimeAsync(3000);
      expect(page.data).toMatchObject({items:[],coreReady:false,hasSnapshot:false,nextCursor:null});
      await vi.advanceTimersByTimeAsync(120_000);expect(m.request).toHaveBeenCalledTimes(3);
    }finally{page.onUnload();vi.useRealTimers();}
  });
  it('discards a background response arriving after navigation and a different login',async()=>{
    await show();const pending=later();
    m.request.mockReturnValueOnce(pending.promise);
    const refresh=page.refreshVisibleOrders();
    page.onHide();m.token='member-b';read=later();
    read.resolve({items:[{...item,id:'new',orderNumber:'NEW'}],nextCursor:null});
    await page.onShow();
    pending.resolve({items:[{...item,fulfillmentState:'delivered'}],nextCursor:null});await refresh;
    expect(page.data.items.map((row:any)=>row.orderNumber)).toEqual(['NEW']);
    page.onUnload();
  });
  it('uses explicit warehouse exception, delivery and receipt facts while preserving aftersale priority',async()=>{
    await import('../../apps/miniprogram/pages/orders/index');
    const rows=page.normalize([{...item,fulfillmentState:'exception'},{...item,fulfillmentState:'completed'},
      {...item,fulfillmentState:'exception',aftersale:{phase:'refund_review'}},{...item,fulfillmentState:'shipped',refundedCents:1234}]);
    expect(rows.map((r:any)=>r.statusLabel)).toEqual(['物流异常','已完成','待退款审核','已退款']);
  });
});
