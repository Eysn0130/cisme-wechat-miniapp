import { afterEach, beforeEach, expect, it, vi } from "vitest";

const requireCapabilityMock=vi.hoisted(()=>vi.fn());
const managementOrderMock=vi.hoisted(()=>vi.fn());
const managementOrdersMock=vi.hoisted(()=>vi.fn());
const managementShipmentMock=vi.hoisted(()=>vi.fn());
const shipmentCarriersMock=vi.hoisted(()=>vi.fn());
const dispatchShipmentMock=vi.hoisted(()=>vi.fn());
const managementCatalogMock=vi.hoisted(()=>vi.fn());
const requestMock=vi.hoisted(()=>vi.fn());
vi.mock("../../apps/miniprogram/pages/management-order-detail/shipment",async original=>({
 ...await original<typeof import("../../apps/miniprogram/pages/management-order-detail/shipment")>(),
 managementOrder:managementOrderMock,managementShipment:managementShipmentMock,dispatchShipment:dispatchShipmentMock
}));
vi.mock("../../apps/miniprogram/services/authority",()=>({requireCapability:requireCapabilityMock,authorityProjection:()=>requireCapabilityMock("commerce.order.read"),hasCapability:(projection:any,capability:string)=>Boolean(projection?.capabilities.includes(capability))}));
vi.mock("../../apps/miniprogram/services/orders",async original=>({...await original<typeof import("../../apps/miniprogram/services/orders")>(),
  managementOrders:managementOrdersMock,
  shipmentCarriers:shipmentCarriersMock,clientOperationKey:()=>"test-aftersale-key"}));
vi.mock("../../apps/miniprogram/services/commerce",()=>({centsToYuan:(n:number)=>(n/100).toFixed(2),
  managementCatalog:managementCatalogMock}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>"",shouldReduceMotion:()=>false}));

vi.mock("../../apps/miniprogram/services/api",()=>({request:requestMock,requireMemberAccess:()=>Boolean(session),retainMemberSnapshot:()=>false,clearAuthenticationRedirectSuppression:vi.fn()}));

type PageDefinition=Record<string,any>&{data:Record<string,any>};
let definition:PageDefinition|null=null,session="operator-a";
function mount(overrides:Record<string,unknown>={}){
  const page:Record<string,any>={data:{...definition!.data,...overrides},
    setData(patch:Record<string,unknown>){Object.assign(this.data,patch);}};
  for(const [name,value] of Object.entries(definition!))if(name!=="data")page[name]=value;
  return page;
}
beforeEach(async()=>{
  vi.resetModules();requireCapabilityMock.mockReset();managementOrderMock.mockReset();managementOrdersMock.mockReset();
  vi.useFakeTimers();managementCatalogMock.mockReset();managementShipmentMock.mockReset();
  shipmentCarriersMock.mockReset();dispatchShipmentMock.mockReset();
  requestMock.mockReset();
  session="operator-a";definition=null;
  (globalThis as any).getApp=()=>({globalData:{sessionToken:session}});
  (globalThis as any).Page=(page:PageDefinition)=>{definition=page;};
  (globalThis as any).wx={showToast:vi.fn(),showModal:vi.fn(),navigateTo:vi.fn(),navigateBack:vi.fn(),redirectTo:vi.fn(),switchTab:vi.fn()};
  await vi.importActual("../../apps/miniprogram/pages/management-order-detail/index");
});
afterEach(()=>vi.useRealTimers());

const orderId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const caseId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const conversationId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const paid={id:orderId,version:3,address:null,lines:[],createdAt:'2026-11-26T16:00:00Z',status:'paid',
  totalCents:29800,creditTenderCents:0,cashPayableCents:29800,transactionSourceKind:'verified_commerce',refundedCents:0};
const returning={...paid,aftersale:{caseId,phase:'returning'}};
const capabilities=["commerce.order.read","commerce.fulfillment.manage","commerce.aftersale.review",
  "commerce.refund.approve","support.read","support.reply"];

