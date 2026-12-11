import {beforeEach,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({token:'buyer-a',request:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:mocks.request,historicalCommerceToken:()=>mocks.token,historicalCommerceClosed:()=>false,requireHistoricalCommerceAccess:()=>true}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
let page:any,open:any;const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',shipmentId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const result={orderId:id,shipmentId,source:'wechat_logistics_plugin',waybillToken:'synthetic-private-waybill-token-12345'};
const deferred=()=>{let resolve!:(value:unknown)=>void;const promise=new Promise(yes=>resolve=yes);return {promise,resolve};};
beforeEach(async()=>{
  vi.resetModules();vi.clearAllMocks();mocks.token='buyer-a';open=vi.fn();
  (globalThis as any).getApp=()=>({globalData:{sessionToken:mocks.token}});
  (globalThis as any).wx={setClipboardData:vi.fn().mockResolvedValue({})};
  (globalThis as any).requirePlugin=Object.assign(vi.fn(),{async:vi.fn().mockResolvedValue({openWaybillTracking:open})});
  (globalThis as any).Page=(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(patch:any){Object.assign(this.data,patch);}};};
  await import('../../apps/miniprogram/pages/order-detail/index');page.onLoad({id});page.syncSession();
  Object.assign(page.data,{coreReady:true,visible:true,order:{transactionSourceKind:'verified_commerce'},shipment:{id:shipmentId,trackingNumber:'SF123456789001'}});
});
it('opens one official view after duplicate taps and keeps the token out of page data',async()=>{
  const pending=deferred();mocks.request.mockReturnValue(pending.promise);
  const first=page.openLogistics();await page.openLogistics();expect(mocks.request).toHaveBeenCalledTimes(1);
  expect(mocks.request.mock.calls[0]![0]).toEqual({path:`/v1/me/orders/${id}/shipment/logistics-view`,method:'POST',data:{}});
  pending.resolve(result);await first;
  expect(open).toHaveBeenCalledExactlyOnceWith({waybillToken:result.waybillToken});expect(JSON.stringify(page.data)).not.toContain(result.waybillToken);
  expect(page.data.trackingLoading).toBe(false);
});
it('does not load the plugin before a verified server capability or open after hiding during plugin download',async()=>{
  expect((globalThis as any).requirePlugin.async).not.toHaveBeenCalled();
  const loading=deferred();(globalThis as any).requirePlugin.async.mockReturnValue(loading.promise);
  mocks.request.mockResolvedValue(result);const pending=page.openLogistics();
  await vi.waitFor(()=>expect((globalThis as any).requirePlugin.async).toHaveBeenCalledExactlyOnceWith('logisticsPlugin'));
  page.onHide();loading.resolve({openWaybillTracking:open});await pending;
  expect(open).not.toHaveBeenCalled();expect(JSON.stringify(page.data)).not.toContain(result.waybillToken);
});
it('recovers a failed plugin download without losing waybill copying',async()=>{
  mocks.request.mockResolvedValueOnce(result).mockResolvedValueOnce({orderId:id,shipmentId,source:'wechat_logistics',
    observedAt:'2026-11-30T06:30:00Z',events:[{time:'2026-11-30T06:26:00Z',message:'合成轨迹：已揽收'}]});
  (globalThis as any).requirePlugin.async.mockRejectedValue(Error('offline'));
  await page.openLogistics();expect(open).not.toHaveBeenCalled();expect(page.data.trackingLoading).toBe(false);
  expect(mocks.request.mock.calls[1]![0].path).toBe(`/v1/me/orders/${id}/shipment/tracking`);
  expect(page.data.tracking.events).toMatchObject([{message:'合成轨迹：已揽收'}]);
  await page.copyWaybill();expect((globalThis as any).wx.setClipboardData).toHaveBeenCalledWith({data:'SF123456789001'});
});
it.each(['hidden','changed member','changed shipment'])('never opens a stale response after %s',async kind=>{
  const pending=deferred();mocks.request.mockReturnValue(pending.promise);const first=page.openLogistics();
  if(kind==='hidden')page.onHide();else if(kind==='changed member'){mocks.token='buyer-b';page.syncSession();}else page.data.shipment.id='different';
  pending.resolve(result);await first;expect(open).not.toHaveBeenCalled();
});
it('keeps waybill copying available when official query is unavailable',async()=>{
  mocks.request.mockRejectedValue({title:'物流详情暂未开通，可以复制运单号查询或联系客服'});await page.openLogistics();
  expect(page.data.trackingError).toBe('物流暂未更新');expect(open).not.toHaveBeenCalled();
  await page.copyWaybill();expect((globalThis as any).wx.setClipboardData).toHaveBeenCalledWith({data:'SF123456789001'});
  page.data.closedRights=true;await page.openLogistics();expect(mocks.request).toHaveBeenCalledTimes(2);
});
it('uses the same versioned shipment for the plugin and the inline carrier fallback',async()=>{
  page.data.shipment.version=3;
  mocks.request.mockResolvedValueOnce(result).mockResolvedValueOnce({orderId:id,shipmentId,source:'jd_logistics',
    observedAt:'2026-12-01T01:30:00Z',events:[{time:'2026-12-01T01:15:00Z',label:'派送中',message:'隔离轨迹'}]});
  (globalThis as any).requirePlugin.async.mockRejectedValue(Error('offline'));
  await page.openLogistics();
  expect(mocks.request.mock.calls.map(call=>call[0].path)).toEqual([
    `/v1/me/orders/${id}/shipment/logistics-view?version=3`,`/v1/me/orders/${id}/shipment/tracking?version=3`
  ]);
  expect(page.data.tracking.events).toMatchObject([{date:'2026.12.01 09:15',label:'派送中',message:'隔离轨迹'}]);
  page.onHide();expect(page.data.tracking).toBeNull();
});

it('automatically reads the JD parcel on detail entry and keeps delivery separate from WeChat receipt',async()=>{
  const parcel={orderId:id,id:shipmentId,version:2,carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JD-FIXTURE-01',
    deliveryMethod:'express',logisticsState:'shipped',receiptConfirmedAt:null};
  const time='2026-01-01T00:00:00Z';
  const track=(label:string)=>({orderId:id,shipmentId,source:'jd_logistics',observedAt:time,events:[{time,label,message:'合成轨迹'}]});
  mocks.request.mockResolvedValueOnce(parcel).mockResolvedValueOnce(track('已签收'));
  await page.loadShipment();
  await vi.waitFor(()=>expect(page.data.shipment).toMatchObject({stateLabel:'已签收',fulfillmentLabel:'已签收'}));
  expect(page.data.shipment.receiptConfirmedAt).toBeNull();
  expect(open).not.toHaveBeenCalled();
  mocks.request.mockResolvedValueOnce(track('已退回'));
  await page.loadTracking();
  expect(page.data.shipment.stateLabel).toBe('已退回');
  expect(page.data.shipment.receiptConfirmedAt).toBeNull();
  mocks.request.mockResolvedValueOnce({...parcel,version:3,receiptConfirmedAt:time}).mockResolvedValueOnce(track('已签收'));
  await page.loadShipment();
  expect(page.data.shipment).toMatchObject({stateLabel:'已完成',fulfillmentLabel:'已完成',receiptConfirmedAt:time});
  expect(page.data.tracking.events[0].label).toBe('已签收');
});

it('shows the latest and first scan instantly, and disclosure never fetches tracking again',async()=>{
  const scans=['08:20','07:10','06:11'].map((time,index)=>({
    time:`2026-12-01T${time}:00Z`,message:'',label:['已签收','派送中','已揽收'][index]
  }));
  mocks.request.mockResolvedValueOnce({orderId:id,shipmentId,source:'jd_logistics',observedAt:scans[0]!.time,events:scans});
  await page.loadTracking();
  expect(page.data.tracking.preview.map((event:any)=>event.label)).toEqual(['已签收','已揽收']);
  page.toggleLogistics();expect(page.data.logisticsOpen).toBe(false);
  page.toggleLogistics();page.showTrackingHistory();expect(page.data.trackingSheetOpen).toBe(true);
  page.closeTrackingHistory();expect(page.data.trackingSheetOpen).toBe(false);
  expect(mocks.request).toHaveBeenCalledTimes(1);
});

it('paints a cached timeline before an overdue background refresh returns',async()=>{
  const network=deferred();
  const track={orderId:id,shipmentId,source:'jd_logistics',observedAt:'2026-12-01T01:30:00Z',
    events:[{time:'2026-12-01T01:15:00Z',label:'已揽收',message:''}]};
  mocks.request.mockResolvedValueOnce({...track,refreshDue:true}).mockReturnValueOnce(network.promise);
  await page.loadTracking(true,true);
  expect(page.data.tracking.events[0].label).toBe('已揽收');expect(page.data.trackingLoading).toBe(true);
  expect(mocks.request.mock.calls.map(([options])=>options.path)).toEqual([
    `/v1/me/orders/${id}/shipment/tracking?cache=prefer`,`/v1/me/orders/${id}/shipment/tracking`
  ]);
  network.resolve({...track,events:[{...track.events[0],label:'派送中'}]});
  await vi.waitFor(()=>expect(page.data.tracking.events[0].label).toBe('派送中'));
});
