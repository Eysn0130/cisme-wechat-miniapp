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
  Object.assign(page.data,{coreReady:true,visible:true,order:{id,status:'paid',transactionSourceKind:'verified_commerce'},
    shipment:{...expressParcel,version:1},showWechatTracking:true});
});
it('opens one official view after duplicate taps and keeps the token out of page data',async()=>{
  const pending=deferred();mocks.request.mockReturnValue(pending.promise);
  const first=page.openLogistics();await page.openLogistics();expect(mocks.request).toHaveBeenCalledTimes(1);
  expect(mocks.request.mock.calls[0]![0]).toEqual({path:`/v1/me/orders/${id}/shipment/logistics-view?version=1`,method:'POST',data:{}});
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
  expect(mocks.request.mock.calls[1]![0].path).toBe(`/v1/me/orders/${id}/shipment/tracking?version=1`);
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
  expect(page.data.trackingError).toBe('微信物流暂不可用，可复制运单号查询');expect(open).not.toHaveBeenCalled();
  await page.copyWaybill();expect((globalThis as any).wx.setClipboardData).toHaveBeenCalledWith({data:'SF123456789001'});
  page.data.closedRights=true;await page.openLogistics();expect(mocks.request).toHaveBeenCalledOnce();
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
    `/v1/me/orders/${id}/shipment/tracking?version=1&cache=prefer`,`/v1/me/orders/${id}/shipment/tracking?version=1`
  ]);
  network.resolve({...track,events:[{...track.events[0],label:'派送中'}]});
  await vi.waitFor(()=>expect(page.data.tracking.events[0].label).toBe('派送中'));
});

const expressParcel={orderId:id,id:shipmentId,version:2,carrierCode:'SF',carrierName:'顺丰速运',trackingNumber:'SF123456789001',
  deliveryMethod:'express',logisticsState:'shipped',receiptConfirmedAt:null};