it("copies only the active order and its authorized waybill, never stale references",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  const copied=vi.fn().mockResolvedValue({});
  (globalThis as any).wx.setClipboardData=copied;
  const page=mount({pageAlive:true,id:orderId,order:{...paid,orderNumber:"CM123"},loading:false,
    shipmentLoading:false,canReadShipment:false,shipment:{id:"s",orderId,trackingNumber:"JD123"}});
  page.lastReadToken=session;
  await page.copyManagedNumber();
  await page.copyManagedWaybill();
  expect(copied.mock.calls).toEqual([[{data:"CM123"}]]);
  page.data.canReadShipment=true;
  await page.copyManagedWaybill();
  page.data.shipment.orderId="different";
  await page.copyManagedWaybill();
  page.data.shipment.orderId=orderId;
  page.data.refreshing=true;
  await page.copyManagedNumber();
  await page.copyManagedWaybill();
  page.data.refreshing=false;
  session="another-operator";
  await page.copyManagedWaybill();
  await page.copyManagedNumber();
  expect(copied.mock.calls).toEqual([[{data:"CM123"}],[{data:"JD123"}]]);
});

const address={recipientName:"示例",phone:"synthetic",province:"上海市",city:"上海市",district:"示例区",detail:"示例路"};
const parcel={id:"shipment",orderId,trackingNumber:"JD123",logisticsState:"delivered",receiptConfirmedAt:"2026-12-01T01:00:00Z",deliveryAddress:address};
const orderOnly={capabilities:["commerce.order.read"]};
async function openPrivateOrder(shipment:object=parcel){
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue({...paid,orderNumber:"CM123"});
  managementShipmentMock.mockResolvedValue(shipment);
  shipmentCarriersMock.mockResolvedValue({carriers:[{id:"JD",name:"京东快递"}]});
  const page=mount({id:orderId});
  await page.onShow();
  expect(page.data.deliveryAddress).toMatchObject(address);
  return page;
}

it.each([
  ["awaiting dispatch",{orderId,logisticsState:"awaiting_dispatch",deliveryAddress:address}],
  ["received",parcel]
] as const)("purges %s private delivery data after losing only fulfillment access on the existing timer",async(_,shipment)=>{
  const page=await openPrivateOrder(shipment);
  requireCapabilityMock.mockResolvedValue(orderOnly);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(page.data).toMatchObject({canReadShipment:false,canDispatch:false,shipment:null,deliveryAddress:null,form:{trackingNumber:""}});
  expect(page.refreshTimer).toBeNull();
  expect(managementShipmentMock).toHaveBeenCalledTimes(1);
  expect(requireCapabilityMock).toHaveBeenCalledTimes(2);
  await page.load();
  expect(page.data).toMatchObject({order:{id:orderId},canReadShipment:false,deliveryAddress:null});
  await page.recheckOrder();
  expect(requireCapabilityMock).toHaveBeenCalledTimes(3);
  expect(managementShipmentMock).toHaveBeenCalledTimes(1);
  page.onUnload();
});

it("reuses the in-transit shipment permission check without reading the private address again",async()=>{
  const page=await openPrivateOrder({...parcel,logisticsState:"shipped",receiptConfirmedAt:null});
  managementShipmentMock.mockRejectedValueOnce({status:403});
  await page.recheckOrder();
  expect(requireCapabilityMock).toHaveBeenCalledOnce();
  expect(managementShipmentMock).toHaveBeenLastCalledWith(orderId,page,false);
  expect(page.data).toMatchObject({deliveryAddress:null,shipment:null,canReadShipment:false});
});

it("checks access while a pending operation blocks order refresh, without replaying the operation",async()=>{
  const page=await openPrivateOrder();
  page.pendingShippingQuery={key:"pending-query",evidence:"synthetic"};
  page.data.form.trackingNumber="draft-waybill";
  requireCapabilityMock.mockRejectedValueOnce({status:403});
  await page.recheckOrder();
  expect(managementOrderMock).toHaveBeenCalledOnce();
  expect(managementShipmentMock).toHaveBeenCalledOnce();
  expect(page.data).toMatchObject({shipment:null,deliveryAddress:null,form:{trackingNumber:""}});
  expect(page.pendingShippingQuery).toBeNull();
  expect(dispatchShipmentMock).not.toHaveBeenCalled();
  expect(requestMock).not.toHaveBeenCalled();
});

