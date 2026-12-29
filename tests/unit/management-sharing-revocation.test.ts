import {afterEach,beforeEach,expect,it,vi} from 'vitest';

const m=vi.hoisted(()=>({request:vi.fn(),read:vi.fn(),cancel:vi.fn(),token:'operator',revision:1}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,requireMemberAccess:()=>true}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({pageRead:m.read,cancelPageReads:m.cancel}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:async()=>({capabilities:['member.manage']})}));
vi.mock('../../apps/miniprogram/services/orders',()=>({clientOperationKey:()=> 'synthetic-command'}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',async()=>({
 ...await vi.importActual<typeof import('../../apps/miniprogram/services/commerce-command-store')>('../../apps/miniprogram/services/commerce-command-store'),
 commerceContextRevision:()=>m.revision
}));

const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const selected={memberId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',state:'pending',version:3,displayName:'合成申请人'};
const pending={owner,origin:JSON.stringify(['https://isolated.invalid',null]),key:'synthetic-command',management:true,action:'officer_state'};
const action={currentTarget:{dataset:{action:'officer_state'}}};
const denied={status:403,code:'CAPABILITY_REQUIRED',title:'权限已变化'};
let page:any,storage:unknown[];

beforeEach(async()=>{
 vi.resetModules();vi.resetAllMocks();
 m.token='operator';m.revision=1;storage=[];
 vi.stubGlobal('getApp',()=>({globalData:{sessionToken:m.token,apiBaseUrl:'https://isolated.invalid'}}));
 vi.stubGlobal('wx',{getStorageSync:()=>storage,setStorageSync:(_key:string,data:unknown[])=>{storage=data;},stopPullDownRefresh:vi.fn()});
 vi.stubGlobal('Page',(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(patch:any){Object.assign(this.data,patch);}};});
 await import('../../apps/miniprogram/pages/management-sharing/index');
 page.onLoad();
 Object.assign(page,{session:m.token,context:m.revision,visible:true});
 page.setData({loading:false,memberId:owner,scope:{manage:true,finance:true},items:[selected],officerGroups:[{items:[selected]}],
  sheet:'decision',selected,approving:true,decisionLabel:'开通',decisionState:'active',reason:'合成审核依据',
  review:{accountActive:true,canApprove:true},orderDetail:{id:'order'},history:[{amount:100}],reference:'synthetic-reference'});
});
afterEach(()=>{page.stopSync();vi.unstubAllGlobals();vi.useRealTimers();});

function expectPrivateStateCleared(){
 expect(page.data).toMatchObject({scope:null,memberId:'',items:[],officerGroups:[],review:null,selected:null,sheet:'',
  history:[],orderDetail:null,reference:'',reason:'',decisionLabel:'',decisionState:'',loading:false,busy:false,pending:null});
 expect(page.data.error).toBeTruthy();
 expect(m.cancel).toHaveBeenCalledWith(page);
}

it('clears operator data and stops synchronization when an approval is refused after revocation',async()=>{
 vi.useFakeTimers();
 const late=vi.fn();
 page.syncTimer=setTimeout(late,500);
 m.request.mockRejectedValueOnce(denied);
 await page.operate(action);
 expect(m.request).toHaveBeenCalledWith(expect.objectContaining({path:'/v1/management/sharing-officer/commands',
  method:'POST',data:{action:'officer_state',input:{memberId:selected.memberId,state:'active',expectedVersion:3,reason:'合成审核依据'}}}));
 expectPrivateStateCleared();
 expect(storage).toEqual([]);
 await vi.advanceTimersByTimeAsync(500);
 expect(late).not.toHaveBeenCalled();
 await page.operate(action);
 expect(m.request).toHaveBeenCalledTimes(1);
});

it.each(['SHARING_SELF_REVIEW_FORBIDDEN','SHARING_BENEFICIARY_REVIEW_FORBIDDEN','MEMBER_NOT_ACTIVE'])(
 'retains the form on the business rejection %s',async code=>{
  m.request.mockRejectedValueOnce({status:403,code,title:'本次操作不符合条件'});
  await page.operate(action);
  expect(page.data).toMatchObject({selected,scope:{manage:true},reason:'合成审核依据',sheet:'decision',
   error:'本次操作不符合条件',busy:false,pending:null});
  expect(m.cancel).not.toHaveBeenCalled();
 });

