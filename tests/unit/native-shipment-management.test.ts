import {beforeEach,it,expect,vi} from 'vitest';
import {shanghaiShipmentInstant} from '../../apps/miniprogram/services/shipment-time';
const calls=vi.hoisted(()=>({authority:vi.fn(),order:vi.fn(),shipment:vi.fn(),carriers:vi.fn(),dispatch:vi.fn(),reconcile:vi.fn(),match:vi.fn(),scan:vi.fn(),operationKey:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority',()=>({requireCapability:calls.authority,authorityProjection:calls.authority}));
vi.mock('../../apps/miniprogram/services/orders',async original=>({...await original<typeof import('../../apps/miniprogram/services/orders')>(),shipmentCarriers:calls.carriers,matchShipmentCarrier:calls.match,scanShipmentNumber:calls.scan,clientOperationKey:calls.operationKey}));
vi.mock('../../apps/miniprogram/pages/management-order-detail/shipment',()=>({managementOrder:calls.order,managementShipment:calls.shipment,dispatchShipment:calls.dispatch,reconcileShipment:calls.reconcile}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({centsToYuan:(n:number)=>String(n/100)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',shouldReduceMotion:()=>false}));
let definition:any,session='operator-a';
const fixture={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',orderNumber:'SYNTHETIC',status:'paid',transactionSourceKind:'verified_commerce',version:4,createdAt:'2026-09-22T00:00:00Z',totalCents:100,creditTenderCents:0,cashPayableCents:100,lines:[],address:null};
const form={carrierCode:'SF',carrierName:'合成承运商',trackingNumber:'SYNTHETIC123',evidenceReference:'synthetic-proof'};
function mount(){const page={...definition,data:{...definition.data,id:fixture.id,form:{...form}},setData(p:unknown){Object.assign(this.data,p);}};return page;}
beforeEach(async()=>{
 vi.resetModules();for(const call of Object.values(calls))call.mockReset();session='operator-a';
 calls.authority.mockResolvedValue({capabilities:['commerce.order.read','commerce.fulfillment.manage']});calls.order.mockResolvedValue(fixture);
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'awaiting_dispatch'});calls.carriers.mockResolvedValue({carriers:[{id:'SF',name:'合成承运商'}]});
 calls.operationKey.mockReturnValue('synthetic-shipment-key');
 (globalThis as any).Page=(p:unknown)=>{definition=p;};(globalThis as any).getApp=()=>({globalData:{sessionToken:session}});
 (globalThis as any).wx={showModal:vi.fn((options:any)=>options.success({confirm:true})),
  showActionSheet:vi.fn((options:any)=>options.success({tapIndex:1})),navigateBack:vi.fn(),setClipboardData:vi.fn().mockResolvedValue({}),showToast:vi.fn()};
 await import('../../apps/miniprogram/pages/management-order-detail/index');
});
it('shows China business time across midnight and keeps seconds only for handoff',async()=>{
 calls.order.mockResolvedValue({...fixture,createdAt:'2026-12-31T15:59:15Z'});
 const parcel={id:'parcel',orderId:fixture.id,logisticsState:'shipped',shippedAt:'2026-12-31T16:00:03Z'};
 calls.shipment.mockResolvedValue(parcel);
 const page=mount();await page.onShow();
 expect(page.data.order.createdLabel).toBe('2026-12-31 23:59');
 expect(page.data.shippedLabel).toBe('2027-01-01 00:00:03');
 calls.shipment.mockResolvedValue({...parcel,shippedAt:'invalid'});
 await page.recheckOrder();
 expect(page.data.shippedLabel).toBe('');
 page.onHide();
});
it('keeps fulfillment unavailable for read-only operators and makes no shipment read',async()=>{
 calls.authority.mockResolvedValue({capabilities:['commerce.order.read']});const page=mount();await page.onShow();await page.submitShipment();
 expect(page.data.canDispatch).toBe(false);expect(calls.shipment).not.toHaveBeenCalled();expect(calls.dispatch).not.toHaveBeenCalled();
});
it.each([
 ['processing','云仓处理中'],['review','云仓待核对'],['cancelled','云仓已取消'],['intercepted','云仓已拦截']
])('prevents both manual handoff modes while the warehouse owns a %s order',async(warehouseState,shipmentLabel)=>{
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'not_ready',holdReason:'warehouse',warehouseState});
 const page=mount();await page.onShow();page.data.form={...form};
 expect(page.data).toMatchObject({shipmentLabel,canDispatch:false,warehouseRefundBlocked:warehouseState!=='intercepted'});
 await page.submitWithoutLogistics();await page.submitShipment();
 expect(calls.carriers).not.toHaveBeenCalled();expect(calls.dispatch).not.toHaveBeenCalled();
 expect(wx.showModal).not.toHaveBeenCalled();expect(wx.showActionSheet).not.toHaveBeenCalled();
 page.onHide();expect(page.data).toMatchObject({shipment:null,warehouseHint:'',warehouseRefundBlocked:false});
});
it('observes warehouse takeover without a new order version or address read and retains the exception waybill',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};
 expect(page.data.canDispatch).toBe(true);
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'awaiting_dispatch',warehouseState:'processing'});
 await page.recheckOrder();
 expect(calls.shipment).toHaveBeenLastCalledWith(fixture.id,page,false);
 expect(page.data).toMatchObject({canDispatch:false,shipmentLabel:'云仓处理中',form:{trackingNumber:''}});
 await page.submitWithoutLogistics();expect(wx.showActionSheet).not.toHaveBeenCalled();
 calls.shipment.mockResolvedValue({id:'parcel',orderId:fixture.id,logisticsState:'exception',trackingNumber:'SYNTHETIC123'});
 await page.recheckOrder();await page.copyManagedWaybill();
 expect(page.data).toMatchObject({shipmentLabel:'物流异常',warehouseHint:'',warehouseRefundBlocked:false});
 expect(wx.setClipboardData).toHaveBeenCalledWith({data:'SYNTHETIC123'});
 expect(calls.dispatch).not.toHaveBeenCalled();page.onHide();
});
it('stops manual dispatch after a warehouse ownership conflict even before the updated projection arrives',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};
 calls.dispatch.mockRejectedValueOnce({status:409,code:'WDT_DISPATCH_OWNED'});
 await page.submitShipment();await page.submitWithoutLogistics();
 expect(calls.dispatch).toHaveBeenCalledOnce();expect(page.pendingDispatch).toBeNull();
 expect(page.data).toMatchObject({dispatchRecovery:false,canDispatch:false,shipmentLabel:'云仓待核对'});
 await page.recheckOrder();expect(page.data.canDispatch).toBe(false);
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'not_ready',holdReason:'warehouse'});
 await page.recheckOrder();
 expect(page.data).toMatchObject({canDispatch:false,shipmentLabel:'云仓待核对',warehouseRefundBlocked:true,dispatchMessage:''});
 page.onHide();
});
it('stops dispatch if a warehouse handoff arrives while the confirmation modal is open',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};
 let answer!:(input:{confirm:boolean})=>void;
 (wx.showModal as any).mockImplementationOnce((options:any)=>{answer=options.success;});
 const submission=page.submitShipment();
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'not_ready',holdReason:'warehouse',warehouseState:'processing'});
 await page.readShipment(page.data.epoch,session,true);
 answer({confirm:true});await submission;
 expect(calls.dispatch).not.toHaveBeenCalled();expect(page.data.canDispatch).toBe(false);
 page.onHide();
});
it('does not restore an obsolete warehouse hold over a newer authoritative shipment',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};
 let finish!:(input:object)=>void;
 calls.shipment.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}))
  .mockResolvedValue({orderId:fixture.id,id:'parcel',trackingNumber:'SYNTHETIC123',logisticsState:'shipped'});
 const background=page.readShipment(page.data.epoch,session,true);
 await page.submitShipment();
 finish({orderId:fixture.id,logisticsState:'not_ready',holdReason:'warehouse',warehouseState:'processing'});
 await background;
 expect(page.data).toMatchObject({shipment:{id:'parcel',trackingNumber:'SYNTHETIC123'},warehouseHint:''});
 page.onHide();
});
it('copies all three fields of the current fulfillment address and clears it on leaving',async()=>{
 calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'awaiting_dispatch',deliveryAddress:{
  recipientName:'示例收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'示例路88号'}});
 const page=mount();await page.onShow();await page.copyDeliveryAddress();
 expect(wx.setClipboardData).toHaveBeenCalledExactlyOnceWith({data:'示例收件人 13800000000\n上海市浦东新区示例路88号'});
 session='operator-b';await page.copyDeliveryAddress();
 expect(wx.setClipboardData).toHaveBeenCalledTimes(1);
 page.onHide();expect(page.data.deliveryAddress).toBeNull();
});
it('tracks both directions through the refresh threshold and only reads after release',async()=>{
 const page=mount();await page.onShow();
 page.onOrderPull({detail:{dy:28},timeStamp:100});
 expect(page.data).toMatchObject({pullPhase:'dragging',refreshAngle:90,pullArmed:false});
 page.onOrderPull({detail:{dy:56},timeStamp:150});
 expect(page.data).toMatchObject({refreshAngle:180,pullArmed:true});
 page.onOrderPull({detail:{dy:80},timeStamp:190});
 expect(page.data).toMatchObject({refreshAngle:257,pullArmed:true});
 page.onOrderPull({detail:{dy:42},timeStamp:210});
 expect(page.data).toMatchObject({refreshAngle:135,pullArmed:false});
 expect(calls.order).toHaveBeenCalledOnce();
 page.resetOrderPull();
 expect(page.data).toMatchObject({pullPhase:'idle',refreshAngle:0,pullArmed:false});
 expect(calls.shipment).toHaveBeenCalledOnce();
 page.onOrderPull({detail:{dy:80},timeStamp:300});
 await page.refreshOrder({timeStamp:320});
 expect(calls.order).toHaveBeenCalledTimes(2);expect(calls.shipment).toHaveBeenCalledTimes(2);
 expect(page.data).toMatchObject({refreshing:false,pullPhase:'released',refreshAngle:257});
 page.resetOrderPull();
 expect(page.data).toMatchObject({pullPhase:'idle',refreshAngle:0,releaseTurn:0});
 page.onHide();
});
it('carries measured release speed into the spin and drops momentum after a hold',async()=>{
 const page=mount();await page.onShow();
 async function release(start:number,elapsed:number,hold:number){
  page.onOrderPull({detail:{dy:50},timeStamp:start});
  page.onOrderPull({detail:{dy:64},timeStamp:start+elapsed});
  await page.refreshOrder({timeStamp:start+elapsed+hold});
  const turn=page.data.releaseTurn;
  page.resetOrderPull();
  return turn;
 }
 const slow=await release(100,120,10);
 const fast=await release(400,35,10);
 const paused=await release(600,35,190);
 page.beginOrderPull({timeStamp:900});
 page.onOrderPull({detail:{dy:64},timeStamp:952});
 await page.refreshOrder({timeStamp:962});
 const singleMove=page.data.releaseTurn;
 page.resetOrderPull();
 expect(fast).toBeGreaterThan(slow);
 expect(slow).toBeGreaterThan(paused);
 expect(paused).toBeCloseTo(42.86,2);
 expect(singleMove).toBeGreaterThan(slow);
 expect(calls.order).toHaveBeenCalledTimes(5);expect(calls.dispatch).not.toHaveBeenCalled();
 page.onHide();
});
it('keeps the refresh threshold usable with the reduced-motion indicator',async()=>{
 const page=mount();await page.onShow();page.data.reducedMotion=true;
 page.onOrderPull({detail:{dy:68},timeStamp:100});
 expect(page.data).toMatchObject({pullPhase:'dragging',refreshAngle:0,pullArmed:true});
 await page.refreshOrder({timeStamp:110});
 page.onHide();
 expect(page.data).toMatchObject({pullPhase:'idle',refreshing:false});
 expect(calls.order).toHaveBeenCalledTimes(2);
});
it('keeps the dispatch draft visible during one pull refresh and waits for the latest shipment',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};
 let resolve!:(shipment:any)=>void;
 calls.shipment.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
 const refresh=page.refreshOrder();
 await vi.waitFor(()=>expect(calls.shipment).toHaveBeenCalledTimes(2));
 expect(page.data).toMatchObject({refreshing:true,order:{id:fixture.id},form,shipmentLoading:false});
 await page.refreshOrder();await page.submitShipment();
 expect(calls.order).toHaveBeenCalledTimes(2);expect(calls.dispatch).not.toHaveBeenCalled();
 resolve({orderId:fixture.id,logisticsState:'shipped',id:'shipment',wechatSyncState:'synced'});
 await refresh;
 expect(page.data).toMatchObject({refreshing:false,shipment:{id:'shipment',wechatSyncState:'synced'}});
 page.onHide();
});
it('rests after a failed refresh and clears private delivery details when authorization is denied',async()=>{
 const page=mount();calls.shipment.mockResolvedValueOnce({orderId:fixture.id,logisticsState:'awaiting_dispatch',
  deliveryAddress:{recipientName:'示例收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'示例路'}});
 await page.onShow();page.data.form={...form};
 calls.shipment.mockRejectedValueOnce({status:503});
 await page.refreshOrder();
 expect(wx.showToast).toHaveBeenCalledWith({title:'订单暂未更新，请重试',icon:'none'});
 expect(page.data).toMatchObject({refreshing:false,order:{id:fixture.id},form,deliveryAddress:{detail:'示例路'}});
 calls.shipment.mockRejectedValueOnce({status:403});
 await page.refreshOrder();
 expect(page.data).toMatchObject({refreshing:false,order:null,canDispatch:false,deliveryAddress:null});
 expect(calls.dispatch).not.toHaveBeenCalled();
 page.onHide();
});
it('uses the existing atomic dispatch endpoint once under repeated clicks',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};let finish!:(x:unknown)=>void;calls.dispatch.mockImplementation(()=>new Promise(r=>{finish=r;}));
 const first=page.submitShipment();await Promise.resolve();const second=page.submitShipment();await second;
 expect(calls.dispatch).toHaveBeenCalledTimes(1);expect(calls.dispatch.mock.calls[0]).toEqual([fixture.id,{
  expectedOrderVersion:4,trackingNumber:form.trackingNumber,carrierCode:form.carrierCode,carrierName:form.carrierName,
  evidenceReference:'dispatch:synthetic-shipment-key'},'synthetic-shipment-key']);
 expect((wx.showModal as any).mock.calls[0][0].content).toContain('自动记录当前交寄时间');
 calls.shipment.mockResolvedValue({id:'shipment',orderId:fixture.id,logisticsState:'shipped',wechatSyncState:'prepared'});finish({id:'shipment'});await first;
 expect(page.data.shipment.id).toBe('shipment');expect(page.data.shipment.wechatSyncState).toBe('prepared');expect(page.data.form.trackingNumber).toBe('');
});
it('interprets shipment time in Shanghai across UTC days and rejects invalid dates',()=>{
 expect(shanghaiShipmentInstant('2026-09-22','00:30')).toBe('2026-09-21T16:30:00.000Z');
 expect(shanghaiShipmentInstant('2026-03-08','02:30')).toBe('2026-03-07T18:30:00.000Z');
 expect(shanghaiShipmentInstant('2024-02-29','23:59')).toBe('2024-02-29T15:59:00.000Z');
 expect(shanghaiShipmentInstant('2026-02-29','09:00')).toBeNull();
 expect(shanghaiShipmentInstant('2026-13-01','09:00')).toBeNull();
 expect(shanghaiShipmentInstant('2026-09-22','24:00')).toBeNull();
});
it('recovers an ambiguous submit through the authoritative shipment instead of dispatching again',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};calls.dispatch.mockRejectedValue({status:504});
 calls.shipment.mockResolvedValue({id:'saved',orderId:fixture.id,logisticsState:'shipped',wechatSyncState:'verifying'});
 await page.submitShipment();await page.submitShipment();expect(calls.dispatch).toHaveBeenCalledTimes(1);expect(page.data.dispatchMessage).toContain('已核对到发货记录');expect(page.pendingDispatch).toBeNull();
});
it('discards mutation responses after page hide and never leaves old parcel details visible',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};let finish!:(x:unknown)=>void;calls.dispatch.mockImplementation(()=>new Promise(r=>{finish=r;}));
 const write=page.submitShipment();await Promise.resolve();page.onHide();finish({id:'late'});await write;
 expect(page.data).toMatchObject({order:null,shipment:null,canDispatch:false,form:{trackingNumber:''}});
});
it('clears order, parcel and controls when the server rejects revoked authority',async()=>{
 const page=mount();await page.onShow();page.data.form={...form};calls.dispatch.mockRejectedValue({status:403});await page.submitShipment();
 expect(page.data).toMatchObject({order:null,shipment:null,canDispatch:false});expect(page.pendingDispatch).toBeNull();
});
it('does not submit invalid tracking data, cancelled confirmation or a changed identity',async()=>{
 const page=mount();await page.onShow();page.data.form={...form,trackingNumber:'bad'};await page.submitShipment();expect(calls.dispatch).not.toHaveBeenCalled();
 page.data.form={...form};(wx.showModal as any).mockImplementation((options:any)=>options.success({confirm:false}));await page.submitShipment();expect(calls.dispatch).not.toHaveBeenCalled();
 session='operator-b';await page.submitShipment();expect(calls.dispatch).not.toHaveBeenCalled();expect(page.data.form.trackingNumber).toBe('');
});

