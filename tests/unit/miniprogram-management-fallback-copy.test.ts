import {readFileSync} from 'node:fs';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const requestMock=vi.hoisted(()=>vi.fn());
vi.mock('../../apps/miniprogram/services/api',()=>({
 request:requestMock,retainMemberSnapshot:()=>true,
 downloadPrivateMedia:()=>({promise:Promise.resolve('/synthetic-image'),abort:vi.fn()})
}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));

type Definition=Record<string,any>&{data:Record<string,any>};
let definition:Definition,session:string;
const supportAuthority={version:1,managementAvailable:true,capabilities:['support.read']};
const memberAuthority={version:1,managementAvailable:true,capabilities:['member.profile.read']};
const noAuthority={version:1,managementAvailable:false,capabilities:[]};
const emptyMembers={items:[],summary:{all:0,members:0,ordinary:0},matchingTotal:0,loadedCount:0,nextCursor:null};
const readyThread={conversation:{id:'synthetic-chat',status:'waiting_human',version:1},messages:[],latestCursor:0,assignedToMe:false};
function deferred<T=any>(){let resolve!:(value:T)=>void,reject!:(reason?:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};}
function mount(overrides:Record<string,any>={},fields:Record<string,any>={}){
 return{...definition,data:{...structuredClone(definition.data),...overrides},...fields,
  setData(patch:Record<string,any>,callback?:()=>void){Object.assign(this.data,patch);callback?.();}}as any;
}
async function chat(overrides:Record<string,any>={}){
 await import('../../apps/miniprogram/pages/management-support-chat/index');
 const page=mount({id:'synthetic-chat',...overrides});
 page.startPolling=vi.fn();page.measureActions=vi.fn();return page;
}
async function members(overrides:Record<string,any>={}){
 await import('../../apps/miniprogram/pages/management-members/commercial/index');
 return mount(overrides,{lastToken:session,lastRevision:0});
}
function supportRead(path:string){
 if(path==='/v1/me/authority')return Promise.resolve(supportAuthority);
 if(path==='/v1/management/support/ai/status')return Promise.resolve({providerAvailable:false});
 if(path==='/v1/management/support/conversations/synthetic-chat/messages')return Promise.resolve(readyThread);
 return Promise.reject(new Error('unexpected request'));
}

beforeEach(()=>{
 vi.resetModules();requestMock.mockReset();session='synthetic-operator';
 requestMock.mockRejectedValue(new Error('unexpected request'));
 (globalThis as any).Page=(page:Definition)=>{definition=page;};
 (globalThis as any).getApp=()=>({globalData:{sessionToken:session}});
 (globalThis as any).wx={nextTick:(callback:()=>void)=>callback(),navigateTo:vi.fn(),navigateBack:vi.fn(),switchTab:vi.fn()};
});

