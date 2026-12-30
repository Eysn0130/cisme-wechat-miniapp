// @vitest-environment jsdom
import { createRequire } from "node:module";
import {beforeEach,describe,expect,it,vi}from'vitest';
import { nativePageTemplate, nativePageComponents } from "../helpers/native-page-template";
vi.mock('../../apps/miniprogram/services/layout',()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/member-avatar',()=>({defaultMemberAvatar:'local-avatar',clearMemberAvatarCache:vi.fn(),localMemberAvatar:async()=> 'local-avatar'}));
let runtime:any,storage:Map<string,unknown>,wxMock:any,page:any,capabilities:string[],holdAuthority:any;
const simulate=createRequire(import.meta.url)("miniprogram-simulate");
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();capabilities=[];holdAuthority=null;storage=new Map();runtime={globalData:{sessionToken:'synthetic-member',apiBaseUrl:'https://synthetic.invalid'}};(globalThis as any).getApp=()=>runtime;(globalThis as any).getCurrentPages=()=>[{route:'pages/profile/index'}];(globalThis as any).Page=(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(values:any,callback?:()=>void){Object.assign(this.data,values);callback?.();}};};
 wxMock={getStorageSync:(k:string)=>storage.get(k)||'',setStorageSync:(k:string,v:unknown)=>storage.set(k,v),removeStorageSync:(k:string)=>storage.delete(k),navigateTo:vi.fn(),navigateBack:vi.fn(),switchTab:vi.fn(),showToast:vi.fn(),request:vi.fn((o:any)=>{const path=new URL(o.url).pathname;const send=()=>o.success({statusCode:200,data:path==='/v1/me/authority'?{version:1,managementAvailable:capabilities.length>0,capabilities}:path==='/v1/me/commercial-membership'?{eligible:false,membershipState:'none',verifiedOrderCount:0,commission:{netEarnedCents:0}}:path==='/v1/management/attention'?{version:1,counts:{}}:{unreadCount:0}});if(path==='/v1/me/authority'&&holdAuthority===true)holdAuthority=send;else queueMicrotask(send);return{abort:vi.fn()};})};(globalThis as any).wx=wxMock;
});
describe('Native management entry reflects implemented workspaces, not arbitrary grants',()=>{
 it.each([{grants:[]},{grants:['synthetic.unknown']},{grants:['member.support_view']}])('does not invent a workspace for $grants',async({grants})=>{const {hasNativeManagementEntry}=await import('../../apps/miniprogram/services/authority');expect(hasNativeManagementEntry({version:1,managementAvailable:grants.length>0,capabilities:grants as any})).toBe(false);});
 it.each(['support.read','commerce.product.manage','commerce.qualification.manage','commerce.inventory.manage','commerce.order.read','commerce.aftersale.review','commerce.return.receive','commerce.return.inspect','commerce.fulfillment.manage','member.profile.read','privacy.request.manage','commerce.refund.approve','commission.settlement.approve','commerce.money.reconcile'])('retains the existing %s workspace mapping',async(capability)=>{const {hasNativeManagementEntry}=await import('../../apps/miniprogram/services/authority');expect(hasNativeManagementEntry({version:1,managementAvailable:true,capabilities:['editorial.manage',capability] as any})).toBe(true);expect(hasNativeManagementEntry({version:1,managementAvailable:false,capabilities:[capability] as any})).toBe(false);});
 it.each(['editorial.manage','community.moderate'])('opens Profile management for %s without granting unrelated capabilities',async(capability)=>{capabilities=[capability];await import('../../apps/miniprogram/pages/profile/index');page.data.loadAttempt=1;page.loadAuxiliary(1,runtime.globalData.sessionToken);await vi.waitFor(()=>expect(page.data.authorityState).toBe('ready'));expect(page.data.authority.capabilities).toEqual([capability]);expect(page.data.managementEntryAvailable).toBe(true);page.openManagement();expect(wxMock.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management/index'}));expect(wxMock.request.mock.calls.every(([options]:any[])=>!options.method||options.method==='GET')).toBe(true);});
 it('allows Profile management for a supported workspace without granting any other capability',async()=>{capabilities=['editorial.manage','support.read'];await import('../../apps/miniprogram/pages/profile/index');page.data.loadAttempt=1;page.loadAuxiliary(1,runtime.globalData.sessionToken);await vi.waitFor(()=>expect(page.data.authorityState).toBe('ready'));expect(page.data.managementEntryAvailable).toBe(true);expect(page.data.authority.capabilities).toEqual(capabilities);page.openManagement();expect(wxMock.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management/index'}));});
 it('clears a previous management entry while refreshing and rejects late authority after account switch',async()=>{capabilities=['support.read'];await import('../../apps/miniprogram/pages/profile/index');Object.assign(page.data,{loadAttempt:1,authority:{version:1,managementAvailable:true,capabilities},managementEntryAvailable:true,authorityState:'ready'});holdAuthority=true;page.loadAuxiliary(1,runtime.globalData.sessionToken);expect(page.data.managementEntryAvailable).toBe(false);runtime.globalData.sessionToken='synthetic-other-member';holdAuthority();await Promise.resolve();await Promise.resolve();expect(page.data.managementEntryAvailable).toBe(false);expect(page.data.authority).toBeNull();page.openManagement();expect(wxMock.navigateTo).not.toHaveBeenCalled();});
 it.each(['editorial.manage','community.moderate'])('opens the real editorial queue for %s while commerce remains unavailable',async(capability)=>{capabilities=[capability];await import('../../apps/miniprogram/pages/management/index');await page.load();expect(page.data).toMatchObject({coreReady:true,canEditorialComments:true,canSupport:false,canCatalog:false,canMembers:false,canFinance:false});expect(page.data.authority.capabilities).toEqual([capability]);page.openEditorialComments();page.openEditorialComments();expect(wxMock.navigateTo).toHaveBeenCalledTimes(1);expect(wxMock.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/community-review/index?source=editorial'}));});
 it('blocks a stale visible comments card without a current comments capability',async()=>{capabilities=['support.read'];await import('../../apps/miniprogram/pages/management/index');await page.load();page.data.canEditorialComments=true;page.openEditorialComments();expect(wxMock.navigateTo).not.toHaveBeenCalled();expect(page.data.authority.capabilities).toEqual(['support.read']);});
 it('clears the comments entry immediately on refresh and leaves it unavailable after revocation',async()=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');await page.load();expect(page.data.canEditorialComments).toBe(true);capabilities=['support.read'];holdAuthority=true;const pending=page.load();expect(page.data).toMatchObject({canEditorialComments:false,coreReady:false,authority:null});page.openEditorialComments();expect(wxMock.navigateTo).not.toHaveBeenCalled();holdAuthority();await pending;expect(page.data).toMatchObject({coreReady:true,canEditorialComments:false});page.openEditorialComments();expect(wxMock.navigateTo).not.toHaveBeenCalled();});
 it.each(['hidden','unloaded','different-account'])('rejects a late comments capability after %s',async(state)=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');holdAuthority=true;const pending=page.load();if(state==='hidden')page.onHide();else if(state==='unloaded')page.onUnload();else runtime.globalData.sessionToken='synthetic-other-member';holdAuthority();await pending;expect(page.data).toMatchObject({canEditorialComments:false,coreReady:false,authority:null});page.openEditorialComments();expect(wxMock.navigateTo).not.toHaveBeenCalled();});
 it('checks the actor again if the comments card is tapped after an account switch',async()=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');await page.load();runtime.globalData.sessionToken='synthetic-other-member';page.openEditorialComments();expect(wxMock.navigateTo).not.toHaveBeenCalled();});
 it('releases a failed queue navigation for retry without changing capabilities',async()=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');await page.load();page.openEditorialComments();const first=wxMock.navigateTo.mock.calls[0][0];first.fail();expect(page.data.navigating).toBe(false);page.openEditorialComments();expect(wxMock.navigateTo).toHaveBeenCalledTimes(2);expect(page.data.authority.capabilities).toEqual(['editorial.manage']);});
 it('does not let a late navigation failure release another account or page owner',async()=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');await page.load();page.openEditorialComments();const first=wxMock.navigateTo.mock.calls[0][0];page.onHide();runtime.globalData.sessionToken='synthetic-other-member';first.fail();expect(page.data.navigating).toBe(true);expect(page.data.canEditorialComments).toBe(false);});
});

it.each(['member.manage','commission.read','commission.rate.manage'])('opens the sharing workspace for the explicit %s grant alone',async(capability)=>{
 const {hasNativeManagementEntry}=await import('../../apps/miniprogram/services/authority');
 expect(hasNativeManagementEntry({version:1,managementAvailable:true,capabilities:[capability] as any})).toBe(true);
 expect(hasNativeManagementEntry({version:1,managementAvailable:false,capabilities:[capability] as any})).toBe(false);
});

it.each(['member.manage','commission.read','commission.rate.manage','commission.settlement.approve'])('renders a sharing entry without an empty workspace for %s',async(capability)=>{
 capabilities=[capability];
 await import('../../apps/miniprogram/pages/management/index');
 await page.load();
 const rendered=simulate.render(simulate.load({template:nativePageTemplate("apps/miniprogram/pages/management/index.wxml"),data:page.data,usingComponents:nativePageComponents(simulate)}));
 rendered.attach(document.body);
 try{
  expect(rendered.dom.textContent).toContain("会员与积分");
  expect(rendered.dom.textContent).toContain("分享官管理");
  expect(rendered.dom.textContent).not.toContain("暂无可用的管理入口");
  page.openSharing();
  expect(wxMock.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:"/pages/management-sharing/index"}));
 }finally{rendered.detach();}
});
it('keeps the new navigation busy when an old workspace fails after returning', async()=>{
 capabilities=['support.read','commission.read'];
 await import('../../apps/miniprogram/pages/management/index');await page.load();
 page.openSupport();const old=wxMock.navigateTo.mock.calls[0][0];
 page.onHide();page.onShow();await vi.waitFor(()=>expect(page.data.coreReady).toBe(true));
 page.openSharing();const current=wxMock.navigateTo.mock.calls[1][0];
 old.fail();expect(page.data.navigating).toBe(true);
 current.fail();expect(page.data.navigating).toBe(false);
});
it('keeps the same management layout behind orders and throughout the authority recheck',async()=>{
 capabilities=['commerce.order.read','support.read'];
 await import('../../apps/miniprogram/pages/management/index');await page.load();
 await vi.waitFor(()=>expect(page.data.attention).toEqual({}));
 const rendered=simulate.render(simulate.load({template:nativePageTemplate("apps/miniprogram/pages/management/index.wxml"),
  data:structuredClone(page.data),usingComponents:nativePageComponents(simulate)}));
 rendered.attach(document.body);
 wxMock.nextTick=(fn:()=>void)=>fn();wxMock.pageScrollTo=vi.fn();
 const update=page.setData.bind(page);
 const frames:string[]=[];
 page.setData=(patch:object)=>{update(patch);rendered.setData(patch);frames.push(rendered.dom.textContent);};
 try{
  const prior=rendered.dom.textContent;
  expect(prior).toContain('订单管理');expect(prior).toContain('暂无待办');
  page.onPageScroll({scrollTop:156});page.openOrders();page.onHide();
  holdAuthority=true;page.onShow();
  expect(page.data).toMatchObject({returning:true,coreReady:false,authority:null,navigating:false,loading:false});
  expect(rendered.querySelector('.page-read-loading')).toBeFalsy();
  expect(rendered.querySelectorAll('.management-row.control--disabled')).toHaveLength(2);
  page.openOrders();page.openSupport();expect(wxMock.navigateTo).toHaveBeenCalledOnce();
  holdAuthority();await vi.waitFor(()=>expect(page.canNavigate()).toBe(true));
  expect(frames.length).toBeGreaterThan(1);expect(frames.every(text=>text===prior)).toBe(true);
  expect(rendered.querySelector('.management-row.control--disabled')).toBeFalsy();
  expect(wxMock.pageScrollTo).not.toHaveBeenCalled();
 }finally{rendered.detach();}
});
it.each(['background','revision','lost access','error','switch during read'])('drops the return layout after %s',async reason=>{
 capabilities=['commerce.order.read'];wxMock.onAppHide=vi.fn();wxMock.offAppHide=vi.fn();
 await import('../../apps/miniprogram/pages/management/index');page.onLoad();await page.load();
 page.openOrders();page.onHide();
 const hidden=wxMock.onAppHide.mock.calls[0][0];
 if(reason==='background')hidden();
 if(reason==='revision')(await import('../../apps/miniprogram/services/commerce-command-store')).invalidateCommerceRecoveryContext();
 capabilities=[];
 if(reason==='error')wxMock.request.mockImplementation((o:any)=>{queueMicrotask(()=>o.success({statusCode:200,data:{}}));return {abort:vi.fn()};});
 else holdAuthority=true;
 page.onShow();
 if(reason==='revision'||reason==='background')expect(page.data).toMatchObject({returning:false,canOrders:false,loading:true});
 else expect(page.data).toMatchObject({returning:true,canOrders:true,loading:false});
 if(reason==='switch during read')runtime.globalData.sessionToken='synthetic-change';
 if(reason!=='error')holdAuthority();
 await vi.waitFor(()=>expect(page.data.error).toBeTruthy());
 expect(page.data).toMatchObject({returning:false,authority:null,canOrders:false,attention:null,coreReady:false});
 page.openOrders();expect(wxMock.navigateTo).toHaveBeenCalledOnce();
 page.onUnload();expect(wxMock.offAppHide).toHaveBeenCalledExactlyOnceWith(hidden);
});
it.each([
 ['commerce.order.read','openOrders','订单管理'],['support.read','openSupport','客服工作台'],
 ['member.manage','openSharing','分享官管理'],['commerce.product.manage','openCatalog','商品与库存'],
 ['commerce.return.receive','openAftersale','售后管理'],['member.profile.read','openMembers','用户管理'],
 ['privacy.request.manage','openPrivacy','隐私请求'],['editorial.manage','openCommunityPosts','精选评论'],
 ['commerce.product.manage','openPoints','积分管理'],['commerce.inventory.manage','openRewards','活动奖励'],
 ['commerce.fulfillment.manage','openFulfillment','发货管理']
])('retains the outgoing %s menu frame but immediately suspends access and rechecks the returning actor',async(grant,action,label)=>{
 capabilities=[grant];
 await import('../../apps/miniprogram/pages/management/index');await page.load();
 const rendered=simulate.render(simulate.load({template:nativePageTemplate("apps/miniprogram/pages/management/index.wxml"),
  data:structuredClone(page.data),usingComponents:nativePageComponents(simulate)}));
 rendered.attach(document.body);
 const update=page.setData.bind(page);
 page.setData=(patch:object)=>{update(patch);rendered.setData(patch);};
 try{
  expect(rendered.dom.textContent).toContain(label);
  page[action]();page.onHide();
  expect(rendered.dom.textContent).toContain(label);
  expect(rendered.dom.textContent).not.toContain('暂无可用的管理入口');
  expect(page.data).toMatchObject({coreReady:false,authority:null,attention:null});
  expect(page.canNavigate()).toBe(false);
  page[action]();expect(wxMock.navigateTo).toHaveBeenCalledOnce();
  runtime.globalData.sessionToken='synthetic-other-member';capabilities=[];holdAuthority=true;
  page.onShow();
  expect(rendered.dom.textContent).not.toContain(label);
  expect(rendered.dom.textContent).not.toContain('暂无可用的管理入口');
  holdAuthority();await vi.waitFor(()=>expect(page.data.loading).toBe(false));
  expect(rendered.dom.textContent).not.toContain(label);
  expect(page.canNavigate()).toBe(false);
  expect(wxMock.navigateBack).toHaveBeenCalledOnce();
 }finally{rendered.detach();}
});
it.each([
 ['support.read','openSupport','/pages/management-support/index'],
 ['commerce.inventory.manage','openCatalog','/pages/management-catalog/index'],
 ['commerce.order.read','openOrders','/pages/management-orders/index'],
 ['commerce.fulfillment.manage','openFulfillment','/pages/management-fulfillment/index'],
 ['commerce.return.receive','openAftersale','/pages/aftersale/index?mode=management'],
 ['member.profile.read','openMembers','/pages/management-members/index'],
 ['commerce.product.manage','openRewards','/pages/management-rewards/index'],
 ['commerce.money.reconcile','openPoints','/pages/management-points/index'],
 ['community.moderate','openCommunityPosts','/pages/management-community/index'],
 ['editorial.manage','openEditorialComments','/pages/community-review/index?source=editorial'],
 ['privacy.request.manage','openPrivacy','/pages/management-privacy/index'],
])('opens the %s workspace once, releases its failed navigation and never grants another role',async(grant,handler,url)=>{
 capabilities=[grant];await import('../../apps/miniprogram/pages/management/index');await page.load();
 page[handler]();page[handler]();
 expect(wxMock.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url}));
 wxMock.navigateTo.mock.calls[0][0].fail();
 expect(page.data.navigating).toBe(false);
 expect(page.data.authority.capabilities).toEqual([grant]);
});
it('releases the back control if both native ways out fail',async()=>{
 capabilities=['support.read'];await import('../../apps/miniprogram/pages/management/index');await page.load();
 page.back();page.back();expect(wxMock.navigateBack).toHaveBeenCalledOnce();
 wxMock.navigateBack.mock.calls[0][0].fail();
 const fallback=wxMock.switchTab.mock.calls[0][0];
 expect(fallback.url).toBe('/pages/profile/index');
 fallback.fail();
 expect(page.data.navigating).toBe(false);
});

it.each([{grants:['commerce.order.read'],url:'/pages/management-orders/index'},{grants:['commerce.fulfillment.manage'],url:'/pages/management-fulfillment/index'}])('keeps the unified order entrance within its actual $grants permission',async({grants,url})=>{capabilities=grants;await import('../../apps/miniprogram/pages/management/index');await page.load();page.openOrders();expect(wxMock.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url}));expect(page.data.authority.capabilities).toEqual(grants);});
it('routes editorial-only staff through the unified community entrance without inventing post permissions',async()=>{capabilities=['editorial.manage'];await import('../../apps/miniprogram/pages/management/index');await page.load();page.openCommunityPosts();expect(wxMock.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:'/pages/community-review/index?source=editorial'}));expect(page.data.canCommunityPosts).toBe(false);});
