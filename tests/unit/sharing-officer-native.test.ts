import {afterEach,beforeEach,it,expect,vi} from 'vitest';
const m=vi.hoisted(()=>({read:vi.fn(),command:vi.fn(),authority:vi.fn(),catalog:vi.fn(),token:'owner-session',context:0,pending:null as any,reducedMotion:false}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,request:m.read,registerPrivateExport:()=>vi.fn()}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',shouldReduceMotion:()=>m.reducedMotion}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',async()=>({
 ...await vi.importActual<typeof import('../../apps/miniprogram/services/commerce-command-store')>('../../apps/miniprogram/services/commerce-command-store'),
 commerceContextRevision:()=>m.context
}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogList:m.catalog}));
vi.mock('../../apps/miniprogram/services/sharing-officer',async()=>{
 const actual=await vi.importActual<any>('../../apps/miniprogram/services/sharing-officer');return {...actual,officerRead:m.read,officerCommand:m.command,officerPending:()=>m.pending};
});
let page:any;const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function deferred(){let resolve!:(v:any)=>void;const promise=new Promise<any>(yes=>resolve=yes);return {promise,resolve};}
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
const wallet={memberId:owner,canApply:true,canShare:false,officer:null,policy:{enabled:true,basisPoints:1000,releaseDays:7},metrics:{orderCount:0,pendingCents:0,availableCents:0,settledNetCents:0},relation:{code:'SOAAAAAAAAAA',version:1}};
const pendingReview={...wallet,canApply:false,officer:{state:'pending',version:1}};
const approvedReview={...pendingReview,canShare:true,officer:{state:'active',version:2}};
const agreement={title:'产品分享官合作协议',version:'V2.0',digest:'a'.repeat(64),effectiveOn:'2026-11-24',sections:[{heading:'第一条',paragraphs:[{kind:'paragraph',text:'合成协议内容'}]}]};
const applyButton={currentTarget:{dataset:{sheet:'apply'}}},applyAction={currentTarget:{dataset:{action:'apply'}}};
function scrollToEnd(p:any,attempt=p.data.agreementAttempt){p.agreementEnd({currentTarget:{dataset:{attempt}}});}
async function mount(kind:'consumer'|'admin',query:Record<string,string>={}){
 (globalThis as any).Page=(d:any)=>{page={...d,data:structuredClone(d.data),setData(v:any,rendered?:()=>void){Object.assign(this.data,v);rendered?.();}};};
 if(kind==='consumer')await import('../../apps/miniprogram/pages/sharing-officer/index');else await import('../../apps/miniprogram/pages/management-sharing/index');
 page.onLoad(query);return page;
}
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();m.token='owner-session';m.context=0;m.pending=null;m.reducedMotion=false;
 m.catalog.mockResolvedValue({items:[],nextCursor:null});
 (globalThis as any).getApp=()=>({globalData:{sessionToken:m.token,apiBaseUrl:'https://staging-api.cisme.cn'}});
 (globalThis as any).wx={hideShareMenu:vi.fn(),showShareMenu:vi.fn(),stopPullDownRefresh:vi.fn(),getStorageSync:()=>'',setStorageSync:vi.fn(),showToast:vi.fn(),showModal:vi.fn(),nextTick:vi.fn(),env:{USER_DATA_PATH:'/synthetic'},getFileSystemManager:()=>({unlinkSync:vi.fn(),writeFileSync:vi.fn()}),navigateBack:vi.fn(),navigateTo:vi.fn()};
 m.authority.mockResolvedValue({capabilities:['member.manage','commission.rate.manage','commission.read','commission.settlement.approve']});
});
afterEach(()=>{page?.stopProfitPolling?.();page?.stopAgreementTimers?.();page?.stopReviewPolling?.();page?.stopReviewApproval?.();vi.useRealTimers();});

it('shows the agreement before qualification and uses the same main action for the scoped purchase',async()=>{
 vi.useFakeTimers();
 const pending={...wallet,canApply:false,qualification:{met:false,productCode:'aigerong-scalp-repair-essence-100',priceCents:29800},applicationAgreement:agreement};
 m.read.mockResolvedValue(pending);
 const p=await mount('consumer');
 p.onShow();await flush();
 expect(p.data.qualificationPurchaseNeeded).toBe(true);
 expect(p.data.wallet.qualifyingItem).toMatchObject({name:'精华套组',price:'¥298'});
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(12_000);p.agree();
 expect(p.data).toMatchObject({agreementOpen:true,agreementChecked:false,agreementReady:false});
 p.closeAgreement();await vi.advanceTimersByTimeAsync(160);
 p.open(applyButton);p.open(applyButton);
 expect(wx.navigateTo).toHaveBeenCalledTimes(1);
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:expect.stringMatching(/^\/pages\/product\/index\?id=aigerong-scalp-repair-essence-100&sharingQualification=/)}));
 expect(m.command).not.toHaveBeenCalled();
 const {bindQualificationOrder,markQualificationCompleted,qualificationOrderOwner,qualificationReturnDistance}=await import('../../apps/miniprogram/services/sharing-qualification-purchase');
 const id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',detail={};
 (globalThis as any).getCurrentPages=()=>[p,{},detail];
 expect(bindQualificationOrder(p.qualificationKey,'unrelated-sku',id)).toBe('');
 expect(qualificationOrderOwner(p.qualificationKey,id)).toBeNull();
 expect(bindQualificationOrder(p.qualificationKey,'aigerong-scalp-repair-essence-100',id)).toContain('sharingQualification=');
 expect(qualificationReturnDistance(p.qualificationKey,id,detail)).toBe(2);
 expect(qualificationReturnDistance(p.qualificationKey,id,{})).toBe(0);
 markQualificationCompleted(p.qualificationKey,id);
 expect(qualificationOrderOwner(p.qualificationKey,id)).toBeNull();
 p.onHide();
 m.read.mockResolvedValue({...wallet,qualification:{met:true},applicationAgreement:agreement});
 p.onShow();await flush();
 expect(p.data.qualificationMotion).toBe('entry');
 expect(p.data.agreementChecked).toBe(false);
});