it("releases an explicitly rejected input for correction while preserving ambiguous requests",async()=>{
 const page=mount();await page.onShow();page.data.form={...form};calls.dispatch.mockRejectedValue({status:422,code:"SHIPMENT_INPUT_INVALID"});await page.submitShipment();
 expect(page.pendingDispatch).toBeNull();expect(page.data.dispatchMessage).toContain("发货信息未通过校验");
 page.shipmentInput({currentTarget:{dataset:{field:"trackingNumber"}},detail:{value:"ACTUAL123"}});expect(page.data.form.trackingNumber).toBe("ACTUAL123");
});

it('registers the selected real handoff without courier fields and reuses an uncertain request',async()=>{
 const page=mount();await page.onShow();calls.dispatch.mockRejectedValueOnce({status:504});
 await page.submitWithoutLogistics();
 expect((wx.showActionSheet as any).mock.calls[0][0].itemList).toEqual(['同城配送','用户自提']);
 expect((wx.showModal as any).mock.calls[0][0]).toMatchObject({title:'确认买家已取货',content:expect.stringContaining('发货满 7 天')});
 expect(calls.dispatch.mock.calls[0]).toEqual([fixture.id,{deliveryMethod:'pickup',evidenceReference:'dispatch:synthetic-shipment-key',expectedOrderVersion:4},'synthetic-shipment-key']);
 expect(page.data.dispatchRecovery).toBe(true);
 await page.submitWithoutLogistics();expect(calls.dispatch).toHaveBeenCalledTimes(1);
 calls.shipment.mockResolvedValue({id:'saved',orderId:fixture.id,deliveryMethod:'pickup',logisticsState:'shipped',autoReceiptAt:'2026-11-27T06:00:00.000Z'});
 await page.submitShipment();
 expect(calls.dispatch.mock.calls[1]).toEqual(calls.dispatch.mock.calls[0]);
 expect(wx.showModal).toHaveBeenCalledTimes(1);expect(page.data.shipmentLabel).toBe('已发货');
});