it.each(["copyDeliveryAddress","copyManagedWaybill"])("rechecks %s before the next timer tick",async method=>{
  const page=await openPrivateOrder();
  const copy=vi.fn();
  (globalThis as any).wx.setClipboardData=copy;
  requireCapabilityMock.mockResolvedValue(orderOnly);
  await page[method]();
  expect(copy).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({shipment:null,deliveryAddress:null,canReadShipment:false});
  expect(managementShipmentMock).toHaveBeenCalledOnce();
});

it("does not copy on an unavailable permission check, a changed shipment or a stale successful grant",async()=>{
  const page=await openPrivateOrder();
  const copy=vi.fn();
  (globalThis as any).wx.setClipboardData=copy;
  requireCapabilityMock.mockRejectedValueOnce({status:503});
  await page.copyDeliveryAddress();
  let resolve!:(value:unknown)=>void;
  const delay=()=>requireCapabilityMock.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
  delay();
  const first=page.copyManagedWaybill();
  page.data.shipment={...page.data.shipment,trackingNumber:"JD456"};
  resolve({capabilities});await first;
  delay();
  const late=page.copyDeliveryAddress();
  requireCapabilityMock.mockResolvedValue(orderOnly);
  await page.recheckOrder();
  resolve({capabilities});await late;
  expect(page.data.deliveryAddress).toBeNull();
  expect(copy).not.toHaveBeenCalled();
});

it("keeps a late previous-lifetime denial from clearing a new operator",async()=>{
  const page=await openPrivateOrder();
  let reject!:(value:unknown)=>void;
  requireCapabilityMock.mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
  const late=page.copyDeliveryAddress();
  page.onHide();session="operator-b";
  await page.onShow();
  reject({status:403});await late;
  expect(page.data.deliveryAddress).toMatchObject(address);
  page.onUnload();
});

it('opens the linked refund case with the eligible review action without submitting it',()=>{
 const page=mount({order:{aftersale:{caseId}},canOpenAftersale:true,decision:'request_refund'});
 page.lastReadToken=session;
 page.openAftersale();
 expect(wx.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
  url:`/pages/aftersale/index?mode=management&caseId=${caseId}&action=request_refund`}));
 expect(requestMock).not.toHaveBeenCalled();
});

it('prevents navigation into a stale or unauthorized refund case',()=>{
 const page=mount({order:{aftersale:{caseId}},canOpenAftersale:false,decision:'request_refund'});
 page.lastReadToken=session;
 page.openAftersale();
 page.data.canOpenAftersale=true;session='operator-b';page.openAftersale();
 expect(wx.navigateTo).not.toHaveBeenCalled();
 expect(requestMock).not.toHaveBeenCalled();
});