it('uses the eligible set returned by the server and binds the journey to that exact product',async()=>{
 const code='aigerong-v4-05',id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 m.read.mockResolvedValue({...wallet,canApply:false,qualification:{met:false,productCode:code,priceCents:32800},applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data.wallet.qualifyingItem).toEqual({code,price:'¥328',name:'净护养三件套',image:'https://staging-api.cisme.cn/v1/catalog/aigerong-v4/05/cover.jpg'});
 p.open(applyButton);
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/product/index?id=${code}&sharingQualification=${p.qualificationKey}`}));
 const {bindQualificationOrder,qualificationOrderProduct}=await import('../../apps/miniprogram/services/sharing-qualification-purchase');
 for(const other of ['aigerong-scalp-repair-essence-100','aigerong-v4-01','aigerong-v4-06'])
  expect(bindQualificationOrder(p.qualificationKey,other,id)).toBe('');
 expect(qualificationOrderProduct(p.qualificationKey,id)).toBeUndefined();
 expect(bindQualificationOrder(p.qualificationKey,code,id)).toContain('sharingQualification=');
 expect(qualificationOrderProduct(p.qualificationKey,id)).toBe(code);
 m.context++;
 expect(qualificationOrderProduct(p.qualificationKey,id)).toBeUndefined();
});
it.each([null,'aigerong-v4-06','aigerong-v4-01','other&sharingQualification=spoof'])('does not infer qualification from a matching price or an arbitrary route %s',async productCode=>{
 m.read.mockResolvedValue({...wallet,canApply:false,qualification:{met:false,productCode,priceCents:29800},applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();p.open(applyButton);
 expect(p.data.qualificationPurchaseNeeded).toBe(false);
 expect(p.data.wallet.canReadBeforePurchase).toBe(true);
 p.openAgreement();await flush();
 expect(p.data.agreementOpen).toBe(true);
 expect(p.data.canConfirm).toBe(false);
 expect(wx.navigateTo).not.toHaveBeenCalled();
});

it('uses the server-granted highest administrator promotion and shows immediate opening after confirmation',async()=>{
 vi.useFakeTimers();
 const promoted={...wallet,rootException:true,canShare:true,qualification:{met:false},officer:{state:'promotion_only',version:1},applicationAgreement:agreement};
 m.read.mockResolvedValue(promoted);
 m.catalog.mockResolvedValue({items:[
  {code:'essence',price:29800,imagePath:'/assets/commerce/product2-glass-v4b.jpg'},
  {code:'shampoo',price:19800,image:'/assets/commerce/product1-glass-v4b.jpg'},
  {code:'other',price:null,imagePath:'/synthetic/product.jpg'},
 ],nextCursor:null});
 const p=await mount('consumer');
 p.onShow();await flush();
 expect(p.data).toMatchObject({hasDashboard:true,qualificationPurchaseNeeded:false,stateLabel:'已开通推广'});
 expect(p.data.products).toEqual([
  expect.objectContaining({displayImage:'/pages/sharing-officer/assets/product2-share.jpg',price:'298.00'}),
  expect.objectContaining({displayImage:'/pages/sharing-officer/assets/product1-share.jpg'}),
  expect.objectContaining({displayImage:'/synthetic/product.jpg',price:''}),
 ]);
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10000);p.agree();await vi.advanceTimersByTimeAsync(160);
 p.open(applyButton);
 expect(p.data.sheet).toBe('apply');
 m.command.mockResolvedValue({state:'active',rootException:true});m.read.mockResolvedValue(approvedReview);
 await p.operate(applyAction);
 expect(m.command).toHaveBeenCalledWith(owner,'apply',{note:'',agreement:{accepted:true,version:agreement.version,digest:agreement.digest,effectiveOn:agreement.effectiveOn}});
 expect(wx.navigateTo).not.toHaveBeenCalled();
 expect(wx.showToast).toHaveBeenCalledWith({title:'已开通',icon:'success'});
});

it('replays the qualification shine on entry and reserves the spin for a verified qualification change',async()=>{
 const pending={...wallet,canApply:false,qualification:{met:false}};
 const qualified={...wallet,qualification:{met:true},applicationAgreement:agreement};
 m.read.mockResolvedValue(pending);
 const p=await mount('consumer');
 p.onShow();await flush();
 expect(p.data.qualificationMotion).toBe('');
 m.read.mockResolvedValue(qualified);
 await p.load();
 expect(p.data.qualificationMotion).toBe('achieved');
 await p.load();
 expect(p.data.qualificationMotion).toBe('achieved');
 p.onHide();
 expect(p.data.qualificationMotion).toBe('');
 p.onShow();await flush();
 expect(p.data.qualificationMotion).toBe('entry');
 p.onHide();
 m.reducedMotion=true;
 p.onShow();await flush();
 expect(p.data.wallet.qualification.met).toBe(true);
 expect(p.data.qualificationMotion).toBe('');
});

it('requires both ten seconds and the document end before checking and then submitting an application',async()=>{
 vi.useFakeTimers();m.read.mockResolvedValue({...wallet,applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();
 p.open(applyButton);expect(p.data.sheet).toBe('');
 expect(wx.showToast).toHaveBeenCalledWith({title:'请阅读并勾选分享官合作协议',icon:'none'});
 p.toggleAgreement();expect(p.data).toMatchObject({agreementOpen:true,agreementChecked:false,agreementSeconds:10,agreementReady:false});
 scrollToEnd(p);await vi.advanceTimersByTimeAsync(9_999);p.agree();
 expect(p.data).toMatchObject({agreementAtEnd:true,agreementChecked:false,agreementReady:false});
 await vi.advanceTimersByTimeAsync(1);expect(p.data.agreementReady).toBe(true);
 p.agree();await vi.advanceTimersByTimeAsync(160);
 expect(p.data).toMatchObject({agreementChecked:true,agreementOpen:false});
 expect(m.command).not.toHaveBeenCalled();
 p.open(applyButton);expect(p.data.sheet).toBe('apply');m.command.mockResolvedValue({state:'pending'});
 await p.operate(applyAction);
 expect(m.command).toHaveBeenCalledWith(owner,'apply',{note:'',agreement:{version:agreement.version,digest:agreement.digest,effectiveOn:agreement.effectiveOn,accepted:true}});
});

it('keeps the button locked when the countdown finishes before scrolling, then resets on close or account change',async()=>{
 vi.useFakeTimers();m.read.mockResolvedValue({...wallet,applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();
 p.openAgreement();const first=p.data.agreementAttempt;
 await vi.advanceTimersByTimeAsync(10_000);p.agree();
 expect(p.data).toMatchObject({agreementSeconds:0,agreementAtEnd:false,agreementReady:false,agreementChecked:false});
 p.closeAgreement();await vi.advanceTimersByTimeAsync(160);p.openAgreement();
 scrollToEnd(p,first);expect(p.data.agreementAtEnd).toBe(false);
 scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();
 expect(p.data.agreementChecked).toBe(true);
 p.onHide();m.token='another-owner';p.onShow();await flush();
 expect(p.data).toMatchObject({agreementOpen:false,agreementChecked:false});
 p.open(applyButton);expect(p.data.sheet).toBe('');expect(m.command).not.toHaveBeenCalled();
});

it.each(['before','after','silent'])('detects the visible final line %s the timer without scrolltolower',async order=>{
 vi.useFakeTimers();
 m.read.mockResolvedValue({...approvedReview,profitConsentRequired:true,profitAgreement:{...agreement,version:'V2.0.4'}});
 const p=await mount('consumer');p.onShow();await flush();
 let bottom=2500;
 const measure=vi.fn((fn:Function)=>fn([{top:120,bottom:620,height:500},{height:92,bottom}]));
 const query={select:vi.fn().mockReturnThis(),boundingClientRect:vi.fn(),exec:measure};
 (wx as any).createSelectorQuery=()=>query;
 p.openAgreement();
 const scroll=()=>p.agreementScroll({currentTarget:{dataset:{attempt:p.data.agreementAttempt}}});
 expect(p.data.agreementAtEnd).toBe(false);
 if(order==='after'){
  bottom=645;scroll();await vi.advanceTimersByTimeAsync(10000);
  expect(p.data).toMatchObject({agreementSeconds:0,agreementAtEnd:false,agreementReady:false});
 }
 bottom=620.25;
 if(order!=='silent'){
  measure.mockClear();
  scroll();scroll();scroll();await vi.advanceTimersByTimeAsync(100);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(query.select).toHaveBeenCalledWith('.officer-agreement-end');
  expect(p.data.agreementAtEnd).toBe(true);
 }
 if(order!=='after'){
  await vi.advanceTimersByTimeAsync(order==='before'?9899:9999);
  expect(p.data.agreementReady).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
 }
 expect(p.data).toMatchObject({agreementSeconds:0,agreementAtEnd:true,agreementReady:true,agreementChecked:false});
 p.agree();
 expect(p.data.agreementChecked).toBe(true);
 expect(m.command).not.toHaveBeenCalled();
});

it('drops pending scroll measurements when an agreement is dismissed and reopened',async()=>{
 vi.useFakeTimers();m.read.mockResolvedValue({...wallet,applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();
 const callbacks:Function[]=[];
 (wx as any).createSelectorQuery=()=>({select:vi.fn().mockReturnThis(),boundingClientRect:vi.fn(),exec:(done:Function)=>callbacks.push(done)});
 p.openAgreement();const attempt=p.data.agreementAttempt;
 p.agreementScroll({currentTarget:{dataset:{attempt}}});
 p.closeAgreement();await vi.advanceTimersByTimeAsync(170);p.openAgreement();
 expect(callbacks).toHaveLength(2);
 callbacks[0]!([{height:500,top:100,bottom:600},{height:52,bottom:590}]);
 callbacks[1]!([null,null]);
 await vi.advanceTimersByTimeAsync(10000);
 p.agreementScroll({currentTarget:{dataset:{attempt}}});await vi.advanceTimersByTimeAsync(150);
 expect(callbacks).toHaveLength(3);
 expect(p.data).toMatchObject({agreementReady:false,agreementAtEnd:false});
 p.onHide();
 callbacks[2]!([{height:500,top:100,bottom:600},{height:52,bottom:590}]);
 expect(p.data).toMatchObject({agreementOpen:false,agreementChecked:false,agreementAtEnd:false});
});

it('lets applicants read a draft but cannot accept it or open the application with it',async()=>{
 vi.useFakeTimers();m.read.mockResolvedValue({...wallet,applicationAgreement:{...agreement,effectiveOn:null}});
 const p=await mount('consumer');p.onShow();await flush();
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();
 expect(p.data).toMatchObject({agreementReady:false,agreementChecked:false});
 p.closeAgreement();await vi.advanceTimersByTimeAsync(160);p.open(applyButton);
 expect(wx.showToast).toHaveBeenCalledWith({title:'合作协议尚未启用',icon:'none'});
 expect(p.data.sheet).toBe('');expect(m.command).not.toHaveBeenCalled();
});
it.each([
 {applicationOpen:false,applicationAgreement:agreement,canApply:true},
 {applicationOpen:false,applicationAgreement:{...agreement,effectiveOn:null}},
 {applicationAgreement:{...agreement,effectiveOn:null}},
 {applicationAgreement:{...agreement,sections:[]}},
 {applicationAgreement:null}
])('never routes an applicant to checkout when the agreement is unavailable or the application is closed %j',async attrs=>{
 vi.useFakeTimers();
 m.read.mockResolvedValue({...wallet,qualification:{met:false},canApply:false,...attrs});
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data.qualificationPurchaseNeeded).toBe(false);
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();p.closeAgreement();
 await vi.advanceTimersByTimeAsync(200);p.open(applyButton);await p.operate(applyAction);
 expect(p.data).toMatchObject({agreementChecked:false,sheet:''});
 expect(wx.navigateTo).not.toHaveBeenCalled();
 expect(m.command).not.toHaveBeenCalled();
});

it('starts the consent clock only after rendering and ignores an earlier render after dismissal',async()=>{
 vi.useFakeTimers();m.reducedMotion=true;
 m.read.mockResolvedValue({...wallet,applicationAgreement:agreement});
 const p=await mount('consumer');p.onShow();await flush();
 const rendered:(()=>void)[]=[];
 p.setData=(value:object,done?:()=>void)=>{Object.assign(p.data,value);if(done)rendered.push(done);};
 p.openAgreement();p.closeAgreement();p.openAgreement();
 rendered[0]!();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();
 expect(p.data).toMatchObject({agreementChecked:false,agreementSeconds:10,agreementReady:false});
 rendered[1]!();await vi.advanceTimersByTimeAsync(9_999);p.agree();
 expect(p.data.agreementChecked).toBe(false);
 await vi.advanceTimersByTimeAsync(1);p.agree();
 expect(p.data.agreementChecked).toBe(true);
});
it('sends a deliberate referrer change with the displayed relation version',async()=>{
 m.read.mockResolvedValue(wallet);const p=await mount('consumer');p.onShow();await flush();p.setData({sheet:'referrer',preview:{code:'SOBBBBBBBBBB',eligible:true}});m.command.mockResolvedValue({});
 await p.operate({currentTarget:{dataset:{action:'change_referrer'}}});expect(m.command).toHaveBeenCalledWith(owner,'change_referrer',{code:'SOBBBBBBBBBB',confirmed:true,expectedVersion:1});
});
it('opens a shared-link hint for review and makes the choice only after the buyer confirms',async()=>{
 const candidate={code:'SOBBBBBBBBBB',label:'合成分享官'};
 const initial={...wallet,relation:null,linkReferrer:candidate};
 m.read.mockImplementation(async(_page,path)=>path.includes('referrer-preview')?{...candidate,eligible:true,onFirstValidOrder:true}:initial);
 const p=await mount('consumer',{mode:'referrer'});
 p.onShow();await flush();
 await p.openLinkedReferrer();
 expect(p.data).toMatchObject({sheet:'referrer',code:candidate.code,preview:{...candidate,eligible:true}});
 expect(m.command).not.toHaveBeenCalled();
 m.command.mockResolvedValue({pendingReferrer:candidate});
 await p.operate({currentTarget:{dataset:{action:'change_referrer'}}});
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'change_referrer',{code:candidate.code,confirmed:true,expectedVersion:0});
});
it('does not let a late wallet read repopulate another session or a hidden page',async()=>{
 const q=deferred();m.read.mockReturnValue(q.promise);const p=await mount('consumer');p.onShow();p.onHide();m.token='different-owner';q.resolve(wallet);await flush();expect(p.data.wallet).toBeNull();expect(p.data.memberId).toBe('');
});
it('keeps a rejected former officer’s existing money history accessible',async()=>{
 m.read.mockResolvedValue({...wallet,officer:{state:'rejected',version:4},metrics:{...wallet.metrics,orderCount:1}});const p=await mount('consumer');p.onShow();await flush();expect(p.data.hasDashboard).toBe(true);
});
it('silently reads a pending application and plays the opening moment once after approval',async()=>{
 vi.useFakeTimers();
 m.read.mockResolvedValueOnce(pendingReview).mockResolvedValueOnce(pendingReview).mockResolvedValue(approvedReview);
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data).toMatchObject({reviewMotion:true,reviewApproved:false,loading:false,stateLabel:'待审核'});
 p.onPullDownRefresh();
 expect(m.read).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(8_000);
 expect(m.read).toHaveBeenCalledTimes(2);
 expect(p.data).toMatchObject({reviewApproved:false,loading:false,error:''});
 await vi.advanceTimersByTimeAsync(8_000);
 expect(m.read).toHaveBeenLastCalledWith(p,'/v1/me/sharing-officer');
 expect(p.data).toMatchObject({reviewApproved:true,stateLabel:'已开通',hasDashboard:true,loading:false});
 await vi.advanceTimersByTimeAsync(760);
 expect(p.data.reviewApproved).toBe(false);
 await vi.advanceTimersByTimeAsync(16_000);
 expect(m.read).toHaveBeenCalledTimes(3);
 p.onHide();p.onShow();await flush();
 expect(p.data.reviewApproved).toBe(false);
});
it('backs off a failed quiet read and preserves the last confirmed waiting state',async()=>{
 vi.useFakeTimers();
 m.read.mockResolvedValueOnce(pendingReview).mockRejectedValueOnce(new Error('network interrupted')).mockResolvedValue(pendingReview);
 const p=await mount('consumer');p.onShow();await flush();
 await vi.advanceTimersByTimeAsync(23_999);
 expect(m.read).toHaveBeenCalledTimes(2);
 expect(p.data).toMatchObject({wallet:pendingReview,stateLabel:'待审核',error:'',loading:false});
 await vi.advanceTimersByTimeAsync(1);
 expect(m.read).toHaveBeenCalledTimes(3);
 await vi.advanceTimersByTimeAsync(8_000);
 expect(m.read).toHaveBeenCalledTimes(4);
});
it('stops reads and motion on hide and resynchronizes without applying the late response',async()=>{
 vi.useFakeTimers();
 const late=deferred();
 m.read.mockResolvedValueOnce(pendingReview).mockReturnValueOnce(late.promise).mockResolvedValue(pendingReview);
 const p=await mount('consumer');p.onShow();await flush();
 await vi.advanceTimersByTimeAsync(24_000);
 expect(m.read).toHaveBeenCalledTimes(2);
 p.onHide();
 expect(p.data.reviewMotion).toBe(false);
 await vi.advanceTimersByTimeAsync(16_000);
 expect(m.read).toHaveBeenCalledTimes(2);
 p.onShow();await flush();
 expect(m.read).toHaveBeenCalledTimes(3);
 late.resolve(approvedReview);await flush();
 expect(p.data).toMatchObject({wallet:pendingReview,reviewMotion:true,reviewApproved:false});
});
it.each([['active','已开通'],['rejected','未通过']])('shows a resolved %s state with motion reduced',async(state,label)=>{
 vi.useFakeTimers();m.reducedMotion=true;
 const terminal=state==='active'?approvedReview:{...pendingReview,officer:{state,version:2}};
 m.read.mockResolvedValueOnce(pendingReview).mockResolvedValue(terminal);
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data.reviewMotion).toBe(false);
 await vi.advanceTimersByTimeAsync(8_000);
 expect(p.data).toMatchObject({stateLabel:label,reviewApproved:false,loading:false});
 await vi.advanceTimersByTimeAsync(16_000);
 expect(m.read).toHaveBeenCalledTimes(2);
});
it.each([['', 'V2.0'], ['条件已达成', 'V2.0.1']])('approves from the shared management page with note %j for agreement %s',async(reason,agreementVersion)=>{
 const applicant='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 const row={memberId:applicant,displayName:'合成申请人',state:'pending',version:1,agreementVersion};
 const projection={memberId:owner,scope:{manage:true},policy:wallet.policy,items:[row]};
 m.read.mockImplementation((_page,path)=>Promise.resolve(path.includes('section=officer-detail')?
  {memberId:owner,detail:{officer:row,accountState:'active',qualification:{met:true}}}:projection));
 const p=await mount('admin',reason?{memberId:applicant}:{filter:'pending'});
 p.onShow();await flush();
 if(reason)expect(m.read.mock.calls.some((call:any)=>call[1].includes('memberId='+applicant))).toBe(true);
 else{
  expect(p.data.filter).toBe('pending');
  expect(m.read.mock.calls[0]?.[1]).toContain('&filter=pending');
  p.selectOfficer({currentTarget:{dataset:{id:applicant}}});
  await flush();
 }
 const approve={currentTarget:{dataset:{state:'active',label:'同意申请'}}};
 p.setData({scope:{manage:false}});
 p.chooseDecision(approve);
 expect(p.data.sheet).toBe('officer');
 p.setData({scope:{manage:true}});
 p.chooseDecision(approve);
 expect(p.data).toMatchObject({sheet:'decision',approving:true,reason:''});
 if(reason)p.edit({currentTarget:{dataset:{field:'reason'}},detail:{value:` ${reason} `}});
 m.command.mockResolvedValue({state:'active',version:2});
 m.read.mockResolvedValue({...projection,items:[]});
 await p.operate({currentTarget:{dataset:{action:'officer_state'}}});
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'officer_state',{
  memberId:applicant,state:'active',expectedVersion:1,...(reason?{reason}:{})
 },true);
 expect(p.data.items).toEqual([]);
 expect(wx.showToast).toHaveBeenCalledWith({title:'分享官已开通',icon:'none'});
});
const customerTap=(id:string,action='')=>({currentTarget:{dataset:{id,action}}});
async function customerManager(officerId:string,buyerId=''){
 let panel:any;
 (globalThis as any).Component=(d:any)=>{panel={...d.methods,properties:{officerId,buyerId},data:structuredClone(d.data),
   setData(v:any){Object.assign(this.data,v);},triggerEvent:vi.fn(),...d.lifetimes};};
 await import('../../apps/miniprogram/pages/management-sharing/components/customer-manager/index');
 panel.attached();await flush();
 return panel;
}
it('filters by review event and requires a second confirmation to remove or restore a customer',async()=>{
 const applicant='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',buyer='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 const row={memberId:applicant,displayName:'合成申请人',state:'suspended',version:3,reviewedAt:'2026-11-23T17:00:00Z',applicationAt:'2026-11-20T09:00:00Z',availablePoints:0};
 const scope={manage:true,customers:true,adjustCustomers:true},projection={memberId:owner,scope,items:[row]};
 let removed=false;
 const customer={id:buyer,displayName:'合成会员',cardNumber:'No. 00042',displayIdentity:'sharing-officer',availablePoints:0,version:1,restorable:true};
 m.read.mockImplementation((_page,path)=>{
  if(path?.includes('section=officer-detail'))return Promise.resolve({memberId:owner,detail:{officer:row,accountState:'active'}});
  if(_page?.data?.section==='customers'){
   const showingRemoved=_page.data.customerFilter==='removed';
   return Promise.resolve({...projection,officer:{...row,id:applicant},
    items:showingRemoved===removed?[{...customer,controlVersion:removed?2:1,removedAt:removed?'2026-11-24':null}]:[]});
  }
  return Promise.resolve(projection);
 });
 m.command.mockImplementation(async(_owner,_action,input)=>{removed=input.remove;return {removed};});
 let p=await mount('admin');
 p.onShow();await flush();
 p.filterChange({detail:{value:'2'}});await flush();
 expect(m.read.mock.calls.at(-1)?.[1]).toContain('&filter=reviewed');
 expect(p.data.officerGroups[0]).toMatchObject({key:'2026-11-24',items:[{points:'0'}]});
 const rowTap=(id:string)=>({currentTarget:{dataset:{id}}});
 p.selectOfficer(rowTap(applicant));await flush();
 p.openCustomers();await flush();
 expect(p.data).toMatchObject({customerPanel:true,customerOfficerId:applicant,sheet:''});
 p=await customerManager(applicant);
 expect(p.data.items[0]).toMatchObject({cardNumber:'No. 00042',points:'0',badge:'sharing-officer',avatar:'/assets/icons/user-circle-plum.svg'});
 p.choose(customerTap(buyer,'remove'));
 p.setData({reason:'确认测试'});
 vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:false,cancel:true});
 await p.submit();
 expect(m.command).not.toHaveBeenCalled();
 expect(p.data.mode).toBe('remove');
 vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 await p.submit();await flush();
 expect(m.command).toHaveBeenLastCalledWith(owner,'customer_relation',expect.objectContaining({
  memberId:applicant,buyerId:buyer,remove:true,expectedVersion:1,expectedControlVersion:1,expectedOfficerVersion:3,confirmed:true
 }),true);
 expect(p.data.items).toEqual([]);
 p.changeFilter({detail:{value:'removed'}});await flush();
 p.choose(customerTap(buyer,'restore'));
 p.setData({reason:'恢复测试'});
 await p.submit();
 expect(m.command).toHaveBeenLastCalledWith(owner,'customer_relation',expect.objectContaining({remove:false,expectedControlVersion:2}),true);
 expect(wx.showModal).toHaveBeenLastCalledWith(expect.objectContaining({content:expect.stringContaining('资格恢复后的新订单才计佣')}));
});
it('clears all active finance drafts and order evidence when management hides',async()=>{
 m.read.mockResolvedValue({memberId:owner,scope:{finance:true,manage:true},policy:wallet.policy,items:[{memberId:owner,displayName:'合成分享官',state:'active'}],hasMore:false,nextCursor:null});
 const p=await mount('admin');p.onShow();await flush();
 expect(p.data).not.toHaveProperty('payee');
 p.setData({sheet:'order',selected:{id:'one'},reference:'SYNTHETIC-REF',recoveryAmount:'10',receivedAmount:'9',taxAdjustment:'1',reason:'合成凭证',history:[{amount:100}]});
 p.onHide();
 expect(p.data).toMatchObject({sheet:'',selected:null,items:[],history:[],scope:null,reference:'',recoveryAmount:'',receivedAmount:'',taxAdjustment:'',reason:''});
});
it('stops a delayed permission response from restoring a hidden management page',async()=>{
 const q=deferred();m.authority.mockReturnValue(q.promise);const p=await mount('admin');p.onShow();p.onHide();q.resolve({capabilities:['commission.settlement.approve']});await flush();expect(m.read).not.toHaveBeenCalled();expect(p.data.scope).toBeNull();
});


it('projects paid promotion cards through real fulfillment states without a buyer action',async()=>{
 const order={id:'order-fixture',orderStatus:'paid',paidAt:'2026-12-01T02:14:00Z',productName:'头皮紧致修护精华液',
  skuLabel:'头皮紧致修护精华液 100mL',productImage:'/assets/commerce/product2-glass-v4b.jpg',
  quantity:1,cashMerchandiseCents:29800,basisPoints:1000,pendingCents:2980,availableCents:0};
 const rows=[
  {...order,id:'await-review',fulfillmentState:'unshipped',attributionReviewPending:true,attributionReviewCents:8940,pendingCents:0},
  {...order,id:'await-shipment',productCode:'aigerong-scalp-repair-essence-100',productImage:'/assets/commerce/product1-glass-v4b.jpg',fulfillmentState:'unshipped'},
  {...order,id:'await-receipt',fulfillmentState:'shipped'},
  {...order,id:'await-release',fulfillmentState:'received'},
  {...order,id:'released',fulfillmentState:'received',pendingCents:0,availableCents:2980}
 ];
 const reviewWallet={...approvedReview,metrics:{...approvedReview.metrics,attributionReviewCents:8940}};
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')?{items:rows,nextCursor:null}:reviewWallet);
 const p=await mount('consumer');
 p.onShow();await flush();
 p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.metrics).toMatchObject({attributionReviewCents:'89.40',pendingDisplay:'89.40',pendingCents:'0.00'});
 expect(p.data.items.map((item:any)=>item.label)).toEqual(['待发货','待发货','待收货','待计酬','可结算']);
 expect(p.data.items[0]).toMatchObject({attributionReviewPending:true,attributionEstimate:'89.40',pending:'89.40'});
 expect(p.data.items[1]).toMatchObject({variant:'100mL',image:'/pages/sharing-officer/assets/order-product-2.jpg',quantity:1,cash:'298.00'});
 expect(p.data.items[2].image).toBe('/assets/commerce/product2-hero-v2.jpg');
 m.read.mockResolvedValue({...reviewWallet,metrics:{...reviewWallet.metrics,pendingCents:2980}});
 p.changeTab({detail:{value:'overview'}});await flush();
 expect(p.data.metrics).toMatchObject({pendingDisplay:'119.20',pendingCents:'29.80'});
 m.read.mockResolvedValue({...approvedReview,metrics:{...approvedReview.metrics,pendingCents:11920,attributionReviewCents:0}});
 await p.load();
 expect(p.data.metrics).toMatchObject({pendingDisplay:'119.20',attributionReviewCents:'0.00'});
 expect(m.command).not.toHaveBeenCalled();
});

it.each(['aigerong-scalp-repair-essence-100','aigerong-v4-06'])('shares the displayed %s promotion image and opens its public product for Timeline sharing',async code=>{
 const image=code==='aigerong-v4-06'?'/v1/catalog/aigerong-v4/06/cover.jpg':null;
 const shareId='a'.repeat(32),path=`/pages/product/index?id=${code}&officer_share=${shareId}`;
 m.catalog.mockResolvedValue({items:[{code,image,name:'合成头皮精华',price:29800}],nextCursor:null});
 m.read.mockImplementation(async(request:any)=>request?.path==='/v1/me/sharing-officer/share-assets'
  ?{qrPngBase64:'synthetic'}:approvedReview);
 m.command.mockResolvedValue({shareId,path});
 const p=await mount('consumer');p.onShow();await flush();
 const cover=p.data.products[0].displayImage;
 expect(cover).toBe(image?'https://staging-api.cisme.cn'+image+'?set=3':'/pages/sharing-officer/assets/product2-share.jpg');
 await p.promote({currentTarget:{dataset:{code}}});
 expect(p.onShareAppMessage()).toEqual({title:'合成头皮精华',path,imageUrl:cover});
 p.openTimeline();
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/product/index?id=${code}&shareTimeline=1`}));
 m.token='different-owner';
 expect(p.onShareAppMessage()).toEqual({title:'CISME',path:'/pages/shop/index',imageUrl:'/assets/cisme/onboarding-pearl-seal-v1.png'});
});