it('leaves the order unchanged when the handoff chooser is cancelled',async()=>{
 const page=mount();await page.onShow();
 (wx.showActionSheet as any).mockImplementation((options:any)=>options.fail({errMsg:'showActionSheet:fail cancel'}));
 await page.submitWithoutLogistics();
 expect(wx.showModal).not.toHaveBeenCalled();expect(calls.dispatch).not.toHaveBeenCalled();expect(page.data.dispatchBusy).toBe(false);
});

it('runs manual recovery as query-only and drops responses after operator revocation',async()=>{
 const page=mount();calls.shipment.mockResolvedValue({id:'saved',orderId:fixture.id,logisticsState:'shipped',wechatSyncState:'manual_review'});
 await page.onShow();page.data.form={...form};calls.reconcile.mockResolvedValue({state:'manual_review',queryOutcome:'not_uploaded',queryOnly:true});
 await page.reconcile();expect(calls.dispatch).not.toHaveBeenCalled();expect(calls.reconcile).toHaveBeenCalledTimes(1);expect(page.data.dispatchMessage).toContain('尚未确认同一包裹');
 calls.reconcile.mockRejectedValue({status:403});await page.reconcile();expect(page.data).toMatchObject({order:null,shipment:null,canDispatch:false});
});

it('selects a carrier without asking the operator for its code and generates an honest operation reference only after confirmation',async()=>{const page=mount();await page.onShow();await vi.waitFor(()=>expect(page.data.carriers).toHaveLength(1));expect(page.data.carrierLabels).toEqual(['请选择快递公司','合成承运商']);page.selectCarrier({detail:{value:'1'}});expect(page.data.form).toMatchObject({carrierCode:'SF',carrierName:'合成承运商'});page.data.form={...form,evidenceReference:''};await page.submitShipment();expect(calls.dispatch).toHaveBeenCalledWith(fixture.id,expect.objectContaining({evidenceReference:'dispatch:synthetic-shipment-key'}),'synthetic-shipment-key');});
it('retains manual recovery for a failed carrier lookup and ignores a late list after switching accounts',async()=>{const page=mount();calls.carriers.mockRejectedValueOnce({status:503});await page.onShow();await vi.waitFor(()=>expect(page.data.carriersError).toContain('手动填写'));expect(page.data.canDispatch).toBe(true);let done!:(value:any)=>void;calls.carriers.mockImplementationOnce(()=>new Promise(resolve=>done=resolve));const read=page.loadCarriers();session='operator-b';done({carriers:[{id:'SF',name:'must not arrive'}]});await read;expect(page.data.carriers).toEqual([]);});