it("clears prior operator order data before a denied authority check returns",async()=>{
  let deny!:()=>void;
  requireCapabilityMock.mockReturnValue(new Promise(resolve=>{deny=()=>resolve(null);}));
  const page=mount({order:{id:"prior-private-order",address:{phoneMasked:"138****1111"}},
    id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",loading:false});
  session="operator-b";
  const pending=page.onShow();
  expect(page.data.order).toBeNull();
  deny();await pending;
  expect(page.data).toMatchObject({order:null,loading:false,error:"当前账号没有订单查看权限。"});
  expect(managementOrderMock).not.toHaveBeenCalled();
});

it("ignores an old account's delayed order response after the new account reloads",async()=>{
  requireCapabilityMock.mockResolvedValue({version:1,managementAvailable:true,capabilities:["commerce.order.read"]});
  let resolveOld!:(value:unknown)=>void,resolveNew!:(value:unknown)=>void;
  managementOrderMock
    .mockImplementationOnce(()=>new Promise(resolve=>{resolveOld=resolve;}))
    .mockImplementationOnce(()=>new Promise(resolve=>{resolveNew=resolve;}));
  const page=mount({id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",loading:false});
  const first=page.onShow();await Promise.resolve();
  expect(managementOrderMock).toHaveBeenCalledTimes(1);
  session="operator-b";
  const second=page.onShow();await Promise.resolve();
  expect(managementOrderMock).toHaveBeenCalledTimes(2);
  resolveOld({id:"private-order-a",address:{recipientNameMasked:"旧账号"},lines:[],
    createdAt:new Date().toISOString(),status:"paid",totalCents:100,creditTenderCents:0,cashPayableCents:100});
  await first;
  expect(page.data.order).toBeNull();
  resolveNew({id:orderId,address:null,lines:[],createdAt:new Date().toISOString(),
    status:"paid",totalCents:100,creditTenderCents:0,cashPayableCents:100});
  await second;
  expect(page.data.order.id).toBe(orderId);
});

it("blocks both dispatch modes on an already open order as soon as its aftersale is observed",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValueOnce(paid).mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue({orderId,logisticsState:'awaiting_dispatch'});
  shipmentCarriersMock.mockResolvedValue({carriers:[{id:'SF',name:'顺丰速运'}]});
  requestMock.mockResolvedValue({id:caseId,orderId,canReview:true,canStartRefund:true,state:'requested',kind:'refund_only'});
  const page=mount({id:orderId});
  await page.onShow();
  expect(page.data.canDispatch).toBe(true);
  await page.recheckOrder();
  expect(page.data).toMatchObject({canDispatch:false,decision:'request_refund',decisionLabel:'同意退款',canReject:true,canContact:true});
  await page.submitShipment();
  await page.submitWithoutLogistics();
  expect(dispatchShipmentMock).not.toHaveBeenCalled();
  expect(shipmentCarriersMock).toHaveBeenCalledOnce();
});

it("opens rejection and the verified case conversation while keeping shipped history available",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue({orderId,id:'original-parcel',logisticsState:'shipped',wechatSyncState:'manual_review'});
  requestMock.mockResolvedValueOnce({id:caseId,orderId,canReview:true,canStartRefund:false,state:'requested',
    kind:'return_refund',fulfillment:{state:'shipped',canRefundWithoutReturn:false}})
    .mockResolvedValueOnce({caseId,orderId,conversationId});
  const page=mount({id:orderId});
  await page.onShow();
  expect(page.data).toMatchObject({shipment:{id:'original-parcel'},canDispatch:false,decisionLabel:'同意退货'});
  page.openAftersale({currentTarget:{dataset:{action:'reject'}}});
  expect(wx.navigateTo).toHaveBeenLastCalledWith(expect.objectContaining({
    url:`/pages/aftersale/index?mode=management&caseId=${caseId}&action=reject`}));
  page.data.navigating=false;
  await page.contactBuyer();
  expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({path:`/v1/management/aftersales/${caseId}/contact`,method:'POST'}));
  expect(wx.navigateTo).toHaveBeenLastCalledWith(expect.objectContaining({
    url:`/pages/management-support-chat/index?id=${conversationId}&caseId=${caseId}`}));
});

const unshippedRefund={id:caseId,orderId,version:7,state:'requested',kind:'return_refund',canReview:true,canStartRefund:true,
  amountCents:29800,fulfillment:{state:'unshipped',canRefundWithoutReturn:true}};
const warehouseHold={orderId,logisticsState:'not_ready',holdReason:'warehouse',warehouseState:'processing'};
const refundClick={currentTarget:{dataset:{action:'request_refund'}}};
it("keeps rejection and case access while a cancelled warehouse order still lacks confirmed interception",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue({...warehouseHold,holdReason:'aftersale',warehouseState:'cancelled'});
  requestMock.mockImplementation(async input=>input.method==='POST'?{...unshippedRefund,version:8,state:'rejected'}:unshippedRefund);
  vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false,content:'请补发包装照片'});
  const page=mount({id:orderId});
  await page.onShow();
  expect(page.data).toMatchObject({warehouseRefundBlocked:true,decisionApprovesRefund:true,canReject:true,canOpenAftersale:true});
  await page.decideAftersale(refundClick);
  expect(wx.showModal).not.toHaveBeenCalled();
  await page.decideAftersale({currentTarget:{dataset:{action:'reject'}}});
  expect(requestMock.mock.calls.map(([input])=>input).filter(input=>input.method==='POST'))
    .toEqual([expect.objectContaining({data:{action:'reject',expectedVersion:7,note:'请补发包装照片'}})]);
  page.onHide();
});
it('allows a review request without approval while a warehouse order is being checked',async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities:capabilities.filter(right=>right!=='commerce.refund.approve')});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue(warehouseHold);
  requestMock.mockImplementation(async input=>input.method==='POST'?{...unshippedRefund,version:8}:unshippedRefund);
  vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
  const page=mount({id:orderId});await page.onShow();
  expect(page.data).toMatchObject({warehouseRefundBlocked:true,decisionApprovesRefund:false,decisionLabel:'提交退款复核'});
  await page.decideAftersale(refundClick);
  expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
    method:'POST',data:{action:'request_refund',expectedVersion:7,note:'提交退款复核'}
  }));
  page.onHide();
});
it('reloads a rejected warehouse approval and waits for an explicit interception before the next decision',async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValueOnce({orderId,logisticsState:'not_ready',holdReason:'aftersale'})
    .mockResolvedValue(warehouseHold);
  let writes=0;
  requestMock.mockImplementation(async input=>{
    if(input.method!=='POST')return unshippedRefund;
    if(++writes===1)throw {status:409,code:'WDT_INTERCEPT_REQUIRED'};
    return {...unshippedRefund,version:8};
  });
  vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
  const page=mount({id:orderId});await page.onShow();
  await page.decideAftersale(refundClick);
  expect(page.data).toMatchObject({decisionRetry:false,warehouseRefundBlocked:true,shipmentLabel:'云仓处理中'});
  await page.decideAftersale(refundClick);expect(writes).toBe(1);
  managementShipmentMock.mockResolvedValue({...warehouseHold,warehouseState:'intercepted'});
  await vi.advanceTimersByTimeAsync(10_000);
  expect(page.data).toMatchObject({shipmentLabel:'云仓已拦截',warehouseRefundBlocked:false,decisionFeedback:'',canDispatch:false});
  expect(writes).toBe(1);
  await page.decideAftersale(refundClick);
  expect(writes).toBe(2);
  expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
    method:'POST',data:expect.objectContaining({action:'request_refund',approveRefund:true})
  }));
  page.onHide();
});