const profitAgreement={...agreement,version:'V2.0.4',digest:'d'.repeat(64),effectiveOn:'2026-12-26'};
const profitWallet={...approvedReview,profitConsentRequired:true,profitAgreement,
 policy:{...wallet.policy,wechatProfitSharing:true,basisPoints:3000}};
const confirmProfit={currentTarget:{dataset:{action:'confirm_profit'}}};
const profitExample={state:'paid' as const,grossCents:8940,taxCents:894,offsetCents:1000,netCents:7046,paidAt:'2026-12-26T02:03:00Z'};

const transferId='b6f937cf-7716-4473-a410-520faca39caf';
const profitOrder={id:'one',orderStatus:'paid',productName:'合成推广订单',basisPoints:3000,cashMerchandiseCents:29800,
 orderedAt:'2026-11-10T02:00:00Z',profitSharing:{...profitExample,state:'waiting',paidAt:null,channel:'profit_sharing',requested:false}};
const openCommission=(p:any,id='one')=>p.detail({currentTarget:{dataset:{id}}});
async function autoOrders(){
 vi.useFakeTimers();
 const model={order:structuredClone(profitOrder) as any,movements:[{id:'first',kind:'accrual',amountCents:8940}]};
 m.read.mockImplementation(async(_page:any,path:string)=>{
  if(path.includes('/orders?'))return {items:[model.order]};
  if(path.includes('/orders/'))return {order:model.order,items:model.movements};
  return {...approvedReview,policy:profitWallet.policy,awaitingTransferOrderId:transferId};
 });
 const p=await mount('consumer');p.onShow();await flush();
 p.changeTab({detail:{value:'orders'}});await flush();
 return {p,model};
}

const requestEvent={currentTarget:{dataset:{id:'one',amountCents:1,recipient:'ignored'}}};
const requestable={...profitOrder,fulfillmentState:'received',disputed:false,profitSharing:{...profitOrder.profitSharing,canRequest:true}};

it('explains the owner-only rule, deadline and unsupported originals without promising automatic payment',async()=>{
 const {readFile}=await import('node:fs/promises');
 const markup=await readFile('apps/miniprogram/pages/sharing-officer/index.wxml','utf8');
 expect(markup).toContain('付款后 30 天内完成');
 expect(markup).toContain('未申请不会到账');
 expect(markup).toContain('selected.requestDeadline');
 expect(markup.match(/原单不支持微信分账/g)).toHaveLength(2);
 expect(markup).toContain('selected.profit.waiting&&!selected.profitSharing.requested');
 expect(markup).toContain('requestableOrder===selected.id');
 expect(markup).not.toMatch(/自动分账|自动发放|自动到账|历史|银行卡|刷新/);
});

it('never offers an unsupported original order for a request or consent even when some earnings remain',async()=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,profitSharing:null,legacyWechatPending:true,legacyUnpaidGrossCents:8040,settledCents:900};
 await openCommission(p);
 expect(p.data.selected).toMatchObject({stage:'已收货',profit:null,legacyGross:'¥80.40',requestDeadline:''});
 p.confirmFromOrder();await p.requestProfit(requestEvent);
 expect(p.data).toMatchObject({requestableOrder:'',agreementOpen:false,sheet:'detail'});
 expect(m.command).not.toHaveBeenCalled();
});

it('shows a full offset as pending until the original order closes and never counts it as a cash receipt',async()=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,profitSharing:{...requestable.profitSharing,netCents:0,offsetCents:8046,canRequest:false}};
 m.read.mockResolvedValueOnce({...profitWallet,claimableCount:0}).mockResolvedValueOnce({items:[model.order]});
 await p.load();await openCommission(p);
 for(const row of [p.data.items[0],p.data.selected]){
  expect(row.profit).toMatchObject({label:'待抵扣',amountLabel:'抵扣后收益',offset:'80.46',net:'0.00',closed:false,paidAt:''});
 }
 p.confirmFromOrder();await p.requestProfit(requestEvent);
 expect(p.data).toMatchObject({requestableOrder:'',sheet:'detail',agreementOpen:false});
 model.order.profitSharing={...model.order.profitSharing,state:'processing'};
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.selected.profit).toMatchObject({label:'抵扣中',closed:false,paidAt:'',amountLabel:'抵扣后收益'});
 model.order.profitSharing={...model.order.profitSharing,state:'closed'};
 await vi.advanceTimersByTimeAsync(10000);
 expect(p.data.selected.profit).toMatchObject({label:'已全额抵扣',closed:true,net:'0.00',paidAt:''});
 expect(p.data.items[0].profit).toEqual(p.data.selected.profit);
 expect(p.data.metrics.settledNetCents).toBe('0.00');
 p.close();p.changeTab({detail:{value:'overview'}});await flush();await p.requestAllProfit();
 expect(m.command).not.toHaveBeenCalled();
});

it('keeps a fully refunded order unclaimable without marking its zero balance as a completed payment',async()=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,refundedMerchandiseCents:29800,
  profitSharing:{...requestable.profitSharing,grossCents:0,taxCents:0,offsetCents:0,netCents:0,canRequest:false}};
 m.read.mockResolvedValueOnce({...profitWallet,claimableCount:0}).mockResolvedValueOnce({items:[model.order]});
 await p.load();await openCommission(p);p.confirmFromOrder();await p.requestProfit(requestEvent);
 expect(p.data).toMatchObject({agreementOpen:false,requestableOrder:'',selected:{cash:'0.00',label:'已退款',
  profit:{label:'待处理',amountLabel:'净收益',closed:false,net:'0.00',paidAt:''}}});
 model.order.profitSharing.state='processing';await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.selected.profit).toMatchObject({label:'处理中',amountLabel:'净收益',closed:false,paidAt:''});
 model.order.profitSharing.state='closed';await vi.advanceTimersByTimeAsync(10000);
 expect(p.data.selected.profit).toMatchObject({label:'无需分账',closed:true,paidAt:''});
 expect(p.data.selected.profit).toEqual(p.data.items[0].profit);
 expect(m.command).not.toHaveBeenCalled();
});

it('labels a server-supplied net after offsets without implying that it is the pre-offset amount',async()=>{
 const {p,model}=await autoOrders();model.order=requestable;
 await openCommission(p);
 expect(p.data.selected.profit).toMatchObject({label:'可提取',amountLabel:'抵扣后收益',gross:'89.40',tax:'8.94',offset:'10.00',net:'70.46'});
 model.order={...requestable,profitSharing:{...requestable.profitSharing,offsetCents:0,netCents:8046}};
 await p.readHistory();
 expect(p.data.selected.profit).toMatchObject({amountLabel:'抵扣前收益',offset:'',net:'80.46'});
});

it('keeps the buyer receipt requirement visible once and does not equate carrier delivery with buyer confirmation',async()=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,fulfillmentState:'shipped',deliveredAt:'2026-12-20T00:00:00Z'};
 await p.load();await openCommission(p);
 for(const row of [p.data.selected,p.data.items[0]])expect(row).toMatchObject({
  label:'待收货',stage:'',extra:'',receipt:'',profit:{label:'待买家确认收货',paidAt:''}
 });
 expect(p.data.requestableOrder).toBe('');
 await p.requestProfit(requestEvent);expect(m.command).not.toHaveBeenCalled();
});

it('enables an owner request only after a matching detail, queues once and never treats submission as payment',async()=>{
 const {p,model}=await autoOrders();
 model.order=requestable;
 const reading=deferred();m.read.mockReturnValueOnce(reading.promise);
 p.data.items[0].profitSharing.canRequest=true;
 const opening=openCommission(p);
 await p.requestProfit(requestEvent);expect(m.command).not.toHaveBeenCalled();
 reading.resolve({order:requestable,items:model.movements});await opening;
 expect(p.data.requestableOrder).toBe('one');
 await p.requestProfit({currentTarget:{dataset:{id:'another'}}});expect(m.command).not.toHaveBeenCalled();
 const sent=deferred();m.command.mockReturnValueOnce(sent.promise);
 const action=p.requestProfit(requestEvent);
 await p.requestProfit(requestEvent);expect(p.data.busy).toBe(true);
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_profit',{orderId:'one'});
 expect(wx.showModal).not.toHaveBeenCalled();
 sent.resolve({orderId:'one',requested:true});await action;
 expect(p.data).toMatchObject({busy:false,sheet:'detail',requestableOrder:'',requestNotice:'申请已提交，正在核对状态',
  selected:{id:'one',profit:{label:'核对中',paidAt:''}}});
 await p.requestProfit(requestEvent);expect(m.command).toHaveBeenCalledOnce();
 model.order={...requestable,profitSharing:{...requestable.profitSharing,canRequest:false,state:'processing'}};
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data).toMatchObject({requestNotice:'',selected:{profit:{label:'微信分账中',paidAt:''}}});
 model.order={...requestable,profitSharing:profitExample};
 await vi.advanceTimersByTimeAsync(10000);
 expect(p.data.selected.profit).toMatchObject({label:'零钱已到账',net:'70.46'});
 expect(p.data.items[0].profit).toEqual(p.data.selected.profit);
 expect(m.command).toHaveBeenCalledOnce();
});

it('distinguishes a waiting window, an unaccepted request and a freshly eligible order without initiating payment',async()=>{
 const {p,model}=await autoOrders();
 const receiptAt=new Date(Date.now()-3600000).toISOString(),eligibleAt=new Date(Date.now()+3600000).toISOString();
 model.order={...requestable,receiptAt,eligibleAt,profitSharing:{...requestable.profitSharing,canRequest:false}};
 await p.load();
 expect(p.data.items[0].profit.label).toBe('等待期内');
 await openCommission(p);
 expect(p.data.selected.profit.label).toBe('等待期内');
 expect(p.data.selected.waitEnd).not.toBe('');
 p.close();
 model.order={...model.order,eligibleAt:receiptAt};
 await p.load();
 expect(p.data.items[0].profit.label).toBe('查看提取条件');
 await openCommission(p);
 expect(p.data).toMatchObject({requestableOrder:'',selected:{waitEnd:'',profit:{label:'暂不可提取'}}});
 model.order={...model.order,profitSharing:requestable.profitSharing};
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data).toMatchObject({requestableOrder:'one',selected:{waitEnd:'',profit:{label:'可提取'}}});
 expect(p.data.items[0].profit.label).toBe('可提取');
 await vi.advanceTimersByTimeAsync(300000);
 expect(m.command).not.toHaveBeenCalled();
});

it('uses the precise server deadline in Beijing time only on a matching unrequested order',async()=>{
 const {p,model}=await autoOrders();
 const deadline='2027-01-12T06:00:00.000Z';
 model.order={...requestable,profitSharing:{...requestable.profitSharing,requestDeadline:deadline}};
 await p.load();expect(p.data.items[0].requestDeadline).toBe('');
 await openCommission(p);expect(p.data.selected.requestDeadline).toBe('2027-01-12 14:00');
 for(const patch of [{requestDeadline:null},{requestDeadline:'invalid'},{requested:true},{state:'expired'},{state:'processing'}]){
  model.order={...requestable,profitSharing:{...requestable.profitSharing,requestDeadline:deadline,...patch}};
  await p.readHistory();expect(p.data.selected.requestDeadline).toBe('');
 }
 expect(m.command).not.toHaveBeenCalled();
});

it('restores the owner request from server facts on return and never repeats it or prompts twice',async()=>{
 const {p,model}=await autoOrders();
 model.order=requestable;await openCommission(p);
 m.command.mockImplementationOnce(async()=>{
  model.order={...requestable,profitSharing:{...requestable.profitSharing,requested:true,canRequest:false}};
  return {orderId:requestable.id,requested:true};
 });
 await p.requestProfit(requestEvent);
 expect(p.data).toMatchObject({requestableOrder:'',requestNotice:'',selected:{profit:{label:'已申请',paidAt:''}}});
 p.onHide();p.onShow();await flush();
 expect(p.data).toMatchObject({tab:'orders',sheet:'detail',requestableOrder:'',selected:{profit:{label:'已申请',paidAt:''}}});
 expect(p.data.items[0].profit.label).toBe('已申请');
 await p.requestProfit(requestEvent);p.confirmFromOrder();
 expect(p.data.agreementOpen).toBe(false);
 model.order={...requestable,profitSharing:{...requestable.profitSharing,requested:true,canRequest:false,state:'processing'}};
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.selected.profit.label).toBe('微信分账中');
 model.order={...requestable,profitSharing:{...profitExample,requested:true}};
 await vi.advanceTimersByTimeAsync(10000);
 expect(p.data.selected.profit).toMatchObject({label:'零钱已到账',net:'70.46'});
 expect(m.command).toHaveBeenCalledOnce();
});

it.each([
 {canRequest:false},{canRequest:undefined},{canRequest:'true'},{requested:true},{state:'processing'},{state:'paid'},
 {state:'review'},{state:'closed'},{state:'expired'},{channel:'merchant_transfer'},{paidAt:'2026-12-26T02:03:00Z'},
 {netCents:0,offsetCents:8046},{netCents:1}
])('does not request a payout for an unavailable or contradictory detail %j',async patch=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,profitSharing:{...requestable.profitSharing,...patch}};
 await openCommission(p);await p.requestProfit(requestEvent);
 expect(p.data.requestableOrder).toBe('');expect(m.command).not.toHaveBeenCalled();
});

it.each([{disputed:true},{attributionReviewPending:true},{orderStatus:'pending_payment'},{profitSharing:null},
 {fulfillmentState:'unshipped'},{fulfillmentState:'shipped'}])(
 'keeps disputed, unverified and historical orders out of the owner command %j',async patch=>{
 const {p,model}=await autoOrders();model.order={...requestable,...patch};
 await openCommission(p);await p.requestProfit(requestEvent);
 expect(p.data.requestableOrder).toBe('');expect(m.command).not.toHaveBeenCalled();
});

it('drops an expired offer on a failed read and ignores the pre-command poll returning late',async()=>{
 const {p,model}=await autoOrders();model.order=requestable;await openCommission(p);
 m.read.mockRejectedValueOnce({status:503});await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.selected.profit.label).toBe('状态待核对');
 await p.requestProfit(requestEvent);expect(m.command).not.toHaveBeenCalled();
 await vi.advanceTimersByTimeAsync(10000);expect(p.data.requestableOrder).toBe('one');
 const earlier=deferred();m.read.mockReturnValueOnce(earlier.promise);await vi.advanceTimersByTimeAsync(20000);
 m.command.mockResolvedValueOnce({orderId:'one',requested:true});
 model.order={...requestable,profitSharing:profitExample};await p.requestProfit(requestEvent);
 earlier.resolve({order:requestable,items:[]});await flush();
 expect(p.data).toMatchObject({requestableOrder:'',selected:{profit:{label:'零钱已到账'}}});
 expect(m.command).toHaveBeenCalledOnce();
});

it('reconciles an interrupted owner request by its old key and reopens the same order without a second write',async()=>{
 const {p,model}=await autoOrders();model.order=requestable;await openCommission(p);
 const pending={owner,key:'original-request-key',action:'request_profit',management:false,origin:'synthetic'};
 m.command.mockImplementationOnce(async()=>{m.pending=pending;throw {status:504};});
 await p.requestProfit(requestEvent);await p.requestProfit(requestEvent);
 expect(p.data).toMatchObject({requestableOrder:'',requestNotice:'提交结果待核对',pending});
 m.read.mockImplementationOnce(async()=>{m.pending=null;return {state:'completed'};});
 model.order={...requestable,profitSharing:{...requestable.profitSharing,state:'processing',canRequest:false}};
 await p.recover({currentTarget:{dataset:{}}});
 expect(m.read).toHaveBeenCalledWith({path:'/v1/me/sharing-officer/commands/original-request-key'});
 expect(p.data).toMatchObject({sheet:'detail',pending:null,selected:{id:'one',profit:{label:'微信分账中'}}});
 expect(m.command).toHaveBeenCalledOnce();
});

