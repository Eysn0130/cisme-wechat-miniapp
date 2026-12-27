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
afterEach(()=>{page?.stopTransferTimer?.();page?.stopAgreementTimers?.();page?.stopReviewPolling?.();page?.stopReviewApproval?.();vi.useRealTimers();});

it('shows the agreement before qualification and uses the same main action for the scoped purchase',async()=>{
 vi.useFakeTimers();
 const pending={...wallet,canApply:false,qualification:{met:false},applicationAgreement:agreement};
 m.read.mockResolvedValue(pending);
 const p=await mount('consumer');
 p.onShow();await flush();
 expect(p.data.qualificationPurchaseNeeded).toBe(true);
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
it('clears private finance and payee data when the management page hides',async()=>{
 m.read.mockResolvedValue({memberId:owner,scope:{finance:true,manage:true},policy:wallet.policy,items:[{memberId:owner,displayName:'合成分享官',state:'active'}],hasMore:false,nextCursor:null});
 const p=await mount('admin');p.onShow();await flush();p.setData({payee:{legalName:'合成姓名',account:'SYNTHETIC-ACCOUNT'},reference:'SYNTHETIC-REF',sourceOrders:[{id:owner}],history:[{amount:100}]});p.onHide();
 expect(p.data.payee).toBeNull();expect(p.data.items).toEqual([]);expect(p.data.history).toEqual([]);expect(p.data.scope).toBeNull();expect(p.data.reference).toBe('');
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
  {...order,id:'await-shipment',fulfillmentState:'unshipped'},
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
 expect(p.data.items[1]).toMatchObject({variant:'100mL',image:'/pages/sharing-officer/assets/product2-share.jpg',quantity:1,cash:'298.00'});
 m.read.mockResolvedValue({...reviewWallet,metrics:{...reviewWallet.metrics,pendingCents:2980}});
 p.changeTab({detail:{value:'overview'}});await flush();
 expect(p.data.metrics).toMatchObject({pendingDisplay:'119.20',pendingCents:'29.80'});
 m.read.mockResolvedValue({...approvedReview,metrics:{...approvedReview.metrics,pendingCents:11920,attributionReviewCents:0}});
 await p.load();
 expect(p.data.metrics).toMatchObject({pendingDisplay:'119.20',attributionReviewCents:'0.00'});
 expect(m.command).not.toHaveBeenCalled();
});

it('shares the displayed promotion image and opens the public product for Timeline sharing',async()=>{
 const code='aigerong-scalp-repair-essence-100';
 const image=null;
 const shareId='a'.repeat(32),path=`/pages/product/index?id=${code}&officer_share=${shareId}`;
 m.catalog.mockResolvedValue({items:[{code,image,name:'合成头皮精华',price:29800}],nextCursor:null});
 m.read.mockImplementation(async(request:any)=>request?.path==='/v1/me/sharing-officer/share-assets'
  ?{qrPngBase64:'synthetic'}:approvedReview);
 m.command.mockResolvedValue({shareId,path});
 const p=await mount('consumer');p.onShow();await flush();
 const cover=p.data.products[0].displayImage;
 expect(cover).toBe('/pages/sharing-officer/assets/product2-share.jpg');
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
const transferTicket={mchId:'1230000000',appId:'wx-synthetic-app',package:'opaque-local-only'};
const transferPath='/v1/me/sharing-officer/orders/'+transferId+'/transfer-confirmation';
async function transferPage(ticket:any=transferTicket,attrs:Record<string,unknown>={}){
 const row={id:transferId,orderStatus:'paid',productName:'合成历史订单',basisPoints:3000,cashMerchandiseCents:29800,
  orderedAt:'2026-11-10T02:00:00Z',profitSharing:{...profitExample,state:'awaiting_confirmation',paidAt:null,
   transferDeadline:'2099-12-25T13:59:00Z',channel:'merchant_transfer',canConfirm:true,...attrs}};
 const model={row};
 m.read.mockImplementation(async(_page:any,path:string)=>{
  if(path===transferPath)return ticket;
  if(path.includes('/orders?'))return {items:[model.row]};
  if(path.includes('/orders/'))return {order:model.row,items:[]};
  return {...approvedReview,policy:{...wallet.policy,wechatOfficerTransfer:true},awaitingTransferOrderId:transferId};
 });
 Object.assign(wx,{canIUse:vi.fn(()=>true),getAccountInfoSync:()=>({miniProgram:{appId:transferTicket.appId}}),requestMerchantTransfer:vi.fn()});
 const p=await mount('consumer');p.onShow();await flush();await p.openPendingTransfer();
 return {p,model};
}

it('loads the owner’s next expiring transfer across month filters and trusts only a fresh order result',async()=>{
 const {p,model}=await transferPage();
 expect(m.read).toHaveBeenCalledWith(p,'/v1/me/sharing-officer/orders?view=timeline&id='+transferId+'&limit=1');
 expect(p.data).toMatchObject({transferAllowed:true,sheet:'detail',selected:{deadline:'2099-12-25 21:59',profit:{label:'待确认收款',amountLabel:'待收'}}});
 await Promise.all([p.confirmTransfer(),p.confirmTransfer()]);
 expect(wx.requestMerchantTransfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(transferTicket));
 expect(m.read.mock.calls.filter(call=>call[1]===transferPath)).toHaveLength(1);
 expect(JSON.stringify(p.data)).not.toContain(transferTicket.package);
 expect(wx.setStorageSync).not.toHaveBeenCalled();
 const args=vi.mocked(wx.requestMerchantTransfer).mock.calls[0]![0];
 Object.assign(model.row.profitSharing,{state:'processing',canConfirm:false});
 args.success?.({errMsg:'requestMerchantTransfer:ok'});args.complete?.({errMsg:'requestMerchantTransfer:ok'});await flush();
 expect(p.data).toMatchObject({busy:false,transferAllowed:false,selected:{profit:{label:'微信转账中',paidAt:''}}});
 expect(m.command).not.toHaveBeenCalled();
 Object.assign(model.row.profitSharing,{state:'paid',paidAt:'2026-12-26T02:03:00Z'});
 await p.refreshTransfer();
 expect(p.data.selected.profit).toMatchObject({label:'零钱已到账',paidAt:'2026-12-26 10:03'});
});

it('refreshes on native cancellation and never retries or records a payment on behalf of the user',async()=>{
 const {p}=await transferPage();await p.confirmTransfer();
 const args=vi.mocked(wx.requestMerchantTransfer).mock.calls[0]![0];
 args.fail?.({errMsg:'cancel'});args.complete?.({errMsg:'cancel'});await flush();
 expect(p.data).toMatchObject({busy:false,transferAllowed:true,transferNotice:expect.stringContaining('取消')});
 expect(p.data.selected.profit.paidAt).toBe('');
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);expect(m.command).not.toHaveBeenCalled();
 p.close();await flush();expect(p.data.transferNotice).toBe('');
});

it('retains only the order ID across native interruption and never relaunches confirmation automatically',async()=>{
 const {p,model}=await transferPage();await p.confirmTransfer();
 const args=vi.mocked(wx.requestMerchantTransfer).mock.calls[0]![0];
 p.onHide();expect(p.data).toMatchObject({selected:null,transferAllowed:false,busy:false});
 expect(p.resumeTransfer).toBe(transferId);
 Object.assign(model.row.profitSharing,{state:'review',canConfirm:false});
 p.onShow();await flush();args.success?.({errMsg:'requestMerchantTransfer:ok'});await flush();
 expect(p.data).toMatchObject({sheet:'detail',selected:{id:transferId,profit:{label:'转账待核对'}},transferAllowed:false});
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);
 p.onHide();m.token='another-member';m.read.mockResolvedValue(approvedReview);p.onShow();await flush();
 expect(p.data.selected).toBeNull();expect(p.resumeTransfer).toBe('');
});

it('does not call WeChat when the credential arrives after hide, the app differs or the SDK is unavailable',async()=>{
 const q=deferred();const {p}=await transferPage(q.promise);
 Object.assign(wx,{canIUse:()=>false});
 await p.confirmTransfer();
 expect(p.data.transferNotice).toContain('更新微信');
 expect(m.read.mock.calls.some(c=>c[1]===transferPath)).toBe(false);
 Object.assign(wx,{canIUse:()=>true});
 const task=p.confirmTransfer();p.onHide();q.resolve(transferTicket);await task;
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});
it.each([{appId:'wrong'},{mchId:''},{package:''},{package:' '.repeat(4)}])('refuses a malformed confirmation ticket %j',async bad=>{
 const {p}=await transferPage({...transferTicket,...bad});await p.confirmTransfer();await flush();
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();expect(p.data.transferNotice).toContain('刷新');
 expect(JSON.stringify(p.data)).not.toContain(transferTicket.package);
});

it.each([{canConfirm:false},{state:'processing'},{transferDeadline:'2001-01-01T01:01:00Z'},{transferDeadline:null},{transferDeadline:'invalid'},{netCents:0}])('will not fetch a credential for ineligible transfer %j',async attrs=>{
 const {p}=await transferPage(transferTicket,attrs);await p.confirmTransfer();
 expect(p.data.transferAllowed).toBe(false);
 expect(m.read.mock.calls.some(call=>call[1]===transferPath)).toBe(false);
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});
it('retires an open collection action at the deadline without manufacturing a wallet receipt',async()=>{
 vi.useFakeTimers();
 const {p}=await transferPage(transferTicket,{transferDeadline:new Date(Date.now()+1_000).toISOString()});
 expect(p.data.transferAllowed).toBe(true);
 await vi.advanceTimersByTimeAsync(1_000);
 expect(p.data).toMatchObject({transferAllowed:false,selected:{profit:{awaiting:false,label:'已过确认期限',paidAt:''}}});
 await p.confirmTransfer();
 expect(m.read.mock.calls.some(call=>call[1]===transferPath)).toBe(false);
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});

it('refuses a credential delivered after the confirmation deadline while the request was in progress',async()=>{
 vi.useFakeTimers();
 const ticket=deferred();
 const {p}=await transferPage(ticket.promise,{transferDeadline:new Date(Date.now()+1_000).toISOString()});
 const task=p.confirmTransfer();await vi.advanceTimersByTimeAsync(1_000);
 ticket.resolve(transferTicket);await task;await flush();
 expect(p.data).toMatchObject({busy:false,transferAllowed:false,selected:{profit:{awaiting:false,paidAt:''}}});
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});

it('drops a late credential after a timeout and never interrupts a newer native attempt',async()=>{
 vi.useFakeTimers();
 const ticket=deferred();const {p}=await transferPage(ticket.promise);
 const first=p.confirmTransfer();await vi.advanceTimersByTimeAsync(15_000);
 expect(p.data).toMatchObject({busy:false,transferAllowed:true,transferNotice:expect.stringContaining('超时')});
 m.read.mockResolvedValueOnce(transferTicket);
 await p.confirmTransfer();
 ticket.resolve(transferTicket);await first;await flush();
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);
 expect(p.data.busy).toBe(true);
 expect(JSON.stringify(p.data)).not.toContain(transferTicket.package);
});

it('does not let an older detail response re-enable a receipt after closing and reopening the same order',async()=>{
 const {p,model}=await transferPage();
 p.close();await flush();p.changeTab({detail:{value:'orders'}});await flush();
 const first=deferred(),open=()=>p.detail({currentTarget:{dataset:{id:transferId}}});
 m.read.mockReturnValueOnce(first.promise);
 const pending=open();p.close();
 m.read.mockResolvedValueOnce({order:{...model.row,profitSharing:{...model.row.profitSharing,state:'paid',paidAt:profitExample.paidAt}},items:[]});
 await open();first.resolve({order:model.row,items:[]});await pending;
 expect(p.data).toMatchObject({historyLoading:false,transferAllowed:false,selected:{profit:{label:'零钱已到账'}}});
 await p.confirmTransfer();
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});

it('reopens the original transfer on a repeated show, with no second launch or dependency on campaign products',async()=>{
 vi.useFakeTimers();const {p,model}=await transferPage();
 await p.confirmTransfer();const first=vi.mocked(wx.requestMerchantTransfer).mock.calls[0]![0];
 const before=m.catalog.mock.calls.length;
 Object.assign(model.row.profitSharing,{state:'processing',canConfirm:false});
 p.onShow();await flush();
 first.fail?.({errMsg:'cancel'});await vi.advanceTimersByTimeAsync(60_000);
 expect(p.data).toMatchObject({sheet:'detail',busy:false,transferAllowed:false,transferNotice:'',selected:{profit:{label:'微信转账中'}}});
 expect(m.catalog).toHaveBeenCalledTimes(before);
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);
});