it("approves the original unshipped order and retries an uncertain response with the same command",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue({orderId,logisticsState:'awaiting_dispatch',holdReason:'aftersale'});
  let row={id:caseId,orderId,version:1,state:'requested',kind:'return_refund',amountCents:29800,
    canReview:true,canStartRefund:true,fulfillment:{state:'unshipped',canRefundWithoutReturn:true}};
  let writes=0;
  requestMock.mockImplementation(async (input)=>{
    if(input.method!=='POST')return row;
    if(++writes===1)throw {code:'NETWORK_TIMEOUT'};
    row={...row,version:2,state:'refund_pending',canStartRefund:false};
    managementOrderMock.mockResolvedValue({...returning,version:4,aftersale:{caseId,phase:'refunding'}});
    return row;
  });
  vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false,content:''});
  const page=mount({id:orderId});
  await page.onShow();
  await page.decideAftersale({currentTarget:{dataset:{action:'request_refund'}}});
  expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({title:'同意退款',content:expect.stringContaining('¥298.00')}));
  expect(page.data).toMatchObject({decisionRetry:true,canDispatch:false});
  await page.decideAftersale({currentTarget:{dataset:{action:'reject'}}});
  expect(writes).toBe(1);
  await page.decideAftersale({currentTarget:{dataset:{}}});
  const commands=requestMock.mock.calls.map(([input])=>input).filter(input=>input.method==='POST');
  expect(commands).toHaveLength(2);
  expect(commands[0]).toMatchObject({
    path:`/v1/management/aftersales/${caseId}/actions`,idempotencyKey:'test-aftersale-key',
    data:{action:'request_refund',expectedVersion:1,approveRefund:true}
  });
  expect(commands[1]).toEqual(commands[0]);
  expect(page.data).toMatchObject({decisionRetry:false,decisionFeedback:'已同意退款，等待渠道确认。',order:{statusLabel:'退款中'}});
});