it.each(['hide','switch'])('does not update or query after a %s during an owner request',async mode=>{
 const {p,model}=await autoOrders();model.order=requestable;await openCommission(p);
 const sent=deferred();m.command.mockReturnValueOnce(sent.promise);
 const action=p.requestProfit(requestEvent),count=m.read.mock.calls.length;
 if(mode==='hide')p.onHide();else m.token='other-owner';
 sent.resolve({orderId:'one',requested:true});await action;await vi.advanceTimersByTimeAsync(180000);
 expect(m.read).toHaveBeenCalledTimes(count);expect(p.data.requestNotice).toBe('');
 expect(m.command).toHaveBeenCalledOnce();
});

it('opens the original agreement from an order, keeps its reading gates and returns without requesting funds',async()=>{
 const {p,model}=await autoOrders();m.reducedMotion=true;
 model.order={...requestable,profitSharing:{...requestable.profitSharing,canRequest:false,requestDeadline:'2027-01-26T00:00:00Z'}};
 m.read.mockResolvedValueOnce(profitWallet).mockResolvedValueOnce({items:[model.order]});
 await p.load();await openCommission(p);
 for(const row of [p.data.selected,p.data.items[0]])expect(row).toMatchObject({profit:{label:'待确认协议'},requestDeadline:''});
 p.confirmFromOrder();
 expect(p.data).toMatchObject({agreementOpen:true,agreementChecked:false,tab:'overview',sheet:''});
 scrollToEnd(p);await vi.advanceTimersByTimeAsync(9999);p.agree();
 expect(p.data.agreementChecked).toBe(false);
 await vi.advanceTimersByTimeAsync(1);p.agree();
 expect(p.data.agreementChecked).toBe(true);expect(m.command).not.toHaveBeenCalled();
 model.order=requestable;m.command.mockResolvedValueOnce({confirmed:true});await p.operate(confirmProfit);
 expect(p.data).toMatchObject({tab:'orders',sheet:'detail',confirmingProfit:false,requestableOrder:'one',selected:{id:'one',profit:{label:'可提取'}}});
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'confirm_profit',{agreement:{accepted:true,
  version:profitAgreement.version,digest:profitAgreement.digest,effectiveOn:profitAgreement.effectiveOn}});
});

it('offers only promotion, order and customer tabs and rejects stale payout entry points',async()=>{
 const {p}=await autoOrders();
 expect(p.data.tabs.map((tab:any)=>tab.id)).toEqual(['overview','orders']);
 expect(p.data.wallet).not.toHaveProperty('awaitingTransferOrderId');
 expect(p.openPendingTransfer).toBeUndefined();
 expect(p.confirmTransfer).toBeUndefined();
 expect(p.refreshTransfer).toBeUndefined();
 const count=m.read.mock.calls.length;
 p.changeTab({detail:{value:'settlements'}});await flush();
 expect(p.data.tab).toBe('orders');expect(m.read).toHaveBeenCalledTimes(count);
 expect(m.command).not.toHaveBeenCalled();
});

const incomeWallet=(claimableCount:unknown)=>({...approvedReview,policy:profitWallet.policy,claimableCount,
 metrics:{...wallet.metrics,availableCents:8940,orderCount:42}});
async function incomePage(count:unknown=21){
 vi.useFakeTimers();
 m.read.mockResolvedValue(incomeWallet(count));
 const p=await mount('consumer');p.onShow();await flush();return p;
}

it('requests all eligible originals once, regardless of filters, and never treats the accepted count as actual income',async()=>{
 const p=await incomePage();
 p.setData({orderMonth:'2026-11',fulfillmentIndex:3,nextCursor:'only-one-page',items:[{id:'ignore-this-id'}]});
 expect(p.data.wallet.claimableCount).toBe(21);
 const submission=deferred();m.command.mockReturnValueOnce(submission.promise);
 const sending=p.requestAllProfit({currentTarget:{dataset:{amountCents:1,orderId:'wrong',recipient:'other'}}});
 expect(p.data).toMatchObject({busy:true,requestingAll:true});
 await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_profit',{});
 expect(wx.showModal).not.toHaveBeenCalled();
 m.read.mockResolvedValueOnce(incomeWallet(0));
 submission.resolve({requested:true,requestedCount:19});await sending;
 expect(wx.showToast).toHaveBeenCalledWith({title:'已申请 19 笔',icon:'none'});
 expect(p.data).toMatchObject({busy:false,requestingAll:false,wallet:{claimableCount:0},metrics:{settledNetCents:'0.00'}});
 await p.requestAllProfit();
 m.read.mockResolvedValueOnce({...incomeWallet(0),metrics:{...wallet.metrics,settledNetCents:7083}});
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.metrics.settledNetCents).toBe('70.83');
 expect(m.read.mock.calls.map(([,path])=>path)).toEqual(Array(3).fill('/v1/me/sharing-officer'));
 expect(m.command).toHaveBeenCalledOnce();
});

it('shows one bulk action only for a positive wallet count and keeps the separate single-order entry',async()=>{
 const {readFile}=await import('node:fs/promises');
 const markup=await readFile('apps/miniprogram/pages/sharing-officer/index.wxml','utf8');
 expect(markup.match(/bindtap="requestAllProfit"/g)).toHaveLength(1);
 expect(markup).toContain('!pending&&(wallet.claimableCount||wallet.supplement.awaitingOrderId)');
 expect(markup).toContain("wallet.claimableCount?'全部提取（'+wallet.claimableCount+'笔）':'确认收款'");
 expect(markup).toContain('data-count="{{wallet.claimableCount}}"');
 expect(markup).toContain('逐笔转入本人微信零钱');
 expect(markup).toContain('bindtap="requestProfit"');
 expect(markup).toContain('买家付款后 30 天内完成');
 expect(markup).not.toContain('逐单');
 const p=await incomePage(0);
 for(const count of [0,-1,1.2,'3',null,undefined]){
  m.read.mockResolvedValueOnce(incomeWallet(count));await p.load();
  expect(p.data.wallet.claimableCount).toBe(0);await p.requestAllProfit();
 }
 m.read.mockResolvedValueOnce({...incomeWallet(3),policy:{wechatProfitSharing:false}});
 await p.load();await p.requestAllProfit();expect(p.data.wallet.claimableCount).toBe(0);
 expect(m.command).not.toHaveBeenCalled();
});

it.each(['changed','empty'])('rechecks a stale %s bulk request without assuming any payout',async race=>{
 const p=await incomePage();
 if(race==='changed')m.command.mockRejectedValueOnce({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE',status:409});
 else m.command.mockResolvedValueOnce({requested:false,requestedCount:0});
 m.read.mockResolvedValueOnce(incomeWallet(0));await p.requestAllProfit();
 expect(wx.showToast).toHaveBeenCalledWith({title:'当前暂无可提订单',icon:'none'});
 expect(p.data.wallet.claimableCount).toBe(0);expect(p.data.metrics.settledNetCents).toBe('0.00');
 expect(m.command).toHaveBeenCalledOnce();
});

it('recovers a lost bulk response via its original command key without replaying the request',async()=>{
 const p=await incomePage();
 m.command.mockImplementationOnce(async()=>{
  m.pending={owner,key:'original-bulk-key',action:'request_all_profit',management:false,origin:'synthetic'};
  throw {status:504};
 });
 await p.requestAllProfit();await p.requestAllProfit();
 expect(p.data.pending).toMatchObject({action:'request_all_profit'});
 m.read.mockImplementationOnce(async()=>{m.pending=null;return {state:'completed'};}).mockResolvedValueOnce(incomeWallet(0));
 await p.recover({currentTarget:{dataset:{}}});
 expect(m.read).toHaveBeenCalledWith({path:'/v1/me/sharing-officer/commands/original-bulk-key'});
 expect(p.data).toMatchObject({pending:null,busy:false,wallet:{claimableCount:0}});
 expect(m.command).toHaveBeenCalledOnce();
});

it.each(['hide','switch'])('rejects late all-order results after a %s',async change=>{
 const p=await incomePage();
 const submission=deferred();m.command.mockReturnValueOnce(submission.promise);
 const sending=p.requestAllProfit();const calls=m.read.mock.calls.length;
 if(change==='hide')p.onHide();else m.token='other-owner';
 submission.resolve({requested:true,requestedCount:21});await sending;
 await vi.advanceTimersByTimeAsync(180000);
 expect(m.read).toHaveBeenCalledTimes(calls);expect(wx.showToast).not.toHaveBeenCalled();
 expect(p.data.metrics.settledNetCents).toBe('0.00');expect(m.command).toHaveBeenCalledOnce();
});

it('ignores an older income poll and picks up newly eligible orders without automatically requesting them',async()=>{
 const p=await incomePage();
 const slow=deferred();m.read.mockReturnValueOnce(slow.promise);
 await vi.advanceTimersByTimeAsync(5000);
 m.command.mockResolvedValueOnce({requested:true,requestedCount:21});
 m.read.mockResolvedValueOnce(incomeWallet(0));await p.requestAllProfit();
 slow.resolve(incomeWallet(21));await flush();
 expect(p.data.wallet.claimableCount).toBe(0);
 m.read.mockResolvedValueOnce(incomeWallet(2));await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.wallet.claimableCount).toBe(2);expect(m.command).toHaveBeenCalledOnce();
});

it('silently updates aggregate income and stops once no more earnings are outstanding',async()=>{
 vi.useFakeTimers();
 const dashboard={...approvedReview,policy:profitWallet.policy,metrics:{...wallet.metrics,pendingCents:8940}};
 m.read.mockResolvedValueOnce(dashboard).mockResolvedValue({...dashboard,metrics:{...wallet.metrics,settledNetCents:7046}});
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data.metrics).toMatchObject({pendingDisplay:'89.40',settledNetCents:'0.00'});
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data).toMatchObject({loading:false,metrics:{pendingDisplay:'0.00',settledNetCents:'70.46'}});
 await vi.advanceTimersByTimeAsync(120_000);
 expect(m.read).toHaveBeenCalledTimes(2);expect(m.catalog).toHaveBeenCalledTimes(1);
 expect(m.command).not.toHaveBeenCalled();
});

it('reconciles a whole loaded claim batch across filtered pages without pulling in other orders',async()=>{
 vi.useFakeTimers();
 const build=(id:string,paid:boolean)=>({...profitOrder,id,fulfillmentState:'received',
  profitSharing:{...(paid?profitExample:profitOrder.profitSharing),channel:'profit_sharing',requested:true}});
 const rows=Array.from({length:60},(_,i)=>build(String(i),false));
 let settling=false;
 const reads:string[]=[];
 m.read.mockImplementation(async(_p:any,path:string)=>{
  if(!path.includes('/orders?'))return {...approvedReview,policy:profitWallet.policy,orderMonths:['2026-11']};
  const params=new URLSearchParams(path.split('?')[1]);
  if(settling)reads.push(path);
  const start=Number(params.get('cursor')||0),end=start+Number(params.get('limit'));
  const data=settling?[build('later',true),...rows.map(o=>build(o.id,true))]:rows;
  return {items:data.slice(start,end),nextCursor:end<data.length?String(end):null,hasMore:end<data.length};
 });
 const p=await mount('consumer');p.onShow();await flush();
 p.data.fulfillmentIndex=3;
 p.changeTab({detail:{value:'orders'}});await flush();
 await p.load(true);await p.load(true);
 expect(p.data.items).toHaveLength(60);
 const before=p.data.items.map((r:any)=>[r.id,r.group]);
 settling=true;
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data.items.filter((r:any)=>r.profit?.paidAt)).toHaveLength(60);
 expect(p.data.items.map((r:any)=>[r.id,r.group])).toEqual(before);
 expect(reads).toHaveLength(2);
 expect(reads.every(path=>path.includes('view=timeline')&&path.includes('month=2026-11')&&path.includes('fulfillment=received'))).toBe(true);
 expect(m.command).not.toHaveBeenCalled();
});

it('ignores a delayed batch update after leaving the order tab',async()=>{
 const {p}=await autoOrders();
 const first=p.data.items[0];p.data.items=[first,{...first,id:'second'}];
 const slow=deferred();m.read.mockReturnValueOnce(slow.promise);
 await vi.advanceTimersByTimeAsync(5000);
 p.changeTab({detail:{value:'overview'}});await flush();
 const before=structuredClone(p.data.items);
 slow.resolve({items:[{...profitOrder,profitSharing:profitExample}]});await flush();
 expect(p.data.tab).toBe('overview');expect(p.data.items).toEqual(before);
 expect(m.command).not.toHaveBeenCalled();
});

it('polls open orders in place without reissuing a command or replacing a different order',async()=>{
 const {p,model}=await autoOrders();
 m.read.mockResolvedValueOnce({order:{...profitOrder,id:'other',profitSharing:profitExample},items:[]});
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data.items[0]).toMatchObject({id:'one',profit:{label:'未申请',paidAt:''}});
 model.order={...model.order,profitSharing:{...profitExample,channel:'profit_sharing'}};
 await vi.advanceTimersByTimeAsync(10_000);
 expect(p.data.items[0].profit).toMatchObject({label:'零钱已到账',net:'70.46'});
 const count=m.read.mock.calls.length;await vi.advanceTimersByTimeAsync(120_000);
 expect(m.read).toHaveBeenCalledTimes(count);expect(m.command).not.toHaveBeenCalled();
});

it('uses only an original-order result for the open detail, retaining refund movements and avoiding duplicate history',async()=>{
 const {p,model}=await autoOrders();
 model.movements.push({id:'old',kind:'payment_record',amountCents:300});
 await openCommission(p);
 expect(p.data).toMatchObject({historyLoading:false,history:[{id:'first'}],selected:{profit:{label:'未申请'}}});
 model.order={...model.order,profitSharing:{...model.order.profitSharing,state:'processing'}};
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data.selected.profit).toMatchObject({label:'微信分账中',paidAt:''});
 model.order={...model.order,profitSharing:profitExample};
 model.movements.unshift({id:'offset',kind:'offset_record',amountCents:1000});
 await vi.advanceTimersByTimeAsync(10_000);
 expect(p.data.selected.profit).toMatchObject({label:'零钱已到账',net:'70.46',offset:'10.00'});
 expect(p.data.items[0].profit).toEqual(p.data.selected.profit);
 expect(p.data.history.map((r:any)=>r.id)).toEqual(['offset','first']);
 const count=m.read.mock.calls.length;await vi.advanceTimersByTimeAsync(120_000);
 expect(m.read).toHaveBeenCalledTimes(count);expect(m.command).not.toHaveBeenCalled();
});

it('limits the number of background checks and does not expose a refresh action on a continuing wait',async()=>{
 const {p}=await autoOrders();await openCommission(p);
 const count=m.read.mock.calls.length;
 await vi.advanceTimersByTimeAsync(300_000);
 expect(m.read).toHaveBeenCalledTimes(count+5);
 expect(p.data).toMatchObject({historyLoading:false,busy:false,error:'',selected:{profit:{label:'未申请'}}});
 expect(p.retryHistory).toBeUndefined();
 expect(m.command).not.toHaveBeenCalled();
});

it('ignores an earlier response when the detail is closed and reopened for the same order',async()=>{
 const {p,model}=await autoOrders();
 const first=deferred();m.read.mockReturnValueOnce(first.promise);
 const reading=openCommission(p);p.close();
 model.order={...model.order,profitSharing:profitExample};await openCommission(p);
 first.resolve({order:profitOrder,items:[{id:'late'}]});await reading;
 expect(p.data).toMatchObject({historyLoading:false,selected:{profit:{label:'零钱已到账'}},history:[{id:'first'}]});
 expect(m.command).not.toHaveBeenCalled();
});

it('recovers from a missing or mismatched initial result without exposing unrelated entries',async()=>{
 const {p}=await autoOrders();
 m.read.mockResolvedValueOnce({order:{...profitOrder,id:'other',profitSharing:profitExample},items:[{id:'wrong'}]});
 await openCommission(p);
 expect(p.data).toMatchObject({history:[],error:'订单详情暂不可用',selected:{profit:{label:'未申请'}}});
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data).toMatchObject({history:[{id:'first'}],error:''});
});