it('allows only fresh transfer order data to re-enable the action after a failed confirmation refresh',async()=>{
 const {p}=await transferPage();await p.confirmTransfer();
 m.read.mockRejectedValueOnce({status:503});
 vi.mocked(wx.requestMerchantTransfer).mock.calls[0]![0].complete?.({errMsg:'unknown'});await flush();
 expect(p.data.transferAllowed).toBe(false);await p.confirmTransfer();
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);
 await p.refreshTransfer();expect(p.data.transferAllowed).toBe(true);
});

it('recovers the owner’s action if the native application never returns a callback',async()=>{
 vi.useFakeTimers();
 const {p}=await transferPage();await p.confirmTransfer();expect(p.data.busy).toBe(true);
 await vi.advanceTimersByTimeAsync(60_000);
 expect(p.data).toMatchObject({busy:false,transferAllowed:true,selected:{profit:{label:'待确认收款'}}});
 expect(wx.requestMerchantTransfer).toHaveBeenCalledTimes(1);
 expect(m.read.mock.calls.filter(call=>call[1]===transferPath)).toHaveLength(1);
});

it('ignores an otherwise valid receipt ticket after the session changes',async()=>{
 const q=deferred();const {p}=await transferPage(q.promise);
 const task=p.confirmTransfer();m.token='replacement';q.resolve(transferTicket);await task;
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
 expect(JSON.stringify(p.data)).not.toContain(transferTicket.package);
});