it('rejects stale review replies when a recovery check denies access, preserving the unresolved storage key',async()=>{
 storage=[pending];
 page.setData({sheet:'officer',pending});
 let finish!:(value:unknown)=>void;
 m.read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 const delayed=page.readOfficerReview();
 m.request.mockRejectedValueOnce(denied);
 await page.recover(action);
 expectPrivateStateCleared();
 finish({memberId:owner,detail:{officer:selected}});
 await delayed;
 expectPrivateStateCleared();
 expect(storage).toEqual([pending]);
});

it('drops the redacted completed operation without keeping the old list during a fresh read',async()=>{
 storage=[pending];page.setData({pending});
 m.request.mockResolvedValueOnce({state:'completed',redacted:true});
 await page.recover(action);
 expectPrivateStateCleared();
 expect(storage).toEqual([]);
 expect(m.read).not.toHaveBeenCalled();
});

it('handles the token invalidation that precedes a 401 rejection',async()=>{
 m.request.mockImplementationOnce(async()=>{m.token='';m.revision++;throw {status:401,code:'AUTH_REVOKED'};});
 await page.operate(action);
 expectPrivateStateCleared();
});

it('does not let a rejection from the previous page lifetime erase a new operator’s result',async()=>{
 let reject!:(error:unknown)=>void;
 m.request.mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
 const write=page.operate(action);
 page.onHide();m.token='other';m.revision++;
 m.read.mockResolvedValueOnce({memberId:selected.memberId,scope:{manage:true},items:[]});
 page.onShow();
 for(let i=0;i<15;i++)await Promise.resolve();
 reject(denied);
 await write;
 expect(page.data).toMatchObject({memberId:selected.memberId,scope:{manage:true},loading:false,busy:false,error:''});
});

it('keeps an unknown write recoverable and refuses to retry it as a different identity',async()=>{
 m.request.mockRejectedValueOnce({status:503,title:'网络中断'});
 await page.operate(action);
 expect(storage).toEqual([pending]);
 expect(page.data).toMatchObject({sheet:'decision',pending,busy:false,error:'网络中断'});
 m.token='other';
 await page.recover(action);
 expect(m.request).toHaveBeenCalledTimes(1);
 expect(storage).toEqual([pending]);
});

it.each(['list','review','history'])('clears visible records after the transport invalidates the session during %s',async kind=>{
 m.read.mockImplementationOnce(async()=>{m.token='';m.revision++;throw {status:401,code:'AUTH_REVOKED'};});
 if(kind==='list')await page.load();
 else if(kind==='review'){page.setData({sheet:'officer'});await page.readOfficerReview();}
 else{page.setData({sheet:'order',selected:{id:'order'}});await page.readHistory(false,true);}
 expectPrivateStateCleared();
 expect(page.data).toMatchObject({reviewLoading:false,historyLoading:false});
 expect(m.request).not.toHaveBeenCalled();
});

it('does not clear a new operator when an old list read rejects late',async()=>{
 let reject!:(error:unknown)=>void;
 m.read.mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
 const previous=page.load();
 for(let i=0;i<15;i++)await Promise.resolve();
 expect(m.read).toHaveBeenCalledTimes(1);
 page.onHide();m.token='other';m.revision++;
 m.read.mockResolvedValueOnce({memberId:selected.memberId,scope:{manage:true},items:[]});
 page.onShow();
 for(let i=0;i<15;i++)await Promise.resolve();
 reject({status:401,code:'AUTH_REVOKED'});
 await previous;
 expect(page.data).toMatchObject({memberId:selected.memberId,scope:{manage:true},loading:false,error:''});
});

it('clears a forbidden list response and permits another authority check',async()=>{
 m.read.mockRejectedValueOnce(denied);
 await page.load();
 expectPrivateStateCleared();
 m.read.mockResolvedValueOnce({memberId:owner,scope:{manage:true},items:[]});
 page.retry();
 for(let i=0;i<15;i++)await Promise.resolve();
 expect(page.data).toMatchObject({memberId:owner,scope:{manage:true},loading:false,error:''});
});

