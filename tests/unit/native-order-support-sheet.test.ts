import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const m=vi.hoisted(()=>({read:vi.fn(),write:vi.fn(),token:'member-a'}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({pageRead:m.read,cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.write,requireMemberAccess:()=>true,
 historicalCommerceToken:()=>m.token,historicalCommerceClosed:()=>false,requireHistoricalCommerceAccess:()=>Boolean(m.token)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>0}));
let definition:any;
const orderId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const lineId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const record={id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',orderId,state:'requested',kind:'return_refund',reason:'',claimBasis:'no_reason',requestedAt:'2026-09-23T10:00:00Z',amountCents:29800,supportConversationId:null,returnDestination:null,refund:null,resolved:false};
const availability={lines:[{lineId,remainingQuantity:2}]};
const reply=(input:{path:string},items:any[]=[record])=>{
 if(input.path.includes('/aftersales/availability'))return availability;
 if(input.path.includes('/aftersales?'))return {items};
 throw new Error('Unexpected aftersale request');
};
function deferred(){let resolve!:(value:any)=>void;const promise=new Promise<any>(yes=>resolve=yes);return{resolve,promise};}
async function page(){
 await import('../../apps/miniprogram/pages/order-detail/index');
 const p={...definition,data:structuredClone(definition.data),setData(values:any){Object.assign(this.data,values);}};
 p.lastSessionToken=m.token;p.lastSessionRevision=0;
 Object.assign(p.data,{id:orderId,visible:true,pageAlive:true,coreReady:true,supportSheetOpen:true,
   order:{id:orderId,lines:[{id:lineId,productName:'合成商品',skuLabel:'合成规格'}]}});
 return p;
}
beforeEach(()=>{
 vi.resetModules();vi.useFakeTimers();m.token='member-a';m.read.mockReset();m.write.mockReset();
 m.read.mockImplementation((_page:any,input:any)=>Promise.resolve(reply(input)));
 (globalThis as any).Page=(value:any)=>definition=value;
 (globalThis as any).getApp=()=>({globalData:{sessionToken:m.token}});
 (globalThis as any).wx={setClipboardData:vi.fn(),navigateTo:vi.fn(),showModal:vi.fn(),getStorageSync:vi.fn()};
});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();});
describe('order support sheet owns reads and reflects current cases',()=>{
 it('updates the case while polling instead of deriving progress from chat text',async()=>{
  const p=await page();await p.loadSupportSheet();
  expect(p.data.sheetCaseAmount).toBe('298.00');
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[{...record,state:'awaiting_instruction'}])));
  await p.loadSupportSheet('poll');expect(p.data.sheetCase.state).toBe('awaiting_instruction');expect(p.data.sheetCaseLabel).toBe('客服正在准备退货信息');
 });
 it('refreshes the order label when its active case is rejected',async()=>{
  const p=await page();
  const original={...p.data.order,status:'paid',createdAt:record.requestedAt,expiresAt:record.requestedAt};
  p.data.order={...original,aftersale:{caseId:record.id,phase:'returning'},statusLabel:'退货中'};
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(input.path===`/v1/me/orders/${orderId}`?original:
    reply(input,[{...record,state:'rejected',rejectionReason:'请补充照片。'}])));
  await p.loadSupportSheet('poll');
  expect(p.data.sheetPreviousCase.state).toBe('rejected');
  expect(p.data.order.statusLabel).toBe('已支付');
 });
 it.each(['cancelled','rejected'])('does not let an old %s case block a new request',async state=>{
  const p=await page();m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[{...record,state}])));
  await p.loadSupportSheet();expect(p.data.sheetCase).toBeNull();expect(p.data.sheetPreviousCase.state).toBe(state);expect(p.data.sheetCasesReady).toBe(true);
 });
 it('opens the shared conversation with this order and the current case without reading or writing chat from the sheet',async()=>{
  const p=await page();await p.loadSupportSheet();await p.loadSupportSheet('poll');
  expect(m.read.mock.calls.map(([,input])=>input.path)).toEqual([
    `/v1/me/aftersales?orderId=${orderId}&limit=20`,`/v1/me/orders/${orderId}/aftersales/availability`,
    `/v1/me/aftersales?orderId=${orderId}&limit=20`,`/v1/me/orders/${orderId}/aftersales/availability`
  ]);
  p.data.sheetReason='刚填写的说明';p.openOrderSupport();
  expect((globalThis as any).wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/support/index?orderId=${orderId}&caseId=${record.id}`}));
  expect(p.data.sheetReason).toBe('刚填写的说明');expect(m.write).not.toHaveBeenCalled();
 });
 it('opens the rejected case and waits for an explicit new application before selecting a refund method',async()=>{
  const p=await page();
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(input.path.includes('/availability')?
    {...availability,orderId,fulfillmentState:'unshipped',requiresWholeOrder:true}:
    reply(input,[{...record,state:'rejected',rejectionReason:'请补充外盒照片'}])));
  await p.loadSupportSheet();
  expect(p.data.sheetPreviousCase.rejectionReason).toBe('请补充外盒照片');
  p.openFullAftersale();
  expect((globalThis as any).wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/aftersale/index?caseId=${record.id}`}));
  p.data.navigating=false;
  p.chooseSheetBasis({detail:{value:'2'}});p.data.sheetReason='瓶口渗漏';
  await p.submitSheetAftersale();
  expect(m.write).not.toHaveBeenCalled();
  p.startSheetReapply();
  p.chooseSheetBasis({detail:{value:'2'}});p.data.sheetReason='瓶口渗漏';
  m.write.mockResolvedValue({...record,kind:'refund_only'});
  await p.submitSheetAftersale();
  expect(m.write).toHaveBeenCalledWith(expect.objectContaining({data:{kind:'refund_only',claimBasis:'quality',reason:'瓶口渗漏',lines:[{lineId,quantity:2}]}}));
 });
 it('ignores a read from the previous open after close and reopen on the same page',async()=>{
  const p=await page(),old=deferred();m.read.mockImplementationOnce(()=>old.promise);
  const first=p.loadSupportSheet();p.closeSupportSheet();p.data.supportSheetOpen=true;
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[{...record,state:'refund_pending'}])));
  await p.loadSupportSheet();old.resolve({items:[record]});await first;
  expect(p.data.sheetCase.state).toBe('refund_pending');expect(p.data.sheetCaseLabel).toBe('退款处理中');
 });
 it('ignores a slow poll after a newer explicit refresh',async()=>{
  const p=await page();await p.loadSupportSheet();const old=deferred();
  m.read.mockImplementationOnce(()=>old.promise);const poll=p.loadSupportSheet('poll');
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[{...record,resolved:true,state:'refund_pending'}])));
  await p.loadSupportSheet();old.resolve({items:[record]});await poll;
  expect(p.data.sheetCase).toBeNull();expect(p.data.sheetPreviousCase.resolved).toBe(true);
 });
 it('does not submit until the current order cases have been read',async()=>{
  const p=await page();p.data.sheetBasisIndex=1;p.data.sheetReason='';
  m.read.mockImplementation((_p:any,input:any)=>input.path.includes('/aftersales?')?Promise.reject(new Error('offline')):Promise.resolve(reply(input)));
  await p.loadSupportSheet();await p.submitSheetAftersale();expect(m.write).not.toHaveBeenCalled();expect(p.data.sheetCasesReady).toBe(false);
 });
 it('keeps a local validation error through polling, then reads back exactly one submitted case',async()=>{
  let created=false;
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,created?[record]:[])));
  m.write.mockImplementation(async()=>{created=true;return record;});
  const p=await page();await p.loadSupportSheet();
  await p.submitSheetAftersale();
  expect(p.data.sheetError).toBe('请选择售后问题类型。');
  expect(m.write).not.toHaveBeenCalled();
  await p.loadSupportSheet('poll');
  expect(p.data.sheetError).toBe('请选择售后问题类型。');
  p.chooseSheetBasis({detail:{value:'1'}});
  expect(p.data.sheetError).toBe('');
  await p.submitSheetAftersale();
  expect(m.write).toHaveBeenCalledTimes(1);
  expect(p.data.sheetCase.id).toBe(record.id);
  expect(p.data.sheetError).toBe('');
  await p.loadSupportSheet('poll');
  expect(p.data.sheetCase.id).toBe(record.id);
  await p.submitSheetAftersale();
  expect(m.write).toHaveBeenCalledTimes(1);
 });
 it('submits the selected goods through aftersale endpoints alone',async()=>{
  const p=await page();m.read.mockImplementation((_p:any,input:any)=>input.path.includes('/aftersales/availability')?Promise.resolve(availability):
    input.path.includes('/aftersales?')?Promise.resolve({items:[]}):Promise.reject(new Error('offline')));
  await p.loadSupportSheet();expect(p.data.sheetCasesReady).toBe(true);expect(p.data.sheetCase).toBeNull();
  p.data.sheetBasisIndex=1;m.write.mockResolvedValue(record);await p.submitSheetAftersale();expect(m.write).toHaveBeenCalledTimes(1);
  expect(m.write.mock.calls[0]![0].data.lines).toEqual([{lineId,quantity:2}]);
 });
 it('lets the buyer choose one remaining unit and blocks a fully refunded order',async()=>{
  const p=await page();m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[])));
  await p.loadSupportSheet();p.chooseSheetQuantity({currentTarget:{dataset:{id:lineId,delta:-1}}});
  expect(p.data.sheetAvailable[0].selectedQuantity).toBe(1);
  p.data.sheetBasisIndex=1;m.write.mockResolvedValue(record);await p.submitSheetAftersale();
  expect(m.write.mock.calls[0]![0].data.lines).toEqual([{lineId,quantity:1}]);
  m.write.mockClear();p.data.sheetCase=null;p.data.sheetAttempt=null;
  m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(input.path.includes('/aftersales/availability')?
    {lines:[{lineId,remainingQuantity:0}]}:reply(input,[])));
  await p.loadSupportSheet();expect(p.data.sheetHasRemaining).toBe(false);
  await p.submitSheetAftersale();expect(m.write).not.toHaveBeenCalled();
 });
 it('can close without cancelling a pending write or losing its idempotency key',async()=>{
  const p=await page();p.data.sheetSubmitting=true;
  p.data.sheetAttempt={key:'original-request',payload:{kind:'return_refund'}};
  p.closeSupportSheet();expect(p.data.supportSheetOpen).toBe(false);expect(p.data.sheetAttempt.key).toBe('original-request');
 });
 it('unlocks a clearly rejected shipped refund draft for edit and a new request',async()=>{
  const p=await page(),pending=deferred();m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[])));
  await p.loadSupportSheet();p.data.sheetKindIndex=0;p.data.sheetBasisIndex=2;p.data.sheetReason='商品破损';
  m.write.mockImplementationOnce(()=>pending.promise).mockResolvedValueOnce(record);
  const first=p.submitSheetAftersale();
  await p.submitSheetAftersale();expect(m.write).toHaveBeenCalledTimes(1);
  pending.resolve(Promise.reject({status:409,code:'AFTERSALE_RETURN_REQUIRED'}));await first;
  expect(p.data.sheetAttempt).toBeNull();expect(p.data.sheetReason).toBe('商品破损');
  expect(p.data.sheetError).toContain('退货退款');
  await vi.advanceTimersByTimeAsync(5000);
  expect(p.data.sheetError).toContain('退货退款');
  p.closeSupportSheet();p.data.supportSheetOpen=true;await p.loadSupportSheet();
  p.chooseSheetKind({detail:{value:'1'}});p.editSheetReason({detail:{value:'商品外包装破损'}});
  expect(p.data.sheetKindIndex).toBe(1);expect(p.data.sheetReason).toBe('商品外包装破损');
  await p.submitSheetAftersale();expect(m.write).toHaveBeenCalledTimes(2);
  expect(m.write.mock.calls[0]![0].idempotencyKey).not.toBe(m.write.mock.calls[1]![0].idempotencyKey);
  expect(m.write.mock.calls[1]![0].data.kind).toBe('return_refund');
 });
 it('keeps the original request key and payload when the write outcome is unknown',async()=>{
  const p=await page();m.read.mockImplementation((_p:any,input:any)=>Promise.resolve(reply(input,[])));
  await p.loadSupportSheet();p.data.sheetBasisIndex=2;p.data.sheetReason='商品破损';
  m.write.mockRejectedValueOnce({status:503,code:'TRANSACTION_OUTCOME_UNKNOWN'}).mockResolvedValueOnce(record);
  await p.submitSheetAftersale();const original=m.write.mock.calls[0]![0];
  expect(p.data.sheetAttempt.key).toBe(original.idempotencyKey);
  p.chooseSheetKind({detail:{value:'1'}});p.editSheetReason({detail:{value:'不同内容'}});
  expect(p.data.sheetKindIndex).toBe(1);expect(p.data.sheetReason).toBe('商品破损');
  await p.submitSheetAftersale();
  expect(m.write.mock.calls[1]![0].idempotencyKey).toBe(original.idempotencyKey);
  expect(m.write.mock.calls[1]![0].data).toEqual(original.data);
 });
 it('clears inherited busy flags and private drafts on account change',async()=>{
  const p=await page();p.data.sheetSubmitting=true;p.data.sheetReason='private';m.token='member-b';p.syncSession();
  expect(p.data.sheetSubmitting).toBe(false);expect(p.data.sheetReason).toBe('');expect(p.data.sheetCase).toBeNull();
 });
 it('copies the selected case snapshot',async()=>{
  const p=await page();p.data.sheetCasesReady=true;p.data.sheetCase={...record,state:'awaiting_return',returnDestination:{recipientName:'合成收件人',phone:'13800000000',region:'上海市',address:'本单合成地址',version:2}};
  p.copySheetReturnInstruction();
  expect((globalThis as any).wx.setClipboardData).toHaveBeenCalledWith({data:expect.stringContaining('本单合成地址')});
 });
 it('does not copy a return address while cases are unverified',async()=>{
  const p=await page();p.data.sheetCase={...record,state:'awaiting_return',returnDestination:{address:'private'}};
  p.copySheetReturnInstruction();expect((globalThis as any).wx.setClipboardData).not.toHaveBeenCalled();
 });
 it('resumes polling when navigation fails',async()=>{
  const p=await page();(globalThis as any).wx.navigateTo=vi.fn((input:any)=>input.fail());p.openFullAftersale();
  expect(p.data.navigating).toBe(false);expect(p.sheetTimer).not.toBeNull();
 });
 it('opens the existing full conversation for a verified closed-account order',async()=>{
  const p=await page();p.data.closedRights=true;
  const navigate=vi.fn();(globalThis as any).wx.navigateTo=navigate;
  p.openOrderSupport();
  expect(navigate).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/support/index?orderId=${orderId}`}));
 });
 it('ignores keyboard events after the popup is closed',async()=>{
  const p=await page();p.closeSupportSheet();p.onSheetKeyboardHeightChange({detail:{height:300}});expect(p.data.sheetKeyboardHeight).toBe(0);
 });
 it('keeps the last receipt observation and permits retry after an interrupted query fails',async()=>{
  const p=await page(),old=deferred();
  const shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId,wechatReceipt:{status:'shipped',observedAt:'2026-09-27T01:00:00Z',label:'微信显示已发货'}};
  p.loadShipment=vi.fn();
  m.write.mockImplementationOnce(()=>old.promise).mockRejectedValueOnce(new Error('offline'));
  const first=p.queryWechatReceipt(false);
  expect(p.data.receiptQueryLoading).toBe(true);
  p.onHide();p.data.visible=true;
  await p.queryWechatReceipt(false);
  expect(p.data.receiptQueryLoading).toBe(false);
  expect(p.data.receiptQueryError).toBe('暂时无法获取收货结果，请稍后查看订单');
  expect(p.data.shipment.wechatReceipt.observedAt).toBe('2026-09-27T01:00:00Z');
  old.resolve({orderId,shipmentId,status:'confirmed',label:'微信已记录确认收货'});
  await first;
  expect(p.data.receiptQueryError).toBe('暂时无法获取收货结果，请稍后查看订单');
  expect(p.data.shipment.wechatReceipt.status).toBe('shipped');
 });
 it('keeps a silent receipt refresh failure out of buyer notifications',async()=>{
  const p=await page();
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:'shipment',wechatReceipt:{status:'shipped',inComplaint:true}};
  m.write.mockRejectedValueOnce({status:503,title:'微信状态需人工核对'});
  await p.queryWechatReceipt(false,undefined,0,true);
  expect(p.data).toMatchObject({receiptQueryError:'',receiptQueryLoading:false,shipment:{wechatReceipt:{inComplaint:true}}});
 });
 it('releases a pending receipt query on order reload and ignores its late answer',async()=>{
  const p=await page(),old=deferred(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,version:1,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId,wechatReceipt:{status:'shipped',label:'微信显示已发货'}};
  p.loadRuntime=vi.fn();p.loadShipment=vi.fn();p.loadRefunds=vi.fn();p.loadRecovery=vi.fn();
  p.applyRuntime=vi.fn();p.normalize=(row:any)=>row;
  m.read.mockResolvedValue(p.data.order);
  m.write.mockImplementationOnce(()=>old.promise).mockResolvedValueOnce({orderId,shipmentId,
    status:'confirmed',label:'微信已记录确认收货',receiptConfirmedAt:'2026-09-27T01:00:00Z',canOpenComponent:false});
  const first=p.queryWechatReceipt(false);
  expect(p.data.receiptQueryLoading).toBe(true);
  await p.load();
  expect(p.data.receiptQueryLoading).toBe(false);
  expect(p.data.coreReady).toBe(true);
  old.resolve({orderId,shipmentId,status:'refunded',label:'微信显示已退款'});
  await first;
  expect(p.data.shipment.wechatReceipt.status).toBe('shipped');
  await p.queryWechatReceipt(false);
  expect(m.write).toHaveBeenCalledTimes(2);
  expect(p.data.actionStatus).toBe('已确认收货');
 });
 it.each(['express','pickup','local_delivery'])('checks a synced %s shipment without opening WeChat or inferring receipt from logistics',async deliveryMethod=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.queryWechatReceipt=vi.fn();
  m.read.mockResolvedValue({id:shipmentId,version:1,orderId,deliveryMethod,logisticsState:'delivered',
    wechatSyncState:'synced',receiptConfirmedAt:null});
  await p.loadShipment();
  expect(p.queryWechatReceipt).toHaveBeenCalledExactlyOnceWith(false,undefined,0,true);
  expect(p.data.shipment.receiptConfirmedAt).toBeNull();
 });
 it('hands a verified shipment to WeChat with its server-checked transaction ID',async()=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId,wechatReceipt:{canOpenComponent:true}};
  p.data.runtimeMode='formal';p.loadShipment=vi.fn();
  m.write.mockResolvedValue({orderId,shipmentId,status:'shipped',label:'微信显示已发货',
    canOpenComponent:true,component:{transactionId:'verified-fixture-transaction'}});
  const openBusinessView=vi.fn();
  Object.assign((globalThis as any).wx,{canIUse:vi.fn(()=>true),openBusinessView});
  await p.confirmWechatReceipt();
  expect(m.write).toHaveBeenCalledWith(expect.objectContaining({path:'/v1/me/orders/'+orderId+'/wechat-receipt/query'}));
  expect(openBusinessView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    businessType:'weappOrderConfirm',extraData:{transaction_id:'verified-fixture-transaction'}
  }));
  expect(p.data.shipment.receiptConfirmedAt).toBeUndefined();
 });
 it.each([
   ['completed',null,false,'收货结果未确认，请稍后查看订单'],
   ['confirmed',null,false,'收货结果未确认，请稍后查看订单'],
   ['confirmed',null,true,''],
   ['refunded',null,false,'微信支付已退款'],
   ['completed','2026-09-27T01:00:00Z',false,'已确认收货']
 ] as const)('uses local receipt evidence when the tap discovers %s (%s, complaint %s)',async(status,receiptConfirmedAt,inComplaint,expected)=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId,wechatReceipt:{canOpenComponent:true}};p.loadShipment=vi.fn();
  m.write.mockResolvedValue({orderId,shipmentId,status,receiptConfirmedAt,inComplaint,canOpenComponent:false});
  const openBusinessView=vi.fn();(globalThis as any).wx.openBusinessView=openBusinessView;
  await p.confirmWechatReceipt();
  expect(p.data.actionStatus).toBe(expected);
  expect(p.data.actionError).toBe('');
  expect(openBusinessView).not.toHaveBeenCalled();
  expect(p.loadShipment).toHaveBeenCalledOnce();
 });
 it('prevents a duplicate component launch and releases the tap after an opening failure',async()=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId,wechatReceipt:{canOpenComponent:true}};p.loadShipment=vi.fn();
  p.data.runtimeMode='production';
  m.write.mockResolvedValue({orderId,shipmentId,status:'shipped',receiptConfirmedAt:null,inComplaint:false,
   canOpenComponent:true,component:{transactionId:'verified-fixture-transaction'}});
  const openBusinessView=vi.fn();(globalThis as any).wx.openBusinessView=openBusinessView;
  (globalThis as any).wx.canIUse=()=>true;
  await p.confirmWechatReceipt();await p.confirmWechatReceipt();
  expect(openBusinessView).toHaveBeenCalledTimes(1);
  openBusinessView.mock.calls[0]![0].fail();
  await p.confirmWechatReceipt();
  expect(openBusinessView).toHaveBeenCalledTimes(2);
 });
 it('never opens the real WeChat component for a synthetic order',async()=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId};
  p.data.runtimeMode='test';p.loadShipment=vi.fn();
  m.write.mockResolvedValue({orderId,shipmentId,status:'shipped',label:'微信显示已发货',
    canOpenComponent:true,component:{transactionId:'synthetic-transaction'}});
  (globalThis as any).wx.openBusinessView=vi.fn();
  await p.queryWechatReceipt(true);
  expect(m.write).toHaveBeenCalledTimes(1);
  expect((globalThis as any).wx.openBusinessView).not.toHaveBeenCalled();
  expect(p.data.actionStatus).toContain('测试订单不会打开微信确认收货页面');
 });
 it('checks a successful component return again without reopening it, and stops after confirmation',async()=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId};p.loadShipment=vi.fn();
  m.write.mockResolvedValueOnce({orderId,shipmentId,status:'shipped',label:'微信显示已发货',canOpenComponent:true})
    .mockResolvedValueOnce({orderId,shipmentId,status:'confirmed',label:'微信已记录确认收货',canOpenComponent:false});
  (globalThis as any).wx.openBusinessView=vi.fn();
  await p.queryWechatReceipt(false,'success');
  expect(p.data.actionStatus).toBe('');
  await vi.advanceTimersByTimeAsync(2000);
  expect(m.write).toHaveBeenCalledTimes(2);
  expect(p.data.actionStatus).toBe('');
  expect(p.loadShipment).toHaveBeenCalledTimes(2);
  expect((globalThis as any).wx.openBusinessView).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10000);expect(m.write).toHaveBeenCalledTimes(2);
 });
 it('abandons delayed receipt reads after leaving the order',async()=>{
  const p=await page(),shipmentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  p.data.order={...p.data.order,status:'paid',transactionSourceKind:'verified_commerce'};
  p.data.shipment={id:shipmentId};p.loadShipment=vi.fn();
  m.write.mockResolvedValue({orderId,shipmentId,status:'shipped',label:'微信显示已发货',canOpenComponent:true});
  await p.queryWechatReceipt(false,'success');p.onHide();
  await vi.advanceTimersByTimeAsync(10000);
  expect(m.write).toHaveBeenCalledTimes(1);
 });
 it('copies the full snapshot only in the authenticated buyer order context',async()=>{
  const p=await page();
  const clipboard=(globalThis as any).wx.setClipboardData;
  p.data.order.address={recipientName:'示例收件人',phone:'13800000000'};
  p.data.order.addressSummary='上海市浦东新区 示例路 01 号';
  await p.copyReceivingAddress();
  expect(clipboard).toHaveBeenCalledExactlyOnceWith({data:'示例收件人\n13800000000\n上海市浦东新区 示例路 01 号'});
  p.data.closedRights=true;
  await p.copyReceivingAddress();
  p.data.closedRights=false;
  m.token='member-b';
  await p.copyReceivingAddress();
  expect(clipboard).toHaveBeenCalledTimes(1);
  expect(m.write).not.toHaveBeenCalled();
 });
 it('uses native enter/leave, a keyboard-aware reason field, and the shared contact entry',()=>{
  const wxml=readFileSync('apps/miniprogram/pages/order-detail/index.wxml','utf8');
  expect(wxml.match(/<page-container\b/g)).toHaveLength(1);
  expect(wxml).toContain('show="{{supportSheetOpen || trackingSheetOpen}}"');
  expect(wxml).toContain('bindbeforeleave="onDetailPanelLeave"');expect(wxml).toContain('overlay-style="background:rgba(30,20,36,.48)"');expect(wxml).toContain('sheetKeyboardHeight ? sheetWritingHeight');
  expect(wxml).toContain("bottom:{{detailPanelMode==='tracking' ? 0 : sheetKeyboardHeight}}px");expect(wxml).toContain('height:calc(100% - {{sheetKeyboardHeight}}px);transform:translateY({{sheetKeyboardHeight}}px)');
  expect(wxml).toContain("scroll-into-view=\"{{sheetKeyboardHeight ? 'sheet-reason' : ''}}\"");
  expect(wxml).toContain('bindtap="openOrderSupport"');expect(wxml).not.toContain('sheetMessages');
  expect(wxml).toContain('bindtap="copySheetReturnInstruction"');expect(wxml).not.toContain('sheetCase.returnDestination.address');expect(wxml).not.toContain('{{item.returnInstruction.address}}');
 });
});

it('resolves purchased items from the order-detail package even with a stale cover',async()=>{
 const p=await page();
 const line={...p.data.order.lines[0],unitPriceCents:100,totalCents:100,quantity:1};
 const order=p.normalize({...p.data.order,status:'paid',createdAt:record.requestedAt,expiresAt:record.requestedAt,lines:[
  {...line,productCode:'aigerong-moisture-shampoo-280',image:'stale'},
  {...line,productCode:'aigerong-scalp-repair-essence-100',image:null},
  {...line,productCode:'other',image:'/assets/cisme/community-card-care-journal-v2.jpg'},
  {...line,productCode:'other',image:'https://example.com/item.jpg'}
 ]});
 expect(order.lines.map((item:{image:string})=>item.image)).toEqual([
  '/pages/order-detail/assets/order-product-1.jpg','/pages/order-detail/assets/order-product-2.jpg',
  '/assets/icons/spray-bottle-plum.svg','https://example.com/item.jpg'
 ]);
 expect(m.read).not.toHaveBeenCalled();expect(m.write).not.toHaveBeenCalled();
});
