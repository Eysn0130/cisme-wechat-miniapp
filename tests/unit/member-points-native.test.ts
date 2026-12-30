import {clubRulesV1} from '../../services/api/src/pointsLedger';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({request:vi.fn(),token:'member-a',retain:true,revision:0,seq:0,addresses:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,requireMemberAccess:()=>Boolean(m.token),retainMemberSnapshot:()=>m.retain}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/orders',()=>({clientOperationKey:()=>`synthetic-operation-${++m.seq}`,memberAddresses:m.addresses}));
let definition:any,page:any,app:any;const storage=new Map<string,unknown>();
const member='11111111-1111-4111-8111-111111111111';
const wallet=()=>({projection:{available:900,frozen:5,debt:0,reserved:20,version:4},rulesEnabled:true,entries:[],totalCount:63,nextCursor:null,lifetimeEarned:925,used:0,expired:0,expiring:{points:30,earliestAt:'2026-12-01T00:00:00Z',withinDays:30},clubPolicy:null});
const club=()=>({memberId:member,enabled:true,policy:{version:'club-test-v1',rules:clubRulesV1},serverDay:'2026-11-10',checkedIn:false,streak:6,today:null,badges:[],pendingRewardSources:0,questionnaireCompleted:false,birthday:null});
const flush=async()=>{for(let i=0;i<45;i++)await Promise.resolve();};
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();storage.clear();m.token='member-a';m.retain=true;m.seq=0;
 app={globalData:{get sessionToken(){return m.token},apiBaseUrl:'https://synthetic.invalid',cloudFunction:null}};
 vi.stubGlobal('getApp',()=>app);vi.stubGlobal('wx',{getStorageSync:(k:string)=>storage.get(k)||'',setStorageSync:(k:string,v:unknown)=>storage.set(k,v),removeStorageSync:(k:string)=>storage.delete(k),showToast:vi.fn(),showModal:async()=>({confirm:true}),navigateTo:vi.fn(),switchTab:vi.fn(),navigateBack:vi.fn()});
 vi.stubGlobal('Page',(value:any)=>{definition=value});m.addresses.mockResolvedValue({addresses:[]});
 m.request.mockImplementation(async({path}:any)=>{if(path.startsWith('/v1/me/points?'))return wallet();if(path==='/v1/me/points/club')return club();if(path==='/v1/me/points/gifts')return {enabled:true,items:[]};if(path==='/v1/me/points/redemptions')return {items:[],nextCursor:null};if(path==='/v1/me/profile')return {id:member};throw Error('Unexpected synthetic route '+path);});
 await import('../../apps/miniprogram/pages/points/index');page={...definition,data:structuredClone(definition.data),setData(p:any){Object.assign(this.data,p)}};
});
afterEach(()=>{page.onUnload();vi.useRealTimers();vi.unstubAllGlobals();});
it('renders authoritative buckets and real count, then retains them through revalidation',async()=>{
 page.onShow();await flush();expect(page.data.points).toMatchObject({totalCount:63,projection:{available:900,reserved:20}});
 const original=page.data.points;let resolve!:(v:unknown)=>void;const pending=new Promise(r=>resolve=r);m.request.mockImplementation(({path}:any)=>path.startsWith('/v1/me/points?')?pending:Promise.resolve(path.endsWith('/club')?club():{items:[],nextCursor:null}));
 page.onHide();page.onShow();await flush();expect(page.data.points).toEqual(original);resolve(wallet());await flush();expect(page.data.loading).toBe(false);
});
it('keeps a malformed balance unavailable until automatic recovery returns a valid snapshot',async()=>{
 vi.useFakeTimers();
 let malformed=true;
 m.request.mockImplementation(async({path}:any)=>path.startsWith('/v1/me/points?')?(malformed?{...wallet(),projection:{available:'broken'}}:wallet()):path.endsWith('/club')?club():{items:[],nextCursor:null});
 page.onShow();await flush();
 expect(page.data.points).toBeNull();expect(page.data.error).toBe('积分暂时无法更新。');
 malformed=false;
 await vi.advanceTimersByTimeAsync(2_000);
 expect(page.data.points).toMatchObject({projection:{available:900}});expect(page.data.error).toBe('');
});
it('clears private state on account change and ignores a response after hiding',async()=>{
 page.onShow();await flush();page.setData({giftSelected:{name:'上一位礼品'},club:club()});m.token='';m.retain=false;page.onShow();expect(page.data).toMatchObject({points:null,club:null,giftSelected:null});
 m.token='member-b';let resolve!:(v:unknown)=>void;const p=new Promise(r=>resolve=r);m.request.mockReturnValue(p);page.onShow();page.onHide();resolve(wallet());await flush();expect(page.data.points).toBeNull();
});
it('keeps daily care, birthday and onboarding editors out of the points wallet',async()=>{
 page.onShow();await flush();expect(page.openCheckin).toBeUndefined();expect(page.writeBirthday).toBeUndefined();expect(page.openCareProfile).toBeUndefined();
 const {readFileSync}=await import('node:fs');const markup=readFileSync('apps/miniprogram/pages/points/index.wxml','utf8');
 for(const removed of ['查看或补充今日记录','记录今日使用','记下生日','care-onboarding','birthdayRanges','积分奖励待处理','重新查询积分','bindtap="load"'])expect(markup).not.toContain(removed);
 expect(page.data.sections.map((s:any)=>s.label)).toEqual(['赚积分','积分明细','积分兑换']);
});
it('protects a saved redemption recovery command from a different canonical member',async()=>{
 const {preparePointsGift,dispatchPointsGift}=await import('../../apps/miniprogram/services/points-gift-recovery');
 const command=preparePointsGift(member,{skuId:'22222222-2222-4222-8222-222222222222',offerVersion:1,policyVersion:'club-test-v1',expectedPoints:900,quantity:1,addressId:'33333333-3333-4333-8333-333333333333',addressVersion:1});
 m.request.mockResolvedValue({id:'44444444-4444-4444-8444-444444444444'});await expect(dispatchPointsGift(command)).rejects.toMatchObject({title:'请回到原账号核对这笔兑换。'});expect(m.request).toHaveBeenCalledTimes(1);
 expect(JSON.stringify([...storage.values()])).not.toContain(m.token);
});
it('displays bucket transfers correctly and refuses negative or unconfirmed balances',async()=>{
 const {presentPointEntry,parsePointBalances}=await import('../../apps/miniprogram/services/points');
 const entry={id:'e1',entry_type:'unfreeze',available_delta:20,frozen_delta:-20,debt_delta:0,business_key:'legacy',occurred_at:'2026-11-10T00:00:00Z'};
 expect(presentPointEntry(entry).displayAmount).toBe('+20');
 expect(presentPointEntry({...entry,entry_type:'release',available_delta:0,frozen_delta:0,reserved_delta:-20,expired_delta:20})).toMatchObject({displayAmount:'-20',displayTitle:'订单取消，积分已到期'});
 expect(presentPointEntry({...entry,entry_type:'expire',available_delta:-20,frozen_delta:0})).toMatchObject({displayAmount:'-20'});expect(()=>parsePointBalances({available:20,frozen:0,reserved:0,debt:3,version:1})).toThrow();
});