it('does not launch a transfer using a stale list flag if the detail is missing or belongs to another order',async()=>{
 const {p,model}=await transferPage();m.read.mockResolvedValueOnce({items:[],order:{...model.row,id:owner}});
 await p.refreshTransfer();await p.confirmTransfer();
 expect(p.data.transferAllowed).toBe(false);
 expect(wx.requestMerchantTransfer).not.toHaveBeenCalled();
});

it('keeps management orders read-only for a transfer awaiting the owner',async()=>{
 m.read.mockResolvedValue({memberId:owner,scope:{finance:true},items:[]});
 const p=await mount('admin');p.onShow();await flush();
 expect(p.confirmTransfer).toBeUndefined();
 p.setData({sheet:'order',selected:{id:transferId,profit:{transfer:true},profitSharing:{channel:'merchant_transfer',canRetry:true}}});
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
 expect(p.data).toMatchObject({busy:false,error:'协议有更新',agreementChecked:false,agreement:{version:'V2.0.5'}});
 await p.operate(confirmProfit);
 expect(m.command).toHaveBeenCalledTimes(1);
});

it('shows net after offsets only on a confirmed WeChat receipt and distinguishes unverified outcomes',async()=>{
 const {officerProfit,officerOrderStatus}=await import('../../apps/miniprogram/services/sharing-officer');
 expect(officerProfit(null)).toBeNull();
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

it.each(['consumer','admin'] as const)('keeps WeChat payment and legacy bills distinct in the %s order view',async kind=>{
 const order={id:'one',orderNumber:'CM20261201ABCDEF123456',orderStatus:'paid',basisPoints:3000,
  cashMerchandiseCents:29800,productName:'合成商品',skuLabel:'100mL'};
 const items=[{...order,profitSharing:profitExample},{...order,id:'two',settledCents:8940}];
 m.read.mockImplementation(async(_page:any,path:string)=>path.includes('/orders?')||path.includes('section=orders')
  ?{items,memberId:owner,scope:{finance:true}}:kind==='admin'?{items:[],memberId:owner,scope:{finance:true}}:profitWallet);
 const p=await mount(kind);p.onShow();await flush();
 p.changeTab({detail:{value:'orders'}});await flush();
 expect(p.data.items[0]).toMatchObject({profit:{net:'70.46',tax:'8.94',amountLabel:'实收'},label:'零钱已到账'});
 expect(p.data.items[1]).toMatchObject({profit:null,label:'已结算'});
 expect(p.data.tabs.find((t:any)=>['settlements','batches'].includes(t.id)).label).toBe('历史月结');
 if(kind==='admin'){
  p.selectLine({currentTarget:{dataset:{id:'one'}}});expect(p.data.sheet).toBe('');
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
 const selected={id:'one',profitSharing:{state:'review',canRetry:true}};
 const action={currentTarget:{dataset:{action:'retry_profit'}}};
 const p=await mount('admin');
 m.read.mockResolvedValue({items:[],scope:{finance:true},memberId:owner});p.onShow();await flush();
 p.setData({sheet:'order',selected,scope:{finance:false}});
 await p.operate(action);
 p.setData({scope:{finance:true},selected:{id:'one',profitSharing:{state:'review'}}});
 await p.operate(action);expect(wx.showModal).not.toHaveBeenCalled();
 p.setData({selected});vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:false,cancel:true});
 await p.operate(action);expect(m.command).not.toHaveBeenCalled();
 expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({content:expect.stringContaining('符合条件时自动分账')}));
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
  {id:'same',orderedAt:'2026-12-01T16:00:00Z',paidAt:'2026-12-01T16:01:00Z',paidCents:100,lines:[]},
  {id:'earlier',orderedAt:'2026-12-01T15:59:00Z',paidAt:'2026-12-01T16:02:00Z',paidCents:200,lines:[]}
 ]});
 await p.purchases();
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
 expect(officerHistoryRow({kind:'refund_record',merchandiseCents:10000})).toMatchObject({label:'已退商品款',amount:'100.00'});
 expect(officerHistoryRow({kind:'refund_reversal',amountCents:-3000})).toMatchObject({label:'佣金冲回',amount:'-30.00'});
 const paid={cashMerchandiseCents:29800,orderStatus:'paid',refundedMerchandiseCents:10000,availableCents:5940};
 expect(officerOrderStatus({...paid,disputed:true})).toBe('售后处理中');
 expect(officerOrderStatus(paid)).toBe('可结算');
 expect(officerOrderStatus({...paid,refundedMerchandiseCents:29800,availableCents:0})).toBe('已退款');
});

