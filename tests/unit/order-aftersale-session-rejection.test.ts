import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../apps/miniprogram/services/layout", () => ({
  currentChromeStyle: () => "", shouldReduceMotion: () => false, motionDuration: () => 0
}));
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const owner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const navigate = vi.fn();
let app: any, page: any, calls: any[], storage: Map<string,unknown>;
type Route = "order-detail" | "aftersale";

beforeEach(() => {
  vi.resetModules(); navigate.mockClear(); calls=[]; storage=new Map();
  app={globalData:{sessionToken:"local-a",privacyRightsToken:"",apiBaseUrl:"https://synthetic.invalid",sessionStorageKey:"local.session"}};
  vi.stubGlobal("getApp",()=>app);
  vi.stubGlobal("Page",(config:any)=>{page={...config,data:structuredClone(config.data),
    setData(patch:object,done?:()=>void){Object.assign(this.data,patch);done?.();}};});
  vi.stubGlobal("wx",{
    getStorageSync:(key:string)=>storage.get(key)||"",setStorageSync:(key:string,value:unknown)=>storage.set(key,value),
    removeStorageSync:(key:string)=>storage.delete(key),getStorageInfoSync:()=>({keys:[...storage.keys()]}),
    navigateTo:navigate,redirectTo:navigate,reLaunch:navigate,switchTab:navigate,login:navigate,
    request:(o:any)=>{calls.push(o);return {abort:()=>o.fail({errMsg:"request:fail abort"})};}
  });
});
afterEach(()=>{page?.onUnload();vi.unstubAllGlobals();});

async function mount(route:Route){
  vi.stubGlobal("getCurrentPages",()=>[{route:"pages/"+route+"/index",options:{id}}]);
  if(route==="order-detail"){
    await import("../../apps/miniprogram/pages/order-detail/index");
    page.onLoad({id});page.loadRuntime=vi.fn();page.syncSession();
  }else{
    await import("../../apps/miniprogram/pages/aftersale/index");
    page.onLoad({caseId:id});page.visible=true;
  }
  // Use real request ownership, cancellation and 401 handling with synthetic wx callbacks.
  const reading=page.load();
  await vi.waitFor(()=>expect(calls).toHaveLength(1));
  expect(calls[0].header.Authorization).toBe("Bearer local-a");
  return {reading};
}
function reject(req:any){req.success({statusCode:401,data:{code:"AUTH_REVOKED"}});}
function privateView(route:Route){
  if(route==="order-detail") {
    page.setData({order:{id,address:{recipientName:"合成收件人"}},shipment:{waybill:"合成运单"},
      supportSheetOpen:true,sheetReason:"合成说明",sheetAvailable:[{lineId:id}],sheetCase:{id},refunds:[{reason:"合成退款"}],
      refundFormVisible:true,refundReason:"合成原因",trackingSheetOpen:true,tracking:{events:[{}]},coreReady:true});
  }else{
    page.setData({selected:{id},items:[{id}],note:"合成说明",returnPhone:"合成电话",pickupOpen:true,
      pickupAddress:{name:"合成收件人"},shipmentInstruction:{address:"合成地址"},tracking:"合成运单",
      capabilities:["commerce.aftersale.review"],canOrder:true,coreReady:true});
    page.pending={key:"local-pending",path:"/mock",data:{note:"合成说明"}};
  }
}
function expectCleared(route:Route){
  expect(app.globalData.sessionToken).toBe("");
  expect(navigate).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({loading:false,coreReady:false,busy:false,error:expect.stringContaining("登录状态已失效")});
  expect(JSON.stringify(page.data)).not.toContain("合成");
  if(route==="order-detail")expect(page.data).toMatchObject({
    order:null,shipment:null,tracking:null,trackingSheetOpen:false,supportSheetOpen:false,
    sheetReason:"",sheetCase:null,sheetAvailable:[],refunds:[],refundFormVisible:false,refundReason:""
  });
  else{
    expect(page.data).toMatchObject({selected:null,items:[],note:"",returnPhone:"",pickupOpen:false,pickupAddress:null,
      shipmentInstruction:null,tracking:"",capabilities:[],canOrder:false,needsReconcile:true,reconciliationReady:false});
    expect(page.pending).toBeNull();expect(page.timer).toBeNull();
  }
}

for(const route of ["order-detail","aftersale"] as const){
  it(route+" clears the visible private projection on a real transport rejection without losing the pending key",async()=>{
    const {reading}=await mount(route);
    const ledger=await import("../../apps/miniprogram/services/commerce-command-store");
    ledger.putCommerceCommand({version:1,ownerId:owner,environment:"synthetic",kind:"refund",objectId:id,
      key:"local-recovery-01",payload:{amountCents:100,reason:"合成说明"},createdAt:1234,dispatched:true});
    privateView(route);
    reject(calls[0]);await reading;
    expectCleared(route);
    expect(ledger.readCommerceCommands()).toEqual([expect.objectContaining({
      ownerId:owner,key:"local-recovery-01",dispatched:true,payload:null
    })]);
  });

  it(route+" clears private data on a sibling rejection and ignores the late page reply",async()=>{
    const {reading}=await mount(route);
    privateView(route);
    const api=await import("../../apps/miniprogram/services/api");
    const sibling=api.request({path:"/v1/me/profile"});
    await vi.waitFor(()=>expect(calls).toHaveLength(2));
    reject(calls[1]);await sibling.catch(()=>{});
    await reading;
    calls[0].success({statusCode:200,data:{id,reason:"合成迟到回复"}});
    await Promise.resolve();
    expectCleared(route);
  });

  it(route+" ignores a previous account's delayed response after the view has been replaced",async()=>{
    const {reading}=await mount(route);
    const api=await import("../../apps/miniprogram/services/api");
    page.onHide();api.setSessionToken("local-b");
    page.setData({error:"新账号页面"});
    reject(calls[0]);await reading;
    expect(page.data.error).toBe("新账号页面");
    expect(app.globalData.sessionToken).toBe("local-b");
    expect(navigate).not.toHaveBeenCalled();
  });
}
