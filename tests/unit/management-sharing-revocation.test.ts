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
