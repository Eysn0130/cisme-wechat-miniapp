import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {clubRulesV1} from '../../services/api/src/pointsLedger';
const m=vi.hoisted(()=>({token:'member-a',retain:true,request:vi.fn(),authority:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,requireMemberAccess:()=>Boolean(m.token),retainMemberSnapshot:()=>m.retain}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority,hasCapability:(p:any,c:string)=>p.capabilities.includes(c)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/orders',()=>({clientOperationKey:()=> 'synthetic-management-operation'}));
let page:any,definition:any;
const flush=async()=>{for(let i=0;i<50;i++)await Promise.resolve();};
const result=()=>({offers:[{productId:'product',productVersion:2,name:'护理产品',label:'规格',shoppingPointsMultiplier:3,publicationStatus:'published'}],reconciliation:[],policies:[{version:'club-fixture',state:'active',starts_at:'2026-11-10T00:00:00Z',rules:clubRulesV1}],defaultRules:clubRulesV1});
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();m.token='member-a';m.retain=true;
 vi.stubGlobal('getApp',()=>({globalData:{get sessionToken(){return m.token;}}}));vi.stubGlobal('wx',{navigateBack:vi.fn(),redirectTo:vi.fn(),showModal:vi.fn()});
 vi.stubGlobal('Page',(p:any)=>{definition=p;});m.authority.mockResolvedValue({version:1,capabilities:['commerce.product.manage'],managementAvailable:true});m.request.mockResolvedValue(result());
 await import('../../apps/miniprogram/pages/management-points/index');page={...definition,data:structuredClone(definition.data),setData(v:any){Object.assign(this.data,v);}};
});
afterEach(()=>vi.unstubAllGlobals());
it('opens only currently granted sections and presents operator states with explicit Beijing time',async()=>{
 page.onShow();await flush();expect(page.data).toMatchObject({canProduct:true,canPolicy:false,canFulfill:false,canFeature:false});
 expect(page.data.offers[0].publicationLabel).toBe('已上架');expect(page.data.policies[0]).toMatchObject({stateLabel:'生效版本',startsLabel:'2026-11-10 08:00（北京时间）'});
});
it('recovers from a write interrupted by hide and prevents the old account response from changing a new account view',async()=>{
 page.onShow();await flush();let resolve!:(r:unknown)=>void;const pending=new Promise(r=>resolve=r);const read=m.request.getMockImplementation();
 m.request.mockImplementation((o:any)=>o.method==='PUT'?pending:read?read(o):Promise.resolve(result()));
 const write=page.command('/v1/management/points/products/product/multiplier',{expectedVersion:2,multiplier:1,reason:'合成原账号提交依据'},'PUT');await flush();expect(page.data.busy).toBe(true);
 page.setData({featureReason:'上一账号内部依据',postId:'old-post'});page.onHide();m.token='member-b';m.retain=false;page.onShow();await flush();
 expect(page.data).toMatchObject({busy:false,featureReason:'',postId:'',notice:''});resolve({version:3});await write;await flush();expect(page.data.notice).toBe('');expect(page.token).toBe('member-b');
});
it('clears retained operator data when the session is lost without issuing an authority read',async()=>{
 page.onShow();await flush();m.authority.mockClear();m.token='';m.retain=false;page.onShow();await flush();expect(page.data.authority).toBeNull();expect(page.data.offers).toEqual([]);expect(m.authority).not.toHaveBeenCalled();
});
it('retries an unknown fulfillment result with the original key and exact payload, blocking a different command',async()=>{
 page.onShow();await flush();let writes=0;
 m.request.mockImplementation(async(o:any)=>{if(o.method){writes++;if(writes===1)throw {status:504};return {version:3};}return result();});
 const path='/v1/management/points/redemptions/gift/ship',input={expectedVersion:2,carrierName:'合成快递',trackingNumber:'QA12345678',reason:'合成真实交寄核对'};
 await page.command(path,input);expect(page.data.commandPending).toBe(true);expect(page.data.busy).toBe(false);
 await page.command(path,{...input,trackingNumber:'QA87654321'});expect(writes).toBe(1);
 page.retryCommand();await flush();
 const requests=m.request.mock.calls.map(([o])=>o).filter(o=>o.method);
 expect(requests).toHaveLength(2);expect(requests[1]).toMatchObject({path,idempotencyKey:requests[0].idempotencyKey,data:input});
 expect(page.pendingCommand).toBeNull();expect(page.data.commandPending).toBe(false);
});
it('keeps an unknown command on same-account hide, clears it on a different account and revokes private data on 403',async()=>{
 page.onShow();await flush();m.request.mockRejectedValue({status:504});await page.command('/synthetic',{reason:'合成操作依据'});
 const key=page.pendingCommand.key;page.onHide();m.request.mockResolvedValue(result());page.onShow();await flush();expect(page.pendingCommand.key).toBe(key);
 page.onHide();m.token='member-b';page.onShow();await flush();expect(page.pendingCommand).toBeNull();expect(page.data.commandPending).toBe(false);
 m.request.mockRejectedValue({status:403,title:'权限已撤销'});await page.command('/synthetic',{reason:'合成新操作依据'});
 expect(page.pendingCommand).toBeNull();expect(page.data).toMatchObject({authority:null,items:[],offers:[],policies:[],canProduct:false});
});
it('does not hide an active write behind a concurrent refresh',async()=>{
 page.onShow();await flush();let finish!:(v:any)=>void;m.request.mockImplementation((o:any)=>o.method?new Promise(r=>finish=r):Promise.resolve(result()));
 const work=page.command('/synthetic',{reason:'合成刷新竞争'});const epoch=page.epoch;await page.load();expect(page.epoch).toBe(epoch);expect(page.data.busy).toBe(true);finish({});await work;expect(page.data.busy).toBe(false);
});