it('shows cash offsets separately from tax and never labels untouched orders as refunded',async()=>{
 const {officerSettlement,officerOrderStatus,officerHistoryRow}=await import('../../apps/miniprogram/services/sharing-officer');
 const row={state:'paid',offsetCents:3000,netCents:0,carryCents:1000,offsets:[{orderId:'one',amountCents:3000}]};
 expect(officerSettlement(row)).toMatchObject({label:'已结清',offset:'30.00',carry:'10.00',offsets:[{amount:'30.00'}]});
 expect(officerSettlement({state:'unknown'}).label).toBe('结果待查');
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
 expect(p.data.items.map((v:any)=>v.label)).toEqual(['待发货','待收货','历史待核对']);
 for(const item of p.data.items)expect(item).toMatchObject({legacyGross:'¥20.00',profit:null});
 const {legacyGross}=await import('../../apps/miniprogram/services/sharing-officer');
 expect(legacyGross({...order,profitSharing:profitExample})).toBe('');
 expect(legacyGross({...order,legacyWechatPending:false})).toBe('');
 expect(legacyGross({...order,legacyUnpaidGrossCents:undefined})).toBe('待核对');
});

it.each([{}, {bankPayoutRetired:true}, {bankPayoutRetired:true,wechatProfitSharing:true}])('does not start or authorize bank payouts with policy %j',async policy=>{
 m.read.mockResolvedValue({memberId:owner,items:[],scope:{finance:true},policy});
 const p=await mount('admin');p.onShow();await flush();
 expect(p.data.bankActions).toBe(false);
 p.setData({sheet:'line',selected:{id:'old',state:'reviewed',version:1,netCents:100}});
 p.editLine({currentTarget:{dataset:{edit:'tax'}}});expect(p.data.lineEdit).toBe('');
 for(const action of ['prepare_month','review_line','begin_payment','record_payment'])await p.operate({currentTarget:{dataset:{action}}});
 expect(m.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
 p.setData({selected:{id:'old',state:'paying',operator:true,netCents:100}});
 m.read.mockClear();await p.readPayee();expect(m.read).not.toHaveBeenCalled();
});

it('allows cancellation of a historical unlocked reservation but never restarts a bank payout',async()=>{
 const {officerSettlement}=await import('../../apps/miniprogram/services/sharing-officer');
 const line={id:'old',state:'reviewed',version:2,netCents:100,paymentWindow:{start:'2026-12-10',end:'2026-12-15'}};
 expect(officerSettlement(line)).not.toHaveProperty('window');
 m.read.mockResolvedValue({memberId:owner,items:[],scope:{finance:true},policy:{bankPayoutRetired:true}});
 const p=await mount('admin');p.onShow();await flush();
 p.setData({sheet:'line',selected:line,reason:'核实未付'});
 vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});m.command.mockResolvedValue({});
 await p.operate({currentTarget:{dataset:{action:'void_line'}}});
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'void_line',{lineId:'old',expectedVersion:2,reason:'核实未付'},true);
});