it('keeps the last verified order while offline and accepts only a subsequent matching receipt',async()=>{
 const {p,model}=await autoOrders();await openCommission(p);
 m.read.mockRejectedValueOnce({status:503});
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data).toMatchObject({history:[{id:'first'}],error:'',selected:{profit:{label:'未申请',paidAt:''}}});
 model.order={...model.order,profitSharing:profitExample};
 await vi.advanceTimersByTimeAsync(10_000);
 expect(p.data.selected.profit).toMatchObject({label:'零钱已到账',net:'70.46'});
 expect(m.command).not.toHaveBeenCalled();
});

it('discards an outstanding order check when a filter changes, even for the same order ID',async()=>{
 const {p,model}=await autoOrders();
 const delayed=deferred();m.read.mockReturnValueOnce(delayed.promise);
 await vi.advanceTimersByTimeAsync(5_000);
 model.order={...model.order,fulfillmentState:'unshipped'};
 p.selectOrderFilter({currentTarget:{dataset:{filter:'status'}},detail:{value:1}});await flush();
 delayed.resolve({order:{...model.order,profitSharing:profitExample},items:[]});await flush();
 expect(p.data.items[0]).toMatchObject({label:'待发货',profit:{label:'待买家确认收货',paidAt:''}});
 expect(m.command).not.toHaveBeenCalled();
});

it('preserves the page cursor and later entries across a quiet detail check',async()=>{
 const {p,model}=await autoOrders();
 m.read.mockResolvedValueOnce({order:model.order,items:model.movements,nextCursor:'second',hasMore:true});
 await openCommission(p);
 m.read.mockResolvedValueOnce({order:model.order,items:[{id:'older',kind:'release',amountCents:8940}],nextCursor:'third',hasMore:true});
 p.moreHistory();await flush();
 model.movements.unshift({id:'refund',kind:'refund_record',amountCents:400});
 await vi.advanceTimersByTimeAsync(5_000);
 expect(p.data.history.map((r:any)=>r.id)).toEqual(['refund','first','older']);
 expect(p.data).toMatchObject({historyCursor:'third',historyMore:true});
});

it('pauses reads while hidden, checks the open order on return and discards a late result after unloading',async()=>{
 const {p,model}=await autoOrders();await openCommission(p);
 p.onHide();
 const count=m.read.mock.calls.length;await vi.advanceTimersByTimeAsync(120_000);
 expect(m.read).toHaveBeenCalledTimes(count);
 model.order={...model.order,profitSharing:{...model.order.profitSharing,state:'processing'}};
 p.onShow();await flush();
 expect(p.data).toMatchObject({sheet:'detail',selected:{id:'one',profit:{label:'微信分账中'}}});
 const late=deferred();m.read.mockReturnValueOnce(late.promise);
 await vi.advanceTimersByTimeAsync(5_000);
 p.onUnload();late.resolve({order:{...model.order,profitSharing:profitExample},items:[]});await flush();
 const finalCount=m.read.mock.calls.length;await vi.advanceTimersByTimeAsync(120_000);
 expect(m.read).toHaveBeenCalledTimes(finalCount);
 expect(p.data).toMatchObject({selected:null,sheet:'',items:[]});
 expect(m.command).not.toHaveBeenCalled();
});

it('never restores a prior member’s open order or income after account switching',async()=>{
 const {p}=await autoOrders();await openCommission(p);
 p.onHide();m.token='replacement';m.read.mockResolvedValue({...approvedReview,memberId:'another'});
 p.onShow();await flush();await vi.advanceTimersByTimeAsync(120_000);
 expect(p.data).toMatchObject({memberId:'another',selected:null,tab:'overview',items:[],sheet:''});
 expect(p.resumeOrder).toBe('');
});

it('never treats a legacy transfer as an eligible profit-sharing retry',async()=>{
 m.read.mockResolvedValue({memberId:owner,scope:{finance:true},items:[]});
 const p=await mount('admin');p.onShow();await flush();
 expect(p.confirmTransfer).toBeUndefined();
 p.setData({sheet:'order',selected:{id:transferId,profitSharing:{channel:'merchant_transfer',state:'review',canRetry:true}}});
 await p.operate({currentTarget:{dataset:{action:'retry_profit'}}});
 expect(m.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
});

it('drops legacy payee metadata and refuses old account actions even with a stale wallet',async()=>{
 m.read.mockResolvedValue({...approvedReview,payee:{version:1,updatedAt:'2026-12-08T01:00:00Z'}});
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data.wallet).not.toHaveProperty('payee');
 p.open({currentTarget:{dataset:{sheet:'payee'}}});
 p.edit({currentTarget:{dataset:{field:'account'}},detail:{value:'synthetic'}});
 await p.operate({currentTarget:{dataset:{action:'payee'}}});
 expect(p.data.sheet).toBe('');expect(p.data).not.toHaveProperty('account');
 expect(m.command).not.toHaveBeenCalled();expect(m.read).toHaveBeenCalledTimes(1);
});

it.each(['active','suspended','terminated'])('requires a separate agreement for an existing %s officer without applying again',async state=>{
 vi.useFakeTimers();m.reducedMotion=true;
 m.read.mockResolvedValue({...profitWallet,canShare:state==='active',officer:{state}});
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data).toMatchObject({confirmingProfit:true,canConfirm:true,agreementChecked:false,agreement:profitAgreement});
 p.open(applyButton);await p.operate(confirmProfit);
 expect(m.command).not.toHaveBeenCalled();expect(p.data.sheet).toBe('');
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(9999);p.agree();
 expect(p.data.agreementChecked).toBe(false);
 await vi.advanceTimersByTimeAsync(1);p.agree();
 expect(p.data.agreementChecked).toBe(true);expect(m.command).not.toHaveBeenCalled();
 m.command.mockResolvedValue({confirmed:true});
 m.read.mockResolvedValue({...approvedReview,profitConsentRequired:false,profitAgreement:null});
 await Promise.all([p.operate(confirmProfit),p.operate(confirmProfit)]);
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'confirm_profit',{agreement:{accepted:true,
  version:profitAgreement.version,digest:profitAgreement.digest,effectiveOn:profitAgreement.effectiveOn}});
 expect(p.data).toMatchObject({confirmingProfit:false,agreementChecked:false});
});

it('never reuses an application check for new profit sharing or an old digest after refresh',async()=>{
 vi.useFakeTimers();m.reducedMotion=true;
 const p=await mount('consumer');
 m.read.mockResolvedValue({...wallet,applicationAgreement:profitAgreement});p.onShow();await flush();
 const check=async()=>{p.toggleAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();expect(p.data.agreementChecked).toBe(true);};
 await check();m.read.mockResolvedValue(profitWallet);await p.load();
 expect(p.data.agreementChecked).toBe(false);
 await check();m.read.mockResolvedValue({...profitWallet,profitAgreement:{...profitAgreement,digest:'e'.repeat(64)}});
 await p.load();await p.operate(confirmProfit);
 expect(m.command).not.toHaveBeenCalled();expect(p.data.agreementChecked).toBe(false);
});
it('keeps the existing officer’s consent separate from closed applications, then invalidates the read on a version error',async()=>{
 vi.useFakeTimers();m.reducedMotion=true;
 m.read.mockResolvedValue({...profitWallet,applicationOpen:false});
 const p=await mount('consumer');p.onShow();await flush();
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();
 m.command.mockRejectedValueOnce({code:'SHARING_AGREEMENT_CHANGED',title:'协议有更新'});
 m.read.mockResolvedValueOnce({...profitWallet,applicationOpen:false,profitAgreement:{...profitAgreement,version:'V2.0.5',digest:'b'.repeat(64)}});
 await p.operate(confirmProfit);
 expect(p.data).toMatchObject({busy:false,error:'协议有更新',agreementChecked:false,agreement:null});
 p.openAgreement();expect(p.data.agreementOpen).toBe(false);
 await p.operate(confirmProfit);
 expect(m.command).toHaveBeenCalledTimes(1);
});

it('blocks a purchase or signature when the server still offers an obsolete payout document',async()=>{
 m.read.mockResolvedValue({...wallet,policy:profitWallet.policy,applicationOpen:true,canApply:false,qualification:{met:false},
  applicationAgreement:{...profitAgreement,version:'V2.0.5'}});
 const p=await mount('consumer');p.onShow();await flush();
 p.openAgreement();p.open(applyButton);
 expect(p.data).toMatchObject({agreement:null,agreementOpen:false,qualificationPurchaseNeeded:false});
 expect(wx.navigateTo).not.toHaveBeenCalled();expect(m.command).not.toHaveBeenCalled();
});

it('shows net after offsets only on a confirmed WeChat receipt and distinguishes unverified outcomes',async()=>{
 const {officerProfit,officerOrderStatus}=await import('../../apps/miniprogram/services/sharing-officer');
 expect(officerProfit(null)).toBeNull();
 expect(officerProfit({...profitExample,state:'waiting',netCents:8046,offsetCents:0})).toMatchObject({amountLabel:'抵扣前收益',paidAt:''});
 expect(officerProfit(profitExample)).toMatchObject({gross:'89.40',tax:'8.94',net:'70.46',offset:'10.00',
  label:'零钱已到账',paidAt:'2026-12-26 10:03',amountLabel:'实收'});
 const expected={waiting:'待分账',processing:'微信分账中',review:'分账待核对',expired:'分账已超时'};
 for(const [state,label] of Object.entries(expected)){
  expect(officerOrderStatus({profitSharing:{...profitExample,state},settledCents:8940})).toBe(label);
 }
 expect(officerOrderStatus({profitSharing:{...profitExample,state:'waiting'},fulfillmentState:'unshipped'})).toBe('待发货');
 expect(officerProfit({...profitExample,paidAt:null})).toMatchObject({label:'分账待核对',paidAt:''});
 expect(officerProfit({...profitExample,netCents:7045})).toMatchObject({label:'分账待核对',net:''});
 expect(officerProfit({...profitExample,state:'closed',offsetCents:8046,netCents:0})).toMatchObject({label:'已全额抵扣',paidAt:''});
 expect(officerProfit({...profitExample,state:'closed',grossCents:0,taxCents:0,offsetCents:0,netCents:0})).toMatchObject({label:'无需分账'});
 expect(officerOrderStatus({profitSharing:profitExample,outstandingRecoveryCents:5})).toBe('待抵扣');
});

it.each(['consumer','admin'] as const)('distinguishes confirmed receipts from earlier paid records in the %s order view',async kind=>{
 const order={id:'one',orderNumber:'CM20261201ABCDEF123456',orderStatus:'paid',basisPoints:3000,
  cashMerchandiseCents:29800,productName:'合成商品',skuLabel:'100mL'};
 const items=[{...order,profitSharing:profitExample},{...order,id:'two',settledCents:8940}];
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')||path.includes('section=orders')
  ?{items,memberId:owner,scope:{finance:true}}:kind==='admin'?{items:[],memberId:owner,scope:{finance:true}}:profitWallet);
 const p=await mount(kind);p.onShow();await flush();
 p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.items[0]).toMatchObject({profit:{net:'70.46',tax:'8.94',amountLabel:'实收'},label:'零钱已到账'});
 expect(p.data.items[1]).toMatchObject({profit:null,label:'已结算'});
 expect(p.data.tabs.some((t:any)=>['settlements','batches'].includes(t.id))).toBe(false);
 if(kind==='admin'){
  expect(p.selectLine).toBeUndefined();expect(p.data.sheet).toBe('');
  p.setData({selected:p.data.items[0],sheet:'order'});
  await p.operate({currentTarget:{dataset:{action:'begin_payment'}}});
  expect(m.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
 }
});

it.each(['consumer','admin'] as const)('refreshes the %s detail from the latest payment and drops revoked records',async kind=>{
 const order={id:'one',orderStatus:'paid',basisPoints:3000,cashMerchandiseCents:29800,productName:'合成商品',
  buyer:{nickname:'合成顾客'},orderedAt:'2026-12-26T02:03:00Z'};
 const items=[{...order,profitSharing:{...profitExample,state:'processing',paidAt:null}}];
 const result={items,memberId:owner,scope:{finance:true}};
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')||path.includes('section=orders')?result:
  path.includes('/orders/one')?{items:[],order:{...order,profitSharing:profitExample}}:
  kind==='admin'?{...result,items:[]}:profitWallet);
 const p=await mount(kind);p.onShow();await flush();
 p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.items[0].profit.label).toBe('微信分账中');
 const open=()=>p[kind==='consumer'?'detail':'order']({currentTarget:{dataset:{id:'one'}}});
 await open();expect(p.data.selected.profit.label).toBe('零钱已到账');
 if(kind==='consumer')expect(p.data.selected).toMatchObject({buyer:{name:'合成顾客'},orderedAt:'2026-12-26 10:03'});
 p.close();m.read.mockRejectedValueOnce({status:404});await open();
 expect(p.data).toMatchObject({sheet:'',items:[],selected:null,history:[]});
});

it('keeps a fixed gross rate when editing a WeChat profit sharing policy',async()=>{
 const policy={...profitWallet.policy,version:9,priority:'first',attributionDays:null};
 m.read.mockResolvedValue({policy,items:[],memberId:owner,scope:{configure:true}});
 const p=await mount('admin');p.onShow();await flush();
 p.changeTab({detail:{value:'policy'}});await flush();p.openPolicy();
 expect(p.data.rate).toBe('30');
 p.setData({rate:'15',reason:'合成测试'});m.command.mockResolvedValue({});
 await p.operate({currentTarget:{dataset:{action:'policy'}}});
 expect(m.command).toHaveBeenCalledWith(owner,'policy',expect.objectContaining({basisPoints:3000}),true);
});

it('gates retry by finance, the current order and explicit confirmation, without submitting twice',async()=>{
 const {officerProfit}=await import('../../apps/miniprogram/services/sharing-officer');
 const profitSharing={...profitExample,state:'review' as const,paidAt:null,channel:'profit_sharing' as const,canRetry:true};
 const selected={id:'one',profitSharing,profit:officerProfit(profitSharing)};
 const action={currentTarget:{dataset:{action:'retry_profit'}}};
 const p=await mount('admin');
 m.read.mockResolvedValue({items:[],scope:{finance:true},memberId:owner});p.onShow();await flush();
 p.setData({sheet:'order',selected,scope:{finance:false}});
 await p.operate(action);
 p.setData({scope:{finance:true},selected:{...selected,profitSharing:{...profitSharing,canRetry:false}}});
 await p.operate(action);expect(wx.showModal).not.toHaveBeenCalled();
 p.setData({selected});vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:false,cancel:true});
 await p.operate(action);expect(m.command).not.toHaveBeenCalled();
 expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({content:'仅重新核验原单，不会替分享官申请提取。'}));
 const confirm=deferred();vi.mocked(wx.showModal).mockReturnValueOnce(confirm.promise);
 const stale=p.operate(action);p.setData({selected:{...selected,id:'two'}});confirm.resolve({confirm:true});await stale;
 expect(m.command).not.toHaveBeenCalled();
 p.setData({selected});vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 m.command.mockResolvedValue({queued:true});await Promise.all([p.operate(action),p.operate(action)]);
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'retry_profit',{orderId:'one',confirmed:true},true);
 expect(wx.showToast).toHaveBeenCalledWith(expect.objectContaining({title:'已提交核验'}));
});

