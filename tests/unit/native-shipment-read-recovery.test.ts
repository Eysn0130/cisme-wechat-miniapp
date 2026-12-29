import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../../apps/miniprogram/services/layout", () => ({ currentChromeStyle: () => "", shouldReduceMotion: () => false }));

const orderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", caseId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const conversationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", mediaId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const messages = "/v1/management/support/conversations/" + conversationId + "/messages";
const carriers = "/v1/management/shipments/carriers";
const ok = { statusCode: 200, data: { carriers: [{ id: "A", name: "测试承运商" }] } };
const transient = { statusCode: 503, data: { code: "TEMPORARILY_UNAVAILABLE" } };
const app = { globalData: { sessionToken: "isolated", privacyRightsToken: "", apiBaseUrl: "https://isolated.invalid" } };
let page: any, visible: any, watch: typeof import("../../apps/miniprogram/services/read-recovery").watchReadRecovery;
let requests: any[], downloads: any[];
const preview = vi.fn(), unlink = vi.fn();

beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules(); vi.spyOn(Math, "random").mockReturnValue(0);
  preview.mockReset(); unlink.mockReset();
  requests = []; downloads = [];
  app.globalData.sessionToken = "isolated";
  vi.stubGlobal("getApp", () => app);
  vi.stubGlobal("getCurrentPages", () => [visible]);
  vi.stubGlobal("wx", {
    getStorageSync: () => "", previewImage: preview, getFileSystemManager: () => ({ unlink }),
    request(o: any) { requests.push(o); return { abort: vi.fn() }; },
    downloadFile(o: any) { o.abort = vi.fn(); downloads.push(o); return o; }
  });
  vi.stubGlobal("Page", (definition: any) => {
    page = visible = { ...definition, data: structuredClone(definition.data), setData(patch: Record<string, unknown>) {
      for (const [key,value] of Object.entries(patch)) {
        const index = /^caseImages\[(\d+)\]$/.exec(key);
        if (index) this.data.caseImages[Number(index[1])] = value;
        else this.data[key] = value;
      }
    }};
  });
  watch = (await import("../../apps/miniprogram/services/read-recovery")).watchReadRecovery;
});
afterEach(() => {
  expect(requests.every(x => x.method === "GET")).toBe(true);
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function order() {
  await import("../../apps/miniprogram/pages/management-order-detail/index");
  Object.assign(page, { route: "pages/management-order-detail/index", lastReadToken: "isolated", lastRevision: 0,
    capabilities: ["support.read","commerce.aftersale.review"], caseSnapshot: { id: caseId, orderId, supportConversationId: conversationId },
    caseImageRead: { caseId, conversationId, generation: "1:1", before: 17, jobs: new Map(), attempts: new Map() } });
  page.setData({ loading: false, pageAlive: true, id: orderId, order: { id: orderId }, shipment: { orderId, logisticsState: "awaiting_dispatch" },
    canOpenAftersale: true, canDispatch: true, canReadShipment: true });
}
async function rewards() {
  await import("../../apps/miniprogram/pages/management-rewards/index");
  Object.assign(page, { route: "pages/management-rewards/index", token: "isolated", context: 0, alive: true, visible: true });
  page.setData({ manager: { permissions: { fulfill: true } }, loading: false, sheet: "detail", detail: { id: caseId, state: "placed" } });
}
const clock = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function startDownload() {
  await order();
  const result = page.loadCaseImages();
  requests[0].success({ statusCode: 200, data: { conversation: {id:conversationId}, contextVersion:1, contextStartSequence:1, olderCursor:null,
    messages:[{sequence:7,senderType:"user",relatedOrderId:orderId,attachments:[{id:mediaId,mimeType:"image/jpeg",
      previewPath:"/v1/management/support/conversations/"+conversationId+"/media/"+mediaId}]}] } });
  await result;
  expect(downloads).toHaveLength(1);
}
it("re-reads only the original failed older page and never starts a fresh actionable request", async () => {
  await order();
  const result = page.moreCaseImages();
  requests[0].success(transient); await clock(40);
  requests[1].success(transient); await result;
  expect(page.data).toMatchObject({ caseImagePath: messages, caseImagesError:true });
  expect(watch("caseImages",vi.fn(),carriers)).toBeUndefined();
  const scheduled = watch("caseImages",()=>void page.recoverCaseImages(),messages);
  expect(scheduled).toBeTypeOf("function");
  await clock(2600);
  expect(requests.map(x=>x.url)).toEqual(Array(3).fill(app.globalData.apiBaseUrl+messages+"?limit=40&before=17"));
  requests[2].success({statusCode:200,data:{conversation:{id:conversationId},contextVersion:1,contextStartSequence:1,messages:[],olderCursor:null}});
  await clock();
  expect(page.data.caseImagesError).toBe(false);
  expect(page.data.caseImagesMore).toBe(false);
  expect(downloads).toHaveLength(0);
});
it("limits automatic media retries to two, without turning preview into a download button",async()=>{
  await startDownload();
  for(const [i,delay] of [600,1800,12000].entries()){
    downloads[i].fail({errMsg:"downloadFile:fail timeout"});
    await clock();
    page.previewCaseImage({currentTarget:{dataset:{id:mediaId}}});
    expect(downloads).toHaveLength(i+1);
    await clock(delay);
  }
  expect(downloads).toHaveLength(3);
  expect(preview).not.toHaveBeenCalled();
  expect(page.data.caseImages[0]).toMatchObject({failed:true,localPath:""});
});
it.each(["hide","identity","generation","case","access","replaced"])("cancels pending image recovery on %s",async(change)=>{
  await startDownload();
  downloads[0].success({statusCode:502,tempFilePath:"incomplete"});
  await clock();
  if(change==="hide")page.onHide();
  if(change==="identity")app.globalData.sessionToken="another";
  if(change==="generation")page.caseImageRead.generation="2:7";
  if(change==="case")page.caseSnapshot.id="another";
  if(change==="access")page.capabilities=[];
  if(change==="replaced")visible={};
  await clock(3000);
  expect(downloads).toHaveLength(1);
});
it("releases unreadable files, ignores stale image events and removes private previews on hide",async()=>{
  await startDownload();
  downloads[0].success({statusCode:200,tempFilePath:"old"});await clock();
  page.caseImageFailed({currentTarget:{dataset:{id:mediaId,file:"old"}}});
  expect(unlink).toHaveBeenCalledWith(expect.objectContaining({filePath:"old"}));
  await clock(600);
  downloads[1].success({statusCode:200,tempFilePath:"fresh"});await clock();
  page.caseImageFailed({currentTarget:{dataset:{id:mediaId,file:"old"}}});
  page.previewCaseImage({currentTarget:{dataset:{id:mediaId}}});
  expect(preview).toHaveBeenCalledWith({current:"fresh",urls:["fresh"]});
  page.onHide();await clock(4000);
  expect(unlink).toHaveBeenCalledWith(expect.objectContaining({filePath:"fresh"}));
  expect(downloads).toHaveLength(2);
});
it.each([401,403,404])("does not retry private media HTTP %i",async statusCode=>{
  await startDownload();downloads[0].success({statusCode,tempFilePath:"refused"});await clock(3000);
  expect(downloads).toHaveLength(1);
  if(statusCode!==404)expect(page.data.caseImages).toEqual([]);
});
for(const kind of ["order","reward"]){
  const open=kind==="order"?order:rewards,read=()=>kind==="order"?page.loadCarriers():page.readCarriers();
  it(kind+" rechecks the carriers only, preserving a manual entry while a late list returns",async()=>{
    await open();
    const first=read();requests[0].success(transient);await first;
    expect(page.data.carrierRecovery).toBe(true);
    watch("carriers",()=>void page.recoverCarriers(),carriers);
    await clock(2600);
    expect(requests).toHaveLength(2);
    expect(requests[1].url).toBe(app.globalData.apiBaseUrl+carriers);
    page.shipmentFormInput({detail:{field:"carrierName",value:"手工承运商"}});
    requests[1].success(ok);await clock();
    expect(page.data.manualCarrier).toBe(true);
    expect(kind==="order"?page.data.form.carrierName:page.data.carrierInput).toBe("手工承运商");
    expect(page.data.carrierRecovery).toBe(false);
  });
  it.each(["pending","denied","hidden","edited","role"]) (kind+" leaves carrier recovery idle when %s",async state=>{
    await open();
    const first=read();requests[0].success(state==="denied"?{statusCode:503,data:{code:"SHIPPING_OUTBOUND_NOT_AUTHORIZED"}}:transient);
    await first;
    if(state==="pending"){page.pendingDispatch={};page.data.pending={};}
    if(state==="hidden")visible={};
    if(state==="edited")page.shipmentFormInput({detail:{field:"carrierName",value:"自己填写"}});
    if(state==="role"){page.data.canDispatch=false;if(page.data.manager)page.data.manager.permissions.fulfill=false;}
    await page.recoverCarriers();await clock(5000);
    expect(requests).toHaveLength(1);
  });
}
it("binds only passive reads for missing images and carrier lists",()=>{
  const source="apps/miniprogram/pages/management-order-detail/";
  const item=readFileSync(source+"index.wxml","utf8");
  const form=readFileSync(source+"components/shipment-form/index.wxml","utf8");
  expect(item).toContain('bind:recover="recoverCaseImages"');
  expect(item).not.toMatch(/retryCaseImages|重新加载图片|>重试<\/text>/);
  expect(form).toContain('read-path="/v1/management/shipments/carriers"');
  expect(form).not.toContain('bindtap="retry"');
});