it('makes the balance and earning rules available while optional address reads remain pending',async()=>{m.addresses.mockReturnValue(new Promise(()=>{}));page.onShow();await flush();expect(page.data.points.projection.available).toBe(900);expect(page.data.club.enabled).toBe(true);expect(page.data.addressesState).toBe('loading');});

it('keeps the redemption cursor on retry, deduplicates rows and drops old account cursors',async()=>{
 const {readFileSync}=await import('node:fs');
 expect(readFileSync('apps/miniprogram/pages/points/index.wxml','utf8')).toContain('bindtap="moreRedemptions"');
 page.onShow();await flush();
 page.setData({redemptions:[{id:'one',state:'placed'}],redemptionsCursor:'next?1'});
 m.request.mockRejectedValueOnce(new Error('offline'));await page.moreRedemptions();
 expect(page.data).toMatchObject({redemptionsCursor:'next?1',redemptionsLoading:false,redemptionsError:'更多兑换记录暂时无法加载。'});
 const next={id:'two',state:'shipped',signedAt:'2026-12-21'};
 m.request.mockResolvedValueOnce({items:[{id:'one'},next,next],nextCursor:null});
 await Promise.all([page.moreRedemptions(),page.moreRedemptions()]);
 expect(m.request.mock.calls.filter(([call])=>call.path.endsWith('cursor=next%3F1'))).toHaveLength(2);
 expect(page.data.redemptions.map((r:any)=>r.id)).toEqual(['one','two']);
 expect(page.data.redemptions[1].stateLabel).toBe('已签收');
 expect(page.data).toMatchObject({redemptionsCursor:null,redemptionsError:''});
 page.setData({redemptionsCursor:'other',redemptionsError:'old'});m.token='';page.onShow();
 expect(page.data).toMatchObject({redemptions:[],redemptionsCursor:null,redemptionsError:''});
});
it('invalidates the delivery choice on an address edit and a resumed checkout on an offer change',async()=>{
 const gift={skuId:'gift',policyVersion:'club-test-v1',points:500,version:1,availableQuantity:2};
 const address={id:'address',version:1,isDefault:true};
 m.addresses.mockImplementation(async()=>({addresses:[{...address}]}));
 m.request.mockImplementation(async({path}:any)=>path.startsWith('/v1/me/points?')?wallet():path.endsWith('/club')?club():path.endsWith('/gifts')?{enabled:true,items:[{...gift}]}:{items:[],nextCursor:null});
 page.onShow();await flush();page.chooseGift({currentTarget:{dataset:{id:'gift'}}});
 expect(page.data.selectedAddressId).toBe('address');
 page.changeGiftQuantity({currentTarget:{dataset:{delta:1}}});await page.redeemGift();
 expect(page.data.giftTotal).toBe(1000);expect(storage.size).toBe(0);
 page.onHide();address.version++;page.onShow();await flush();
 expect(page.data).toMatchObject({selectedAddressId:'',giftSelected:gift});
 page.onHide();gift.version++;page.onShow();await flush();
 expect(page.data).toMatchObject({giftSelected:null,actionError:'礼品或库存已变化，请重新选择。'});
 expect(m.request.mock.calls.some(([call])=>call.method==='POST')).toBe(false);
});
it('serializes gift receipt prompts and never writes after a cancelled or superseded prompt',async()=>{
 page.onShow();await flush();const gift={id:'gift',version:1,state:'shipped'};
 page.setData({redemptions:[gift]});
 const event={currentTarget:{dataset:{id:'gift',action:'receive'}}};
 let done!:(v:any)=>void;
 const prompt=vi.fn(()=>new Promise(resolve=>{done=resolve;}));
 (globalThis as any).wx.showModal=prompt;
 const first=page.giftAction(event);await page.giftAction(event);
 expect(prompt).toHaveBeenCalledOnce();expect(page.data.busy).toBe(true);
 page.setData({redemptions:[{...gift,version:2,state:'received'}]});done({confirm:true});await first;
 expect(page.data.busy).toBe(false);await page.giftAction(event);expect(prompt).toHaveBeenCalledOnce();
 page.setData({redemptions:[gift]});const second=page.giftAction(event);done({confirm:false});await second;
 expect(page.data.busy).toBe(false);expect(m.request.mock.calls.some(([call])=>call.method==='POST')).toBe(false);
});

