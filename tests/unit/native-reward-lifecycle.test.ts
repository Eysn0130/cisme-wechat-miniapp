import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
const api=vi.hoisted(()=>({requireMemberAccess:vi.fn(()=>true),resumeAuthentication:vi.fn(),navigateAfterAuthentication:vi.fn()}));
const services=vi.hoisted(()=>({exportRewards:vi.fn(),rewardManagement:vi.fn(),previewRewardShipments:vi.fn(),rewardManagementCommand:vi.fn(),rewardWallet:vi.fn(),rewardSelection:vi.fn(),rewardClaim:vi.fn(),rewardReceipt:vi.fn(),abandonReward:vi.fn(),rewardQuote:vi.fn(),confirmReward:vi.fn(),operateReward:vi.fn(),acceptRewardInvitation:vi.fn(),rewardInvitation:vi.fn(),rewardCopy:vi.fn(()=> '请重试'),rewardDate:vi.fn(()=> '2026.11.13'),rewardExpiry:vi.fn(()=> '2026.12.13 08:00'),rewardState:{placed:'待发货',unused:'待领取'},purchaseCouponState:{used:'已使用'}}));
const reads=vi.hoisted(()=>({cancelPageReads:vi.fn(),pageRead:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>api);
vi.mock('../../apps/miniprogram/services/rewards',()=>services);
vi.mock('../../apps/miniprogram/pages/management-rewards/management-api',()=>({
 previewRewardShipments:services.previewRewardShipments,rewardManagement:services.rewardManagement,
 rewardManagementCommand:services.rewardManagementCommand,exportRewards:services.exportRewards,prepareRewardShare:vi.fn()
}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>reads);
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',shouldReduceMotion:()=>false}));
const owner='11111111-1111-4111-8111-111111111111',voucher='22222222-2222-4222-8222-222222222222',quoteId='33333333-3333-4333-8333-333333333333',claimId='44444444-4444-4444-8444-444444444444';
let page:any,app:any,storage:Map<string,unknown>,wx:any,component:any,definition:any;
const deferred=<T>()=>{let resolve!:(v:T)=>void,reject!:(e:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const selection=()=>({memberId:owner,voucher:{id:voucher,state:'unused',expiresAt:'2026-12-13T00:00:00Z'},bundles:[{code:'moisture',availableQuantity:1,stockConfirmed:true},{code:'dandruff',availableQuantity:1,stockConfirmed:true}],survey:{completed:true,version:1,recommendation:'moisture'}});
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();storage=new Map();app={globalData:{sessionToken:'member-A',apiBaseUrl:'https://staging-api.cisme.cn',cloudFunction:null}};
 wx={getStorageSync:(k:string)=>structuredClone(storage.get(k)??''),setStorageSync:(k:string,v:unknown)=>storage.set(k,structuredClone(v)),removeStorageSync:(k:string)=>storage.delete(k),env:{USER_DATA_PATH:'wxfile://usr'},getFileSystemManager:()=>({access:({success}:any)=>success()}),previewImage:vi.fn(),navigateTo:vi.fn(),redirectTo:vi.fn(),switchTab:vi.fn(),navigateBack:vi.fn(),showToast:vi.fn(),showShareMenu:vi.fn(),stopPullDownRefresh:vi.fn()};
 vi.stubGlobal('getApp',()=>app);vi.stubGlobal('wx',wx);vi.stubGlobal('Page',(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(patch:Record<string,unknown>){Object.assign(this.data,patch);}};});
 services.rewardSelection.mockResolvedValue(selection());reads.pageRead.mockResolvedValue({addresses:[{id:owner,version:1,isDefault:true,recipientName:'测试收件人'}]});
 services.rewardWallet.mockResolvedValue({memberId:owner,vouchers:[],claims:[],coupons:[],moreClaims:false});services.rewardReceipt.mockResolvedValue({status:'not_found'});
 services.rewardQuote.mockResolvedValue({id:quoteId,item:{image:'/pages/rewards/assets/moisture-100-100-v1.jpg',name:'净润洗护礼遇',code:'moisture'}});services.confirmReward.mockResolvedValue({id:claimId,state:'placed',version:1});
 vi.stubGlobal('Component',(d:any)=>{definition=d;});await import('../../apps/miniprogram/pages/checkout/components/reward-checkout/index');
 component={...definition.methods,properties:{voucher,active:false},data:structuredClone(definition.data),triggerEvent:vi.fn(),selectComponent:()=>({present:async()=>{}}),setData(patch:any){Object.assign(this.data,patch);}};
 definition.lifetimes.attached.call(component);component.properties.active=true;component.onHide=()=>definition.pageLifetimes.hide.call(component);component.onShow=()=>definition.pageLifetimes.show.call(component);page=component;
});
afterEach(()=>{if(component)definition.lifetimes.detached.call(component);vi.unstubAllGlobals();});
async function loaded(){await page.load();page.setData({selectedBundle:'moisture'});}
describe('native reward interruption and result ownership',()=>{
 it('uses a masked reward address without replacing the delivery ID or version in the quote',async()=>{
  const entry={id:owner,version:7,isDefault:true,phone:'021-12345678'};
  reads.pageRead.mockResolvedValueOnce({addresses:[entry]});
  await loaded();
  expect(page.data.addresses[0]).toMatchObject({id:owner,version:7,phoneLabel:'****5678'});
  expect(page.data.addresses[0]).not.toHaveProperty('phone');
  expect(entry.phone).toBe('021-12345678');
  await page.confirm();
  const request=services.rewardQuote.mock.calls[0]![0];
  expect(request).toMatchObject({addressId:owner,addressVersion:7});
  expect(request).not.toHaveProperty('phone');
  expect(request).not.toHaveProperty('phoneLabel');
 });
 it('never preselects the recommended bundle on initial load',async()=>{await page.load();expect(page.data.selection.survey.recommendation).toBe('moisture');expect(page.data.selectedBundle).toBe('');});
 it('ignores a selection response after navigation away and cancels read ownership',async()=>{
  const read=deferred<any>();services.rewardSelection.mockReturnValueOnce(read.promise);const loading=page.load();page.onHide();read.resolve(selection());await loading;
  expect(page.data.selection).toBeNull();expect(reads.cancelPageReads).toHaveBeenCalledWith(page);
 });
 it('clears member data on account change and never applies the old account response',async()=>{
  const read=deferred<any>();services.rewardSelection.mockReturnValueOnce(read.promise);const loading=page.load();app.globalData.sessionToken='member-B';read.resolve(selection());await loading;
  expect(page.data.selection).toBeNull();expect(page.data.memberId).toBe('');expect(services.confirmReward).not.toHaveBeenCalled();
 });
 it('does not dispatch a claim when backgrounded while only the quote was pending',async()=>{
  await loaded();const read=deferred<any>();services.rewardQuote.mockReturnValueOnce(read.promise);const confirming=page.confirm();page.onHide();read.resolve({id:quoteId});await confirming;
  expect(services.confirmReward).not.toHaveBeenCalled();expect(storage.size).toBe(0);
 });
 it('persists the original operation before dispatch and retries exactly that operation after a network error',async()=>{
  await loaded();services.confirmReward.mockRejectedValueOnce({status:503});await page.confirm();expect(page.data.unknown).toBe(true);
  const first=services.confirmReward.mock.calls[0]!;expect(JSON.stringify([...storage])).toContain(first[1]);
  await page.confirm();expect(services.confirmReward).toHaveBeenCalledTimes(1);
  await page.retryPending();expect(services.confirmReward.mock.calls[1]).toEqual(first);expect(page.triggerEvent).toHaveBeenCalledWith('complete',{owner,id:claimId});
 });
 it('does not erase the durable hint or navigate from a hidden-page mutation response',async()=>{
  await loaded();const response=deferred<any>();services.confirmReward.mockReturnValueOnce(response.promise);const confirming=page.confirm();
  await vi.waitFor(()=>expect(services.confirmReward).toHaveBeenCalledOnce());page.onHide();response.resolve({id:claimId});await confirming;
  expect(wx.redirectTo).not.toHaveBeenCalled();expect(JSON.stringify([...storage])).toContain(quoteId);
  page.setData({mode:'wallet'});services.rewardReceipt.mockResolvedValueOnce({status:'found',action:'reward.claim',record:{id:claimId}});page.onShow();
  await vi.waitFor(()=>expect(page.triggerEvent).toHaveBeenCalledWith('complete',{owner,id:claimId}));expect(JSON.stringify([...storage])).not.toContain(quoteId);
 });
});


it('removes private management facts immediately when a refreshed permission check is denied',async()=>{
 await import('../../apps/miniprogram/pages/management-rewards/index');page.onLoad();page.visible=true;page.token='member-A';page.setData({manager:{vouchers:[{member_id:'private-member'}]},detail:{trackingNumber:'private-waybill'},products:[{id:'private-product'}],sheet:'detail',issueInput:'private-list'});services.rewardManagement.mockRejectedValueOnce({status:403,code:'CAPABILITY_REQUIRED'});await page.load();expect(page.data).toMatchObject({manager:null,detail:null,products:[],sheet:'',issueInput:'',loading:false});
});

describe('native shipment import preview and receipt',()=>{
 const readyEntry={row:2,id:claimId,claimNumber:'SYNTH-CLAIM-02',expectedVersion:1,name:'示例会员',item:'礼遇',carrierName:'京东快递',trackingNumber:'JD-SYNTH-001',state:'ready',problem:null};
 const missing={row:7,cell:'T7',missing:'tracking',problem:null};
 const mixed={entries:[readyEntry],readyCount:1,registeredCount:0,errorCount:0,skippedRows:4,incompleteRows:[missing]};
 async function open(){
  await import('../../apps/miniprogram/pages/management-rewards/index');
  page.onLoad({tab:'fulfill'});
  page.visible=true;page.token='member-A';
  page.setData({manager:{permissions:{fulfill:true}},memberId:owner,activityId:voucher});
  wx.chooseMessageFile=({success}:any)=>success({tempFiles:[{name:'示例发货.xlsx',path:'wxfile://example',size:2500}]});
  wx.getFileSystemManager=()=>({readFile:({success}:any)=>success({data:'YWJj'})});
  page.openBulk();
 }
 it('shows a short notice while retaining the skipped rows and submits only complete rows on confirmation',async()=>{
  await open();
  vi.useFakeTimers();
  try{
   services.previewRewardShipments.mockResolvedValueOnce(mixed);
   await page.chooseBulkFile();
   expect(page.data).toMatchObject({importToast:'1 笔待补',importToastSuccess:false,importSkipped:5,importBlank:4,importMissing:[missing]});
   expect(services.rewardManagementCommand).not.toHaveBeenCalled();
   vi.advanceTimersByTime(2000);
   expect(page.data.importToast).toBe('');expect(page.data.importMissing).toEqual([missing]);
   services.rewardManagementCommand.mockResolvedValueOnce({id:voucher,count:1});
   await page.confirmBulk();
   expect(services.rewardManagementCommand).toHaveBeenCalledWith(`activities/${voucher}/shipments/import`,
    {entries:[{id:claimId,expectedVersion:1,carrierName:'京东快递',trackingNumber:'JD-SYNTH-001'}]},expect.any(String));
   expect(page.data).toMatchObject({sheet:'batch',importResult:1,importSkipped:5,importMissing:[missing],importToast:'已登记 1 笔',importToastSuccess:true,pending:null});
   await page.confirmBulk();expect(services.rewardManagementCommand).toHaveBeenCalledOnce();
   page.onHide();expect(page.data.importToast).toBe('');
  }finally{vi.useRealTimers();}
 });
 it('keeps the operation on response loss and shows the authoritative result only after reconciliation',async()=>{
  await open();
  services.previewRewardShipments.mockResolvedValueOnce(mixed);
  await page.chooseBulkFile();
  services.rewardManagementCommand.mockRejectedValueOnce({status:503});
  await page.confirmBulk();
  expect(page.data.pending).toMatchObject({kind:'shipment_import',skippedCount:5});
  const operation=page.data.pending.key;
  expect(JSON.stringify([...storage])).not.toContain(readyEntry.trackingNumber);
  expect(page.data.importResult).toBe(0);
  await page.confirmBulk();expect(services.rewardManagementCommand).toHaveBeenCalledOnce();
  services.abandonReward.mockResolvedValueOnce({status:'found',action:'reward.shipment.import',record:{id:voucher,count:1}});
  await page.reconcile();
  expect(services.abandonReward).toHaveBeenCalledWith(operation);
  expect(page.data).toMatchObject({importResult:1,importSkipped:5,pending:null});
  page.onHide();
 });
 it('blocks invalid and empty previews and drops a response from a hidden page',async()=>{
  await open();
  services.previewRewardShipments.mockResolvedValueOnce({...mixed,entries:[{...readyEntry,state:'invalid',row:9,problem:'物流单号重复'}],errorCount:1,readyCount:0});
  await page.chooseBulkFile();
  expect(page.data.importIssues).toEqual([{row:9,problem:'物流单号重复'}]);expect(page.data.importToast).toBe('');
  await page.confirmBulk();expect(services.rewardManagementCommand).not.toHaveBeenCalled();
  services.previewRewardShipments.mockResolvedValueOnce({...mixed,entries:[],incompleteRows:[],readyCount:0,skippedRows:44});
  await page.chooseBulkFile();await page.confirmBulk();
  expect(page.data).toMatchObject({importEntries:[],importSkipped:44});
  expect(services.rewardManagementCommand).not.toHaveBeenCalled();
  const review=deferred<any>();
  services.previewRewardShipments.mockReturnValueOnce(review.promise);
  const reading=page.chooseBulkFile();
  await vi.waitFor(()=>expect(services.previewRewardShipments).toHaveBeenCalledTimes(3));
  page.onHide();review.resolve(mixed);await reading;
  expect(page.data).toMatchObject({sheet:'',importEntries:[],importToast:''});
 });
});

describe('shared invitation native flow',()=>{
 const token='a'.repeat(64);
 const wallet=()=>({memberId:owner,vouchers:[{id:voucher,state:'unused',expiresAt:'2026-12-13T00:00:00Z'}],claims:[],coupons:[],moreClaims:false});
 it('redirects legacy invitation links to care without showing an arrival popup in the wallet',async()=>{
  await import('../../apps/miniprogram/pages/rewards/index');page.onLoad({invite:token});page.onShow();await Promise.resolve();expect(api.navigateAfterAuthentication).toHaveBeenCalledWith('/pages/home/index');expect(services.acceptRewardInvitation).not.toHaveBeenCalled();expect(page.data.wallet).toBeNull();
 });
 it('closes the picker without discarding the voucher or selected address',async()=>{
  await page.load();const address=page.data.selectedAddressId;page.closeBundleSheet();expect(page.data.bundleSheetOpen).toBe(false);expect(page.data.selection.voucher.id).toBe(voucher);expect(page.data.selectedAddressId).toBe(address);
 });
 it('shows redemption celebration only after a confirmed claim and opens the exact receipt when it finishes',async()=>{
  await loaded();await page.confirm();expect(page.data.redemptionId).toBe(claimId);expect(page.data.bundleSheetOpen).toBe(false);expect(wx.redirectTo).not.toHaveBeenCalled();
  page.finishRedemption({detail:{owner,reference:claimId}});expect(page.triggerEvent).toHaveBeenCalledWith('complete',{owner,id:claimId});
 });
 it('refreshes sold-out choices after fencing the rejected operation and leaves the other set available',async()=>{
  await loaded();services.confirmReward.mockRejectedValueOnce({code:'REWARD_SOLD_OUT'});services.abandonReward.mockResolvedValueOnce({status:'abandoned'});
  services.rewardSelection.mockResolvedValueOnce({...selection(),bundles:[{code:'moisture',stockConfirmed:true,availableQuantity:0},{code:'dandruff',stockConfirmed:true,availableQuantity:2}]});
  await page.confirm();expect(page.data.redemptionId).toBe('');expect(page.data.unknown).toBe(false);expect(page.data.selectedBundle).toBe('');
  page.chooseBundle({currentTarget:{dataset:{code:'moisture'}}});expect(page.data.selectedBundle).toBe('');page.chooseBundle({currentTarget:{dataset:{code:'dandruff'}}});page.confirmBundle();expect(page.data.selectedBundle).toBe('dandruff');
 });
});

it('rejects a sold-out bundle even when a stale or forged selection event names it',async()=>{
 services.rewardSelection.mockResolvedValueOnce({...selection(),bundles:[{code:'moisture',stockConfirmed:true,availableQuantity:0},{code:'dandruff',stockConfirmed:true,availableQuantity:1}]});await page.load();
 page.chooseBundle({currentTarget:{dataset:{code:'moisture'}}});page.confirmBundle();expect(page.data.selectedBundle).toBe('');expect(page.data.draftBundle).toBe('');
 page.chooseBundle({currentTarget:{dataset:{code:'dandruff'}}});page.confirmBundle();expect(page.data.selectedBundle).toBe('dandruff');
});
it('keeps uncertain outcomes out of the picker so recovery controls remain reachable',async()=>{
 await loaded();services.confirmReward.mockRejectedValueOnce({status:503});await page.confirm();await page.load();expect(page.data.unknown).toBe(true);expect(page.data.bundleSheetOpen).toBe(false);expect(page.data.addressReadOnly).toBe(true);
});
it('offers the confirmed receipt again after navigation fails without dispatching another claim',async()=>{
 await loaded();await page.confirm();page.finishRedemption({detail:{owner,reference:claimId}});page.navigationFailed();expect(page.data).toMatchObject({completedId:claimId,navigating:false,addressReadOnly:true});
 await page.confirm();expect(services.confirmReward).toHaveBeenCalledTimes(1);page.viewCompleted();expect(page.triggerEvent).toHaveBeenLastCalledWith('complete',{owner,id:claimId});
});

it('opens original bundle details without selecting or changing an address, including a sold-out set',async()=>{
 await page.load();page.data.selection.bundles[0].availableQuantity=0;const address=page.data.selectedAddressId;
 await page.previewBundle({currentTarget:{dataset:{code:'moisture'}}});expect(wx.previewImage).toHaveBeenCalledExactlyOnceWith({current:'wxfile://usr/cisme-travel-detail-moisture-v1.jpg',urls:['wxfile://usr/cisme-travel-detail-moisture-v1.jpg','wxfile://usr/cisme-travel-detail-dandruff-v1.jpg']});
 expect(page.data.selectedBundle).toBe('');expect(page.data.draftBundle).toBe('');expect(page.data.selectedAddressId).toBe(address);
 page.chooseBundle({currentTarget:{dataset:{code:'moisture'}}});expect(page.data.draftBundle).toBe('');expect(services.rewardQuote).not.toHaveBeenCalled();
 page.onHide();page.previewBundle({currentTarget:{dataset:{code:'dandruff'}}});expect(wx.previewImage).toHaveBeenCalledTimes(1);
});
it('retains the draft choice and open picker after returning from native details',async()=>{
 await page.load();page.chooseBundle({currentTarget:{dataset:{code:'dandruff'}}});const address=page.data.selectedAddressId;
 page.onHide();page.onShow();await vi.waitFor(()=>expect(page.data.loading).toBe(false));
 expect(page.data.draftBundle).toBe('dandruff');expect(page.data.bundleSheetOpen).toBe(true);expect(page.data.selectedAddressId).toBe(address);expect(page.data.selectedBundle).toBe('');
});
it('does not open a prepared detail after the page has hidden',async()=>{
 await page.load();const callbacks:Array<()=>void>=[];wx.getFileSystemManager=()=>({access:({success}:any)=>callbacks.push(success)});
 const opened=page.previewBundle({currentTarget:{dataset:{code:'moisture'}}});expect(page.data.detailLoading).toBe(true);page.onHide();callbacks.forEach(f=>f());await opened;expect(wx.previewImage).not.toHaveBeenCalled();expect(page.data.detailLoading).toBe(false);
});


it('does not let a cancelled claim read replace the current shipment detail',async()=>{
 await import('../../apps/miniprogram/pages/management-rewards/index');
 Object.assign(page,{alive:true,visible:true,token:app.globalData.sessionToken});
 page.data.manager={permissions:{fulfill:true}};
 page.setData({detailState:'已收货',detailShippedDate:'2026.11.17',detailReceivedDate:'2026.11.18'});
 const stale=deferred<any>(),current=deferred<any>();
 services.rewardClaim.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
 const old=page.openDetail({currentTarget:{dataset:{id:claimId}}});
 page.closeSheet();
 const fresh=page.openDetail({currentTarget:{dataset:{id:quoteId}}});
 expect(page.data).toMatchObject({detail:null,detailState:'',detailShippedDate:'',detailReceivedDate:''});
 current.resolve({id:quoteId,state:'placed'});await fresh;
 stale.resolve({id:claimId,state:'placed'});await old;
 expect(page.data.detail.id).toBe(quoteId);
});
it('exports subsequent fulfillment batches only after an explicit next action and clears progress with filters',async()=>{
 await import('../../apps/miniprogram/pages/management-rewards/index');page.onLoad({tab:'fulfill'});page.visible=true;page.token='member-A';page.setData({activityId:voucher,manager:{permissions:{fulfill:true}},loading:false});
 wx.base64ToArrayBuffer=()=>new ArrayBuffer(1);wx.getFileSystemManager=()=>({writeFile:({success}:any)=>success(),unlink:vi.fn()});wx.openDocument=({success}:any)=>success();services.rewardManagement.mockResolvedValue({memberId:owner,activities:[{id:voucher}],vouchers:[],claims:[],claimNext:null,voucherNext:null,permissions:{fulfill:true}});
 services.exportRewards.mockResolvedValue({fileBase64:'AA==',count:500,nextCursor:quoteId});
 const first={currentTarget:{dataset:{kind:'pending_dispatch'}}};await page.export(first);expect(services.exportRewards.mock.calls[0]![2]).toBeUndefined();expect(page.data).toMatchObject({exportAfter:quoteId,exportCount:500,exportDone:false});
 await page.export(first);expect(services.exportRewards.mock.calls[1]![2]).toBeUndefined();expect(page.data.exportCount).toBe(500);
 services.exportRewards.mockResolvedValue({fileBase64:'AA==',count:1,nextCursor:null});await page.exportNext();expect(services.exportRewards.mock.calls[2]![2]).toBe(quoteId);expect(page.data).toMatchObject({exportAfter:'',exportCount:501,exportDone:true});
 page.selectDate({currentTarget:{dataset:{field:'from'}},detail:{value:'2026-11-17'}});expect(page.data).toMatchObject({exportKind:'',exportAfter:'',exportCount:0,exportDone:false});
});

it('restores the same gift after the scanner closes and drops receipts for another version',async()=>{
 let detail={id:claimId,version:1,state:'placed'};
 services.rewardManagement.mockResolvedValue({memberId:owner,activities:[],vouchers:[],claims:[],permissions:{fulfill:true}});
 services.rewardClaim.mockImplementation(async()=>detail);
 reads.pageRead.mockResolvedValue({carriers:[{id:'SF',name:'合成承运商'}]});
 let scan:any;
 wx.scanCode=(options:any)=>{scan=options;};
 await import('../../apps/miniprogram/pages/management-rewards/index');
 page.onLoad({tab:'fulfill'});await page.onShow();await page.loadDetail(claimId);
 const first=page.scanTracking();
 page.onHide();
 scan.success({result:'https://parcel.example.invalid/label?billNo=SF0000012345678'});
 await first;expect(page.data.trackingInput).toBe('');
 await page.onShow();
 expect(page.data.trackingInput).toBe('SF0000012345678');
 const second=page.scanTracking();
 page.onHide();
 detail={...detail,version:2};
 await page.onShow();
 scan.success({result:'JD0000027182809'});
 await second;
 expect(page.data.trackingInput).toBe('');
 expect(services.rewardManagementCommand).not.toHaveBeenCalled();
});

describe('reward claimant confirmation ownership',()=>{
 async function mountClaim(state='shipped'){
  await import('../../apps/miniprogram/pages/rewards/index');
  page.onLoad({claim:claimId});page.visible=true;page.token='member-A';
  page.setData({loading:false,claim:{id:claimId,version:1,state,memberId:owner,item:{code:'moisture'}}});
  wx.showModal=vi.fn();
 }
 it.each(['shipped','placed'])('does not reuse a %s prompt after an interruption or claim update',async state=>{
  await mountClaim(state);const prompt=()=>state==='placed'?page.cancelClaim():page.receive();
  prompt();prompt();expect(wx.showModal).toHaveBeenCalledTimes(1);expect(page.data.busy).toBe(true);
  page.setData({claim:{...page.data.claim,version:2}});wx.showModal.mock.calls[0][0].success({confirm:true});
  expect(page.data.busy).toBe(false);expect(services.operateReward).not.toHaveBeenCalled();
  prompt();page.onHide();page.visible=true;page.setData({busy:false});
  wx.showModal.mock.calls[1][0].success({confirm:true});expect(services.operateReward).not.toHaveBeenCalled();
  prompt();wx.showModal.mock.calls[2][0].fail();expect(page.data.busy).toBe(false);page.onUnload();
 });
 it('checks the normalized reward reason for both button and submission, preserving the draft on errors',async()=>{
  await mountClaim();page.openReturn();
  for(const value of ['    ',' 少件 ','\n\t ', '破损\u0000严重','字'.repeat(501)]){
   page.editReturn({detail:{value}});expect(page.data.returnReady).toBe(false);
   await page.claimAction('request_return');expect(services.operateReward).not.toHaveBeenCalled();
  }
  const draft='  外包装破损\r\n请协助处理  ';
  page.editReturn({detail:{value:draft}});expect(page.data.returnReady).toBe(true);
  services.operateReward.mockRejectedValueOnce({status:503});
  await page.claimAction('request_return');
  expect(services.operateReward).toHaveBeenCalledExactlyOnceWith(claimId,'request_return',
    expect.objectContaining({reason:'外包装破损 请协助处理'}),expect.any(String));
  expect(page.data).toMatchObject({returnOpen:true,returnReason:draft,returnReady:true});
  page.closeReturn();expect(page.data).toMatchObject({returnReason:'',returnReady:false});
  page.openReturn();expect(page.data.returnReady).toBe(false);page.onUnload();
 });
 it('keeps aftersale validation and service errors in the open sheet and drops revoked claim details',async()=>{
  await mountClaim();page.openReturn();page.editReturn({detail:{value:'    '}});page.submitReturn();
  expect(page.data.returnError).toContain('3');expect(services.operateReward).not.toHaveBeenCalled();
  page.editReturn({detail:{value:'合成售后说明'}});services.operateReward.mockRejectedValueOnce({status:503});
  await page.claimAction('request_return');
  expect(page.data).toMatchObject({returnOpen:true,returnError:'请重试',returnReason:'合成售后说明'});
  services.operateReward.mockRejectedValueOnce({status:403});await page.claimAction('request_return');
  expect(page.data).toMatchObject({returnOpen:false,returnReason:'',claim:null});page.onUnload();
 });
});
