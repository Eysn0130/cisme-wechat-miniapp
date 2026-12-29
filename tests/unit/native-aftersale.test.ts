import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({request:vi.fn(),authority:vi.fn(),login:vi.fn(),clearSuppression:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,requireMemberAccess:()=>true,
 historicalCommerceToken:()=>token,historicalCommerceClosed:()=>false,requireHistoricalCommerceAccess:()=>{m.login();return Boolean(token)},clearAuthenticationRedirectSuppression:m.clearSuppression}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority}));
vi.mock('../../apps/miniprogram/services/layout',()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>0}));
let def:any,token:string;
const record={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',orderId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',kind:'refund_only',state:'requested',version:1,amountCents:10000,reason:'合成原因',lines:[],resolved:false,refund:null};
beforeEach(()=>{vi.resetModules();m.login.mockClear();m.clearSuppression.mockClear();vi.useFakeTimers();token='synthetic';m.request.mockReset().mockResolvedValue({items:[record],nextCursor:null});m.authority.mockReset().mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.aftersale.review']});(globalThis as any).Page=(p:any)=>def=p;(globalThis as any).getApp=()=>({globalData:{sessionToken:token}});(globalThis as any).getCurrentPages=()=>[];(globalThis as any).wx={showModal:vi.fn((o:any)=>o.success({confirm:true})),navigateBack:vi.fn(),navigateTo:vi.fn(),redirectTo:vi.fn()};});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();});
async function page(management=false){await import('../../apps/miniprogram/pages/aftersale/index');const p={...def,data:structuredClone(def.data),setData(p:Record<string,unknown>){
 for(const [key,value] of Object.entries(p)){
  const [parent,field]=key.split('.');
  if(field)this.data[parent!][field]=value;
  else this.data[key]=value;
 }
}};p.onLoad({mode:management?'management':'',orderId:record.orderId});await p.onShow();return p;}
it('uses only server capabilities for management and keeps customer reads owner-scoped',async()=>{const p=await page();expect(p.data.coreReady).toBe(true);expect(m.authority).not.toHaveBeenCalled();expect(m.request.mock.calls[0]![0].path).toContain('/v1/me/aftersales?');const q=await page(true);expect(q.data.coreReady).toBe(true);expect(m.request.mock.calls.at(-1)![0].path).toContain('/v1/management/aftersales?');});
it('does not confuse returned stock, channel acceptance and verified refund success',async()=>{const p=await page(true);expect(p.normalize({...record,state:'refund_pending',refund:{submissionState:'accepted'},resolved:false}).label).toBe('退款处理中');expect(p.normalize({...record,resolved:true}).label).toBe('已退款');expect(p.selectActions({...record,state:'return_received',kind:'return_refund'})).toEqual([]);p.data.capabilities=['commerce.return.inspect'];expect(p.selectActions({...record,state:'return_received'})).toEqual([{action:'inspect_return',label:'提交质检',primary:true}]);});
it('uses the same key/payload after uncertainty and blocks duplicate submission',async()=>{const p=await page();p.selection=record.id;p.data.selected=record;p.data.available=[{action:'cancel',label:'撤回申请'}];p.data.note='原始合成说明';let reject!:(e:any)=>void;m.request.mockImplementationOnce(()=>new Promise((_,r)=>reject=r));const event={currentTarget:{dataset:{action:'cancel'}}};const write=p.submit(event);await Promise.resolve();await p.submit(event);reject({status:504});await write;const original=structuredClone(p.pending);p.data.note='不能替换原请求';m.request.mockResolvedValueOnce(record).mockResolvedValueOnce({items:[record],nextCursor:null}).mockResolvedValueOnce(record);await p.submit(event);const writes=m.request.mock.calls.map(([x])=>x).filter(x=>x.method==='POST');expect(writes).toHaveLength(2);for(const w of writes){expect(w.idempotencyKey).toBe(original.key);expect(w.data.note).toBe('原始合成说明');}});
it('clears private data and ignores late responses on hide',async()=>{const p=await page();let resolve!:(e:any)=>void;m.request.mockImplementationOnce(()=>new Promise(r=>resolve=r));p.data.note='合成私密说明';const load=p.load();p.onHide();resolve({items:[record],nextCursor:null});await load;expect(p.data.items).toEqual([]);expect(p.data.note).toBe('');expect(p.data.coreReady).toBe(false);});
it('requires fresh facts and explicit reconciliation after an interrupted request',async()=>{const p=await page();p.selection=record.id;p.data.selected=record;p.data.available=[{action:'cancel',label:'撤回申请'}];p.data.note='合成未确认操作';m.request.mockRejectedValueOnce({status:504});const event={currentTarget:{dataset:{action:'cancel'}}};await p.submit(event);await p.reconcile();expect(p.pending).not.toBeNull();expect(p.data.notice).toContain('核对');m.request.mockResolvedValueOnce(record);await vi.advanceTimersByTimeAsync(6000);expect(p.data.reconciliationReady).toBe(true);expect(p.pending).not.toBeNull();p.onHide();expect(p.pending).toBeNull();expect(p.data.needsReconcile).toBe(true);await p.onShow();p.data.note='新的申请';await p.submit(event);expect(m.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);await p.reconcile();expect(p.data.needsReconcile).toBe(false);expect(p.data.note).toBe('');});
it('revocation and session change erase case contacts and pending text',async()=>{const p=await page(true);p.data.selected={...record,returnDestination:{phone:'synthetic'}};p.data.note='private';m.authority.mockResolvedValueOnce({version:1,managementAvailable:false,capabilities:[]});await p.recheck();expect(p.data.selected).toBeNull();expect(p.data.note).toBe('');expect(p.data.coreReady).toBe(false);const q=await page();token='changed';await q.recheck();expect(q.data.items).toEqual([]);expect(q.data.coreReady).toBe(false);});
it('does not write after a modal returns to a different account',async()=>{const p=await page();p.selection=record.id;p.data.selected=record;p.data.available=[{action:'cancel',label:'撤回申请'}];p.data.note='合成审批说明';(globalThis as any).wx.showModal=(o:any)=>{token='another';o.success({confirm:true});};await p.submit({currentTarget:{dataset:{action:'cancel'}}});expect(m.request.mock.calls.some(([x])=>x.method==='POST')).toBe(false);});
it('offers remaining-item application only after the current case closes',async()=>{
 const p=await page();(globalThis as any).getCurrentPages=()=>[{route:'pages/order-detail/index',data:{id:record.orderId}},{route:'pages/aftersale/index'}];
 expect(p.data.hasOpenCase).toBe(true);p.chooseOrderItems();expect((globalThis as any).wx.navigateBack).not.toHaveBeenCalled();
 m.request.mockResolvedValueOnce({items:[{...record,state:'cancelled'}],nextCursor:null});await p.load();
 expect(p.data.hasOpenCase).toBe(false);p.chooseOrderItems();expect((globalThis as any).wx.navigateBack).toHaveBeenCalledWith(expect.objectContaining({delta:1}));
 await p.submit({currentTarget:{dataset:{action:'request'}}});expect(m.request.mock.calls.some(([x])=>x.method==='POST')).toBe(false);
});
it('keeps the active-case guard when paging older cases',async()=>{
 m.request.mockResolvedValueOnce({items:[record],nextCursor:'older'});
 const p=await page();expect(p.data.hasOpenCase).toBe(true);
 m.request.mockResolvedValueOnce({items:[{...record,id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',state:'cancelled'}],nextCursor:null});
 await p.load(true);expect(p.data.hasOpenCase).toBe(true);
 p.chooseOrderItems();expect((globalThis as any).wx.redirectTo).not.toHaveBeenCalled();
});
it('opens this order in support and refreshes customer case progress without clearing a draft',async()=>{
 const p=await page();p.selection=record.id;p.data.selected={...record,supportConversationId:'conversation'};p.data.note='我的运单说明';
 await p.openChat();expect(wx.navigateTo).toHaveBeenCalledWith({url:`/pages/support/index?orderId=${record.orderId}&caseId=${record.id}&aftersaleView=1`});
 m.request.mockResolvedValueOnce({...record,state:'awaiting_instruction',supportConversationId:'conversation'});
 await p.recheck();expect(p.data.selected.label).toBe('待客服发送退货指引');expect(p.data.note).toBe('我的运单说明');
});
it('presents a completed refund at the verified time and suppresses obsolete fulfillment actions',async()=>{
 const p=await page();p.selection=record.id;
 const detail={...record,state:'refund_pending',kind:'return_refund',claimBasis:'no_reason',amountCents:29800,resolved:true,
  lines:[{lineId:'fixture-line',productName:'头皮精华液',skuLabel:'头皮精华液 100ml',quantity:1}],
  refund:{reviewState:'approved',channelState:'succeeded',approvedAt:'2026-11-27T12:49:51Z',completedAt:'2026-11-27T12:54:23Z'},
  events:[{action:'request',version:1,createdAt:'2026-11-27T06:18:51Z'},
    {action:'request_refund',version:2,createdAt:'2026-11-27T12:49:51Z'}]};
 m.request.mockResolvedValueOnce(detail);await p.load();
 expect(p.data.selected).toMatchObject({label:'已退款',terminal:true,amountLabel:'298.00',buyerTimeline:[
  {label:'提交申请',date:'11月27日 14:18'}, {label:'同意退款',date:'11月27日 20:49'},
  {label:'退款成功',date:'11月27日 20:54',complete:true}
 ]});
 expect(p.data.selected.lines[0].specification).toBe('100ml');
 expect(p.data.available).toEqual([]);
});
it('registers the version actually used for an old valid return address and clears it on exit',async()=>{
 const p=await page();p.selection=record.id;
 const old={version:1,recipientName:'旧收件人',phone:'13800000000',region:'上海市',address:'合成旧地址',freightPayer:'merchant',instructions:''};
 const latest={...old,version:2,address:'合成新地址'};
 const detail={...record,kind:'return_refund',state:'awaiting_return',version:6,returnDestination:latest,returnInstructionHistory:[latest,old]};
 m.request.mockResolvedValueOnce(detail);
 await p.load();expect(p.data.shipmentInstruction.version).toBe(2);
 p.chooseShipmentInstruction({detail:{value:'1'}});expect(p.data.shipmentInstruction.version).toBe(1);
 p.data.carrier='合成物流';p.data.tracking='SYNTHETIC123456';
 m.request.mockResolvedValueOnce({...detail,state:'return_in_transit',version:7});
 await p.submit({currentTarget:{dataset:{action:'ship_return'}}});
 const write=m.request.mock.calls.map(([input])=>input).find(input=>input.method==='POST');
 expect(write.data).toMatchObject({action:'ship_return',instructionVersion:1,carrier:'合成物流',tracking:'SYNTHETIC123456',note:'登记退货运单'});
 p.onHide();expect(p.data.shipmentInstruction).toBeNull();
});
it('offers direct approval only from server shipping facts and current money capability',async()=>{
 const p=await page(true),unshipped={...record,kind:'return_refund',fulfillment:{state:'unshipped',canRefundWithoutReturn:true}};
 expect(p.selectActions(unshipped)).toContainEqual({action:'request_refund',label:'提交退款复核',primary:true});
 p.data.capabilities.push('commerce.refund.approve');
 expect(p.selectActions(unshipped)[0]).toEqual({action:'request_refund',label:'同意退款',primary:true});
 expect(p.selectActions({...unshipped,canReview:false})).toEqual([]);
 expect(p.selectActions({...unshipped,fulfillment:{state:'shipped',canRefundWithoutReturn:false}})).not.toContainEqual({action:'request_refund',label:'同意退款',primary:true});
});
it('atomically requests direct approval from an explicit confirmation without requiring a redundant note',async()=>{
 const p=await page(true),r={...record,orderNumber:'SYNTHETIC-ORDER',fulfillment:{state:'unshipped',canRefundWithoutReturn:true}};
 p.data.capabilities.push('commerce.refund.approve');p.selection=r.id;p.data.selected=r;p.data.available=p.selectActions(r);
 p.prepareAction({currentTarget:{dataset:{action:'request_refund'}}});expect(p.data.actionDirectRefund).toBe(true);
 m.request.mockResolvedValueOnce({...r,state:'refund_pending',refund:{reviewState:'approved'},version:2}).mockResolvedValueOnce({...r,state:'refund_pending',refund:{reviewState:'approved'},version:2});
 await p.submit({currentTarget:{dataset:{action:'request_refund'}}});
 const writes=m.request.mock.calls.map(([r])=>r).filter(r=>r.method==='POST');expect(writes).toHaveLength(1);
 expect(writes[0].data).toMatchObject({action:'request_refund',approveRefund:true,expectedVersion:1,note:'同意退款'});
 expect(p.data.selected.resolved).toBe(false);expect(p.data.selected.label).toBe('退款处理中');
});
it('keeps confirmed rows during refresh and offline errors, while disabling stale actions',async()=>{
 const p=await page(true);let reject!:(error:any)=>void;m.request.mockImplementationOnce(()=>new Promise((_,r)=>reject=r));
 const pending=p.load();await Promise.resolve();expect(p.data.items[0].id).toBe(record.id);expect(p.data.coreReady).toBe(true);
 reject({status:503});await pending;expect(p.data.items[0].id).toBe(record.id);expect(p.canAct()).toBe(false);expect(p.data.error).toContain('重试');
});
it('does not return the entire case queue when refreshing a selected case',async()=>{
 const p=await page(true);p.selection=record.id;m.request.mockClear().mockResolvedValue(record);await p.load();
 expect(m.request).toHaveBeenCalledTimes(1);expect(m.request.mock.calls[0]![0].path).toBe(`/v1/management/aftersales/${record.id}`);
});
it('clears the decision form and return contacts when leaving or changing identity',async()=>{
 const p=await page(true);p.data.actionId='send_return_instruction';p.data.returnPhone='13800000000';p.data.returnAddress='合成地址';p.data.recipientName='合成收件人';
 p.onHide();expect(p.data).toMatchObject({actionId:'',returnPhone:'',returnAddress:'',recipientName:'',selected:null});
});

it('returns unauthorized management entry to its usable workspace without an impossible retry panel',async()=>{
 m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.order.read']});
 const p=await page(true);expect(p.data).toMatchObject({items:[],selected:null,error:'',loading:false,coreReady:false});
 expect((globalThis as any).wx.redirectTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management/index'}));
 expect(m.request).not.toHaveBeenCalled();
});
it('keeps a transient read failure recoverable without pretending it is a permission rejection',async()=>{
 m.authority.mockRejectedValueOnce({status:503});const p=await page(true);
 expect(p.data.error).toContain('重试');expect(p.data.coreReady).toBe(false);expect((globalThis as any).wx.redirectTo).not.toHaveBeenCalled();
});

it('limits the two native pickup columns to verified windows and restores the saved wheel when canceled',async()=>{
 const p=await page();
 p.selection=record.id;
 p.data.selected={...record,state:'awaiting_return',jdPickup:{enabled:true,booking:null}};
 p.data.pickupOpen=true;
 const first={start:'2026-12-12T01:00:00Z',end:'2026-12-12T02:00:00Z',offer:'first'};
 const second={start:'2026-12-13T03:00:00Z',end:'2026-12-13T04:00:00Z',offer:'second'};
 m.request.mockResolvedValueOnce({slots:[first,second],address:{name:'合成联系人'}});
 await p.loadPickupOptions();
 expect(p.data.pickupRange).toEqual([['12月12日','12月13日'],['请选择时段','09:00–10:00']]);
 p.movePickupWheel({detail:{column:0,value:1}});
 expect(p.data.pickupRange[1]).toEqual(['请选择时段','11:00–12:00']);
 p.choosePickupOption({detail:{value:[1,1]}});
 expect(p.data.pickupLabel).toBe('12月13日 11:00–12:00');
 p.movePickupWheel({detail:{column:0,value:0}});
 p.restorePickupWheel();
 expect(p.data.pickupWheel).toEqual([1,1]);
 p.choosePickupOption({detail:{value:[1,8]}});
 expect(p.data.pickupLabel).toBe('12月13日 11:00–12:00');
 expect(m.request.mock.calls.filter(([input])=>input.path.endsWith('/book'))).toHaveLength(0);
});

it('suggests only recognizable carrier formats and respects a manual or custom choice',async()=>{
 const p=await page();
 p.data.mailOpen=true;
 const enter=(value:string)=>p.edit({currentTarget:{dataset:{field:'tracking'}},detail:{value}});
 enter('JDX000000123456');
 expect(p.data).toMatchObject({carrier:'京东快递',carrierAuto:true});
 enter('1234567890123');
 expect(p.data).toMatchObject({carrier:'',carrierIndex:0});
 enter('ＳＦ0000001234567');
 expect(p.data).toMatchObject({carrier:'顺丰速运',carrierAuto:true});
 p.pickReturnCarrier({detail:{value:'3'}});
 enter('JDX000000123456');
 expect(p.data).toMatchObject({carrier:'中通快递',carrierIndex:3,carrierAuto:false});
 p.pickReturnCarrier({detail:{value:String(p.data.manualCarrierIndex)}});
 p.edit({currentTarget:{dataset:{field:'carrier'}},detail:{value:'合成快递公司'}});
 expect(p.data.carrier).toBe('合成快递公司');
 p.onHide();
 expect(p.data).toMatchObject({carrier:'',carrierIndex:0,tracking:''});
});

it('shows each clipboard acknowledgment only after success and resets it independently',async()=>{
 const p=await page();
 p.selection=record.id;
 p.data.selected={...record,jdPickup:{booking:{waybill:'JD-RETURN-EXAMPLE'}},returnTracking:'SF-RETURN-EXAMPLE'};
 let callbacks!:WechatMiniprogram.SetClipboardDataOption;
 (globalThis as any).wx.setClipboardData=vi.fn((value:WechatMiniprogram.SetClipboardDataOption)=>{callbacks=value;});
 (globalThis as any).wx.hideToast=vi.fn();
 p.copyPickupWaybill();
 expect(p.data.copyLabels.pickup).toBeUndefined();
 expect(callbacks.data).toBe('JD-RETURN-EXAMPLE');
 callbacks.success?.({errMsg:'setClipboardData:ok'});
 expect(p.data.copyLabels.pickup).toBe('已复制');
 await vi.advanceTimersByTimeAsync(1200);
 p.copyReturnTracking();
 expect(callbacks.data).toBe('SF-RETURN-EXAMPLE');
 callbacks.fail?.({errMsg:'setClipboardData:fail'});
 expect(p.data.copyLabels.return).toBe('重试');
 await vi.advanceTimersByTimeAsync(1000);
 expect(p.data.copyLabels).toEqual({pickup:'',return:'重试'});
 p.onHide();
 await vi.advanceTimersByTimeAsync(2300);
 expect(p.data.copyLabels).toEqual({});
});

it('prioritizes physical receipt over the no-return exception for an inbound parcel',async()=>{
 const p=await page(true);
 const transit={...record,kind:'return_refund',state:'return_in_transit'};
 expect(p.selectActions(transit)).toEqual([{action:'approve_refund_without_return',label:'无需寄回处理'}]);
 p.data.capabilities.push('commerce.return.receive');
 expect(p.selectActions(transit)).toEqual([
  {action:'receive_return',label:'确认收件',primary:true},
  {action:'approve_refund_without_return',label:'无需寄回处理'}
 ]);
});

it('rehydrates an authorized return after the camera hides it and ignores a stale response for a changed case',async()=>{
 const instruction={version:1,recipientName:'云仓',phone:'00000000000',address:'示例地址',region:'上海市',freightPayer:'merchant'};
 const ready={...record,kind:'return_refund',state:'awaiting_return',returnDestination:instruction,returnInstructionHistory:[instruction]};
 for(const version of [1,2]){
  const p=await page();
  p.selection=ready.id;
  m.request.mockResolvedValueOnce(ready);
  await p.load();
  p.toggleMail();
  p.edit({currentTarget:{dataset:{field:'tracking'}},detail:{value:'123456789900'}});
  let capture!:WechatMiniprogram.ScanCodeOption;
  (globalThis as any).wx.scanCode=(options:WechatMiniprogram.ScanCodeOption)=>{capture=options;};
  const request=p.scanReturnTracking();
  p.onHide();
  expect(p.data.tracking).toBe('');
  capture.success?.({result:'https://label.example.invalid/?waybillNo=SF0000001234567',scanType:'QR_CODE'} as WechatMiniprogram.ScanCodeSuccessCallbackResult);
  await request;
  m.request.mockResolvedValueOnce({...ready,version});
  await p.onShow();
  if(version===1)expect(p.data).toMatchObject({tracking:'SF0000001234567',carrier:'顺丰速运',mailOpen:true});
  else expect(p.data).toMatchObject({tracking:'',mailOpen:false});
  p.onUnload();
 }
 expect(m.request.mock.calls.filter(([input])=>input.method==='POST')).toHaveLength(0);
});

it('updates a visible case list without replacing paged results or reading while hidden',async()=>{
 const p=await page();
 m.request.mockResolvedValueOnce({items:[{...record,state:'need_info'}],nextCursor:'more'});
 await vi.advanceTimersByTimeAsync(6000);
 expect(p.data.items[0].state).toBe('need_info');
 m.request.mockResolvedValueOnce({items:[{...record,id:'older'}],nextCursor:null});
 await p.load(true);
 await vi.advanceTimersByTimeAsync(12000);
 expect(p.data.items.map((row:any)=>row.id)).toEqual([record.id,'older']);
 expect(m.request).toHaveBeenCalledTimes(3);
 p.onHide();
 await vi.advanceTimersByTimeAsync(12000);
 expect(m.request).toHaveBeenCalledTimes(3);
});


it('lets authentication own the buyer return URL and never stacks a second login redirect',async()=>{
 token='';
 const p=await page();
 expect(m.login).toHaveBeenCalledTimes(1);
 expect((globalThis as any).wx.redirectTo).not.toHaveBeenCalled();
 expect(m.request).not.toHaveBeenCalled();
 expect(p.data).toMatchObject({items:[],selected:null,coreReady:false,loading:false,error:'请先登录查看售后记录。'});
 expect(m.clearSuppression).not.toHaveBeenCalled();
 p.retry();
 expect(m.clearSuppression).toHaveBeenCalledTimes(1);
 expect(m.login).toHaveBeenCalledTimes(2);
 expect((globalThis as any).wx.redirectTo).not.toHaveBeenCalled();
 p.onHide();
 token='verified';
 await p.onShow();
 expect(m.request).toHaveBeenCalledTimes(1);
 expect(p.data.coreReady).toBe(true);
 expect(m.login).toHaveBeenCalledTimes(2);
});
it('removes private buyer content before requesting a new login',async()=>{
 const p=await page();
 p.data.selected=record;
 p.data.note='不应再显示';
 token='';
 m.login.mockImplementationOnce(()=>expect(p.data).toMatchObject({selected:null,items:[],note:'',coreReady:false}));
 await p.load();
 expect(m.login).toHaveBeenCalledTimes(1);
 expect((globalThis as any).wx.redirectTo).not.toHaveBeenCalled();
});

it.each([false,true])('keeps aftersale product images local for management=%s and falls back for unknown codes',async management=>{
 const p=await page(management);
 const line={productName:'合成商品',skuLabel:'合成规格',quantity:1};
 const result=p.normalize({...record,lines:[
  {...line,productCode:'aigerong-moisture-shampoo-280',image:null},
  {...line,productCode:'aigerong-scalp-repair-essence-100',image:'stale'},
  {...line,productCode:'other',image:null},
  {...line,productCode:'other',image:'https://example.com/item.jpg'}
 ]});
 expect(result.lines.map((item:{image:string})=>item.image)).toEqual([
  '/pages/aftersale/assets/order-product-1.jpg','/pages/aftersale/assets/order-product-2.jpg',
  '/assets/icons/spray-bottle-plum.svg','https://example.com/item.jpg'
 ]);
});

it('expands buyer return lines for the displayed case only, without changing the refund or issuing requests',async()=>{
 const p=await page();
 const selected={...record,lines:Array.from({length:8},(_,index)=>({lineId:String(index),quantity:index+1}))};
 p.selection=selected.id;
 p.data.selected=selected;
 const before=structuredClone(selected);
 const requests=m.request.mock.calls.length;
 p.toggleCaseProducts();
 expect(p.data.expandedCaseId).toBe(selected.id);
 expect(p.data.selected).toEqual(before);
 p.toggleCaseProducts();
 expect(p.data.expandedCaseId).toBe('');
 p.data.selected={...selected,lines:selected.lines.slice(0,2)};
 p.toggleCaseProducts();
 expect(p.data.expandedCaseId).toBe('');
 p.data.selected=selected;
 p.selection='different-case';
 p.toggleCaseProducts();
 expect(p.data.expandedCaseId).toBe('');
 p.selection=selected.id;
 p.data.management=true;
 p.toggleCaseProducts();
 expect(p.data.expandedCaseId).toBe('');
 p.data.management=false;
 p.toggleCaseProducts();
 p.clear();
 expect(p.data.expandedCaseId).toBe('');
 expect(m.request).toHaveBeenCalledTimes(requests);
});