it('does not call carrier metadata for an already shipped or refund-paused order',async()=>{calls.shipment.mockResolvedValue({id:'shipped',orderId:fixture.id,logisticsState:'shipped'});const page=mount();await page.onShow();expect(calls.carriers).not.toHaveBeenCalled();calls.order.mockResolvedValue({...fixture,refundedCents:100});calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'awaiting_dispatch'});await page.onShow();expect(calls.carriers).not.toHaveBeenCalled();});

it('waits for selection when recognition is ambiguous and invalidates an auto-filled carrier on a new waybill',async()=>{
 const page=mount();await page.onShow();const carrier={id:'SF',name:'合成顺丰'};
 page.setTracking('SYNTHETIC-FIRST');calls.match.mockResolvedValueOnce({available:true,ambiguous:true,candidates:[carrier]});
 await page.detectCarrier();expect(page.data.form.carrierCode).toBe('');expect(page.data.carrierSuggestions).toEqual([carrier]);
 calls.scan.mockResolvedValueOnce('SYNTHETIC-SCAN');calls.match.mockResolvedValueOnce({available:true,ambiguous:false,candidates:[carrier]});
 await page.scanTracking();expect(page.data.form).toMatchObject({carrierCode:'SF',trackingNumber:'SYNTHETIC-SCAN'});
 page.setTracking('SYNTHETIC-NEW');expect(page.data.form.carrierCode).toBe('');
});