const scanTime='2026-01-01T00:00:00Z';
const observation={orderId:id,shipmentId,source:'wechat_logistics',observedAt:scanTime,events:[{time:scanTime,state:'collected',message:'已揽收'}]};
const jdParcel={...expressParcel,carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JD123456789001'};
const jdScans={...observation,source:'jd_logistics'};
it.each([jdParcel,expressParcel])('offers WeChat on empty $carrierCode scans and retries only on tap after rejection',async parcel=>{
  mocks.request.mockResolvedValueOnce(parcel).mockResolvedValueOnce({...jdScans,events:[]})
    .mockRejectedValueOnce({status:503,code:'LOGISTICS_QUERY_REJECTED',title:'内部错误'}).mockResolvedValueOnce(result);
  await page.loadShipment();
  expect(page.data).toMatchObject({showWechatTracking:true,trackingError:'',tracking:{events:[]}});
  expect(mocks.request).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
  await page.openLogistics();
  expect(page.data).toMatchObject({showWechatTracking:true,trackingLoading:false,trackingError:'微信物流暂不可用，可复制运单号查询'});
  expect(mocks.request).toHaveBeenCalledTimes(3);
  expect((globalThis as any).requirePlugin.async).not.toHaveBeenCalled();
  await page.copyWaybill();expect(wx.setClipboardData).toHaveBeenCalledWith({data:parcel.trackingNumber});
  await page.openLogistics();
  expect(mocks.request.mock.calls.slice(2).map(([o])=>o.path)).toEqual(Array(2).fill(`/v1/me/orders/${id}/shipment/logistics-view?version=2`));
  expect(open).toHaveBeenCalledExactlyOnceWith({waybillToken:result.waybillToken});
  expect(page.data.trackingError).toBe('');
});
it.each(['failed','stale','empty'])('keeps old JD scans and offers manual query after a %s refresh',async state=>{
  mocks.request.mockResolvedValueOnce(jdParcel).mockResolvedValueOnce({...jdScans,refreshDue:true});
  if(state==='failed')mocks.request.mockRejectedValueOnce({status:503});
  else mocks.request.mockResolvedValueOnce(state==='empty'?{...jdScans,events:[]}:{...jdScans,refreshDue:true});
  mocks.request.mockResolvedValueOnce(result);
  await page.loadShipment();
  await vi.waitFor(()=>expect(page.data.trackingLoading).toBe(false));
  expect(page.data).toMatchObject({showWechatTracking:true,trackingError:'',tracking:{events:[{label:'已揽收'}]}});
  page.showTrackingHistory();expect(page.data.trackingSheetOpen).toBe(true);page.closeTrackingHistory();
  expect(mocks.request).toHaveBeenCalledTimes(3);expect(open).not.toHaveBeenCalled();
  await page.openLogistics();
  expect(open).toHaveBeenCalledOnce();expect(page.data.tracking.events[0].label).toBe('已揽收');
});
it('offers WeChat after JD fails and removes the extra entry when a fresh timeline arrives',async()=>{
  mocks.request.mockResolvedValueOnce(jdParcel).mockRejectedValueOnce({status:503})
    .mockResolvedValueOnce(jdParcel).mockResolvedValueOnce(jdScans);
  await page.loadShipment();
  expect(page.data).toMatchObject({showWechatTracking:true,trackingError:''});
  await page.loadShipment();expect(page.data.showWechatTracking).toBe(false);
  await page.openLogistics();expect(mocks.request).toHaveBeenCalledTimes(4);expect(open).not.toHaveBeenCalled();
});
it('retains the closed JD archive policy and rejects gift, held, unbound or revoked orders',async()=>{
  mocks.request.mockResolvedValueOnce({...jdParcel,receiptConfirmedAt:scanTime}).mockResolvedValueOnce({...jdScans,events:[]});
  await page.loadShipment();expect(page.data.showWechatTracking).toBe(false);
  await page.openLogistics();expect(mocks.request).toHaveBeenCalledTimes(2);
  mocks.request.mockClear();
  for(const patch of [{transactionSourceKind:'synthetic_nonproduction'},{id:'other'},{status:'cancelled'}]){
    page.data.order={id,status:'paid',transactionSourceKind:'verified_commerce',...patch};
    page.data.showWechatTracking=true;page.data.shipment=jdParcel;
    await page.openLogistics();
  }
  page.data.order={id,status:'paid',transactionSourceKind:'verified_commerce'};
  for(const patch of [{orderId:'other'},{version:0},{version:undefined},{deliveryMethod:'pickup'},{deliveryMethod:'local_delivery'},
      {logisticsState:'exception'},{holdReason:'aftersale'},{trackingNumber:''}]){
    page.data.shipment={...jdParcel,...patch};await page.openLogistics();
  }
  page.data.shipment=jdParcel;page.data.coreReady=false;await page.openLogistics();
  expect(mocks.request).not.toHaveBeenCalled();
});
it.each(['order','version','waybill','exception','closure'])('rechecks %s after the plugin download',async kind=>{
  const loading=deferred();(globalThis as any).requirePlugin.async.mockReturnValue(loading.promise);
  mocks.request.mockResolvedValueOnce(result);const pending=page.openLogistics();
  await vi.waitFor(()=>expect((globalThis as any).requirePlugin.async).toHaveBeenCalledOnce());
  if(kind==='order')page.data.id='other';
  if(kind==='version')page.data.shipment.version++;
  if(kind==='waybill')page.data.shipment.trackingNumber='UPDATED';
  if(kind==='exception')page.data.shipment.logisticsState='exception';
  if(kind==='closure')page.data.closedRights=true;
  loading.resolve({openWaybillTracking:open});await pending;
  expect(open).not.toHaveBeenCalled();expect(page.data.trackingLoading).toBe(false);
});
it('refreshes a revoked waybill once without opening an old token or replaying a registration',async()=>{
  mocks.request.mockRejectedValueOnce({code:'LOGISTICS_BINDING_CHANGED',status:409})
    .mockResolvedValueOnce({...jdParcel,logisticsState:'exception'});
  page.data.tracking={events:[{message:'OLD'}]};
  await page.openLogistics();await page.openLogistics();
  expect(page.data).toMatchObject({tracking:null,showWechatTracking:false,shipment:{logisticsState:'exception'}});
  expect(mocks.request.mock.calls.map(([o])=>o.method||'GET')).toEqual(['POST','GET']);
  expect(open).not.toHaveBeenCalled();
});
it('never offers a plugin based on a timeline belonging to a different shipment',async()=>{
  mocks.request.mockResolvedValueOnce(jdParcel).mockResolvedValueOnce({...jdScans,shipmentId:'another'})
    .mockRejectedValueOnce({status:503});
  await page.loadShipment();await page.openLogistics();
  expect(page.data).toMatchObject({shipment:null,tracking:null,showWechatTracking:false});
  expect(mocks.request.mock.calls.every(([o])=>!o.method||o.method==='GET')).toBe(true);
});
it('keeps an actionable retry after a failed plugin launch and empty carrier fallback',async()=>{
  mocks.request.mockResolvedValueOnce(jdParcel).mockResolvedValueOnce({...jdScans,events:[]})
    .mockResolvedValueOnce(result).mockResolvedValueOnce({...jdScans,events:[]});
  (globalThis as any).requirePlugin.async.mockRejectedValueOnce(Error('offline'));
  await page.loadShipment();await page.openLogistics();
  expect(page.data).toMatchObject({showWechatTracking:true,trackingLoading:false,trackingError:'微信物流暂不可用，可复制运单号查询'});
  expect(mocks.request.mock.calls.filter(([o])=>o.method==='POST')).toHaveLength(1);
});
it.each(['SHIPPING_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_OUTBOUND_NOT_AUTHORIZED','LOGISTICS_NOT_ENABLED'])(
  'offers the buyer plugin on %s and does not poll an unavailable provider',async code=>{
    mocks.request.mockResolvedValueOnce(expressParcel).mockRejectedValueOnce({code,status:503})
      .mockResolvedValueOnce(expressParcel).mockResolvedValueOnce(result);
    await page.loadShipment();await page.loadShipment();
    expect(page.data).toMatchObject({trackingLoading:false,trackingUnavailable:true,shipment:{trackingNumber:expressParcel.trackingNumber}});
    expect(open).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.map(([o])=>o.path)).toEqual(['/shipment','/shipment/tracking?version=2&cache=prefer','/shipment'].map(p=>'/v1/me/orders/'+id+p));
    await page.copyWaybill();expect(wx.setClipboardData).toHaveBeenCalledWith({data:expressParcel.trackingNumber});
    await page.openLogistics();
    expect(open).toHaveBeenCalledExactlyOnceWith({waybillToken:result.waybillToken});
    expect(JSON.stringify(page.data)).not.toContain(result.waybillToken);
  });
