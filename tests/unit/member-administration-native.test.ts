import {beforeEach,afterEach,it,expect,vi} from 'vitest';
const m=vi.hoisted(()=>({read:vi.fn(),request:vi.fn(),avatar:vi.fn(),token:'operator-a',revision:0}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,request:m.request,registerPrivateExport:()=>vi.fn()}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({pageRead:m.read,cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/member-avatar',()=>({localMemberAvatar:m.avatar}));
vi.mock('../../apps/miniprogram/services/layout',()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>m.revision}));
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const scope={profile:true,contact:true,care:true,orders:true,points:true,rewards:true,issueRewards:true,administrators:false,sharing:true,commission:true,finance:true,support:true,privacy:true,manage:true,export:true};
const row={id,displayName:'会员甲',cardNumber:'No. 00028',avatar:null,accountStatus:'active',onboarding:'complete',createdAt:'2026-11-14T00:00:00Z',phoneMasked:'138****0000',points:{available:850,frozen:20,reserved:10,debt:0},commerce:{paidOrderCount:2,netCents:39600},activity:{careDays:7,publicPosts:1,streak:7},rewards:{availableCoupons:1,unclaimedRewards:1},sharing:{state:'active'}};
const flush=async()=>{for(let i=0;i<40;i++)await Promise.resolve();};
let page:any,component:any;
function deferred(){let resolve!:(v:any)=>void;return {promise:new Promise<any>(r=>resolve=r),resolve:(v:any)=>resolve(v)};}
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();m.token='operator-a';m.revision=0;m.avatar.mockImplementation(async(data:string|null,revision:string|null)=>data&&revision?'/synthetic/local-avatar.jpg':'/assets/icons/user-circle-plum.svg');vi.stubGlobal('getApp',()=>({globalData:{sessionToken:m.token,apiBaseUrl:'https://staging-api.cisme.cn'}}));vi.stubGlobal('wx',{stopPullDownRefresh:vi.fn(),navigateTo:vi.fn(),showToast:vi.fn(),showActionSheet:vi.fn(),showModal:vi.fn(),setClipboardData:vi.fn().mockResolvedValue({}),env:{USER_DATA_PATH:'/synthetic'},getFileSystemManager:()=>({unlinkSync:vi.fn()})});vi.stubGlobal('Page',(d:any)=>page={...d,data:structuredClone(d.data),setData(p:any){Object.assign(this.data,p);}});vi.stubGlobal('Component',(d:any)=>component={...d.methods,data:structuredClone(d.data),properties:{visible:true,active:true,memberId:id,full:false,initialTab:'overview',initialSection:'orders',initialDay:''},setData(p:any){Object.assign(this.data,p);},triggerEvent:vi.fn()});});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
async function list(){m.read.mockResolvedValue({scope,items:[row],total:1,nextCursor:null});await import('../../apps/miniprogram/pages/management-members/index');page.onShow();await flush();}
it('stops category reads after permission is revoked instead of exposing an active stale tab',async()=>{
 await list();m.read.mockRejectedValueOnce({status:403,title:'权限已变更'});await page.load(false,false);
 expect(page.data.scope).toBeNull();expect(page.data.items).toEqual([]);const count=m.read.mock.calls.length;
 page.changeView({detail:{value:'commerce'}});expect(m.read).toHaveBeenCalledTimes(count);expect(page.data.query.view).toBe('profile');
});
async function inspector(contact?:any){m.read.mockResolvedValue({member:row,scope,...(contact?{contact}:{})});await import('../../apps/miniprogram/pages/management-members/components/member-inspector/index');component.activate();await flush();}
it('keeps pending gross, settled tax reserves, actual receipts and refund duties distinct in member details',async()=>{
 await inspector();component.setData({tab:'business',section:'sharing'});
 const commission={pendingCents:2000,paymentHeldCents:500,attributionReviewCents:300,availableCents:800,
  settledCents:3000,settledTaxCents:300,settledNetCents:1900,outstandingRecoveryCents:220,recoveryCashCents:200,recoveryTaxCents:20};
 m.read.mockResolvedValueOnce({data:{commission}});
 await component.loadTab();
 expect(component.data.sharingRows.slice(5)).toEqual([
  {label:'待处理税前佣金',value:'¥23.00'},{label:'其中待财务审核',value:'¥3.00'},
  {label:'已解冻税前佣金',value:'¥8.00'},{label:'已结清税前佣金',value:'¥30.00'},
  {label:'相关税费（含预留）',value:'¥3.00'},{label:'累计到账',value:'¥19.00'},
  {label:'待抵扣',value:'¥2.00'},{label:'待核税',value:'¥0.20'}
 ]);
});
it('shows the confirmed referrer and first link owner in details without an order status',async()=>{
 await inspector();component.setData({tab:'business',section:'sharing'});
 m.read.mockResolvedValueOnce({data:{officer:null,relation:null,assignedReferrerName:'合成推荐人',linkSourceName:'合成链接分享官'}});
 await component.loadTab();
 expect(component.data.sharingRows).toEqual([{label:'本人资格',value:'未申请'},
   {label:'推荐人',value:'合成推荐人'},{label:'首次链接来源',value:'合成链接分享官'},
   {label:'当前有效归属',value:'暂无'},{label:'有效归属客户',value:'0'}]);
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 expect(recordView({kind:'audit',title:'sharing.bind_visit'}).title).toBe('记录分享链接访问');
});
it('uses the same confirmed name in both columns and identifies a link-only source',async()=>{
 await list();
 const sharing={state:'active',code:'CM1111111111',referrerName:'既有归属',linkSourceName:'链接主人'};
 const reply=(name:string)=>({scope,total:3,nextCursor:null,items:[
  {...row,sharing:{...sharing,assignedReferrerName:name}},
  {...row,id:other,displayName:'仅访问链接',sharing:{state:'none',linkSourceName:'链接主人'}},
  {...row,id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',displayName:'无分享记录',sharing:{state:'none'}},
 ]});
 m.read.mockResolvedValue(reply('会员乙'));
 await page.load();
 page.changeView({detail:{value:'sharing'}});
 expect(page.data.fields.map((field:any)=>field.label)).toEqual(['分享官','推荐人','本人资格']);
 const names=(index:number)=>page.data.items[index].cells.slice(0,2).map((cell:any)=>cell.value);
 const notes=(index:number)=>page.data.items[index].cells.slice(0,2).map((cell:any)=>cell.note);
 expect(page.data.items[0].displayName).toBe('会员甲');
 expect(names(0)).toEqual(['会员乙','会员乙']);
 expect(notes(0)).toEqual([undefined,undefined]);
 expect(names(1)).toEqual(['链接主人','链接主人']);
 expect(notes(1)).toEqual([undefined,undefined]);
 expect(names(2)).toEqual(['—','—']);
 m.read.mockResolvedValue(reply('乙的新昵称'));
 page.onPullDownRefresh();await flush();
 expect(names(0)).toEqual(['乙的新昵称','乙的新昵称']);
});
it('uses actual card identity and independent account/onboarding columns',async()=>{await list();expect(page.data.items[0]).toMatchObject({displayName:'会员甲',cardNumber:'No. 00028'});expect(page.data.fields.map((f:any)=>f.id)).toEqual(['points','orders','onboarding']);page.openFields();expect(page.data.fieldOptions.some((f:any)=>f.id==='account')).toBe(true);});
it('clears selection on a filter change and sends the complete applied query',async()=>{await list();page.toggleSelect();page.select({currentTarget:{dataset:{id}}});expect(page.data.selected).toEqual([id]);page.openFilter();page.setData({accountIndex:2,onboardingIndex:1});page.applyFilter();await flush();expect(page.data.selected).toEqual([]);expect(m.read.mock.calls.at(-1)![1].path).toContain('account=blocked');expect(m.read.mock.calls.at(-1)![1].path).toContain('onboarding=complete');});
it('drops a delayed previous search and a different operator’s result',async()=>{await list();const slow=deferred();m.read.mockReturnValueOnce(slow.promise);page.apply({...page.data.query,q:'old'});m.read.mockResolvedValue({scope,items:[{...row,id:other,displayName:'新结果'}],total:1,nextCursor:null});page.apply({...page.data.query,q:'new'});await flush();slow.resolve({scope,items:[row],total:1,nextCursor:null});await flush();expect(page.data.items[0].displayName).toBe('新结果');const lost=deferred();m.read.mockReturnValue(lost.promise);page.load();m.token='operator-b';lost.resolve({scope,items:[row],total:1,nextCursor:null});await flush();expect(page.data.items).toEqual([]);});
it('does not open a forged list identifier or a record outside the loaded subject',async()=>{await list();page.inspect({currentTarget:{dataset:{id:other}}});expect(page.data.inspectorVisible).toBe(false);page.inspect({currentTarget:{dataset:{id}}});expect(page.data.selectedMember).toBe(id);await inspector();component.openRecord({currentTarget:{dataset:{id:other}}});expect(wx.navigateTo).not.toHaveBeenCalled();});
it('tells an empty promotion list apart from a failed read and opens the exact attributed order',async()=>{
 await inspector();component.setData({tab:'business',section:'sharing-orders'});
 m.read.mockResolvedValueOnce({items:[]});
 await component.loadTab();
 expect(component.data.emptyLabel).toBe('暂无已核验付款的推广订单');
 expect(component.data.error).toBe('');
 m.read.mockResolvedValueOnce({});
 await component.loadTab();
 expect(component.data.error).toBe('未能读取该项记录，请重试');
 m.read.mockResolvedValueOnce({items:[{id:other,kind:'sharing_order',title:'合成商品',orderStatus:'paid',
  fulfillmentState:'unshipped',cashMerchandiseCents:29800,pendingCents:8940,source:{kind:'order',id:other},
  promotionSource:{kind:'sharing_order',id:other}}]});
 await component.loadTab();
 expect(component.data.records[0]).toMatchObject({stateLabel:'待发货',amount:'¥298.00'});
 component.openRecord({currentTarget:{dataset:{id:other}}});
 expect(wx.navigateTo).toHaveBeenLastCalledWith(expect.objectContaining({url:
  '/pages/management-sharing/index?memberId='+id+'&tab=orders&orderId='+other}));
});
it('restores target context without retaining hidden contact values',async()=>{
 await inspector({phone:'synthetic private phone'});expect(component.data.phoneText).toBe('synthetic private phone');component.deactivate();expect(component.data.phoneText).toBe('');expect(component.data.member).toBeNull();component.activate();await flush();expect(component.data.member.id).toBe(id);
});

it('shows authorized phone inline and copies with automatic server audit without a confirmation',async()=>{
 await inspector({phone:'+8613800000000'});expect(component.data.phoneText).toBe('+8613800000000');expect(wx.showModal).not.toHaveBeenCalled();m.request.mockResolvedValue({phone:'+8613800000000'});await component.copyContact('phone');expect(m.request).toHaveBeenCalledWith(expect.objectContaining({method:'POST',data:{kind:'phone'}}));expect(wx.setClipboardData).toHaveBeenCalledWith({data:'+8613800000000'});
});

it('opens the exact owned business source and clears previous subject details during a target switch',async()=>{await inspector();component.setData({records:[{id:'entry',source:{kind:'order',id:other}}]});component.openRecord({currentTarget:{dataset:{id:'entry'}}});expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management-order-detail/index?id='+other}));const pending=deferred();m.read.mockReturnValue(pending.promise);component.properties.memberId=other;component.activate();expect(component.data.records).toEqual([]);expect(component.data.member).toBeNull();pending.resolve({member:{...row,id:other},scope});await flush();expect(component.data.member.id).toBe(other);});

it('keeps exact phone input out of the query URL and uses the cancellable private read',async()=>{await list();m.request.mockResolvedValue({scope,items:[row],total:1,nextCursor:null});page.apply({...page.data.query,q:'13800000000'});await flush();expect(m.request).toHaveBeenCalledWith(expect.objectContaining({path:'/v1/management/users/search',method:'POST',data:expect.objectContaining({q:'13800000000'}),registerAbort:expect.any(Function)}));expect(m.read.mock.calls.every(([,o])=>!o.path.includes('13800000000'))).toBe(true);});

it('expands the same tab and business filter into the standalone detail route',async()=>{await inspector();component.setData({tab:'business',section:'care',day:'2026-11-14'});component.expand();expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management-members/detail/index?id='+id+'&tab=business&section=care&day=2026-11-14'}));});

it('recovers an invalidated page cursor by reloading the same filter without replaying the bad cursor',async()=>{await list();page.setData({nextCursor:'old-cursor'});m.read.mockRejectedValueOnce({code:'PAGE_CURSOR_INVALID'}).mockResolvedValue({scope,items:[row],total:1,nextCursor:null});await page.load(true);expect(page.data.error).toBe('');expect(page.data.loadingMore).toBe(false);expect(page.data.items).toHaveLength(1);expect(m.read.mock.calls.at(-1)![1].path).not.toContain('cursor=');});

it('renders a failed overview as a retryable error and clears sensitive fields on revoked authority',async()=>{await inspector();m.read.mockRejectedValueOnce({title:'合成服务暂不可用'});await component.load();expect(component.data.error).toBe('合成服务暂不可用');m.read.mockRejectedValueOnce({status:403,title:'权限已撤销'});await component.load();expect(component.data.member).toBeNull();expect(component.data.phoneText).toBe('');expect(component.data.error).toBe('权限已撤销');});

it('prepares the actual saved avatar through the native cache without Base64 in visible page data',async()=>{m.read.mockResolvedValue({scope,items:[{...row,avatar:'data:image/jpeg;base64,synthetic',avatarRevision:'a'.repeat(64)}],total:1,nextCursor:null});await import('../../apps/miniprogram/pages/management-members/index');page.onShow();await flush();expect(m.avatar).toHaveBeenCalledWith('data:image/jpeg;base64,synthetic','a'.repeat(64));expect(page.data.items[0].avatar).toBe('/synthetic/local-avatar.jpg');expect(JSON.stringify(page.data)).not.toContain('data:image/');});

it('does not copy a delayed address after closing the member detail',async()=>{
 await inspector();const pending=deferred();m.request.mockReturnValueOnce(pending.promise);const read=component.copyContact('address',other);component.deactivate();pending.resolve({address:{recipientName:'旧收件人',phone:'old-phone',detail:'旧地址'}});await read;expect(wx.setClipboardData).not.toHaveBeenCalled();expect(component.data.phoneText).toBe('');
});

it('keeps a new copy busy when the previous detail session response finishes',async()=>{
 await inspector();const first=deferred();m.request.mockReturnValueOnce(first.promise);const oldRead=component.copyContact('phone');component.deactivate();component.activate();await flush();const second=deferred();m.request.mockReturnValueOnce(second.promise);const newRead=component.copyContact('phone');first.resolve({phone:'old-phone'});await oldRead;expect(wx.setClipboardData).not.toHaveBeenCalled();expect(component.data.copyBusy).toBe(true);second.resolve({phone:'new-phone'});await newRead;expect(wx.setClipboardData).toHaveBeenCalledWith({data:'new-phone'});expect(component.data.copyBusy).toBe(false);
});

it('clears all derived private fields when the service permission is revoked',async()=>{
 await inspector();component.setData({sharingRows:[{label:'实付净额',value:'synthetic-private-value'}],profileRows:[{label:'档案',value:'synthetic-private-value'}],sectionData:{private:true}});
 m.read.mockRejectedValueOnce({status:403,title:'权限已撤销'});await component.load();
 expect(component.data.sharingRows).toEqual([]);expect(component.data.profileRows).toEqual([]);expect(component.data.sectionData).toBeNull();expect(component.data.metrics).toEqual([]);
});

it('offers activity issuance only when the server explicitly grants that operation',async()=>{
 await inspector();component.setData({scope:{...scope,issueRewards:false}});await component.management();
 expect(wx.showActionSheet).toHaveBeenLastCalledWith({itemList:['商业会员资格','分享官资格']});
 component.setData({scope:{...scope,issueRewards:true}});await component.management();
 expect(wx.showActionSheet).toHaveBeenLastCalledWith({itemList:['商业会员资格','分享官资格','分享领取链接']});
});

it('names a coupon occupied by an unpaid order without exposing a raw state code',async()=>{
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 expect(recordView({kind:'purchase_coupon',title:'体验专属正装券',state:'locked',amount:2000,threshold:19800}).stateLabel).toBe('订单占用');
});

it('switches authorized table lenses locally without repeating an identical database read',async()=>{
 await list();const count=m.read.mock.calls.length;for(const view of ['commerce','activity','assets','sharing','profile'])page.changeView({detail:{value:view}});
 expect(m.read.mock.calls).toHaveLength(count);expect(page.data.query.view).toBe('profile');expect(page.data.items).toHaveLength(1);
});
it('retains displayed rows during refresh and removes them on an explicit filter change',async()=>{
 await list();const pending=deferred();m.read.mockReturnValueOnce(pending.promise);const read=page.load(false,true);expect(page.data.items).toHaveLength(1);expect(page.data.resultReady).toBe(true);pending.resolve({scope,items:[{...row,points:{...row.points,available:851}}],total:1,nextCursor:null});await read;expect(page.data.items[0].points.available).toBe(851);const next=deferred();m.read.mockReturnValueOnce(next.promise);page.apply({...page.data.query,q:'different'});expect(page.data.items).toEqual([]);next.resolve({scope,items:[],total:0,nextCursor:null});await flush();
});

it('discards an export option answered after leaving or changing administrator',async()=>{
 await list();
 const picker=deferred();
 (wx.showActionSheet as any).mockReturnValueOnce(picker.promise);
 const pending=page.exportUsers();
 expect(page.data.exporting).toBe(true);
 await page.exportUsers();
 expect(wx.showActionSheet).toHaveBeenCalledTimes(1);
 page.onHide();m.token='operator-b';page.onShow();await flush();
 picker.resolve({tapIndex:0});await pending;
 expect(page.data.exporting).toBe(false);
 expect(m.request).not.toHaveBeenCalled();
});

const roleData={version:'a'.repeat(64),rootOwner:false,requiredCapabilities:[],capabilities:[],groups:[{label:'用户',items:[{capability:'member.profile.read',label:'用户资料'},{capability:'member.contact.read',label:'联系资料'}]}]};
it('opens administrator settings only for a server-approved root and keeps root ownership protected',async()=>{
 await inspector();const count=m.read.mock.calls.length;await component.openAdministrator();expect(m.read).toHaveBeenCalledTimes(count);expect(component.data.roleSheet).toBe(false);
 component.setData({scope:{...scope,administrators:true}});m.read.mockResolvedValueOnce({...roleData,rootOwner:true,requiredCapabilities:['member.profile.read'],capabilities:['member.profile.read'],groups:[{label:'用户',items:[{capability:'member.profile.read',label:'用户资料',fixed:true}]}]});await component.openAdministrator();component.toggleAdministratorCapability({currentTarget:{dataset:{capability:'member.profile.read'}}});component.clearAdministratorCapabilities();expect(component.data.roleSelected).toEqual(['member.profile.read']);
});
it('drops a closed administrator sheet response after reopening the same member',async()=>{
 await inspector();component.setData({scope:{...scope,administrators:true}});const first=deferred();m.read.mockReturnValueOnce(first.promise);const old=component.openAdministrator();component.closeAdministrator();m.read.mockResolvedValueOnce({...roleData,version:'b'.repeat(64)});await component.openAdministrator();first.resolve(roleData);await old;expect(component.data.roleVersion).toBe('b'.repeat(64));
});
it('retries an ambiguous administrator save with the exact same operation and cannot edit its pending payload',async()=>{
 await inspector();component.setData({scope:{...scope,administrators:true}});m.read.mockResolvedValueOnce(roleData);await component.openAdministrator();m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT',title:'暂未确认'});await component.saveAdministrator();
 expect(component.data.roleLocked).toBe(true);component.toggleAdministratorCapability({currentTarget:{dataset:{capability:'member.contact.read'}}});expect(component.data.roleSelected).toEqual(['member.profile.read']);
 m.request.mockResolvedValueOnce({capabilities:['member.profile.read'],version:'b'.repeat(64)});await component.saveAdministrator();const calls=m.request.mock.calls;expect(calls[0]![0].idempotencyKey).toBe(calls[1]![0].idempotencyKey);expect(calls[0]![0].data).toEqual(calls[1]![0].data);expect(component.data.roleSheet).toBe(false);
});

it('keeps selected duties usable and removes dependent duties when their prerequisite is unchecked',async()=>{
 const {administratorSelection}=await import('../../apps/miniprogram/pages/management-members/service');const groups=[{items:[{capability:'support.read',requires:[]},{capability:'support.reply',requires:['support.read']}]}];
 expect(administratorSelection(groups,['support.reply'])).toEqual(['support.read','support.reply']);expect(administratorSelection(groups,['support.reply'],'support.read')).toEqual([]);
});

it('separates available coupons and claims and scopes product cards to their source',async()=>{
 await inspector();
 expect(component.data.metrics.find((m:any)=>m.section==='vouchers').value).toBe('1');
 expect(component.data.facts).toContainEqual({label:'待领取奖励',value:'1 份'});
 expect(component.data.shortcuts.map((s:any)=>s.id)).not.toContain('orders');
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 const order=recordView({kind:'order',state:'pending_payment',amountCents:29800,verifiedPayment:false,lines:[
  {productCode:'aigerong-scalp-repair-essence-100',image:'/assets/commerce/product1-glass-v4b.jpg',productName:'精华',skuLabel:'精华 100mL',quantity:2}
 ]});
 expect(order).toMatchObject({amountLabel:'待付',products:[{photo:'/pages/management-members/assets/order-product-2.jpg',spec:'100mL · × 2'}]});
 expect(recordView({kind:'sharing_order',attributionReviewPending:true,attributionReviewCents:8940,pendingCents:0}).details).toContain('待处理税前佣金 ¥89.40');
 const legacy=recordView({kind:'sharing_order',fulfillmentState:'received',orderStatus:'paid',cashMerchandiseCents:29800,
  refundedMerchandiseCents:3000,legacyWechatPending:true,legacyUnpaidGrossCents:5040,settledCents:2000,paymentHeldCents:1000});
 expect(legacy).toMatchObject({amountLabel:'退款后实付',amount:'¥268.00',stateLabel:'待核对'});
 expect(legacy.details).toEqual(['已收货','原单不支持微信分账','未预占税前佣金 ¥50.40','已退商品款 ¥30.00','已结清税前佣金 ¥20.00','预占税前佣金 ¥10.00']);
 expect(recordView({kind:'order',paidCents:29800,refundedCents:3000}).amount).toBe('¥298.00');
});

it('shows a single payment status and a verified receipt time even alongside an aftersale',async()=>{
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 const profitSharing={channel:'profit_sharing',state:'paid',grossCents:8940,taxCents:894,offsetCents:1000,
  netCents:7046,paidAt:'2026-12-26T20:03:00Z'};
 const order={kind:'sharing_order',orderStatus:'paid',cashMerchandiseCents:29800,fulfillmentState:'received',profitSharing};
 const view=recordView(order);
 expect(view.stateLabel).toBe('零钱已到账');
 expect(view.details).toEqual(['已收货','税前 ¥89.40','预留税费 ¥8.94','抵扣 ¥10.00','实收 ¥70.46','到账 2026-12-27 04:03']);
 const disputed=recordView({...order,disputed:true});
 expect(disputed.stateLabel).toBe('售后处理中');
 expect(disputed.details).toContain('零钱已到账');
 const unchecked=recordView({...order,profitSharing:{...profitSharing,paidAt:null}});
 expect(unchecked.stateLabel).toBe('分账待核对');
 expect(unchecked.details.join(' ')).not.toMatch(/到账|实收/);
});

it('shows point reasons and balance deltas without repeating storage event names',async()=>{
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 const entry=recordView({kind:'points',state:'grant_available',title:'care_day',changes:{available:5}});
 expect(entry).toMatchObject({title:'今日护理',stateLabel:'',amount:'+5',details:['可用 +5']});
});
it('keeps consent evidence out of the profile and distinguishes the parent from the officer’s customers',async()=>{
 await inspector();
 const member={...row,sharing:{state:'active',directCount:5,referrerName:'原分享官',linkSourceName:'访问来源'}};
 component.setData({member,scope:{...scope,adjustCustomers:false}});
 const tap=(mode:string)=>component.openRelation({currentTarget:{dataset:{mode}}});
 tap('current');expect(wx.navigateTo).not.toHaveBeenCalled();
 tap('customers');expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management-sharing/index?tab=customers&memberId='+id}));
 component.setData({scope:{...scope,adjustCustomers:true}});
 tap('current');expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:'/pages/management-sharing/index?tab=current&buyerId='+id}));
 component.setData({tab:'profile',member:{...member,sharing:{state:'none',linkSourceName:'初次访问',assignedReferrerName:'待生效'}}});
 tap('current');tap('customers');expect(wx.navigateTo).toHaveBeenCalledTimes(2);
 m.read.mockResolvedValueOnce({data:{agreements:[{type:'terms',version:'test-agreement',acceptedAt:'2026-10-01'}],capabilities:['member.manage']}});
 await component.loadTab();
 expect(component.data.profileRows.map((r:any)=>r.label)).toEqual(['生日','微信号','管理职责']);
 expect(JSON.stringify(component.data)).not.toContain('test-agreement');
});

it('cannot re-project cached rows through field selection while a new filter is loading',async()=>{
 await list();page.openFields();
 const pending=deferred();m.read.mockReturnValueOnce(pending.promise);
 page.apply({...page.data.query,q:'新的筛选'});
 page.openFields();page.applyFields();page.toggleSelect();
 expect(page.raw).toEqual([]);
 expect(page.data).toMatchObject({total:0,sheet:'',items:[],resultReady:false,selecting:false});
 pending.resolve({scope,items:[],total:0,nextCursor:null});await flush();
 expect(page.data).toMatchObject({items:[],resultReady:true,total:0});
});

it('removes the previous query, permissions and count when authority is lost during pagination',async()=>{
 await list();
 page.setData({nextCursor:'private-cursor',q:'会员甲',selected:[id],selecting:true,filtered:true,administratorSelecting:true});
 m.read.mockRejectedValueOnce({status:403,title:'权限已变更'});
 await page.load(true);
 expect(page.data).toMatchObject({items:[],scope:null,selected:[],selecting:false,administratorSelecting:false,
  total:0,q:'',query:{q:''},filtered:false,nextCursor:null,error:'权限已变更',moreError:'',resultReady:false});
 expect(page.raw).toEqual([]);
});

it('distinguishes agreement confirmations and withdrawal requests from a credit or profile edit',async()=>{
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 for(const [action,expected] of Object.entries({confirm_profit:'确认分享官合作协议',confirm_supplement:'签署补发确认书',
    request_profit:'申请提取单笔佣金',request_all_profit:'申请提取分账佣金',request_supplement:'申请提取补发佣金',request_all_earnings:'申请全部提取'}))
  expect(recordView({kind:'audit',title:'sharing.'+action})).toMatchObject({title:expected,stateLabel:'',amount:''});
});

it('mutually excludes pagination and export while requests or the export picker are pending',async()=>{
 await list();
 page.setData({nextCursor:'cursor',selecting:true,selected:[id]});
 const read=deferred();m.read.mockReturnValueOnce(read.promise);
 const loading=page.load(true);
 await page.exportUsers();
 expect(wx.showActionSheet).not.toHaveBeenCalled();expect(m.request).not.toHaveBeenCalled();
 read.resolve({scope,items:[],total:1,nextCursor:'later'});await loading;
 const picker=deferred();vi.mocked(wx.showActionSheet).mockReturnValueOnce(picker.promise as any);
 const exporting=page.exportUsers(),before=m.read.mock.calls.length;
 await page.load(true);expect(m.read.mock.calls).toHaveLength(before);
 page.setData({scope:{...scope,export:false}});picker.resolve({tapIndex:0});await exporting;
 expect(m.request).not.toHaveBeenCalled();expect(page.data.exporting).toBe(false);
});

it('invalidates pending pages on privilege loss even if the late response restores export capability',async()=>{
 await list();
 const read=deferred();m.read.mockReturnValueOnce(read.promise);
 page.setData({nextCursor:'cursor'});
 const loading=page.load(true),epoch=page.epoch;
 page.clearOperator();
 expect(page.epoch).toBeGreaterThan(epoch);
 read.resolve({scope,items:[row],total:1,nextCursor:'private-cursor'});await loading;
 expect(page.data).toMatchObject({items:[],scope:null,total:0,resultReady:false,nextCursor:null,exporting:false});
 expect(page.raw).toEqual([]);
});

it.each(['scope','operator'])('never writes or shares a stale CSV after losing %s while exporting',async cause=>{
 await list();
 const writeFileSync=vi.fn(),shareFileMessage=vi.fn(),response=deferred();
 Object.assign(wx,{getFileSystemManager:()=>({writeFileSync}),shareFileMessage});
 vi.mocked(wx.showActionSheet).mockResolvedValueOnce({tapIndex:0} as any);
 m.request.mockReturnValueOnce(response.promise);
 const exporting=page.exportUsers();await flush();
 expect(m.request).toHaveBeenCalledWith(expect.objectContaining({path:'/v1/management/users/export'}));
 if(cause==='scope')page.setData({scope:{...scope,export:false}});
 else{
  page.clearOperator();
  // A new successful read may already have replaced the scope when the old CSV arrives.
  page.setData({scope,exporting:true,resultReady:true});
 }
 response.resolve({csv:'synthetic',count:1});await exporting;
 expect(writeFileSync).not.toHaveBeenCalled();expect(shareFileMessage).not.toHaveBeenCalled();
 expect(page.data.exporting).toBe(cause==='operator');
});

it('aligns member headers and body columns even when a later row has very large totals', async()=>{
 const {memberTable,columns}=await import('../../apps/miniprogram/pages/management-members/service');
 const available=columns('profile',{...scope,moderate:false}).slice(0,3);
 const values=[row,{...row,id:other,displayName:'长昵称'.repeat(12),userCode:'CMZZZZZZZZZZ',points:{...row.points,available:12345678}}];
 const {fields,items,identityWidth}=memberTable(values as Parameters<typeof memberTable>[0],available,[other]);
 expect(identityWidth).toBe(150);
 const longCard='No. 123456789';
 const expanded=memberTable([{...values[1]!,cardNumber:longCard}] as Parameters<typeof memberTable>[0],available,[other]);
 expect(expanded.identityWidth).toBeGreaterThanOrEqual(Math.ceil((longCard.length+12)*11*.605)+9);
 expect(expanded.items[0]).toMatchObject({cardNumber:longCard,userCode:'CMZZZZZZZZZZ',selected:true});
 // Four 12px glyphs plus 8px horizontal padding and a rounding allowance.
 expect(fields.find(field=>field.label==='已付订单')!.width).toBeGreaterThanOrEqual(4*12+8+2);
 expect(available.reduce((sum,field)=>sum+field.width,150+44)).toBeLessThanOrEqual(361-24);
 expect(48+5.25*26+(available[0]!.width+available[1]!.width)*26/16).toBeLessThanOrEqual(361-24);
 expect(fields[0]!.width).toBeGreaterThan(available[0]!.width);
 expect(items[1]).toMatchObject({displayName:values[1]!.displayName,userCode:'CMZZZZZZZZZZ',selected:true});
 for(const item of items)expect(item.cells.map(cell=>cell.width)).toEqual(fields.map(field=>field.width));
 expect(items[1]!.cells[0]!.value).toBe('12,345,678');
 expect(memberTable([],available,[]).fields).toEqual(available);
});