it('retries the same correction after a lost reply and on return to the same order',async()=>{
 const page=mount();const shipped={id:'saved',orderId:fixture.id,deliveryMethod:'express',logisticsState:'shipped',wechatSyncState:'synced',version:1};
 calls.shipment.mockResolvedValue(shipped);await page.onShow();page.openCorrection();page.data.form={...form};
 calls.reconcile.mockRejectedValueOnce({status:504});await page.reconcile();
 expect(page.data.shippingQueryPending).toBe(true);expect(calls.operationKey).toHaveBeenCalledTimes(1);
 page.onHide();
 calls.shipment.mockResolvedValue({...shipped,version:2,trackingNumber:form.trackingNumber});await page.onShow();
 expect(page.data.shippingQueryPending).toBe(true);
 calls.reconcile.mockResolvedValueOnce({correctionRecorded:true,state:'synced',queryOnly:true});
 await page.reconcile();expect(calls.reconcile.mock.calls[1]).toEqual(calls.reconcile.mock.calls[0]);
 expect(page.data.shippingQueryPending).toBe(false);expect(page.data.shipment.version).toBe(2);expect(calls.dispatch).not.toHaveBeenCalled();
 page.onUnload();
});

it('revalidates the order after a camera round trip and applies the scan without dispatching',async()=>{
 const page=mount();await page.onShow();
 let deliver!:(value:string)=>void;calls.scan.mockImplementationOnce(()=>new Promise(resolve=>{deliver=resolve;}));
 const scan=page.scanTracking();page.onHide();
 deliver('SF0000012345678');await scan;
 expect(page.data.form.trackingNumber).toBe('');
 await page.onShow();
 expect(page.data.form.trackingNumber).toBe('SF0000012345678');
 expect(calls.dispatch).not.toHaveBeenCalled();
 page.onUnload();
});

