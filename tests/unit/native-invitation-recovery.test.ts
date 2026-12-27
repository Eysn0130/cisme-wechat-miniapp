import {readFileSync} from 'node:fs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';

const api=vi.hoisted(()=>({request:vi.fn(),resumeAuthentication:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({...api,requireMemberAccess:()=>true,retainMemberSnapshot:()=>true,clearAuthenticationRedirectSuppression:vi.fn()}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/read-presentation',()=>({retainReadPresentation:()=>false}));
vi.mock('../../apps/miniprogram/services/member-avatar',()=>({defaultMemberAvatar:'',localMemberAvatar:async()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>7}));

const code='CMABCDEFGHJK',shareId='a'.repeat(32),officerShareId='b'.repeat(32);
const link={targetType:'invite',targetRef:'home',shareId,officerShareId,expiresAt:'2099-01-01T00:00:00Z'};
const app={globalData:{sessionToken:'owner'}};
let page:any;
const wx={showModal:vi.fn(),showShareMenu:vi.fn(),hideShareMenu:vi.fn(),setClipboardData:vi.fn()};
beforeEach(()=>{
 vi.resetModules();vi.resetAllMocks();app.globalData.sessionToken='owner';
 vi.stubGlobal('wx',wx);vi.stubGlobal('getApp',()=>app);
 vi.stubGlobal('Page',(p:any)=>{page={...p,data:structuredClone(p.data),setData(patch:any){Object.assign(this.data,patch);}};});
});
afterEach(()=>{page?.onUnload?.();page=undefined;vi.useRealTimers();vi.unstubAllGlobals()});
async function invitation(officer:boolean,create:()=>Promise<unknown>){
 let generated=false;
 api.request.mockImplementation(async({path}:any)=>{
  if(path==='/v1/me/profile')return {display_name:'测试用户'};
  if(path==='/v1/me/sharing-officer')return {canShare:officer,officer:officer?{state:'active',referralCode:'12345'}:null};
  if(path==='/v1/me/shares?targetType=invite')return generated?[{...link,createdAt:'2026-11-01T17:00:00Z',state:'active'}]:[];
  if(path==='/v1/shares'){const response=await create();generated=true;return response;}
  throw Error('unexpected request');
 });
 await import('../../apps/miniprogram/pages/invite/index');
 page.onLoad();await page.load();
}
it('requires one live invitation with the current officer attribution, then drops it on hide',async()=>{
 const template=readFileSync('apps/miniprogram/pages/invite/index.wxml','utf8');
 expect(template.match(/open-type="share"/g)).toHaveLength(1);
 let complete!:(value:unknown)=>void;
 const create=vi.fn(()=>new Promise(resolve=>{complete=resolve;}));
 await invitation(true,create);
 expect(page.data).toMatchObject({shareReady:false,preparing:true});
 expect(page.onShareAppMessage().path).toBe('/pages/home/index');
 await page.prepare();expect(create).toHaveBeenCalledOnce();
 complete(link);
 await vi.waitFor(()=>expect(page.data.preparing).toBe(false));
 expect(page.onShareAppMessage().path).toBe('/pages/home/index?share_id='+shareId+'&officer_share='+officerShareId);
 expect(page.data.history[0].date).toBe('2026.11.02');
 page.onHide();page.copyReferralCode();
 expect(wx.setClipboardData).not.toHaveBeenCalled();expect(page.onShareAppMessage().path).toBe('/pages/home/index');
});
it.each([{officerShareId:null},{expiresAt:'2020-01-01T00:00:00Z'},{shareId:'bad&id=forged'},{targetRef:'other'}])(
 'keeps an invalid or no-longer-attributed invitation out of the share menu %o',async patch=>{
  await invitation(true,async()=>({...link,...patch}));
  await vi.waitFor(()=>expect(page.data.preparing).toBe(false));
  expect(wx.showShareMenu).not.toHaveBeenCalled();expect(page.data.shareReady).toBe(false);
  expect(page.data.referralError).toBeTruthy();
 });
it('generates one member invitation without posting again to refill the history',async()=>{
 const create=vi.fn(async()=>({...link,officerShareId:null}));
 await invitation(false,create);expect(create).not.toHaveBeenCalled();
 await Promise.all([page.prepare(),page.prepare()]);expect(create).toHaveBeenCalledOnce();
 expect(page.onShareAppMessage().path).toBe('/pages/home/index?share_id='+shareId);
 expect(page.data.history).toHaveLength(1);
 app.globalData.sessionToken='other';expect(page.onShareAppMessage().path).toBe('/pages/home/index');
});
async function referral(relationState='unbound',requestedCode=code){
 await import('../../apps/miniprogram/pages/referral/index');page.onLoad({code});
 api.request.mockResolvedValueOnce({code:requestedCode,relationState,sponsorLabel:'合成推荐人'});
 await page.preview();
}
it.each(['already_bound_same','already_bound_other'])('does not offer a second confirmation for %s',async state=>{
 await referral(state);await page.confirm();
 expect(page.data.confirmed).toBe(state==='already_bound_same');expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.request).toHaveBeenCalledOnce();
});
it('keeps confirmation bound to the viewed member and closes the duplicate tap window',async()=>{
 await referral();
 let respond!:(v:any)=>void;
 wx.showModal.mockImplementationOnce(()=>new Promise(resolve=>{respond=resolve;}));
 api.request.mockResolvedValueOnce({code,confirmed:true});
 const first=page.confirm();await page.confirm();
 expect(wx.showModal).toHaveBeenCalledOnce();expect(page.data.busy).toBe(true);
 respond({confirm:true});await first;
 expect(api.request).toHaveBeenCalledTimes(2);expect(page.data).toMatchObject({busy:false,confirmed:true});
});
it('rejects a mismatched preview and an unverified confirmation response',async()=>{
 await referral('unbound','CM2222222222');expect(page.data.preview).toBeNull();
 api.request.mockResolvedValueOnce({code,relationState:'unbound',sponsorLabel:'合成推荐人'});await page.preview();
 wx.showModal.mockResolvedValueOnce({confirm:true});api.request.mockResolvedValueOnce({code,confirmed:false});
 await page.confirm();expect(page.data.confirmed).toBe(false);expect(page.data.error).toBeTruthy();
});
it('discards an old confirmation if interrupted while the native modal is open',async()=>{
 await referral();let respond!:(v:any)=>void;
 wx.showModal.mockImplementationOnce(()=>new Promise(resolve=>{respond=resolve;}));
 const first=page.confirm();page.onHide();page.onShow();respond({confirm:true});await first;
 expect(api.request).toHaveBeenCalledOnce();expect(page.data.busy).toBe(false);expect(page.data.preview).toBeNull();
});

it('expires an invitation while visible, prevents reuse and rearms a 30 day link without timer overflow',async()=>{
 vi.useFakeTimers();
 const remaining=1700;
 const create=vi.fn().mockImplementationOnce(async()=>({...link,expiresAt:new Date(Date.now()+remaining).toISOString()}))
  .mockImplementationOnce(async()=>({...link,shareId:'c'.repeat(32),expiresAt:new Date(Date.now()+30*86400000).toISOString()}));
 await invitation(false,create);await page.prepare();
 await vi.advanceTimersByTimeAsync(remaining-1);
 expect(page.data.shareReady).toBe(true);
 await vi.advanceTimersByTimeAsync(1);
 expect(page.data).toMatchObject({shareReady:false,officerShareId:'',shareId:'',expiresAt:''});
 expect(page.data.history[0].label).toBe('已过期');
 expect(wx.hideShareMenu).toHaveBeenCalled();
 await page.prepare();
 await vi.advanceTimersByTimeAsync(29*86400000);
 expect(page.onShareAppMessage().path).toContain('share_id='+'c'.repeat(32));
 page.onHide();expect(vi.getTimerCount()).toBe(0);
 expect(page.data.shareReady).toBe(false);expect(create).toHaveBeenCalledTimes(2);
});