it('cancels an outstanding read on hide and applies only the new result after resume',async()=>{
 let finish!:(r:unknown)=>void;
 const abort=vi.fn();
 m.request.mockImplementationOnce((options:any)=>{
  options.registerAbort(abort);
  return new Promise(resolve=>finish=resolve);
 });
 page.onShow();await flush();page.onHide();
 expect(abort).toHaveBeenCalledOnce();
 page.onShow();await flush();
 finish({...result(),offers:[]});await flush();
 expect(page.data.offers).toHaveLength(1);
 expect(m.request.mock.calls.filter(([o])=>o.method)).toHaveLength(0);
});

it.each([401,403])('clears private fulfillment and review data on a denied pagination read (%i)',async status=>{
 page.onShow();await flush();
 const privateRow={id:'synthetic',address:{recipientName:'合成用户'},state:'placed'};
 page.setData({items:[privateRow],selected:privateRow,nextCursor:'private',canFulfill:true,canFeature:true,
  policyOpen:true,suggestionRows:[{id:'private'}],tracking:'synthetic-waybill',offerSelected:{skuId:'private'}});
 m.request.mockRejectedValueOnce({status,title:'权限已撤销'});
 await page.readRedemptions(true);
 expect(page.data).toMatchObject({authority:null,items:[],nextCursor:null,selected:null,offerSelected:null,tracking:'',
  error:'权限已撤销',loading:false,policyOpen:false,suggestionRows:[],canFeature:false,canFulfill:false});
 await page.fulfill();
 expect(wx.showModal).not.toHaveBeenCalled();
});

it('does not reapply a pending address read after a concurrent suggestion review permission failure',async()=>{
 page.onShow();await flush();page.setData({canFeature:true,canFulfill:true});
 let finish!:(value:unknown)=>void;
 m.request.mockImplementationOnce(()=>new Promise(r=>finish=r)).mockRejectedValueOnce({status:403});
 const request=page.readRedemptions();
 await page.loadSuggestionReview();
 finish({items:[{id:'private',state:'placed'}]});await request;
 expect(page.data).toMatchObject({items:[],selected:null,authority:null,loading:false,canFulfill:false,canFeature:false});
});