it('does not use the old consignment after a changed binding even when reloading fails',async()=>{
  page.data.shipment={...expressParcel};
  page.data.tracking={events:[{message:'OLD'}]};page.data.trackingSheetOpen=true;
  mocks.request.mockRejectedValueOnce({code:'LOGISTICS_BINDING_CHANGED',status:409}).mockRejectedValueOnce({status:503});
  await page.loadTracking();await page.copyWaybill();
  expect(mocks.request).toHaveBeenCalledTimes(2);
  expect(page.data).toMatchObject({tracking:null,trackingSheetOpen:false,shipment:null,shipmentError:'暂时无法获取物流信息，可联系售后'});
  expect(wx.setClipboardData).not.toHaveBeenCalled();
});
it('clears the old trajectory when the carrier or version changes and will not regress on a late version',async()=>{
  page.data.shipment={...expressParcel};
  page.data.tracking={events:[{message:'OLD'}]};page.data.trackingSheetOpen=true;
  const updated={...expressParcel,carrierName:'京东快递',carrierCode:'JD',version:3};
  mocks.request.mockResolvedValueOnce(updated).mockRejectedValueOnce({status:503}).mockResolvedValueOnce(expressParcel);
  await page.loadShipment();
  expect(page.data).toMatchObject({tracking:null,trackingSheetOpen:false,shipment:{version:3,carrierCode:'JD'}});
  await page.loadShipment();
  expect(page.data.shipment.version).toBe(3);
  expect(mocks.request).toHaveBeenCalledTimes(3);
});
it('sorts scans, preserves a shipment exception and never uses a carrier scan as buyer receipt',async()=>{
  const parcel={...expressParcel,logisticsState:'exception'};
  mocks.request.mockResolvedValueOnce(parcel).mockResolvedValueOnce({...observation,
    events:[...observation.events,{time:'2026-01-02T00:00:00Z',state:'held',message:'合成异常'}]});
  await page.loadShipment();
  expect(page.data.shipment).toMatchObject({stateLabel:'物流异常，请联系客服',fulfillmentLabel:'物流异常',receiptConfirmedAt:null});
  expect(page.data.tracking.preview.map((e:any)=>e.label)).toEqual(['运输异常','已揽收']);
});
it('checks a stale snapshot once even for a received shipment, without recursion or reopening receipt',async()=>{
  const parcel={...expressParcel,receiptConfirmedAt:scanTime};
  const stale={...observation,refreshDue:true};
  mocks.request.mockResolvedValueOnce(parcel).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
  await page.loadShipment();
  await vi.waitFor(()=>expect(page.data.trackingLoading).toBe(false));
  expect(mocks.request).toHaveBeenCalledTimes(3);
  expect(page.data.shipment.fulfillmentLabel).toBe('已完成');
  expect(page.data.trackingError).toBe('');
});