it('retains a locked bank payment as evidence only, and permits verification of an actual completed wire',async()=>{
 m.read.mockResolvedValue({memberId:owner,items:[],scope:{finance:true},policy:{bankPayoutRetired:true}});
 const p=await mount('admin');p.onShow();await flush();
 p.setData({sheet:'line',selected:{id:'old',state:'unknown',version:2,netCents:1100},wireAmount:'11.00',
  reference:'DEMO-123',paymentNote:'已核实历史凭证',paidAt:'2026-12-14 10:10'});
 vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});m.command.mockResolvedValue({});
 await p.operate({currentTarget:{dataset:{action:'record_payment'}}});
 expect(m.command).toHaveBeenCalledExactlyOnceWith(owner,'record_payment',expect.objectContaining({
  lineId:'old',netCents:1100,paidConfirmed:true,paymentReference:'DEMO-123'}),true);
});

it('opens compact bills with optional details closed and resets finance forms on row changes',async()=>{
 const {officerSettlement}=await import('../../apps/miniprogram/services/sharing-officer');
 const row={id:'one',state:'reviewed',period:'2026-11',taxCents:0,tax:'0.00',offsetCents:2000,carryCents:1000};
 expect(officerSettlement(row)).toMatchObject({month:'2026年11月结算',offset:'20.00',carry:'10.00'});
 const p=await mount('admin');
 p.setData({items:[row],pending:null,busy:false,bankActions:true});
 const choose=()=>p.selectLine({currentTarget:{dataset:{id:row.id}}});
 choose();
 expect(p.data).toMatchObject({offsetOpen:false,lineEdit:'',sheet:'line'});
 p.toggleOffsets();
 p.editLine({currentTarget:{dataset:{edit:'tax'}}});
 expect(p.data).toMatchObject({offsetOpen:true,lineEdit:'tax'});
 p.editLine({currentTarget:{dataset:{edit:'void'}}});
 expect(p.data.lineEdit).toBe('void');
 choose();
 expect(p.data).toMatchObject({offsetOpen:false,lineEdit:'',wireAmount:'',reason:''});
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