const oldOffer={skuId:'old-sku',skuVersion:2,productId:'old-product',productVersion:7};
function selectPrivateOffer(){
 page.setData({offerSelected:oldOffer,offerMode:'redeem',offerPoints:'450',offerLimit:'2',promoStarts:'old-time',
  suggestionRows:[{id:'old-review'}],items:[{id:'old-shipment'}],tracking:'old-waybill',policyVersion:'old-version'});
}
it.each(['save','retry','read'])('clears the active operator on a token-clearing AUTH_REVOKED response during %s',async operation=>{
 page.onShow();await flush();
 selectPrivateOffer();
 if(operation==='retry'){
  m.request.mockRejectedValueOnce({status:504});
  await page.saveOffer();
  expect(page.data.commandPending).toBe(true);
 }
 m.request.mockImplementationOnce(async()=>{m.token='';throw {status:401,code:'AUTH_REVOKED'};});
 if(operation==='read'){
  page.setData({canFulfill:true});
  await page.readRedemptions();
 }else if(operation==='retry'){page.retryCommand();await flush();}
 else await page.saveOffer();
 expect(page.data).toMatchObject({authority:null,offerSelected:null,items:[],offers:[],busy:false,loading:false,
  commandPending:false,canProduct:false,canFulfill:false,tracking:'',policyVersion:'',offerPoints:'',promoStarts:'',suggestionRows:[]});
 expect(page.pendingCommand).toBeNull();
 m.token='member-b';
 page.onShow();await flush();
 m.request.mockClear();
 page.retryCommand();await page.saveOffer();
 expect(m.request).not.toHaveBeenCalled();
});

it('does not retain a previous operator’s open editor when show is called without hide',async()=>{
 page.onShow();await flush();
 selectPrivateOffer();
 m.token='member-b';
 page.onShow();await flush();
 expect(page.data).toMatchObject({authority:expect.anything(),canProduct:true,offerSelected:null,offerPoints:'',tracking:'',items:[]});
 m.request.mockClear();
 await page.saveOffer();
 expect(m.request).not.toHaveBeenCalled();
});

it('does not let a late revocation clear a newer session or duplicate a write on re-entry',async()=>{
 page.onShow();await flush();
 selectPrivateOffer();
 let reject!:(e:unknown)=>void;
 m.request.mockImplementationOnce(()=>new Promise((_,r)=>{reject=r;}));
 const first=page.saveOffer();
 const epoch=page.epoch;
 page.onShow();
 page.retryCommand();
 expect(page.epoch).toBe(epoch);
 expect(page.data.busy).toBe(true);
 expect(m.request.mock.calls.filter(([o])=>o.method)).toHaveLength(1);
 m.token='member-b';
 page.onShow();await flush();
 page.setData({offerSelected:{skuId:'new'},offerPoints:'600'});
 reject({status:401,code:'AUTH_REVOKED'});await first;
 expect(page.data).toMatchObject({canProduct:true,offerSelected:{skuId:'new'},offerPoints:'600',busy:false,error:''});
});

it('discards an uncertain result before retry if the context changed without replacing the token',async()=>{
 page.onShow();await flush();
 selectPrivateOffer();
 m.request.mockRejectedValueOnce({status:504});
 await page.saveOffer();
 expect(page.pendingCommand).toBeTruthy();
 const {invalidateCommerceRecoveryContext}=await import('../../apps/miniprogram/services/commerce-command-store');
 invalidateCommerceRecoveryContext();
 m.request.mockClear();
 page.retryCommand();await flush();
 expect(m.request).not.toHaveBeenCalled();
 expect(page.pendingCommand).toBeNull();
 expect(page.data).toMatchObject({canProduct:false,authority:null,busy:false,commandPending:false,items:[],offerSelected:null});
});