it("requires a rejection reason and sends it on the same order",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue(returning);
  managementShipmentMock.mockResolvedValue({orderId,logisticsState:'awaiting_dispatch',holdReason:'aftersale'});
  const row={id:caseId,orderId,version:7,state:'requested',kind:'return_refund',canReview:true,canStartRefund:true,
    amountCents:29800,fulfillment:{state:'unshipped',canRefundWithoutReturn:true}};
  requestMock.mockImplementation(async (input)=>input.method==='POST'?{...row,version:8,state:'rejected'}:row);
  vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:true,cancel:false,content:' '})
    .mockResolvedValueOnce({confirm:true,cancel:false,content:'请补发包装照片'});
  const page=mount({id:orderId});
  await page.onShow();
  const click={currentTarget:{dataset:{action:'reject'}}};
  await page.decideAftersale(click);
  expect(page.data.decisionFeedback).toContain('填写');
  expect(requestMock.mock.calls.some(([input])=>input.method==='POST')).toBe(false);
  await page.decideAftersale(click);
  expect(wx.showModal).toHaveBeenLastCalledWith(expect.objectContaining({title:'拒绝退款',editable:true}));
  expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
    path:`/v1/management/aftersales/${caseId}/actions`,
    data:{action:'reject',expectedVersion:7,note:'请补发包装照片'}
  }));
});

it("accepts only buyer images explicitly linked to the original order in the active conversation",async()=>{
  const {orderSupportImageIds}=await import("../../apps/miniprogram/services/order-aftersale");
  const matching='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const unrelated='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const image=(id:string)=>({id,mimeType:'image/jpeg',previewPath:`/v1/management/support/conversations/${conversationId}/media/${id}`});
  const page={
    conversation:{id:conversationId},contextVersion:2,contextStartSequence:4,olderCursor:null,
    messages:[
      {sequence:4,senderType:'user',relatedOrderId:orderId,attachments:[image(unrelated)]},
      {sequence:5,senderType:'user',relatedOrderId:'another-order',attachments:[image(unrelated)]},
      {sequence:6,senderType:'admin',relatedOrderId:orderId,attachments:[image(unrelated)]},
      {sequence:7,senderType:'user',relatedOrderId:orderId,
        attachments:[image(matching),image(matching),{...image(unrelated),previewPath:'/v1/other-path'}]}
    ]
  };
  expect(orderSupportImageIds(page,orderId,conversationId)).toEqual([matching]);
  expect(()=>orderSupportImageIds(page,orderId,unrelated)).toThrow('Invalid support image page');
});

it("keeps a settled refund out of dispatch without labeling the case as still in progress",async()=>{
  requireCapabilityMock.mockResolvedValue({capabilities});
  managementOrderMock.mockResolvedValue({...paid,refundedCents:paid.totalCents,aftersaleCaseId:caseId});
  managementShipmentMock.mockResolvedValue({orderId,logisticsState:'not_ready',holdReason:'aftersale'});
  requestMock.mockResolvedValue({id:caseId,orderId,state:'refund_pending',canStartRefund:false});
  const page=mount({id:orderId});
  await page.onShow();
  expect(page.data).toMatchObject({order:{statusLabel:'已退款'},shipmentLabel:'退款后暂停发货',canDispatch:false,decision:''});
});

it("clears the order queue before a new operator's authority check and drops delayed pages",async()=>{
  await vi.importActual("../../apps/miniprogram/pages/management-orders/index");
  let resolveOld!:(value:unknown)=>void,resolveNew!:(value:unknown)=>void;
  requireCapabilityMock.mockResolvedValue({version:1,managementAvailable:true,capabilities:["commerce.order.read"]});
  managementOrdersMock.mockImplementationOnce(()=>new Promise(resolve=>{resolveOld=resolve;}))
    .mockImplementationOnce(()=>new Promise(resolve=>{resolveNew=resolve;}));
  const page=mount({items:[{id:"old-sensitive-order"}],nextCursor:"private-cursor",loading:false});
  const first=page.onShow();await Promise.resolve();
  expect(page.data).toMatchObject({items:[],nextCursor:null,loading:true});
  session="operator-b";
  const second=page.onShow();await Promise.resolve();
  resolveOld({items:[{id:"late-order-a"}],nextCursor:"late-cursor"});
  await first;
  expect(page.data).toMatchObject({items:[],nextCursor:null});
  resolveNew({items:[],nextCursor:null});await second;
  expect(page.data).toMatchObject({items:[],nextCursor:null,loading:false});
});

