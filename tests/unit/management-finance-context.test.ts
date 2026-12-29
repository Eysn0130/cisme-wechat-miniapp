import {beforeEach,afterEach,it,expect,vi} from 'vitest';
const m=vi.hoisted(()=>({token:'operator-a',revision:0,request:vi.fn(),authority:vi.fn(),runtime:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority,hasCapability:(p:any,c:string)=>p?.capabilities?.includes(c)??false}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>m.revision}));
vi.mock('../../apps/miniprogram/services/orders',()=>({orderRuntimeStatus:m.runtime,clientOperationKey:()=> 'synthetic-finance-operation'}));
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',row={id:'synthetic-request',orderId:id,version:2,amountCents:19800,createdAt:'2026-11-11T10:00:00Z'};
let page:any;
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();m.token='operator-a';m.revision=0;
 vi.stubGlobal('getApp',()=>({globalData:{get sessionToken(){return m.token;}}}));
 vi.stubGlobal('wx',{navigateTo:vi.fn(),showModal:vi.fn().mockResolvedValue({confirm:false}),navigateBack:vi.fn(),redirectTo:vi.fn()});
 vi.stubGlobal('Page',(d:any)=>{page={...d,data:structuredClone(d.data),setData(p:any){Object.assign(this.data,p);}};});
 m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.refund.approve','commerce.order.read','commerce.money.reconcile']});
 m.runtime.mockResolvedValue({version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
 m.request.mockResolvedValue({items:[row],totalCount:1,nextCursor:null});await import('../../apps/miniprogram/pages/management-finance/index');await page.establish();await flush();
});
afterEach(()=>vi.unstubAllGlobals());
it('links only a current authorized finance row to its real order route and shows Beijing time',()=>{
 expect(page.data.items[0].dateLabel).toContain('18:00');expect(page.data.items[0].dateLabel).toContain('北京时间');
 page.openOrder({currentTarget:{dataset:{id:'forged-id'}}});expect(wx.navigateTo).not.toHaveBeenCalled();
 page.openOrder({currentTarget:{dataset:{id}}});page.openOrder({currentTarget:{dataset:{id}}});
 expect(wx.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:'/pages/management-order-detail/index?id='+id}));
});
it.each(['account','context'])('clears a stale finance snapshot before a %s change can initiate a decision',async(kind)=>{
 if(kind==='account')m.token='operator-b';else m.revision++;
 await page.decide({currentTarget:{dataset:{id:row.id,decision:'approve'}}});
 expect(wx.showModal).not.toHaveBeenCalled();expect(m.request.mock.calls.filter(([o])=>o.method)).toHaveLength(0);
 expect(page.data).toMatchObject({items:[],sections:[],cycle:null,authority:null,canReadOrders:false,errorRetryable:true});
});
it('drops a confirmation that returns after the operator changes',async()=>{
 let finish!:(r:any)=>void;(wx.showModal as any).mockImplementation(()=>new Promise(r=>finish=r));
 const work=page.decide({currentTarget:{dataset:{id:row.id,decision:'approve'}}});m.token='operator-b';finish({confirm:true,content:'合成复核依据'});await work;
 expect(m.request.mock.calls.filter(([o])=>o.method)).toHaveLength(0);
});
it('does not invent order access for a finance-only operator',async()=>{
 m.authority.mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.refund.approve']});await page.establish();await flush();
 expect(page.data.canReadOrders).toBe(false);page.openOrder({currentTarget:{dataset:{id}}});expect(wx.navigateTo).not.toHaveBeenCalled();
});