it('shows real scoped profiles and purchases and drops stale data',async()=>{
 const first={id:'a1234567-0000-5000-8000-000000000000',profile:{nickname:'合成甲',cardNumber:'00097'},effectiveAt:'2026-12-01T17:10:00Z',lastLoginAt:'2026-12-02T02:15:00Z',lastOrderedAt:'2026-12-01T16:00:00Z',quantity:1,paidCents:29800};
 const second={...first,quantity:0,lastOrderedAt:null,profile:{nickname:'合成乙'},id:'b1234567-0000-5000-8000-000000000000'};
 const visible={...first,id:'c1234567-0000-5000-8000-000000000000',profile:{nickname:'公开昵称',displayIdentity:'sharing-officer'}};
 const dashboard={...approvedReview,customerCount:3};
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/customers?')?
  path.includes('cursor=next')?{items:[first,second],hasMore:true,nextCursor:'third'}:{items:[visible,first],hasMore:true,nextCursor:'next'}:dashboard);
 const p=await mount('consumer');p.onShow();await flush();p.changeTab({detail:{value:'customers'}});await flush();
 expect(p.data.items[0].profile).toMatchObject({name:'公开昵称',badge:'sharing-officer'});
 expect(p.data.items[1]).toMatchObject({effectiveDate:'2026-12-02',profile:{name:'合成甲',card:'No.00097',badge:''},login:'2026-12-02 10:15',quantity:1,paid:'298.00'});
 await p.load(true);
 expect(p.data.items.map((v:any)=>v.profile.name)).toEqual(['公开昵称','合成甲','合成乙']);
 expect(p.data.items.map((v:any)=>v.group)).toEqual(['2026年12月2日','','暂无购买']);
 const tap={currentTarget:{dataset:{id:first.id}}};
 p.openCustomer(tap);expect(p.data.sheet).toBe('customer');
 const late=deferred();m.read.mockReturnValueOnce(late.promise);const request=p.purchases();
 p.purchaseBack();late.resolve({items:[{id:'stale'}]});await request;
 expect(p.data.history).toHaveLength(0);
 m.read.mockResolvedValueOnce({items:[{id:'line',orderedAt:'2026-12-02T02:15:00Z',quantity:1,paidAt:'2026-12-02T02:16:00Z',paidCents:29800,lines:[{lineNumber:1,productName:'合成新品',skuLabel:'100mL',unitPriceCents:29800,quantity:1,productCode:'new-sku-2027'}]}]});
 await p.purchases();expect(p.data.history[0]).toMatchObject({ordered:'2026-12-02 10:15',paidAt:'2026-12-02 10:16',paid:'298.00',lines:[{name:'合成新品',unit:'298.00',quantity:1}]});
 expect(p.data.history[0]).toMatchObject({dateHeading:'2026年12月2日',orderTime:'10:15',paymentTime:'10:16',dayEnd:true});
 p.data.historyCursor='next';
 m.read.mockResolvedValueOnce({items:[
  {id:'same',orderedAt:'2026-12-01T16:00:00Z',paidAt:'2026-12-01T16:01:00Z',paidCents:29800,lines:[{lineNumber:1,productName:'双精华',skuLabel:'100mL × 2',unitPriceCents:29800,quantity:1,productCode:'aigerong-v4-06',productImage:null}]},
  {id:'earlier',orderedAt:'2026-12-01T15:59:00Z',paidAt:'2026-12-01T16:02:00Z',paidCents:200,lines:[]}
 ]});
 await p.purchases();
 expect(p.data.history[1].lines[0].image).toBe('https://staging-api.cisme.cn/v1/catalog/aigerong-v4/06/cover.jpg?set=3');
 expect(p.data.history).toMatchObject([{dayEnd:false},{dateHeading:'',orderTime:'00:00',dayEnd:true},
  {dateHeading:'2026年12月1日',orderTime:'23:59',paymentTime:'2026-12-02 00:02',dayEnd:true}]);
 p.purchaseProduct({currentTarget:{dataset:{code:'other-product'}}});expect(wx.navigateTo).not.toHaveBeenCalled();
 p.purchaseProduct({currentTarget:{dataset:{code:'new-sku-2027'}}});
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/product/index?id=new-sku-2027'}));
 p.resumePurchases='';
 p.close();p.openCustomer(tap);m.read.mockRejectedValueOnce({status:403});await p.purchases();
 expect(p.data.sheet).toBe('');expect(p.data.selected).toBeNull();
 expect(p.data.items).toEqual([]);expect(p.data.hasMore).toBe(false);
 await p.load();p.onHide();expect(p.data.items).toEqual([]);
});
it('renders only server-projected buyers including verified operations cases',async()=>{
 const order={id:'one',orderNumber:'CM20261201ABCDEF123456',basisPoints:1000,productName:'合成商品',skuLabel:'100mL'};
 const buyer={nickname:'合成买家'};
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')?{items:[order,{...order,id:'two',buyer},{...order,id:'three',buyer,attributionReviewPending:true}]}:approvedReview);
 const p=await mount('consumer');p.onShow();await flush();p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.items.map((v:any)=>v.buyer.name)).toEqual(['会员资料暂不可用','合成买家','合成买家']);
 m.read.mockRejectedValueOnce({status:503});await p.load();expect(p.data.items).toEqual([]);
});

it('distinguishes the actual goods refund from the signed commission reversal',async()=>{
 const {officerHistoryRow,officerOrderStatus}=await import('../../apps/miniprogram/services/sharing-officer');
 expect(officerHistoryRow({kind:'refund_record',merchandiseCents:10000})).toMatchObject({label:'已退商品款',amount:'100.00',displayAmount:'¥100.00'});
 expect(officerHistoryRow({kind:'refund_reversal',amountCents:-3000})).toMatchObject({label:'佣金冲回',amount:'-30.00',displayAmount:'−¥30.00'});
 const paid={cashMerchandiseCents:29800,orderStatus:'paid',refundedMerchandiseCents:10000,availableCents:5940};
 expect(officerOrderStatus({...paid,disputed:true})).toBe('售后处理中');
 expect(officerOrderStatus(paid)).toBe('可结算');
 expect(officerOrderStatus({...paid,refundedMerchandiseCents:29800,availableCents:0})).toBe('已退款');
});

it('shows cash offsets separately from tax and never labels untouched orders as refunded',async()=>{
 const {officerOrderStatus,officerHistoryRow}=await import('../../apps/miniprogram/services/sharing-officer');
 const {p,model}=await autoOrders();
 model.order={...model.order,outstandingRecoveryCents:3400,recoveryCashCents:3000,recoveryTaxCents:400};
 await openCommission(p);
 expect(p.data.selected).toMatchObject({recovery:'34.00',recoveryCash:'30.00',recoveryTax:'4.00'});
 expect(officerOrderStatus({availableCents:2000})).toBe('可结算');
 expect(officerOrderStatus({outstandingRecoveryCents:100,recoveryCashCents:0})).toBe('待核税');
 expect(officerHistoryRow({kind:'offset_record',amountCents:3000})).toMatchObject({label:'退款抵扣',amount:'30.00'});
});

it.each(['consumer','admin'] as const)('preserves fulfillment and the exact unpaid historical gross in the %s order view',async kind=>{
 const order={id:'old',orderStatus:'paid',basisPoints:1000,netEarnedCents:3500,settledCents:1000,paymentHeldCents:500,
  legacyWechatPending:true,legacyUnpaidGrossCents:2000,profitSharing:null,productName:'历史商品',cashMerchandiseCents:35000};
 const items=['unshipped','shipped','received'].map((fulfillmentState,index)=>({...order,id:'old'+index,fulfillmentState}));
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')||path.includes('section=orders')
  ?{items,memberId:owner,scope:{finance:true}}:kind==='admin'?{items:[],memberId:owner,scope:{finance:true}}:profitWallet);
 const p=await mount(kind);p.onShow();await flush();p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.items.map((v:any)=>v.label)).toEqual(['待发货','待收货','待核对']);
 expect(p.data.items.map((v:any)=>v.stage)).toEqual(['待发货','待收货','已收货']);
 for(const item of p.data.items)expect(item).toMatchObject({legacyGross:'¥20.00',profit:null,
  balances:[{label:'已结清税前佣金',value:'10.00'},{label:'预占税前佣金',value:'5.00'}]});
 const {legacyGross}=await import('../../apps/miniprogram/services/sharing-officer');
 expect(legacyGross({...order,profitSharing:profitExample})).toBe('');
 expect(legacyGross({...order,legacyWechatPending:false})).toBe('');
 expect(legacyGross({...order,legacyUnpaidGrossCents:undefined})).toBe('待核对');
});

it.each(['consumer','admin'] as const)('shows the original receipt and waiting window independently of the current policy or payout in %s',async kind=>{
 const receiptAt='2026-11-17T16:11:15Z',eligibleAt='2026-11-20T16:11:15Z';
 const held={...profitOrder,id:'held',fulfillmentState:'received',receiptAt,eligibleAt,profitSharing:null,
  pendingCents:0,availableCents:0,paymentHeldCents:3000,reservedRecoveryCents:500,refundedMerchandiseCents:1667};
 const waiting={...profitOrder,id:'split',fulfillmentState:'received',receiptAt,eligibleAt,disputed:true};
 const items=[held,waiting];
 m.read.mockImplementation(async(_page:any,path:string)=>{
  if(path.includes('/orders?')||path.includes('section=orders'))return {items,memberId:owner,scope:{finance:true}};
  if(path.includes('/orders/'))return {order:items.find(row=>path.includes('/orders/'+row.id+'?')),items:[]};
  return kind==='admin'?{items:[],memberId:owner,scope:{finance:true}}:profitWallet;
 });
 const p=await mount(kind);p.onShow();await flush();p.changeTab({detail:{value:'orders'}});await flush();
 const choose=(id:string)=>kind==='admin'?p.order({currentTarget:{dataset:{id}}}):openCommission(p,id);
 await choose('held');
 for(const entry of [p.data.items[0],p.data.selected])expect(entry).toMatchObject({
  stage:'已收货',receipt:'2026-11-18 00:11',waitEnd:'2026-11-21 00:11',refund:'16.67',cash:'281.33',legacyGross:'',
  balances:[{label:'预占税前佣金',value:'30.00'},{label:'其中退款冲回',value:'5.00'}]
 });
 p.close();await choose('split');
 expect(p.data.selected).toMatchObject({stage:'已收货',receipt:'2026-11-18 00:11',waitEnd:'2026-11-21 00:11',
  label:'售后处理中',extra:'售后处理中',profit:{label:kind==='consumer'?'提取暂停':'待分账',paidAt:''},balances:[]});
 expect(m.command).not.toHaveBeenCalled();
 p.onHide();
});

it('never invents a waiting deadline from a missing, invalid or zero-length order window',async()=>{
 const {officerOrderFacts}=await import('../../apps/miniprogram/services/sharing-officer');
 const receiptAt='2026-12-04T10:00:00Z';
 for(const eligibleAt of [null,'invalid','2026-12-03T10:00:00Z',receiptAt]){
  expect(officerOrderFacts({receiptAt,eligibleAt}).waitEnd).toBe('');
 }
 expect(officerOrderFacts({eligibleAt:receiptAt})).toMatchObject({receipt:'',waitEnd:''});
});