it('refreshes a paid unshipped detail once per active read and preserves the parcel through an empty provider retry',async()=>{
  page.data.order={...page.data.order,id,status:'paid'};page.data.loading=false;
  page.data.shipment={orderId:id,logisticsState:'awaiting_dispatch'};
  const network=deferred();
  mocks.request.mockReturnValueOnce(network.promise).mockResolvedValueOnce(observation)
    .mockResolvedValueOnce(expressParcel).mockResolvedValueOnce({...observation,events:[]});
  const refresh=page.refreshVisibleOrder();
  await page.refreshVisibleOrder();expect(mocks.request).toHaveBeenCalledTimes(1);
  network.resolve(expressParcel);await refresh;
  expect(page.data.shipment).toMatchObject({trackingNumber:expressParcel.trackingNumber,stateLabel:'已揽收',fulfillmentLabel:'已发货'});
  await page.refreshVisibleOrder();
  expect(page.data.tracking.events[0].label).toBe('已揽收');
  expect(page.data.trackingError).toBe('');
  expect(mocks.request).toHaveBeenCalledTimes(4);
  page.onHide();await page.refreshVisibleOrder();expect(mocks.request).toHaveBeenCalledTimes(4);
});

it('does not replay a disabled provider when the on-demand logistics plugin fails',async()=>{
  mocks.request.mockResolvedValueOnce(expressParcel).mockRejectedValueOnce({code:'LOGISTICS_NOT_ENABLED',status:503})
    .mockRejectedValueOnce({code:'LOGISTICS_QUERY_OUTCOME_UNKNOWN',status:503});
  await page.loadShipment();await page.openLogistics();
  expect(mocks.request).toHaveBeenCalledTimes(3);expect(open).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({trackingLoading:false,trackingError:'微信物流暂不可用，可复制运单号查询'});
  await page.copyWaybill();expect(wx.setClipboardData).toHaveBeenCalledWith({data:expressParcel.trackingNumber});
});

it('paints embedded scans before a slow buyer query and keeps newer warehouse observations over late responses',async()=>{
  const read=deferred();
  const earlier={time:'2026-01-02T00:01:00Z',state:'collected'};
  const newer={time:'2026-01-02T01:02:00Z',state:'out_for_delivery',message:'private annotation'};
  mocks.request.mockResolvedValueOnce({...expressParcel,deliveryEvents:[earlier,newer]}).mockReturnValueOnce(read.promise);
  const pending=page.loadShipment();
  await vi.waitFor(()=>expect(page.data.tracking?.events[0]).toMatchObject({label:'派送中',date:'2026.01.02 09:02',message:''}));
  expect(JSON.stringify(page.data)).not.toContain('private annotation');
  expect(page.data.tracking.preview.map((e:any)=>e.label)).toEqual(['派送中','已揽收']);
  read.resolve({...observation,source:'huice_logistics'});
  await pending;
  expect(page.data.tracking.events[0].label).toBe('派送中');
  mocks.request.mockResolvedValueOnce({...observation,source:'huice_logistics',events:[
    {time:'2026-01-02T01:30:00Z',state:'delivered',message:''}]});
  await page.loadTracking();
  expect(page.data.shipment).toMatchObject({stateLabel:'已签收',fulfillmentLabel:'已签收',receiptConfirmedAt:null});
  expect(page.data.showWechatTracking).toBe(false);
  expect(open).not.toHaveBeenCalled();
});