it('discards a scan if a different operator returns from the camera or the order is already shipped',async()=>{
 for(const next of ['operator','shipment']){
  const page=mount();session='operator-a';
  calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'awaiting_dispatch'});
  await page.onShow();
  let deliver!:(value:string)=>void;calls.scan.mockImplementationOnce(()=>new Promise(resolve=>{deliver=resolve;}));
  const scan=page.scanTracking();page.onHide();
  if(next==='operator')session='operator-b';
  else calls.shipment.mockResolvedValue({orderId:fixture.id,logisticsState:'shipped',version:1});
  await page.onShow();deliver('SF0000012345678');await scan;
  expect(page.data.form.trackingNumber).toBe('');
  page.onUnload();
 }
});

it('refreshes courier details on the authorized shipment read without re-reading the address',async()=>{
  const events=[{time:'2026-01-02T03:05:00Z',state:'in_transit',detail:'已发往杭州',message:'private annotation'},
    {time:'2026-01-02T02:00:00Z',state:'collected',detail:'【上海】快件已揽收，联系电话 00000000000'}];
  const parcel={id:'parcel',orderId:fixture.id,logisticsState:'shipped',deliveryMethod:'express',version:1,
    carrierCode:'YTO',trackingNumber:'SYNTHETIC123',receiptConfirmedAt:null,shippedAt:'2026-01-03T00:00:00Z',deliveryEvents:events};
  calls.shipment.mockResolvedValueOnce(parcel);
  const page=mount();await page.onShow();
  expect(page.data.shipment).toMatchObject({scansOpen:false,registeredLater:true});
  expect(page.data.shipment.scans.map((v:any)=>v.label)).toEqual(['运输中','已揽收']);
  expect(page.data.shipment.scans.map((v:any)=>v.detail)).toEqual(events.map(e=>e.detail));
  expect(JSON.stringify(page.data)).not.toContain('private annotation');
  page.toggleManagedTracking();
  expect(page.data.shipment.scansOpen).toBe(true);
  expect(calls.shipment).toHaveBeenCalledTimes(1);
  calls.shipment.mockResolvedValueOnce({...parcel,deliveryEvents:[{time:'2026-01-02T04:00:00Z',state:'delivered'},...events]});
  await page.recheckOrder();
  expect(calls.shipment).toHaveBeenLastCalledWith(fixture.id,page,false);
  expect(page.data).toMatchObject({shipmentLabel:'已签收',shipment:{scansOpen:true,receiptConfirmedAt:null}});
  expect(page.data.shipment.scans[0]).toMatchObject({label:'已签收',date:'2026.01.02 12:00'});
  calls.shipment.mockResolvedValueOnce({...parcel,version:2,trackingNumber:'REPLACED123',deliveryEvents:[]});
  await page.recheckOrder();
  expect(page.data.shipment).toMatchObject({scans:[],scansOpen:false});
  expect(JSON.stringify(page.data)).not.toContain('已发往杭州');
  calls.shipment.mockResolvedValueOnce(parcel);
  await page.recheckOrder();
  expect(page.data.shipment).toMatchObject({trackingNumber:'REPLACED123',scans:[]});
  calls.shipment.mockRejectedValueOnce({status:403});
  await page.recheckOrder();
  expect(page.data).toMatchObject({canReadShipment:false,shipment:null});
  page.onHide();
});