it.each([{}, {bankPayoutRetired:false,wechatOfficerTransfer:true}, {bankPayoutRetired:true,wechatProfitSharing:true}])('rejects stale bank links and actions even for finance staff with policy %j',async policy=>{
 m.read.mockResolvedValue({memberId:owner,items:[],scope:{finance:true},policy});
 const p=await mount('admin',{tab:'batches',memberId:owner,batchId:'old',lineId:'old-line'});p.onShow();await flush();
 expect(p.data.tabs.map((t:any)=>t.id)).toEqual(['officers','orders']);
 expect(p.data.tab).toBe('officers');
 expect(p.data).not.toHaveProperty('bankActions');
 expect(p.data).not.toHaveProperty('payee');
 expect(m.read.mock.calls.map(call=>call[1])).toEqual([expect.stringContaining('section=officers')]);
 expect(m.read.mock.calls[0]![1]).not.toMatch(/batchId|lineId|payee/);
 for(const handler of ['selectBatch','selectLine','editLine','readPayee','lineOrders','exportBatch','confirmTransfer'])expect(p[handler]).toBeUndefined();
 m.read.mockClear();
 p.changeTab({detail:{value:'batches'}});
 p.setData({sheet:'line',selected:{id:'old',state:'reviewed',version:1,netCents:100}});
 for(const action of ['prepare_month','review_line','void_line','begin_payment','mark_unknown','confirm_failure','record_payment','payee']){
  await p.operate({currentTarget:{dataset:{action}}});
 }
 await flush();
 expect(m.read).not.toHaveBeenCalled();expect(m.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
});

const officer={id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',displayName:'原分享官',version:8,state:'active'};
const customer={id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',displayName:'客户',version:3,controlVersion:4,restorable:true};
const recipient={id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',displayName:'新分享官',version:5,cardNumber:'No.00027'};
const preview={transferCount:2,transferCents:1400,paidCount:1,blockedReason:'',token:'a'.repeat(64)};
const response={memberId:owner,scope:{customers:true,adjustCustomers:true,finance:true},officer,customer,recipient,preview,items:[recipient]};
async function openTransfer(blockedReason=''){
 m.read.mockImplementation(async({data:q})=>({...response,preview:q.section==='preview'?{...preview,blockedReason}:undefined}));
 const panel=await customerManager('',customer.id);
 expect(m.read).toHaveBeenCalledWith(expect.objectContaining({method:'POST',path:'/v1/management/sharing-officer/customer-options',data:{section:'current',buyerId:customer.id}}));
 panel.choose(customerTap('','targets'));await flush();
 expect(panel.data.mode).toBe('targets');
 panel.choose(customerTap(recipient.id));await flush();
 panel.reasonInput({detail:{value:'  已核实  '}});
 expect(panel.data).toMatchObject({ready:true,mode:'preview',preview:{amount:'14.00',paidCount:1,transferCount:2}});
 expect(m.read.mock.calls.at(-1)?.[0].data).toEqual({section:'preview',buyerId:customer.id,memberId:officer.id,recipientId:recipient.id});
 return panel;
}
it('routes both user-detail deep links into the same customer component and clears them on hide',async()=>{
 const p=await mount('admin',{tab:'current',buyerId:customer.id});p.onShow();
 expect(p.data).toMatchObject({customerPanel:true,customerOfficerId:'',customerBuyerId:customer.id});
 p.onHide();expect(p.data).toMatchObject({customerPanel:false,customerBuyerId:''});
 p.onLoad({tab:'customers',memberId:officer.id});p.onShow();
 expect(p.data).toMatchObject({customerPanel:true,customerOfficerId:officer.id,customerBuyerId:''});
 p.exitCustomers();expect(wx.navigateBack).toHaveBeenCalledOnce();
 expect(m.read).not.toHaveBeenCalled();
});
it('transfers the server-approved open balance without submitting member amounts or order selections',async()=>{
 const panel=await openTransfer();
 const result=deferred();m.command.mockReturnValueOnce(result.promise);
 vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 const first=panel.submit();await flush();await panel.submit();
 expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({content:expect.stringContaining('已发放佣金保留原账')}));
 expect(m.command).toHaveBeenCalledOnce();
 expect(m.command).toHaveBeenCalledWith(owner,'transfer_customer',{memberId:officer.id,buyerId:customer.id,recipientId:recipient.id,
  expectedVersion:3,expectedControlVersion:4,expectedOfficerVersion:8,expectedRecipientVersion:5,previewToken:preview.token,reason:'已核实',confirmed:true},true);
 result.resolve({transferred:true});await first;
 expect(panel.triggerEvent).toHaveBeenCalledWith('exit');
});
it('blocks a reserved commission and refuses a confirmation from a different session',async()=>{
 const panel=await openTransfer('打款中');await panel.submit();
 expect(wx.showModal).not.toHaveBeenCalled();
 m.read.mockResolvedValueOnce(response);await panel.load();
 const confirm=deferred();vi.mocked(wx.showModal).mockReturnValueOnce(confirm.promise);
 const submit=panel.submit();m.token='someone-else';confirm.resolve({confirm:true});await submit;
 expect(m.command).not.toHaveBeenCalled();
});
it('rechecks a failed transfer without retaining a stale token or silently repeating a command',async()=>{
 const panel=await openTransfer();vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 m.command.mockRejectedValueOnce({status:409,title:'归属已变化'});
 await panel.submit();
 expect(panel.data).toMatchObject({mode:'current',error:'归属已变化',preview:null,customer:null,reason:'',readFailed:true});
 await panel.submit();expect(m.command).toHaveBeenCalledOnce();
 panel.retry();await flush();expect(panel.data.customer.id).toBe(customer.id);
});
it('restricts customer actions to server-granted adjustments and ignores stale searches or a detached panel',async()=>{
 vi.useFakeTimers();
 const list={...response,scope:{customers:true,adjustCustomers:false},items:[customer],customer:undefined};
 m.read.mockResolvedValueOnce(list);
 const panel=await customerManager(officer.id);
 panel.choose(customerTap(customer.id,'targets'));panel.choose(customerTap(customer.id,'remove'));
 expect(panel.data.mode).toBe('customers');expect(m.read).toHaveBeenCalledOnce();
 const previous=deferred(),abort=vi.fn();
 m.read.mockImplementationOnce(({registerAbort})=>{registerAbort(abort);return previous.promise;});
 panel.searchInput({detail:{value:'旧'}});await vi.advanceTimersByTimeAsync(300);
 m.read.mockResolvedValueOnce({...list,items:[]});
 panel.searchInput({detail:{value:'新'}});await vi.advanceTimersByTimeAsync(300);
 expect(abort).toHaveBeenCalledOnce();
 expect(m.read.mock.calls.at(-1)?.[0].data).toMatchObject({memberId:officer.id,search:'新',customerFilter:'retained'});
 previous.resolve(list);await flush();expect(panel.data.items).toEqual([]);
 panel.searchInput({detail:{value:'取消'}});panel.detached();await vi.advanceTimersByTimeAsync(500);
 expect(m.read).toHaveBeenCalledTimes(3);expect(m.command).not.toHaveBeenCalled();
});
it('retains an ambiguous result until it is reconciled, then rereads the current relationship',async()=>{
 const panel=await openTransfer();vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 m.command.mockImplementationOnce(async()=>{m.pending={key:'synthetic-recovery'};throw {status:503,title:'连接中断'};});
 await panel.submit();expect(panel.data.pending).toBe(true);
 await panel.submit();expect(m.command).toHaveBeenCalledOnce();
 m.read.mockResolvedValueOnce({state:'not_found'});
 await panel.recover(customerTap(''));expect(panel.data.notFound).toBe(true);
 m.read.mockImplementationOnce(async()=>{m.pending=null;return {state:'completed'};});
 m.read.mockResolvedValueOnce({...response,customer:null,officer:null});
 await panel.recover(customerTap(''));await flush();
 expect(panel.data).toMatchObject({mode:'current',pending:false,customer:null,officer:null,notFound:false});
});

it('keeps record disclosure local to the open commission without changing claims or pagination',async()=>{
 const {p,model}=await autoOrders();
 model.order={...requestable,refundedMerchandiseCents:3000};
 await openCommission(p);
 expect(p.data.historyOpen).toBe(false);
 expect(p.data.history).toHaveLength(1);
 const reads=m.read.mock.calls.length;
 p.toggleHistory();
 expect(p.data.historyOpen).toBe(true);
 expect(m.read).toHaveBeenCalledTimes(reads);
 expect(m.command).not.toHaveBeenCalled();
 await p.readHistory(false,true);
 expect(p.data.historyOpen).toBe(true);
 p.toggleHistory();
 expect(p.data.historyOpen).toBe(false);
 expect(p.data.history).toHaveLength(1);
 p.toggleHistory();p.close();
 expect(p.data.historyOpen).toBe(false);
 await openCommission(p);
 expect(p.data.historyOpen).toBe(false);
 expect(m.command).not.toHaveBeenCalled();
 const markup=await (await import('node:fs/promises')).readFile('apps/miniprogram/pages/sharing-officer/index.wxml','utf8');
 expect(markup).toContain('aria-expanded="{{historyOpen}}"');
 expect(markup).toContain('微信分账 · {{selected.requestDeadline}} 前提取');
 expect(markup).toContain('已按退款后实付计算');
 expect(markup).toMatch(/wx:if="{{historyOpen}}"[\s\S]+wx:for="{{history}}"[\s\S]+bindtap="moreHistory"/);
});

const supplementDoc={...profitAgreement,title:'分享官佣金补发确认书',version:'V2.0.5',digest:'e'.repeat(64)};
const confirmSupplement={currentTarget:{dataset:{action:'confirm_supplement'}}};
const secondTransfer='b6f937cf-7716-4473-a410-520faca39caa';
const testTicket={mchId:'12345678',appId:'synthetic-app',package:'one-use-test-package'};
function transferOrder(id=transferId){
 return {...requestable,id,profitSharing:{...requestable.profitSharing,channel:'merchant_transfer',state:'awaiting_confirmation',
  requested:true,canConfirm:true,canRequest:false,transferDeadline:'2099-01-01T08:00:00Z'}};
}

async function supplementFlow(fields:Record<string,unknown>={},count=0){
 vi.useFakeTimers();m.reducedMotion=true;
 const batch:any={orderCount:2,consentRequired:false,claimableCount:0,awaitingOrderId:null,...fields};
 const model={batch,count,profitNeeded:true,orders:[transferOrder(),transferOrder(secondTransfer)] as any[],ticket:vi.fn().mockResolvedValue(testTicket)};
 m.read.mockImplementation(async(_p:any,path:string)=>{
  if(path?.endsWith('/transfer-confirmation'))return model.ticket();
  if(path?.includes('/orders/'))return {order:model.orders.find(o=>path.includes(o.id)),items:[]};
  if(path?.includes('/orders?'))return {items:model.orders};
  return {...profitWallet,profitConsentRequired:model.profitNeeded,supplement:model.batch,claimableCount:0,earningsClaimableCount:model.count};
 });
 const show=vi.fn();
 Object.assign(wx,{canIUse:vi.fn(()=>true),getAccountInfoSync:()=>({miniProgram:{appId:'synthetic-app'}}),requestMerchantTransfer:show});
 const p=await mount('consumer');p.onShow();await flush();
 let definition:any;
 vi.stubGlobal('Component',(d:any)=>{definition=d;});
 await import('../../apps/miniprogram/pages/commission/components/officer-supplement/index');
 vi.unstubAllGlobals();
 const child:any={...definition.methods,data:structuredClone(definition.data),
  setData(v:any){Object.assign(this.data,v);},triggerEvent(event:string,detail:any){
   expect(event).toBe('progress');
   void p.supplement({detail});
  }};
 const sync=()=>child.setData({owner:p.data.memberId,summary:p.data.wallet?.supplement,order:p.data.selected,
  disabled:Boolean(p.data.loading||p.data.busy||p.data.pending||p.data.historyLoading)});
 sync();
 p.selectComponent=(id:string)=>p.data.sheet==='detail'&&id==='#receipt'?child:null;
 const tap=async(state:string)=>{
  if(state==='next'&&!p.data.sheet)return p.requestAllProfit({currentTarget:{dataset:{count:0}}});
  sync();child.action({currentTarget:{dataset:{state,recipient:'ignored',amountCents:999}}});await flush();
 };
 const hide=()=>{definition.pageLifetimes.hide.call(child);p.onHide();};
 return {p,child,model,tap,batch,show,sync,hide};
}

it('limits the supplement entry to a server-provided cohort, independently of the ordinary split agreement',async()=>{
 const {officerSupplement}=await import('../../apps/miniprogram/services/sharing-officer');
 for(const value of [undefined,null,{}, {orderCount:0,consentRequired:false},{orderCount:34,consentRequired:false},
   {orderCount:1,consentRequired:1}])expect(officerSupplement(value)).toBeNull();
 expect(officerSupplement({orderCount:1,consentRequired:false,claimableCount:2,awaitingOrderId:'unsafe/',
  agreement:supplementDoc,package:'not-for-view'})).toEqual({orderCount:1,consentRequired:false,claimableCount:0,awaitingOrderId:null,agreement:null});
 const {p,show}=await supplementFlow({consentRequired:true,agreement:profitAgreement,claimableCount:2});
 expect(p.data.wallet.supplement.agreement).toBeNull();
 p.switchAgreement();await p.operate(confirmSupplement);await p.requestAllProfit();
 expect(p.data.agreement).toEqual(profitAgreement);expect(m.command).not.toHaveBeenCalled();expect(show).not.toHaveBeenCalled();
});

it('keeps one signature control with an independent reading gate for either document and never starts a claim on consent',async()=>{
 const {p,batch,show,model}=await supplementFlow({consentRequired:true,agreement:supplementDoc});
 expect(p.data).toMatchObject({confirmingProfit:true,agreement:profitAgreement,other:supplementDoc,agreementChecked:false});
 p.switchAgreement();p.openAgreement();
 expect(p.data.agreement).toEqual(supplementDoc);p.switchAgreement();expect(p.data.agreement).toEqual(supplementDoc);
 scrollToEnd(p);await vi.advanceTimersByTimeAsync(9999);p.agree();
 expect(p.data.agreementChecked).toBe(false);expect(p.data.agreementOpen).toBe(true);
 await vi.advanceTimersByTimeAsync(1);p.agree();expect(p.data.agreementChecked).toBe(true);
 await p.operate(confirmProfit);await p.operate(applyAction);expect(m.command).not.toHaveBeenCalled();
 p.switchAgreement();expect(p.data.agreementChecked).toBe(false);
 await p.operate(confirmProfit);expect(m.command).not.toHaveBeenCalled();
 p.switchAgreement();await p.operate(confirmSupplement);expect(m.command).not.toHaveBeenCalled();
 p.toggleAgreement();await vi.advanceTimersByTimeAsync(10_000);p.agree();expect(p.data.agreementChecked).toBe(false);
 scrollToEnd(p);p.agree();
 m.command.mockImplementationOnce(async()=>{Object.assign(batch,{consentRequired:false,claimableCount:2});model.count=2;return {confirmed:true};});
 await p.operate(confirmSupplement);expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'confirm_supplement',
  {agreement:{version:'V2.0.5',digest:supplementDoc.digest,effectiveOn:supplementDoc.effectiveOn,accepted:true}});
 expect(p.data).toMatchObject({agreementChecked:false,agreement:profitAgreement,other:null,confirmingProfit:true,wallet:{claimableCount:2}});
 expect(show).not.toHaveBeenCalled();
 m.command.mockResolvedValueOnce({requested:true,requestedCount:2});await p.requestAllProfit();
 expect(m.command).toHaveBeenLastCalledWith(owner,'request_all_earnings',{});
});

it('allows the ordinary document first and keeps the earnings action available while the other consent is unsigned',async()=>{
 const {p,model}=await supplementFlow({consentRequired:true,agreement:supplementDoc});
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10000);p.agree();
 m.command.mockImplementationOnce(async()=>{model.profitNeeded=false;model.count=1;return {confirmed:true};});
 await p.operate(confirmProfit);
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'confirm_profit',{agreement:{accepted:true,version:'V2.0.4',
  effectiveOn:profitAgreement.effectiveOn,digest:profitAgreement.digest}});
 expect(p.data).toMatchObject({wallet:{claimableCount:1},agreement:supplementDoc,other:null,agreementChecked:false});
 await p.operate(confirmSupplement);expect(m.command).toHaveBeenCalledOnce();
 m.command.mockResolvedValueOnce({requested:true,requestedCount:1});await p.requestAllProfit();
 expect(m.command).toHaveBeenLastCalledWith(owner,'request_all_earnings',{});
});

it('never reuses the supplement consent after the document changes or as a regular application',async()=>{
 const {p,batch}=await supplementFlow({consentRequired:true,agreement:supplementDoc});
 p.switchAgreement();p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10_000);p.agree();
 batch.agreement={...supplementDoc,digest:'f'.repeat(64)};
 await p.load();await p.operate(confirmSupplement);await p.operate(confirmProfit);expect(m.command).not.toHaveBeenCalled();
 expect(p.data.agreement).toEqual(profitAgreement);expect(p.data.agreementChecked).toBe(false);
});

it('submits one exact consolidated request, never adds local subtotals, and routes the same entry to confirmation',async()=>{
 const {p,tap,batch,model,show}=await supplementFlow({claimableCount:2},1);
 expect(p.data.wallet.claimableCount).toBe(1);
 const sent=deferred();m.command.mockReturnValueOnce(sent.promise);
 const started=p.requestAllProfit();await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_earnings',{});
 expect(p.data.busy).toBe(true);
 Object.assign(batch,{claimableCount:0,awaitingOrderId:transferId});model.count=0;
 sent.resolve({requested:true,requestedCount:1});await started;
 expect(p.data).toMatchObject({busy:false,wallet:{claimableCount:0,supplement:{awaitingOrderId:transferId}},metrics:{settledNetCents:'0.00'}});
 expect(wx.showToast).toHaveBeenCalledWith({title:'已申请 1 笔',icon:'none'});
 await tap('next');expect(m.command).toHaveBeenCalledOnce();
 expect(p.data).toMatchObject({sheet:'detail',selected:{id:transferId,receive:true,profit:{label:'补发待收款',deadline:'2099-01-01 16:00'}},requestableOrder:''});
 p.confirmFromOrder();expect(p.data.agreementOpen).toBe(false);
 expect(show).not.toHaveBeenCalled();expect(model.ticket).not.toHaveBeenCalled();
});

it('continues to the pending receipt after applying once when both are already available',async()=>{
 const {p,model,show}=await supplementFlow({awaitingOrderId:transferId},3);
 model.count=0;m.command.mockResolvedValueOnce({requested:true,requestedCount:3});
 await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_earnings',{});
 expect(p.data).toMatchObject({tab:'orders',sheet:'detail',selected:{id:transferId,receive:true}});
 expect(show).not.toHaveBeenCalled();expect(model.ticket).not.toHaveBeenCalled();
});

it('does not turn a confirmation tap into a claim when the visible wallet changes in the background',async()=>{
 const {p,model,show}=await supplementFlow({awaitingOrderId:transferId},0);
 model.count=1;await vi.advanceTimersByTimeAsync(5000);expect(p.data.wallet.claimableCount).toBe(1);
 await p.requestAllProfit({currentTarget:{dataset:{count:0}}});
 expect(m.command).not.toHaveBeenCalled();expect(show).not.toHaveBeenCalled();
 expect(p.data.selected.id).toBe(transferId);
});