it.each(['confirm','cancel','posted','failed'] as const)('does not let an obsolete tracking reply strand a gift action (%s)',async stage=>{
 page.onShow();await flush();
 const row={id:'gift',version:3,state:'shipped',trackingNumber:'synthetic-number'};
 page.setData({section:'gifts',redemptions:[row]});
 let changed!:(reason:unknown)=>void,answer!:(v:any)=>void,finish!:(value:any)=>void,fail!:(reason:unknown)=>void;
 const tracking=new Promise((_,reject)=>{changed=reject;});
 const writing=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
 const reads=m.request.getMockImplementation()!;
 m.request.mockImplementation((call:any)=>{
  if(call.path.includes('/tracking?'))return tracking;
  if(call.method==='POST')return writing;
  if(call.path==='/v1/me/points/redemptions')return Promise.resolve({items:[{...row,state:'received',version:4}],nextCursor:null});
  return reads(call);
 });
 (globalThis as any).wx.showModal=()=>new Promise(resolve=>{answer=resolve;});
 const attempt=page.data.loadAttempt;
 const read=page.refreshGiftTracking(row.id);
 const event={currentTarget:{dataset:{id:row.id,action:stage==='posted'?'request_return':'receive'}}};
 const operation=page.giftAction(event),submitted=stage==='posted'||stage==='failed';
 if(submitted){answer({confirm:true});await flush();}
 changed({code:'POINTS_GIFT_CHANGED'});await read;
 expect(page.data).toMatchObject({loadAttempt:attempt,busy:true,giftTracking:null});
 expect(page.data.redemptions).toEqual([]);
 if(stage==='posted')finish({});else if(stage==='failed')fail({status:409});else answer({confirm:stage==='confirm'});
 await operation;
 expect(page.data).toMatchObject({busy:false,loading:false,redemptions:[{id:'gift',version:4,state:'received'}]});
 expect(page.giftRecheckPending).toBe(false);
 expect(m.request.mock.calls.filter(([call])=>call.method==='POST')).toHaveLength(submitted?1:0);
 expect(m.request.mock.calls.filter(([call])=>call.path==='/v1/me/points/redemptions')).toHaveLength(2);
});
it('shows just the two redeemed bottles, and follows the handoff without permitting a late cancellation',async()=>{
 const placed={id:'r1',warehouseManaged:true,canCancel:true,state:'placed',version:1};
 let record:any=placed;
 const original=m.request.getMockImplementation()!;
 m.request.mockImplementation(async(options:any)=>{
  if(options.path==='/v1/me/points/redemptions')return {items:[record],nextCursor:null};
  if(options.path==='/v1/me/points/gifts')return {enabled:true,items:[{productCode:'aigerong-v4-06',skuId:'sku',availableQuantity:2}]};
  return original(options);
 });
 page.onShow();await flush();page.setData({section:'gifts'});
 expect(page.data.gifts[0].parts.map((p:any)=>p.name)).toEqual(['serum','serum']);
 expect(page.data.redemptions[0].stateLabel).toBe('待发货');
 record={...record,canCancel:false,version:2};
 await page.updateVisibleGifts();
 expect(page.data.redemptions[0].stateLabel).toBe('备货中');
 await page.giftAction({currentTarget:{dataset:{id:'r1',action:'cancel'}}});
 expect(m.request.mock.calls.every(([arg])=>!arg.path.endsWith('/cancel'))).toBe(true);
 record={...record,state:'shipped',version:3,carrierName:'圆通速递',trackingNumber:'YT000000TEST'};
 await page.updateVisibleGifts();
 expect(page.data.redemptions[0]).toMatchObject({stateLabel:'已发货',trackingNumber:'YT000000TEST',canTrack:false,
   mark:expect.stringContaining('/v1/catalog/public-images/')});
 await page.loadGiftTracking({currentTarget:{dataset:{id:'r1'}}});
 expect(m.request.mock.calls.every(([arg])=>!arg.path.includes('/tracking'))).toBe(true);
 page.onHide();
});