it('refreshes scans from the shipment even after upstream access is disabled, then drops them on a hold',async()=>{
  const events=[{time:'2026-01-02T00:05:00Z',state:'in_transit'}];
  mocks.request.mockResolvedValueOnce(expressParcel).mockRejectedValueOnce({code:'LOGISTICS_NOT_ENABLED',status:503})
    .mockResolvedValueOnce({...expressParcel,deliveryEvents:events})
    .mockResolvedValueOnce({...expressParcel,holdReason:'refund',deliveryEvents:events});
  await page.loadShipment();
  expect(page.data.trackingUnavailable).toBe(true);
  await page.loadShipment();
  expect(page.data.tracking.preview[0].label).toBe('运输中');
  expect(page.data.showWechatTracking).toBe(false);
  page.showTrackingHistory();
  expect(page.data.trackingSheetOpen).toBe(true);
  await page.loadShipment();
  expect(page.data).toMatchObject({tracking:null,trackingSheetOpen:false,showWechatTracking:false});
  expect(mocks.request.mock.calls.filter(([o])=>o.path.includes('/tracking'))).toHaveLength(1);
});

it('rejects embedded scans after account closure and skips malformed or future events',async()=>{
  const events=[{time:'invalid',label:'已签收'},
    {time:'2099-10-07T12:00:00Z',label:'已签收'},{time:'2026-01-02T03:05:00Z',state:'collected'}];
  const parcel={...expressParcel,shippedAt:'2026-01-02T02:00:00Z',deliveryEvents:events};
  mocks.request.mockResolvedValueOnce(parcel).mockRejectedValueOnce({status:503}).mockResolvedValueOnce(parcel);
  await page.loadShipment();
  expect(page.data.tracking.events.map((e:any)=>e.label)).toEqual(['已揽收']);
  page.data.closedRights=true;
  await page.loadShipment();
  expect(page.data.tracking).toBeNull();
  expect(JSON.stringify(page.data)).not.toContain('deliveryEvents');
  expect(mocks.request).toHaveBeenCalledTimes(3);
});

it.each(['huice_logistics','kuaidi100'])('preserves an authenticated %s delivery before manual entry, without marking buyer receipt',async(source)=>{
  const events=[{time:'2026-01-02T00:05:00Z',state:'delivered',message:''}];
  const parcel={...expressParcel,shippedAt:'2026-01-03T00:00:00Z',deliveryEvents:events};
  mocks.request.mockResolvedValueOnce(parcel).mockResolvedValueOnce({...observation,source,events});
  await page.loadShipment();
  expect(page.data.tracking.preview[0].label).toBe('已签收');
  expect(page.data.shipment).toMatchObject({fulfillmentLabel:'已签收',receiptConfirmedAt:null});
  expect(open).not.toHaveBeenCalled();
});

