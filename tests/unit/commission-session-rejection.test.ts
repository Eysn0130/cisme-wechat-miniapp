import {afterEach,beforeEach,expect,it,vi} from 'vitest';

vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
const ownerId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const status={membershipState:'active',eligible:true,commission:{currency:'CNY',availableCents:3200,pendingCents:110,
  paymentHeldCents:10,settledCents:800,recoveryCents:0,reservedRecoveryCents:0}};
const navigate=vi.fn();
let app:any,page:any,calls:any[];
const flush=async()=>{for(let i=0;i<25;i++)await Promise.resolve();};

beforeEach(async()=>{
  vi.resetModules();navigate.mockClear();calls=[];
  const storage=new Map<string,unknown>();
  app={globalData:{apiBaseUrl:'https://isolated.invalid',sessionToken:'test-member-a',privacyRightsToken:'',sessionStorageKey:'test.session'}};
  vi.stubGlobal('getApp',()=>app);
  vi.stubGlobal('getCurrentPages',()=>[{route:'pages/commission/index',options:{}}]);
  vi.stubGlobal('Page',(definition:any)=>{page={...definition,data:structuredClone(definition.data),
    setData(patch:object,callback?:()=>void){Object.assign(this.data,patch);callback?.();}};});
  vi.stubGlobal('wx',{
    getStorageSync:(k:string)=>storage.get(k)||'',setStorageSync:(k:string,v:unknown)=>storage.set(k,v),
    removeStorageSync:(k:string)=>storage.delete(k),getStorageInfoSync:()=>({keys:[...storage.keys()]}),
    redirectTo:navigate,reLaunch:navigate,switchTab:navigate,navigateTo:navigate,login:navigate,
    request:(o:any)=>{calls.push(o);return {abort:()=>o.fail({errMsg:'request:fail abort'})};}
  });
  await import('../../apps/miniprogram/pages/commission/index');
  // Keep the actual API transport, session rejection observer and two history reads.
  page.loadRuntime=vi.fn();page.loadRecovery=vi.fn();page.loadRecordedHistory=vi.fn();
  const loading=page.load();await flush();
  calls[0].success({statusCode:200,data:status});await loading;await flush();
  expect(page.data.availableLabel).toBe('32.00');
  expect(calls).toHaveLength(3);
});
afterEach(()=>{page?.onUnload();vi.unstubAllGlobals();});

it.each(['settlement-requests','credit-conversions'])('clears visible balances on %s rejection without replaying or dropping a pending settlement',async endpoint=>{
  const ledger=await import('../../apps/miniprogram/services/commerce-command-store');
  ledger.putCommerceCommand({version:1,ownerId,environment:'synthetic',kind:'settlement',objectId:null,key:'test-settlement-key',
    payload:{amountCents:100,reason:'合成审核说明'},createdAt:1234,dispatched:true});
  page.setData({amount:'1.00',reason:'合成审核说明',creditAmount:'1.00',formVisible:true,creditFormVisible:true,
    recordedGroups:[{kind:'settlement'}],recoveryRows:[{key:'test-settlement-key'}],requests:[{id:'old'}],
    creditRows:[{id:'prior'}],creditCursor:'credit-page',nextCursor:'pending-page',isolatedTransfer:true,isolatedCredit:true});
  const target=calls.find(r=>r.url.includes(endpoint));
  target.success({statusCode:401,data:{code:'AUTH_REVOKED'}});
  await flush();
  for(const delayed of calls.slice(1))delayed.success({statusCode:200,data:{items:[{id:'late'}],totalCount:1}});
  await flush();
  expect(page.data).toMatchObject({status:null,coreReady:false,loading:false,busy:false,availableLabel:'',pendingLabel:'',
    heldLabel:'',settledLabel:'',recoveryLabel:'',reason:'',amount:'',creditAmount:'',requestsLoading:false,creditLoading:false,
    formVisible:false,creditFormVisible:false,recordedGroups:[],recoveryRows:[],requests:[],creditRows:[],nextCursor:null,
    creditCursor:null,isolatedTransfer:false,isolatedCredit:false,error:expect.stringContaining('登录状态已失效')});
  await page.submit();await page.submitCredit();
  expect(calls).toHaveLength(3);expect(navigate).not.toHaveBeenCalled();
  expect(ledger.readCommerceCommands()).toEqual([expect.objectContaining({ownerId,key:'test-settlement-key',dispatched:true,payload:null})]);
});

it('ignores the previous account’s rejected history after the new account loads',async()=>{
  const old=calls[1];
  page.onHide();
  const api=await import('../../apps/miniprogram/services/api');
  api.setSessionToken('test-member-b');
  page.data.visible=true;
  const loading=page.load();await flush();
  calls.at(-1).success({statusCode:200,data:{...status,commission:{...status.commission,availableCents:4800}}});
  await loading;
  old.success({statusCode:401,data:{code:'AUTH_REVOKED'}});await flush();
  expect(page.data).toMatchObject({availableLabel:'48.00',coreReady:true,error:''});
  expect(app.globalData.sessionToken).toBe('test-member-b');
  expect(navigate).not.toHaveBeenCalled();
});