it('only calls a displayed courier contact for the authorized managed parcel revision',async()=>{
 const makePhoneCall=vi.fn((options:any)=>options.complete());
 (globalThis as any).wx.makePhoneCall=makePhoneCall;
 const events=['【网点服务电话：021-23456789】','揽收人 13800000001'].map(detail=>({time:'2026-01-02T03:05:00Z',detail,state:'unknown'}));
 const parcel={id:'parcel',orderId:fixture.id,logisticsState:'shipped',deliveryMethod:'express',version:1,
   carrierCode:'YTO',trackingNumber:'SYNTHETIC123',receiptConfirmedAt:null,shippedAt:'2026-01-03T00:00:00Z',deliveryEvents:events};
 calls.shipment.mockResolvedValueOnce(parcel);
 const page=mount();await page.onShow();
 const refs=()=>page.data.shipment.scans.map((s:any)=>s.parts.find((p:any)=>p.ref).ref);
 const [first,second]=refs();
 const tap=(ref:string)=>page.callCourier({currentTarget:{dataset:{ref,phoneNumber:'13800000003'}}});
 tap('13800000003');tap(second);
 expect(makePhoneCall).not.toHaveBeenCalled();
 tap(first);
 expect(makePhoneCall).toHaveBeenCalledWith(expect.objectContaining({phoneNumber:'02123456789'}));
 expect(page.data.shipment.scansOpen).toBe(false);
 page.toggleManagedTracking();tap(second);
 expect(makePhoneCall).toHaveBeenLastCalledWith(expect.objectContaining({phoneNumber:'13800000001'}));
 expect(page.data.shipment.scansOpen).toBe(true);
 calls.shipment.mockResolvedValueOnce({...parcel,version:2,trackingNumber:'REPLACED123'});
 await page.recheckOrder();
 tap(first);
 const [latest]=refs();
 page.data.canReadShipment=false;tap(latest);
 page.data.canReadShipment=true;page.onHide();tap(latest);
 expect(makePhoneCall).toHaveBeenCalledTimes(2);
 expect(calls.dispatch).not.toHaveBeenCalled();
});