it('keeps authorized carrier detail in the buyer preview and timeline without crossing a waybill change',async()=>{
  const scans=[
    {time:'2026-01-01T00:10:00Z',state:'in_transit',detail:'已从【宁波转运中心】发出，下一站【上海】'},
    {time:'2026-01-01T00:05:00Z',state:'in_transit',detail:'已到达宁波转运中心'},
    {time:scanTime,state:'collected',detail:'宁波已揽收'}
  ];
  const parcel={...expressParcel,carrierCode:'YTO',carrierName:'圆通速递',trackingNumber:'YT1000000000000'};
  const response=deferred();
  mocks.request.mockResolvedValueOnce({...parcel,deliveryEvents:scans}).mockReturnValueOnce(response.promise);
  const read=page.loadShipment();
  await vi.waitFor(()=>expect(page.data.tracking?.events[0].detail).toBe(scans[0]!.detail));
  const events=scans.map(e=>({...e,message:'private carrier remark'}));
  response.resolve({...observation,source:'kuaidi100',observedAt:scans[0]!.time,events});
  await read;
  expect(page.data.tracking.preview.map((e:any)=>page.data.tracking.events[e.pos].detail)).toEqual([scans[0]!.detail,scans[2]!.detail]);
  expect(page.data.tracking.events.map((e:any)=>e.detail)).toEqual(scans.map(s=>s.detail));
  expect(page.data.tracking.events.map((e:any)=>e.message)).toEqual(['','','']);
  expect(page.data.shipment).toMatchObject({stateLabel:'运输中',receiptConfirmedAt:null});
  expect(JSON.stringify(page.data)).not.toContain('private carrier remark');
  page.showTrackingHistory();
  expect(page.data.trackingSheetOpen).toBe(true);
  mocks.request.mockResolvedValueOnce({...parcel,version:3,trackingNumber:'YT2000000000000'})
    .mockResolvedValueOnce({...observation,source:'kuaidi100',events:[]});
  await page.loadShipment();
  expect(page.data.trackingSheetOpen).toBe(false);
  expect(JSON.stringify(page.data)).not.toContain('宁波');
});

it('retains distinct same-second details, unknown history and long original text without inferring signed delivery',async()=>{
  const details=['已签收','【上海营业部】 快递员 00000000000\n取件码 0-123','<a>测试</a> '+'完整快递反馈 '.repeat(180)];
  const events=details.map(detail=>({time:scanTime,state:'unknown',message:'',detail,privateNote:'hidden-field'}));
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events:[...events,
    {time:scanTime,state:'unknown',message:'',detail:{text:'hidden-field'}}]});
  await page.loadTracking();
  const timeline=page.data.tracking.events;
  expect(timeline.map((e:any)=>e.detail)).toEqual([...details,undefined]);
  expect(new Set(timeline.map((e:any)=>e.key)).size).toBe(4);
  expect(timeline.every((e:any)=>e.label==='物流更新')).toBe(true);
  expect(page.data.shipment).toMatchObject({stateLabel:'物流更新',receiptConfirmedAt:null,fulfillmentLabel:'已发货'});
  expect(JSON.stringify(page.data)).not.toContain('hidden-field');
  expect(open).not.toHaveBeenCalled();
  page.onHide();
  expect(page.data.tracking).toBeNull();
});

it('keeps status and location without repeating the title, context or a second copy in the preview',async()=>{
  const events=Array.from({length:400},(_,i)=>({time:scanTime,state:'unknown',message:'',detail:'在上海 '+i,
    status:i?'物流更新':'已到站',location:i?'上海':'上海浦东'}));
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events});
  await page.loadTracking();
  expect(page.data.tracking.events).toHaveLength(400);
  expect(page.data.tracking.events[0].info).toBe('已到站 · 上海浦东');
  expect(page.data.tracking.events[1].info).toBeUndefined();
  expect(JSON.stringify(page.data.tracking.preview)).not.toContain('在上海');
});