it("does not retain a private catalog queue after the product-management permission changes",async()=>{
  await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
  let deny!:()=>void;
  requireCapabilityMock.mockReturnValue(new Promise(resolve=>{deny=()=>resolve(null);}));
  const page=mount({items:[{id:"private-sku-a",price:10000}],nextCursor:"private-next",
    loading:false,loadingMore:true});
  session="operator-b";
  const checking=page.onShow();
  expect(page.data).toMatchObject({items:[],nextCursor:null,loading:true,loadingMore:false});
  deny();await checking;
  expect(page.data).toMatchObject({items:[],loading:false,error:"当前账号没有商品管理权限。"});
  expect(managementCatalogMock).not.toHaveBeenCalled();
});

it.each(["commerce.product.manage","commerce.qualification.manage","commerce.inventory.manage"])("opens the catalog for its existing %s permission",async(capability)=>{
  requireCapabilityMock.mockResolvedValue({version:1,managementAvailable:true,capabilities:[capability]});
  managementCatalogMock.mockResolvedValue({items:[],nextCursor:null});
  await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
  const page=mount();
  await page.onShow();
  expect(managementCatalogMock).toHaveBeenCalledOnce();
  expect(page.data).toMatchObject({loading:false,error:"",items:[]});
});

it("keeps unrelated management roles out of the catalog",async()=>{
  requireCapabilityMock.mockResolvedValue({version:1,managementAvailable:true,capabilities:["support.read"]});
  await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
  const page=mount();
  await page.onShow();
  expect(page.data).toMatchObject({loading:false,error:"当前账号没有商品管理权限。"});
  expect(managementCatalogMock).not.toHaveBeenCalled();
});

it.each(['load','loadMore'])('drops totals and authority-derived actions when %s is denied',async action=>{
 await vi.importActual("../../apps/miniprogram/pages/management-orders/index");
 requireCapabilityMock.mockResolvedValue({version:1,managementAvailable:true,capabilities});
 managementOrdersMock.mockResolvedValueOnce({items:[paid],totalCount:38,nextCursor:'next'}).mockRejectedValueOnce({status:403});
 const page=mount();
 await page.onShow();
 expect(page.data).toMatchObject({totalCount:38,canRewards:true,canAftersale:true});
 await page[action]();
 expect(page.data).toMatchObject({totalCount:null,canRewards:false,canAftersale:false,items:[],nextCursor:null,hasSnapshot:false,coreReady:false});
 page.openAftersale();page.openFulfillment();page.openRewards();
 expect(wx.navigateTo).not.toHaveBeenCalled();
});

it('distinguishes unavailable catalog authorization from a denied catalog request',async()=>{
 await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
 requireCapabilityMock.mockRejectedValueOnce({status:503}).mockResolvedValueOnce({version:1,managementAvailable:true,capabilities:['commerce.product.manage']});
 managementCatalogMock.mockRejectedValueOnce({status:403});
 const page=mount();
 await page.onShow();
 expect(page.data).toMatchObject({canCreate:false,error:'暂时无法确认商品管理权限，请重试。'});
 expect(managementCatalogMock).not.toHaveBeenCalled();
 await page.load();
 expect(page.data).toMatchObject({canCreate:false,error:'商品访问权限已变化，请重新核验。'});
 page.create();expect(wx.navigateTo).not.toHaveBeenCalled();
});

it('pairs catalog reservations with the same first active SKU as the displayed inventory',async()=>{
 await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
 const page=mount();
 const [item]=page.normalize([{price:29800,image:null,stockOnHand:9,variants:[
  {active:false,reservedQuantity:10,label:'旧规格'},{active:true,reservedQuantity:2,label:'100 mL'}]}]);
 expect(item).toMatchObject({priceYuan:'¥298.00',reserved:2,skuLabel:'100 mL',stockOnHand:9});
});

it('keeps a sole active SKU visible without repeating a product name or embedded capacity',async()=>{
 await vi.importActual("../../apps/miniprogram/pages/management-catalog/index");
 const page=mount();
 const rows=[
   {name:'修护精华',label:'修护精华 · 100 mL',active:true},
   {name:'修护精华 100 mL',label:'100 mL',active:true},
   {name:'修护精华 120 mL',label:'20 mL',active:true},
   {name:'未上架套装',label:'旧规格',active:false}
 ].map(({name,label,active})=>({name,price:null,image:null,variants:[{label,active,reservedQuantity:2}]}));
 expect(page.normalize(rows).map((item:any)=>[item.skuLabel,item.reserved])).toEqual([
   ['100 mL',2],['',2],['20 mL',2],['',0]
 ]);
});