it('discards richer officer cards before a narrower continuation can fail',async()=>{
 page.setData({sheet:'',selected:null,memberId:owner,scope:{manage:true,profile:true,points:true},
  items:[{...selected,points:'1,200',avatar:'private'}],nextCursor:'old',hasMore:true});
 m.read.mockRejectedValueOnce({status:503,title:'列表暂不可用'});
 await page.load(true);
 expect(m.read.mock.calls[0]![1]).not.toContain('cursor=old');
 expect(page.data).toMatchObject({items:[],officerGroups:[],scope:null,selected:null,nextCursor:null,error:'列表暂不可用'});
});

it('drops a sheet if the detail response no longer permits the profile which was shown on its source list',async()=>{
 page.setData({sheet:'officer',scope:{manage:true,profile:true,points:true}});
 const reduced={manage:true,profile:false,points:false};
 m.read.mockResolvedValueOnce({memberId:owner,scope:reduced,detail:{officer:selected,member:null}})
  .mockResolvedValueOnce({memberId:owner,scope:reduced,items:[]});
 await page.readOfficerReview();
 expect(page.data).toMatchObject({items:[],selected:null,review:null,sheet:'',scope:reduced});
 expect(m.request).not.toHaveBeenCalled();
});

it('drops finance-only controls even when the order itself remains readable',async()=>{
 page.setData({sheet:'order',tab:'orders',scope:{read:true,finance:true},selected:{id:'order',officerCode:'A'}});
 m.read.mockResolvedValueOnce({order:{id:'order',officerCode:'A'},items:[],scope:{finance:false}})
  .mockResolvedValueOnce({memberId:owner,scope:{read:true,finance:false},items:[]});
 await page.readHistory();
 expect(page.data).toMatchObject({selected:null,sheet:'',reference:'',orderDetail:null,scope:{finance:false}});
 expect(m.request).not.toHaveBeenCalled();
});

it('preserves the original key across an interrupted write, hide, re-entry and one receipt read',async()=>{
 let reject!:(error:unknown)=>void;
 m.request.mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
 const write=page.operate(action);
 await page.operate(action);
 expect(storage).toEqual([pending]);
 page.onHide();
 reject({status:503});
 await write;
 m.read.mockResolvedValue({memberId:owner,scope:{manage:true},items:[]});
 page.onShow();
 for(let i=0;i<15;i++)await Promise.resolve();
 expect(page.data.pending).toEqual(pending);
 m.request.mockResolvedValueOnce({state:'completed',result:{state:'active'}});
 await Promise.all([page.recover(action),page.recover(action)]);
 expect(m.request.mock.calls.map(([request])=>[request.method||'GET',request.path])).toEqual([
  ['POST','/v1/management/sharing-officer/commands'],['GET','/v1/me/sharing-officer/commands/synthetic-command']]);
 expect(storage).toEqual([]);
 expect(page.data).toMatchObject({pending:null,sheet:'',busy:false});
});

it('ignores delayed native input events once a form is hidden or the operation is unresolved',()=>{
 const input=(field:string,value:string)=>({currentTarget:{dataset:{field}},detail:{value}});
 page.setData({pending});
 page.edit(input('reason','late change'));
 expect(page.data.reason).toBe('合成审核依据');
 page.onHide();
 page.edit(input('reference','sensitive reference'));
 page.pick(input('durationIndex','1'));
 page.toggle({detail:{value:true}});
 expect(page.data).toMatchObject({reference:'',durationIndex:0,enabled:false});
});

it('keeps an inconclusive operation locked to its original receipt until it is definitively resolved',async()=>{
 storage=[pending];
 page.setData({pending,sheet:''});
 m.request.mockResolvedValueOnce({state:'processing'});
 await page.recover(action);
 expect(page.data.pending).toEqual(pending);
 expect(page.data.error).toBeTruthy();
 expect(m.read).not.toHaveBeenCalled();
 await page.operate(action);
 expect(m.request).toHaveBeenCalledTimes(1);
 expect(storage).toEqual([pending]);
 m.request.mockResolvedValueOnce({state:'not_found'});
 await page.recover(action);
 expect(page.data.pending).toEqual(pending);
 m.request.mockResolvedValueOnce({state:'abandoned'});
 m.read.mockResolvedValueOnce({memberId:owner,scope:{manage:true},items:[]});
 await page.recover({currentTarget:{dataset:{abandon:true}}});
 expect(m.request.mock.calls[2]![0]).toMatchObject({method:'POST',path:'/v1/me/sharing-officer/commands/synthetic-command/abandon'});
 expect(storage).toEqual([]);
 expect(page.data.pending).toBeNull();
});