describe('management fallback states describe verified facts',()=>{
 it('clears the loading header and previous name when support permission is denied',async()=>{
  requestMock.mockResolvedValue(noAuthority);
  const page=await chat({memberDisplayName:'previous private name',statusLabel:'正在加载',messages:[{id:'private'}],canReply:true});
  await page.onShow();
  expect(page.data).toMatchObject({loading:false,statusLabel:'',statusTone:'neutral',memberDisplayName:'CISME 会员',messages:[],canReply:false,visible:false});
  expect(page.data.error).toContain('没有客服访问权限');
  expect(requestMock.mock.calls.map(([o])=>o.path)).toEqual(['/v1/me/authority']);
 });
 it('ends a failed authority read without a false loading label, then retries the actual reads',async()=>{
  requestMock.mockRejectedValueOnce(new Error('offline'));
  const page=await chat();await page.onShow();
  expect(page.data).toMatchObject({loading:false,statusLabel:'',conversation:null});
  expect(page.data.error).toContain('请重试');
  requestMock.mockImplementation(({path}:{path:string})=>supportRead(path));
  await page.retry();
  expect(page.data).toMatchObject({loading:false,statusLabel:'等待接管',error:'',conversation:readyThread.conversation});
  expect(requestMock.mock.calls.filter(([o])=>o.path==='/v1/me/authority')).toHaveLength(2);
 });
 it('does not claim to load a missing conversation',async()=>{
  requestMock.mockImplementation(({path}:{path:string})=>supportRead(path));
  const page=await chat({id:''});await page.onShow();
  expect(page.data).toMatchObject({loading:false,statusLabel:'',conversation:null});
  expect(page.data.error).toContain('未找到这次会话');
  expect(requestMock.mock.calls.some(([o])=>o.path.includes('/conversations/'))).toBe(false);
 });
 it('restores the real conversation on foreground without a manual retry',async()=>{
  let failed=true;const pending=deferred();
  requestMock.mockImplementation(({path}:{path:string})=>path.includes('/messages')?(failed?Promise.reject(new Error('offline')):pending.promise):supportRead(path));
  const page=await chat();await page.onShow();
  expect(page.data).toMatchObject({loading:false,statusLabel:''});expect(page.data.error).toBe('会话暂时无法同步，可返回列表。');
  page.onHide();failed=false;const retry=page.onShow();await vi.waitFor(()=>expect(requestMock.mock.calls.filter(([o])=>o.path.includes('/messages'))).toHaveLength(2));
  expect(page.data).toMatchObject({loading:true,statusLabel:'正在加载',error:''});
  pending.resolve(readyThread);await retry;
  expect(page.data).toMatchObject({loading:false,statusLabel:'等待接管',error:''});
 });
 it('does not apply a late failed thread read after the page hides',async()=>{
  const pending=deferred();requestMock.mockImplementation(({path}:{path:string})=>path.includes('/messages')?pending.promise:supportRead(path));
  const page=await chat();const loading=page.onShow();await vi.waitFor(()=>expect(requestMock.mock.calls.some(([o])=>o.path.includes('/messages'))).toBe(true));
  page.onHide();const state={loading:page.data.loading,statusLabel:page.data.statusLabel,error:page.data.error};
  pending.reject(new Error('late offline'));await loading;
  expect(page.data).toMatchObject(state);expect(page.data.visible).toBe(false);
 });
 it('ignores an older failed epoch after a fresh show has loaded the conversation',async()=>{
  const pending=deferred();let reads=0;
  requestMock.mockImplementation(({path}:{path:string})=>path.includes('/messages')&&++reads===1?pending.promise:supportRead(path));
  const page=await chat();const old=page.onShow();await vi.waitFor(()=>expect(reads).toBe(1));
  await page.onShow();expect(page.data.statusLabel).toBe('等待接管');
  pending.reject(new Error('old epoch failure'));await old;
  expect(page.data).toMatchObject({loading:false,statusLabel:'等待接管',error:''});
 });
 it('renders the status dot only when a status label exists',()=>{
  const template=readFileSync(new URL('../../apps/miniprogram/pages/management-support-chat/index.wxml',import.meta.url),'utf8');
  expect(template).toMatch(/<view\s+wx:if="\{\{statusLabel\}\}"\s+class="operator-status/);
 });
 it('keeps unverified member totals hidden through the authority check',async()=>{
  const pending=deferred();requestMock.mockReturnValue(pending.promise);
  const page=await members({membersLoaded:true,summary:{all:99,members:99,ordinary:0}});
  const loading=page.load();
  expect(page.data).toMatchObject({loading:true,membersLoaded:false});
  pending.resolve(noAuthority);await loading;
  expect(page.data).toMatchObject({loading:false,membersLoaded:false,items:[]});
  expect(page.data.error).toContain('会员管理权限');
  expect(requestMock.mock.calls.map(([o])=>o.path)).toEqual(['/v1/me/authority']);
 });
 it('does not turn an authority network failure into a zero-member result',async()=>{
  requestMock.mockRejectedValue(new Error('offline'));const page=await members();await page.load();
  expect(page.data).toMatchObject({loading:false,membersLoaded:false});expect(page.data.error).toContain('权限');
 });
 it('displays a genuine successful zero-member summary and empty result',async()=>{
  requestMock.mockImplementation(({path}:{path:string})=>Promise.resolve(path==='/v1/me/authority'?memberAuthority:emptyMembers));
  const page=await members();await page.load();
  expect(page.data).toMatchObject({loading:false,membersLoaded:true,error:'',summary:{all:0,members:0,ordinary:0},items:[],matchingTotal:0,loadedCount:0});
 });
 it('hides the previous summary if the authorized data read fails, and recovers on retry',async()=>{
  let failed=true;
  requestMock.mockImplementation(({path}:{path:string})=>path==='/v1/me/authority'?Promise.resolve(memberAuthority):failed?Promise.reject(new Error('offline')):Promise.resolve({...emptyMembers,summary:{all:7,members:2,ordinary:5}}));
  const page=await members({membersLoaded:true,summary:{all:99,members:99,ordinary:0}});await page.load();
  expect(page.data).toMatchObject({loading:false,membersLoaded:false});expect(page.data.error).toContain('暂未加载');
  failed=false;await page.load();
  expect(page.data).toMatchObject({loading:false,membersLoaded:true,error:'',summary:{all:7,members:2,ordinary:5}});
 });
 it('resets a loaded summary synchronously on return before new authority arrives',async()=>{
  const pending=deferred();requestMock.mockReturnValue(pending.promise);
  const page=await members({membersLoaded:true,summary:{all:99,members:1,ordinary:98}});page.onShow();
  expect(page.data).toMatchObject({loading:true,membersLoaded:false});
  pending.resolve(noAuthority);await vi.waitFor(()=>expect(page.data.loading).toBe(false));
  expect(page.data.membersLoaded).toBe(false);
 });
 it('rejects member data that returns after hide without marking the summary as loaded',async()=>{
  const pending=deferred();requestMock.mockImplementation(({path}:{path:string})=>path==='/v1/me/authority'?Promise.resolve(memberAuthority):pending.promise);
  const page=await members();const loading=page.load();await vi.waitFor(()=>expect(requestMock.mock.calls).toHaveLength(2));
  page.onHide();pending.resolve({...emptyMembers,summary:{all:77,members:77,ordinary:0}});await loading;
  expect(page.data.membersLoaded).toBe(false);expect(page.data.summary.all).toBe(0);
 });
 it('rejects a previous account response instead of confirming its summary',async()=>{
  const pending=deferred();requestMock.mockImplementation(({path}:{path:string})=>path==='/v1/me/authority'?Promise.resolve(memberAuthority):pending.promise);
  const page=await members();const loading=page.load();await vi.waitFor(()=>expect(requestMock.mock.calls).toHaveLength(2));
  session='synthetic-other-operator';pending.resolve({...emptyMembers,summary:{all:77,members:77,ordinary:0}});await loading;
  expect(page.data.membersLoaded).toBe(false);expect(page.data.summary.all).toBe(0);
 });
 it('does not replace a new search summary with a late previous search result',async()=>{
  const pending=deferred();let reads=0;
  requestMock.mockImplementation(({path}:{path:string})=>path==='/v1/me/authority'?Promise.resolve(memberAuthority):++reads===1?pending.promise:Promise.resolve({...emptyMembers,summary:{all:3,members:1,ordinary:2}}));
  const page=await members({q:'old'});const old=page.load();await vi.waitFor(()=>expect(reads).toBe(1));
  page.setData({q:'new'});await page.load();pending.resolve({...emptyMembers,summary:{all:99,members:99,ordinary:0}});await old;
  expect(page.data).toMatchObject({membersLoaded:true,appliedQuery:'new',summary:{all:3,members:1,ordinary:2}});
 });
 it('wires summary visibility to a completed successful read',()=>{
  const template=readFileSync(new URL('../../apps/miniprogram/pages/management-members/commercial/index.wxml',import.meta.url),'utf8');
  expect(template).toMatch(/<view\s+wx:if="\{\{membersLoaded && !loading && !error\}\}"\s+class="members-summary\s+/);
 });
 it('keeps all counts readable without hiding digits when the member total grows',()=>{
  const file=(ext:string)=>readFileSync(new URL(`../../apps/miniprogram/pages/management-members/commercial/index.${ext}`,import.meta.url),'utf8');
  const template=file('wxml'),css=file('wxss');
  expect(template).toContain("summary.all >= 100000 ? 'members-summary--rows' : summary.all >= 10000 ? 'members-summary--compact' : ''");
  for(const field of ['all','members','ordinary'])expect(template).toContain(`>{{summary.${field}}}</text>`);
  expect(css).toContain('.management-ui .members-summary--compact .ux-strong{font-size:1.25rem}');
  expect(css).toContain('.members-summary--rows{grid-template-columns:minmax(0,1fr)');
  expect(css).toMatch(/\.members-summary \.ux-strong\{[^}]*white-space:nowrap/);
  expect(css).toMatch(/\.management-ui \.members-row__copy \.ux-strong\{[^}]*text-overflow:ellipsis/);
 });
 it('sizes the commercial chevron independently and keeps nonstandard order thumbnails uncropped',()=>{
  const file=(name:string)=>readFileSync(new URL(`../../apps/miniprogram/${name}`,import.meta.url),'utf8');
  const css=file('pages/management-members/commercial/index.wxss');
  expect(css).not.toMatch(/\.members-row\s+image\s*\{/);
  expect(css).toContain('.members-row__chevron{flex:none;width:24rpx;height:24rpx}');
  expect(file('pages/management-members/commercial/index.wxml')).toContain('<image class="members-row__chevron"');
  expect(file('pages/management-orders/index.wxml')).not.toContain('crop-photo="{{true}}"');
  expect(file('components/fulfillment-order-card/index.wxml')).toContain("cropPhoto ? 'aspectFill' : 'aspectFit'");
 });
});

describe('commercial member detail stays bound to the active operator and member',()=>{
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const detail={member:{id,displayName:'合成成员',effectiveAt:null,expiresAt:null},
  scope:{orders:true,ownOrders:true,referrals:false},commission:{availableCents:1200,settlementAvailable:false},
  membershipPolicy:{serverTime:'2026-12-27T02:00:00Z',rateOptions:[]}};
 async function detailPage(){
  await import('../../apps/miniprogram/pages/management-member/index');
  const p=mount();p.onLoad({id});return p;
 }
 it('keeps a late permission denial from navigating a different foreground screen',async()=>{
  const p=await detailPage(),pending=deferred();requestMock.mockReturnValueOnce(pending.promise);
  const checking=p.onShow();p.onHide();pending.resolve(noAuthority);await checking;
  expect(wx.navigateBack).not.toHaveBeenCalled();
  expect(p.data).toMatchObject({detail:null,loading:false,error:'',visibleRows:[]});
 });
 it('never opens the record returned for a different member',async()=>{
  const p=await detailPage();requestMock.mockResolvedValueOnce(memberAuthority).mockResolvedValueOnce({...detail,member:{...detail.member,id:'other'}});
  await p.onShow();
  expect(p.data).toMatchObject({detail:null,loading:false,error:'成员资料不匹配，请重新核验。'});
 });
 it('clears sensitive section data, cached rows and rate access on a revoked pagination read',async()=>{
  const p=await detailPage();requestMock.mockResolvedValueOnce({...memberAuthority,capabilities:['member.profile.read','commission.rate.manage']}).mockResolvedValueOnce(detail);
  await p.onShow();
  expect(p.data).toMatchObject({legacyCommission:'¥12.00',canManageRate:true});
  p.setData({section:'orders'});
  requestMock.mockResolvedValueOnce({items:[{id:'private'}],matchingTotal:2,nextCursor:'cursor'});
  await p.showSection();
  expect(p.data.visibleRows).toHaveLength(1);
  requestMock.mockRejectedValueOnce({status:403});
  await p.loadMoreSection();
  expect(p.data).toMatchObject({visibleRows:[],visibleTotal:0,visibleCursor:null,detail:null,legacyCommission:'',canManageRate:false});
  expect(p.sectionCache).toEqual({});
 });
 it('does not request an orders cursor against overview after a tab switch',async()=>{
  const p=await detailPage();requestMock.mockResolvedValueOnce(memberAuthority).mockResolvedValueOnce(detail);
  await p.onShow();
  p.setData({section:'orders'});
  requestMock.mockResolvedValueOnce({items:[{id:'private'}],matchingTotal:2,nextCursor:'cursor'});
  await p.showSection();
  p.setData({section:'overview'});await p.showSection();
  await p.loadMoreSection();expect(requestMock).toHaveBeenCalledTimes(3);
  expect(p.data).toMatchObject({visibleCursor:null,sectionLoadingMore:false,visibleRows:[]});
 });
});

describe('commercial permission loss discards private rows and write intents',()=>{
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 it.each([['loadMore',401],['loadMore',403],['loadMoreRates',401],['loadMoreRates',403]] as const)(
  'invalidates both paged lists on %s %i and ignores the outstanding sibling',async (method,status)=>{
   const p=await members({
    items:[{id}],pending:[{id}],membersLoaded:true,globalRate:{basisPoints:3000},globalRateFormVisible:true,
    q:'previous',appliedQuery:'previous',loading:false,canManageRate:true,canApprove:true,canReadCommission:true,
    matchingTotal:99,pendingTotal:19,nextCursor:'member-cursor',pendingCursor:'rate-cursor'
   });
   Object.assign(p,{globalRateCommand:{key:'private-command'},rateDecisionCommand:{key:'private-review'}});
   const delayed=deferred();
   requestMock.mockReturnValueOnce(delayed.promise).mockRejectedValueOnce({status});
   const pending=method==='loadMore'?p.loadMoreRates():p.loadMore();
   const attempt=p.data.attempt;
   await p[method]();
   expect(p.data.attempt).toBeGreaterThan(attempt);
   delayed.resolve({items:[{id:'late',displayName:'late member'}],matchingTotal:3,nextCursor:'late-cursor'});
   await pending;
   expect(p.data).toMatchObject({q:'',appliedQuery:'',items:[],pending:[],membersLoaded:false,canManageRate:false,
     canApprove:false,canReadCommission:false,globalRate:null,globalRateFormVisible:false,matchingTotal:0,pendingTotal:0,
     nextCursor:null,pendingCursor:null,loadingMore:false,pendingLoadingMore:false});
   expect(p.data.error).toContain('权限');expect(p.globalRateCommand).toBeNull();expect(p.rateDecisionCommand).toBeNull();
   p.openMember({currentTarget:{dataset:{id}}});expect(wx.navigateTo).not.toHaveBeenCalled();
  });

 it.each(['membership','rate','rate-lookup'])('rechecks authority without resubmitting on a denied %s',async action=>{
  await import('../../apps/miniprogram/pages/management-member/index');
  const p=mount({id,detail:{member:{id,displayName:'合成会员',membershipState:'active',version:2,expiresAt:null},
   membershipPolicy:{kind:'operator_explicit'}},canManageMembership:true,canManageRate:true,
   rateFormVisible:action!=='membership',visibleRows:[{id}],legacyCommission:'¥88.00',loading:false});
  Object.assign(wx,{showModal:vi.fn().mockResolvedValue({confirm:true,content:'合成变更依据'})});
  const read=deferred();
  requestMock.mockImplementation(({path,method}:any)=>{
   if(path==='/v1/me/authority')return read.promise;
   if(method==='POST'&&action==='rate-lookup')return Promise.reject({status:504});
   return Promise.reject({status:403});
  });
  if(action==='membership')await p.changeMembership({currentTarget:{dataset:{state:'suspended'}}});
  else{
   p.rateCommand={memberId:id,key:'synthetic',basisPoints:3000,action:'override',reason:'合成费率依据'};
   await p.sendRateCommand();
  }
  expect(p.rateCommand).toBeNull();
  expect(p.data).toMatchObject({detail:null,visibleRows:[],rateFormVisible:false,canManageMembership:false,
   canManageRate:false,busy:false,legacyCommission:''});
  expect(requestMock.mock.calls.filter(([v])=>v.path.includes('/by-request/'))).toHaveLength(action==='rate-lookup'?1:0);
  expect(requestMock.mock.calls.at(-1)?.[0].path).toBe('/v1/me/authority');
  await p.sendRateCommand();
  read.resolve(noAuthority);
  await vi.waitFor(()=>expect(p.data.loading).toBe(false));
  expect(p.data.error).toContain('权限');
  expect(requestMock.mock.calls.filter(([v])=>v.method==='POST')).toHaveLength(1);
 });
});