function pending<T=any>(){
 let resolve!:(value:T)=>void;
 const promise=new Promise<T>(done=>{resolve=done;});
 return {promise,resolve};
}
const decisions=['refund','redrive','cycle','prepare','bill'] as const;
function startDecision(kind:typeof decisions[number]){
 const issue={id:'synthetic-issue',kind:'refund_submission',relatedId:'synthetic-refund',attempts:3,canRedrive:true};
 const section=kind==='redrive'?'issues':kind==='refund'?'refund':kind==='bill'?'bills':'cycles';
 const member={memberId:'synthetic-payee',grossLabel:'100.00',orderCount:1,requestId:null};
 page.setData({section,sections:[{id:section}],...(section==='cycles'?{
   formalMode:false,cycle:{id:'synthetic-cycle',members:[member]},cycleMonth:'2026-08',latestCycleMonth:'2026-08'
 }:{}),...(kind==='redrive'?{items:[issue]}:{})});
 m.request.mockClear();
 return ()=>{
  if(kind==='refund')return page.decide({currentTarget:{dataset:{id:row.id,decision:'approve'}}});
  if(kind==='redrive')return page.operateIssue({currentTarget:{dataset:{id:issue.id,action:'redrive'}}});
  if(kind==='cycle')return page.approveCycleMember({currentTarget:{dataset:{member:member.memberId}}});
  if(kind==='prepare')return page.prepareCycle();
  return page.importBill({currentTarget:{dataset:{type:'SUCCESS'}}});
 };
}
const syntheticReason='合成记录已核对原始依据';
const confirmed={confirm:true,content:syntheticReason};
const writes=()=>m.request.mock.calls.filter(([o])=>o.method==='POST').map(([o])=>o);
it.each(decisions)('serializes the native %s dialog, repeated callbacks and in-flight submissions',async kind=>{
 const run=startDecision(kind),modal=pending(),write=pending();
 vi.mocked(wx.showModal).mockImplementation(()=>modal.promise);
 m.request.mockImplementationOnce(()=>write.promise);
 const first=run(),second=run();
 modal.resolve(confirmed);modal.resolve(confirmed);await flush();
 expect(wx.showModal).toHaveBeenCalledOnce();
 expect(writes()).toHaveLength(1);
 if(kind==='refund')expect(writes()[0]).toMatchObject({path:`/v1/management/refund-requests/${row.id}/decision`,
   idempotencyKey:'synthetic-finance-operation',data:{decision:'approve',expectedVersion:2,reason:syntheticReason}});
 if(kind==='redrive')expect(writes()[0]).toMatchObject({path:'/v1/management/refund-submissions/synthetic-issue/redrive',data:{expectedAttempts:3,reason:syntheticReason}});
 if(kind==='cycle')expect(writes()[0]).toMatchObject({idempotencyKey:'synthetic-finance-operation',data:{memberId:'synthetic-payee',reason:syntheticReason}});
 await run();expect(writes()).toHaveLength(1);expect(wx.showModal).toHaveBeenCalledOnce();
 page.onHide();write.resolve({});await Promise.all([first,second]);await flush();
 expect(page.data).toMatchObject({authority:null,items:[],actionStatus:'',busy:false});
 expect(writes()).toHaveLength(1);
});
it.each(decisions)('does not submit on %s cancellation or modal rejection and releases its own prompt',async kind=>{
 const run=startDecision(kind);
 vi.mocked(wx.showModal).mockRejectedValueOnce(new Error('synthetic modal unavailable'));
 await run();await run();
 expect(wx.showModal).toHaveBeenCalledTimes(2);expect(writes()).toEqual([]);expect(page.data.busy).toBe(false);
});
it.each(decisions)('rejects stale %s confirmations on a section change, revocation or owner change',async kind=>{
 const run=startDecision(kind),modal=pending();
 vi.mocked(wx.showModal).mockImplementation(()=>modal.promise);
 const work=run();page.onHide();m.token='synthetic-other';m.revision++;
 modal.resolve(confirmed);await work;await flush();expect(writes()).toEqual([]);
 expect(page.data).toMatchObject({items:[],authority:null,busy:false});
});
it.each(['refund','redrive','cycle'] as const)('keeps insufficient evidence for %s out of the command path',async kind=>{
 const run=startDecision(kind);
 vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:true,cancel:false,content:'   短  ',errMsg:'showModal:ok'});
 await run();expect(writes()).toEqual([]);expect(page.data.actionError).toContain('至少');expect(page.data.busy).toBe(false);
});
it('does not let a retired dialog unlock the new section or submit on a stale confirmation',async()=>{
 const initial=pending(),next=pending();
 const run=startDecision('refund');
 vi.mocked(wx.showModal).mockImplementationOnce(()=>initial.promise).mockImplementationOnce(()=>next.promise);
 const old=run();
 page.onHide();await page.onShow();await flush();
 const later=startDecision('redrive'),live=later();
 initial.resolve(confirmed);await old;
 await later();expect(wx.showModal).toHaveBeenCalledTimes(2);
 expect(writes()).toEqual([]);
 next.resolve({confirm:false});await live;
 expect(writes()).toEqual([]);expect(page.data.busy).toBe(false);
});
it.each(['section','revoked','revision','identity','row-version','navigating'])('drops an approval after %s changes while the prompt is open',async change=>{
 const run=startDecision('refund'),modal=pending();
 vi.mocked(wx.showModal).mockImplementationOnce(()=>modal.promise);
 const work=run();
 if(change==='section')page.setData({section:'issues'});
 if(change==='revoked')page.setData({sections:[]});
 if(change==='revision')m.revision++;
 if(change==='identity')m.token='different-operator';
 if(change==='row-version')page.setData({items:[{...row,version:3}]});
 if(change==='navigating')page.setData({navigating:true});
 modal.resolve(confirmed);await work;
 expect(writes()).toEqual([]);expect(page.data.busy).toBe(false);
});
it('does not automatically repeat a refund decision with an unknown result',async()=>{
 const run=startDecision('refund');
 vi.mocked(wx.showModal).mockResolvedValueOnce({...confirmed,cancel:false,errMsg:'showModal:ok'});
 m.request.mockRejectedValueOnce({status:503});
 await run();await flush();
 expect(writes()).toHaveLength(1);
 expect(page.data).toMatchObject({busy:false,actionStatus:'',actionError:expect.stringContaining('核对')});
});