it('dials only the tapped visible contact, never an arbitrary, hidden or stale number',async()=>{
  const detail='正在派件快递员：+86 138 0000 0001，网点:021-2345 6789、400-123-4567。\n官方客服：95554。';
  const events=[detail,'揽收人 13800000002','【网点服务电话：0571-2345678】'].map(detail=>({time:scanTime,state:'unknown',detail,message:''}));
  const makePhoneCall=vi.fn(),showToast=vi.fn();
  Object.assign((globalThis as any).wx,{makePhoneCall,showToast});
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events});
  await page.loadTracking();
  const [first,middle,last]=page.data.tracking.events;
  const refs=(scan:any)=>scan.parts.map((p:any)=>p.ref).filter(Boolean);
  const tap=(ref:string)=>page.callCourier({currentTarget:{dataset:{ref,phone:'13800000003'}}});
  expect(first.parts.map((p:any)=>p.text).join('')).toBe(detail);
  expect(refs(first)).toHaveLength(4);
  expect(makePhoneCall).not.toHaveBeenCalled();
  tap('13800000003');tap(refs(middle)[0]);
  page.setData({logisticsOpen:false});
  tap(refs(last)[0]);
  expect(makePhoneCall).not.toHaveBeenCalled();
  for(const [i,phoneNumber] of ['13800000001','02123456789','4001234567','95554'].entries()){
    tap(refs(first)[i]);tap(refs(first)[i]);
    expect(makePhoneCall).toHaveBeenCalledTimes(i+1);
    const call=makePhoneCall.mock.lastCall![0];
    expect(call.phoneNumber).toBe(phoneNumber);
    call.fail({errMsg:'makePhoneCall:fail cancel'});call.complete();
  }
  expect(showToast).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({logisticsOpen:false,trackingSheetOpen:false});
  page.setData({logisticsOpen:true});
  tap(refs(last)[0]);
  const call=makePhoneCall.mock.lastCall![0];
  expect(call.phoneNumber).toBe('05712345678');
  call.fail({errMsg:'makePhoneCall:fail'});call.complete();
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({title:expect.stringContaining('手动拨号')}));
  page.showTrackingHistory();
  tap(refs(middle)[0]);
  expect(makePhoneCall.mock.lastCall![0].phoneNumber).toBe('13800000002');
  makePhoneCall.mock.lastCall![0].complete();
  expect(page.data.trackingSheetOpen).toBe(true);
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events});
  await page.loadTracking();
  tap(refs(first)[0]);
  mocks.token='other-member';tap(refs(page.data.tracking.events[0])[0]);
  expect(makePhoneCall).toHaveBeenCalledTimes(6);
  expect(open).not.toHaveBeenCalled();
});

it('binds bracketed courier mobiles before the delivery verb and skips caller-ID prefixes and staff IDs',async()=>{
  const detail='【示例站】测试员（13800000001）正在为您派件（95554号段），网点电话：021-23456789。';
  const events=[detail,'快件已揽收，揽收人:123456（021-23456789）','取件码（13800000001）正在为您派件']
    .map(detail=>({time:scanTime,state:'unknown',detail,message:''}));
  const makePhoneCall=vi.fn((o:any)=>o.complete());
  Object.assign((globalThis as any).wx,{makePhoneCall});
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events});
  await page.loadTracking();
  const [first,next,last]=page.data.tracking.events;
  expect(first.parts.map((p:any)=>p.text).join('')).toBe(detail);
  const numbers=(e:any)=>e.parts.filter((p:any)=>p.ref);
  expect(numbers(first).map((p:any)=>p.text)).toEqual(['13800000001','021-23456789']);
  expect(numbers(next).map((p:any)=>p.text)).toEqual(['021-23456789']);
  expect(last.parts).toBeUndefined();
  page.callCourier({currentTarget:{dataset:{ref:numbers(first)[0].ref}}});
  expect(makePhoneCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({phoneNumber:'13800000001'}));
});

it('does not make identifiers, codes, masks, URLs or incomplete numbers actionable',async()=>{
  const examples=['取件码 95554','提货码 13800000001','运单号：13800000001','包裹号：13800000001','2026-01-01 09:55:54',
    '138****0001','13800000001*','YT13800000001','95555','021-123','138000000012','13800000001-5',
    'https://invalid.example/13800000001','<a href="tel:95554">链接</a>','tel:13800000001'];
  const events=examples.map(v=>({time:scanTime,state:'unknown',detail:'派送员提醒，'+v,message:''}));
  mocks.request.mockResolvedValueOnce({...observation,source:'kuaidi100',events});
  await page.loadTracking();
  expect(page.data.tracking.events.map((e:any)=>e.detail)).toEqual(events.map(e=>e.detail));
  expect(page.data.tracking.events.every((e:any)=>!e.parts)).toBe(true);
});