it('never falls back to an older count or sends a second request for a failed consolidated claim',async()=>{
 const p=await incomePage(4);
 for(const earningsClaimableCount of [0,-1,1.1,null,'3',Number.MAX_SAFE_INTEGER+1]){
  m.read.mockResolvedValueOnce({...incomeWallet(4),earningsClaimableCount});await p.load();
  expect(p.data.wallet.claimableCount).toBe(0);await p.requestAllProfit();
 }
 expect(m.command).not.toHaveBeenCalled();
 m.read.mockResolvedValueOnce({...incomeWallet(4),policy:{wechatProfitSharing:false},earningsClaimableCount:2});await p.load();
 expect(p.data.wallet.claimableCount).toBe(2);
 m.command.mockRejectedValueOnce({status:409,code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_earnings',{});
});

it('confirms one original in WeChat, never trusts its callback, and offers the next only after checking server status',async()=>{
 const {p,child,tap,batch,model,show}=await supplementFlow({awaitingOrderId:transferId});
 await tap('next');await tap('start');await tap('start');
 expect(show).toHaveBeenCalledOnce();expect(show).toHaveBeenCalledWith(expect.objectContaining(testTicket));
 expect(model.ticket).toHaveBeenCalledOnce();expect(m.read).toHaveBeenCalledWith(child,'/v1/me/sharing-officer/orders/'+transferId+'/transfer-confirmation');
 expect(wx.setStorageSync).not.toHaveBeenCalled();
 expect(JSON.stringify([p.data,child.data])).not.toContain(testTicket.package);
 const callbacks=show.mock.calls[0]![0];callbacks.success({errMsg:'ok'});callbacks.complete();await flush();
 expect(p.data).toMatchObject({busy:false,selected:{id:transferId,receive:false,profit:{paidAt:'',label:'补发核对中'}}});
 await tap('start');expect(model.ticket).toHaveBeenCalledOnce();
 expect(wx.showToast).not.toHaveBeenCalledWith(expect.objectContaining({title:expect.stringMatching(/已到账|已收款/)}));
 Object.assign(model.orders[0].profitSharing,{state:'paid',paidAt:'2026-12-26T00:00:00Z',canConfirm:false});
 batch.awaitingOrderId=secondTransfer;
 await vi.advanceTimersByTimeAsync(5000);
 expect(p.data.selected.profit).toMatchObject({label:'补发已到账',paidAt:'2026-12-26 08:00',net:'70.46'});
 expect(p.data.wallet.supplement.awaitingOrderId).toBe(secondTransfer);
 await tap('next');expect(p.data.selected.id).toBe(secondTransfer);expect(show).toHaveBeenCalledOnce();
 expect(m.command).not.toHaveBeenCalled();
});

it.each(['unsupported','cancel','interrupted','hidden','changed-owner','wrong-app','expired','disputed','no-permission'] as const)(
 'does not infer any supplement payment from a %s confirmation',async kind=>{
 const {p,tap,model,show,hide}=await supplementFlow({awaitingOrderId:transferId});
 if(kind==='no-permission')delete model.orders[0].profitSharing.canConfirm;
 if(kind==='expired')model.orders[0].profitSharing.transferDeadline='2020-01-01T00:00:00Z';
 if(kind==='disputed')model.orders[0].disputed=true;
 await tap('next');
 if(kind==='unsupported')vi.mocked(wx.canIUse).mockReturnValue(false);
 if(kind==='wrong-app')model.ticket.mockResolvedValueOnce({...testTicket,appId:'other-app'});
 const ticket=deferred();
 if(kind==='hidden'||kind==='changed-owner')model.ticket.mockReturnValueOnce(ticket.promise);
 await tap('start');
 if(kind==='hidden'||kind==='changed-owner'){
  if(kind==='hidden')hide();else m.token='different-owner';
  const calls=m.read.mock.calls.length;ticket.resolve(testTicket);await flush();expect(m.read.mock.calls).toHaveLength(calls);
  if(kind==='hidden'){p.onShow();await flush();expect(p.data.selected.id).toBe(transferId);}
 }
 if(kind==='cancel'||kind==='interrupted'){
  expect(show).toHaveBeenCalledOnce();
  if(kind==='cancel'){show.mock.calls[0]![0].fail({errMsg:'cancel'});await flush();}
  else await vi.advanceTimersByTimeAsync(60000);
  expect(p.data.busy).toBe(false);
 }else expect(show).not.toHaveBeenCalled();
 if(['unsupported','expired','disputed','no-permission'].includes(kind))expect(model.ticket).not.toHaveBeenCalled();
 expect(p.data.selected?.profit.paidAt).toBe('');
 expect(m.command).not.toHaveBeenCalled();
});

it('mounts the isolated supplement component only under the authenticated officer page and never a management surface',async()=>{
 const {readFile}=await import('node:fs/promises');
 const read=(name:string)=>readFile('apps/miniprogram/'+name,'utf8');
 const json=JSON.parse(await read('pages/sharing-officer/index.json'));
 expect(json.usingComponents['officer-supplement']).toBe('/pages/commission/components/officer-supplement/index');
 expect(json.componentPlaceholder['officer-supplement']).toBe('view');
 const markup=await read('pages/sharing-officer/index.wxml');
 expect(markup.match(/<officer-supplement/g)).toHaveLength(1);
 expect(markup.match(/bindtap="toggleAgreement"/g)).toHaveLength(1);
 expect(markup.match(/>确认协议<\/button>/g)).toHaveLength(1);
 expect(markup).toContain('bindtap="switchAgreement"');
 expect(markup).toContain('selected.profit.transfer&&wallet.supplement');
 expect(markup).toContain('!selected.profit.transfer&&selected.profit.waiting');
 const transfer=await read('pages/commission/components/officer-supplement/index.ts');
 const receiptMarkup=await read('pages/commission/components/officer-supplement/index.wxml');
 expect(markup+receiptMarkup).not.toMatch(/申请全部补发|确认补发协议|剩余 .*笔/);
 expect(transfer).not.toMatch(/officerCommand|request_supplement|request_all_earnings/);
 expect(transfer).toContain('/transfer-confirmation');
 expect(transfer).toContain('wx.requestMerchantTransfer(');
 expect(transfer).not.toMatch(/setStorage|\/v1\/management|\/v1\/me\/commission|request_profit|request_all_profit/);
 for(const surface of ['pages/management-sharing/index','pages/management-members/index','pages/management-members/components/member-inspector/index']){
  for(const ext of ['ts','json','wxml'])expect(await read(surface+'.'+ext)).not.toMatch(/officer-supplement|transfer-confirmation|requestMerchantTransfer|confirm_supplement|request_supplement/);
 }
});

it('reconciles an interrupted supplement request by key without resubmission or a synthetic receipt',async()=>{
 const {p,batch,show,model}=await supplementFlow({claimableCount:1},1);
 m.command.mockImplementationOnce(async()=>{
  m.pending={owner,origin:'current',key:'original-supplement-key',action:'request_all_earnings',management:false};
  throw {title:'请求中断'};
 });
 await p.requestAllProfit();await p.requestAllProfit();model.count=0;
 expect(p.data.pending?.action).toBe('request_all_earnings');
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_earnings',{});
 // A malformed response is an isolated transport fault, not a new server state.
 m.read.mockResolvedValueOnce({});
 await p.recover({currentTarget:{dataset:{}}});
 expect(p.data.pending?.key).toBe('original-supplement-key');
 expect(p.data.error).toContain('待核对');
 await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledOnce();
 m.pending=null;m.read.mockResolvedValueOnce({state:'completed',result:{requestedCount:1}});
 Object.assign(batch,{claimableCount:0,awaitingOrderId:transferId});
 await p.recover({currentTarget:{dataset:{}}});
 expect(m.read).toHaveBeenCalledWith({path:'/v1/me/sharing-officer/commands/original-supplement-key'});
 expect(p.data).toMatchObject({pending:null,metrics:{settledNetCents:'0.00'},wallet:{supplement:{claimableCount:0,awaitingOrderId:transferId}}});
 expect(m.command).toHaveBeenCalledOnce();expect(show).not.toHaveBeenCalled();
});

it('does not open merchant confirmation when a stale supplement pointer resolves to an ordinary order',async()=>{
 const {p,model,tap,show}=await supplementFlow({awaitingOrderId:transferId});
 model.orders[0]={...requestable,id:transferId,profitSharing:{...requestable.profitSharing,canConfirm:true}};
 await tap('next');
 expect(p.data.selected).toMatchObject({receive:false,profit:{transfer:false,awaiting:false}});
 await tap('start');
 expect(show).not.toHaveBeenCalled();expect(model.ticket).not.toHaveBeenCalled();expect(m.command).not.toHaveBeenCalled();
});

it('restores the original after native WeChat obscures the page without processing a late callback',async()=>{
 const {p,model,tap,hide,show,batch}=await supplementFlow({awaitingOrderId:transferId});
 await tap('next');await tap('start');hide();
 const reads=m.read.mock.calls.length;
 show.mock.calls[0]![0].success({});await vi.advanceTimersByTimeAsync(120000);
 expect(m.read).toHaveBeenCalledTimes(reads);
 Object.assign(model.orders[0].profitSharing,{state:'paid',paidAt:'2026-12-26T04:00:00Z',canConfirm:false});
 batch.awaitingOrderId=secondTransfer;p.onShow();await flush();
 expect(p.data).toMatchObject({busy:false,sheet:'detail',selected:{id:transferId,receive:false,profit:{paidAt:'2026-12-26 12:00'}},
  wallet:{supplement:{awaitingOrderId:secondTransfer}}});
 expect(model.ticket).toHaveBeenCalledOnce();expect(show).toHaveBeenCalledOnce();expect(m.command).not.toHaveBeenCalled();
});

it('uses the legacy aggregate only when the combined field is absent, without a second command or local count addition',async()=>{
 const p=await incomePage();
 const legacy={...incomeWallet(3),supplement:{orderCount:2,consentRequired:false,claimableCount:2,awaitingOrderId:null}};
 m.read.mockResolvedValueOnce(legacy);await p.load();
 expect(p.data.wallet).toMatchObject({claimableCount:3,unified:false});
 m.command.mockResolvedValueOnce({requested:true,requestedCount:3});
 m.read.mockResolvedValueOnce({...legacy,claimableCount:0});await p.requestAllProfit();await p.requestAllProfit();
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'request_all_profit',{});
 expect(p.data.wallet.claimableCount).toBe(0);
});

it('does not check an agreement if the displayed version is replaced during reading',async()=>{
 const {p}=await supplementFlow({consentRequired:true,agreement:supplementDoc});
 p.switchAgreement();p.openAgreement();expect(p.data.doc).toEqual(supplementDoc);
 scrollToEnd(p);await vi.advanceTimersByTimeAsync(10000);
 p.setData({agreement:profitAgreement});
 p.agree();await p.operate(confirmProfit);await p.operate(confirmSupplement);
 expect(p.data.agreementChecked).toBe(false);expect(m.command).not.toHaveBeenCalled();
});

it('still recovers a legacy isolated application by idempotency key without repeating either write',async()=>{
 const {p}=await supplementFlow();
 m.pending={owner,origin:'current',key:'existing-legacy-key',action:'request_supplement',management:false};
 await p.load();expect(p.data.pending?.action).toBe('request_supplement');
 m.pending=null;m.read.mockResolvedValueOnce({state:'completed',result:{requestedCount:1}});
 await p.recover({currentTarget:{dataset:{}}});
 expect(m.read).toHaveBeenCalledWith({path:'/v1/me/sharing-officer/commands/existing-legacy-key'});
 expect(p.data.pending).toBeNull();expect(m.command).not.toHaveBeenCalled();
});

function waitingSupplement(){
 const order=transferOrder();
 return {...order,releaseDays:7,receiptAt:'2026-12-20T10:00:00Z',eligibleAt:'2026-12-27T10:00:00Z',availableCents:8940,
  profitSharing:{...order.profitSharing,state:'waiting',requested:false,canConfirm:false,transferDeadline:null}};
}

it('shows each original stage independently from ordinary consent and never grants a transfer from a timeline state',async()=>{
 const {p,model,batch,show}=await supplementFlow({consentRequired:true,agreement:supplementDoc});
 vi.setSystemTime(new Date('2026-12-27T09:00:00Z'));
 const original=waitingSupplement();
 const check=async(order:any,label:string)=>{
  model.orders=[order];if(p.data.sheet)p.close();
  if(p.data.tab==='overview'){p.changeTab({detail:{value:'orders'}});await flush();}else await p.load();
  expect(p.data.items[0].profit.label).toBe(label);
  await openCommission(p,transferId);
  expect(p.data).toMatchObject({requestableOrder:'',selected:{receive:false,profit:{label,paidAt:''}}});
 };
 for(const fulfillmentState of ['unshipped','shipped']){
  await check({...original,fulfillmentState,receiptAt:null,eligibleAt:null,availableCents:0},'待买家确认收货');
  expect(p.data.selected.stage).toBe(fulfillmentState==='unshipped'?'待发货':'');
  expect(p.data.selected.waitEnd).toBe('');
 }
 await check({...original,releaseDays:undefined,availableCents:0},'等待期内');
 expect(p.data.selected.waitEnd).toBe('2026-12-27 18:00');
 await check({...original,disputed:true},'提取暂停');
 vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
 await check(original,'待确认协议');
 batch.consentRequired=false;
 await check({...original,availableCents:0},'待解冻');
 await check(original,'补发待申请');
 await p.requestProfit({currentTarget:{dataset:{id:transferId}}});
 expect(model.ticket).not.toHaveBeenCalled();expect(show).not.toHaveBeenCalled();expect(m.command).not.toHaveBeenCalled();
});

it('checks the original release boundary after the initial five reads, then stops immediately when hidden',async()=>{
 const {p,model}=await supplementFlow();
 const now=Date.parse('2026-12-27T09:57:00Z');vi.setSystemTime(now);
 model.orders=[{...waitingSupplement(),availableCents:0}];
 p.changeTab({detail:{value:'orders'}});await flush();await openCommission(p,transferId);
 expect(p.data.selected.profit.label).toBe('等待期内');
 m.read.mockClear();
 await vi.advanceTimersByTimeAsync(179999);expect(m.read).toHaveBeenCalledTimes(5);
 expect(p.data.selected.profit.label).toBe('等待期内');
 model.orders[0].availableCents=8940;
 await vi.advanceTimersByTimeAsync(501);expect(m.read).toHaveBeenCalledTimes(6);
 expect(p.data.selected.profit.label).toBe('补发待申请');
 p.onHide();await vi.advanceTimersByTimeAsync(600000);
 expect(m.read).toHaveBeenCalledTimes(6);expect(m.command).not.toHaveBeenCalled();
});

it('keeps a visible wallet fresh at a low rate when the server releases an original after the initial checks',async()=>{
 const {p,model}=await supplementFlow();
 m.read.mockClear();
 await vi.advanceTimersByTimeAsync(304999);expect(m.read).toHaveBeenCalledTimes(5);
 expect(p.data.wallet.claimableCount).toBe(0);
 model.count=1;await vi.advanceTimersByTimeAsync(1);
 expect(p.data.wallet.claimableCount).toBe(1);expect(m.read).toHaveBeenCalledTimes(6);
 p.onHide();await vi.advanceTimersByTimeAsync(900000);
 expect(m.read).toHaveBeenCalledTimes(6);expect(m.command).not.toHaveBeenCalled();
});

it.each(['terminated','promotion_only'])('keeps a %s reapplication independent of the unpaid supplement',async state=>{
 vi.useFakeTimers();m.reducedMotion=true;
 const current={...approvedReview,officer:{state},applicationOpen:true,canApply:true,rootException:state==='promotion_only',
  applicationAgreement:profitAgreement,profitConsentRequired:false,policy:profitWallet.policy,
  supplement:{orderCount:1,consentRequired:true,agreement:supplementDoc}};
 m.read.mockResolvedValue(current);
 const p=await mount('consumer');p.onShow();await flush();
 expect(p.data).toMatchObject({agreement:profitAgreement,other:supplementDoc,confirmingProfit:false,canConfirm:true});
 p.switchAgreement();p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10000);p.agree();
 p.open(applyButton);expect(p.data.sheet).toBe('');
 p.switchAgreement();expect(p.data.agreementChecked).toBe(false);
 p.openAgreement();scrollToEnd(p);await vi.advanceTimersByTimeAsync(10000);p.agree();
 p.open(applyButton);expect(p.data.sheet).toBe('apply');
 m.command.mockResolvedValueOnce({state:'pending'});await p.operate(applyAction);
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'apply',{note:'',agreement:{version:'V2.0.4',
  digest:profitAgreement.digest,effectiveOn:profitAgreement.effectiveOn,accepted:true}});
});

it.each(['foreground','resume'])('restores an unconfirmed original after %s revalidation, without another ticket or receipt claim',async mode=>{
 const {p,tap,show,model,hide}=await supplementFlow({awaitingOrderId:transferId});
 await tap('next');await tap('start');
 show.mock.calls[0]![0].success({});await flush();expect(p.data.selected.receive).toBe(false);
 if(mode==='resume'){
  hide();p.onShow();await flush();
 }else{
  await vi.advanceTimersByTimeAsync(29999);expect(p.data.selected.receive).toBe(false);
  await vi.advanceTimersByTimeAsync(5001);
 }
 expect(p.data.selected).toMatchObject({receive:true,profit:{label:'补发待收款',paidAt:''}});
 expect(model.ticket).toHaveBeenCalledOnce();expect(show).toHaveBeenCalledOnce();expect(m.command).not.toHaveBeenCalled();
});

it('removes an expired receipt on a targeted check without applying, reusing a ticket or marking receipt',async()=>{
 const {p,tap,model,show}=await supplementFlow({awaitingOrderId:transferId});
 model.orders[0].profitSharing.transferDeadline=new Date(Date.now()+151000).toISOString();
 await tap('next');expect(p.data.selected.receive).toBe(true);
 await vi.advanceTimersByTimeAsync(151500);
 expect(p.data.selected).toMatchObject({receive:false,profit:{awaiting:false,paidAt:''}});
 await tap('start');expect(model.ticket).not.toHaveBeenCalled();
 expect(m.command).not.toHaveBeenCalled();expect(show).not.toHaveBeenCalled();
});

it('distinguishes the current and original terms without giving an early claim instruction or new entry',async()=>{
 const {readFile}=await import('node:fs/promises');
 const page=await readFile('apps/miniprogram/pages/sharing-officer/index.wxml','utf8');
 const detail=await readFile('apps/miniprogram/pages/commission/components/officer-supplement/index.wxml','utf8');
 expect(page).toContain('新单确认收货即可提取');
 expect(page).toContain("wallet.supplement?'，补发订单收货满 7 天可提'");
 expect(page).toContain('售后处理中暂停提取。未申请不会到账');
 expect(page.match(/bindtap="requestAllProfit"/g)).toHaveLength(1);
 expect(detail).toContain('!order.receipt&&order.releaseDays>0');
 expect(detail).toContain('买家确认收货后需等待 {{order.releaseDays}} 天');
 expect(detail).not.toMatch(/立即申请|立即提取|policy.releaseDays|刷新/);
});

it('removes visible earnings, QR assets and order details when the session is revoked, even before a refresh finishes',async()=>{
 const {recordSessionRejection,requestEnvironment}=await import('../../apps/miniprogram/services/session-rejection');
 const stale=deferred();m.read.mockReturnValueOnce(stale.promise);
 const p=await mount('consumer');p.onShow();await flush();
 p.setData({wallet:approvedReview,items:[{id:'order'}],selected:{id:'order'},history:[{id:'private-history'}],
  memberId:owner,share:{path:'private'},assets:{qr:'private'},hasDashboard:true,sheet:'detail',requestingAll:true,busy:true});
 const token=m.token,revision=m.context,environment=requestEnvironment();
 m.token='';m.context++;
 recordSessionRejection({token,environment,revision,mayRedirect:false});await flush();
 expect(p.data).toMatchObject({wallet:null,items:[],selected:null,memberId:'',history:[],hasDashboard:false,requestingAll:false,busy:false,loading:false,assets:null,share:null,sheet:''});
 expect(p.data.error).toContain('登录');
 expect(wx.navigateTo).not.toHaveBeenCalled();
 stale.resolve(approvedReview);await flush();
 expect(p.data.wallet).toBeNull();expect(p.data.selected).toBeNull();
 p.onHide();
});

it('does not apply an old rejection after the sharing page switches owner',async()=>{
 const {recordSessionRejection,requestEnvironment}=await import('../../apps/miniprogram/services/session-rejection');
 const p=await mount('consumer');m.read.mockResolvedValue(wallet);p.onShow();await flush();
 const token=m.token,revision=m.context,environment=requestEnvironment();
 m.token='';m.context++;recordSessionRejection({token,environment,revision,mayRedirect:false});
 p.onHide();m.token='new-owner';p.onShow();await flush();
 expect(p.data.wallet).not.toBeNull();expect(p.data.error).toBe('');
 p.onHide();
});

it('removes points from previously loaded customers after point-reading authority is withdrawn',async()=>{
 const list={...response,officer:{...officer,availablePoints:92},items:[{...customer,availablePoints:750}],hasMore:true,nextCursor:'more'};
 m.read.mockResolvedValueOnce(list);
 const panel=await customerManager(officer.id);
 expect(panel.data.items[0].points).toBe('750');
 m.read.mockResolvedValueOnce({...response,items:[recipient]});
 await panel.load(true);
 expect(panel.data.items.map((x:any)=>[x.id,x.points])).toEqual([[customer.id,''],[recipient.id,'']]);
 expect(panel.data.officer.points).toBe('');
 expect(m.command).not.toHaveBeenCalled();
 panel.detached();
});
