import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
const mocks = vi.hoisted(() => ({ token: "member-a", request: vi.fn() }));
vi.mock("../../apps/miniprogram/services/api", () => ({ request: mocks.request, requireMemberAccess: () => Boolean(mocks.token),
  historicalCommerceToken: () => mocks.token, historicalCommerceClosed: () => false, requireHistoricalCommerceAccess: () => Boolean(mocks.token) }));
vi.mock("../../apps/miniprogram/services/layout", () => ({ currentChromeStyle: () => "", shouldReduceMotion: () => false }));
const deferred = <T = any>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const storage = new Map<string, unknown>();
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const authority = { version: 1, managementAvailable: true, capabilities: ["support.read", "commerce.refund.approve"] };
const membership = { eligible: true, membershipState: "active", expiresAt: null, directReferralCount: 0, verifiedOrderCount: 1, settlementAvailable: false,
  commission: { availableCents: 1200, pendingCents: 0, paymentHeldCents: 0, settledCents: 0, recoveryCents: 0, reservedRecoveryCents: 0, netEarnedCents: 1200, currency: "CNY" } };
const order = { id, version: 2, orderNumber: "SYNTHETIC-ONLY-1", status: "paid", transactionSourceKind: "verified_commerce", currency: "CNY",
  totalCents: 1200, subtotalCents: 1200, memberDiscountCents: 0, shippingCents: 0, creditTenderCents: 0, cashPayableCents: 1200,
  createdAt: "2026-09-20T00:00:00Z", expiresAt: "2026-09-20T00:30:00Z", pricingRuleVersion: "synthetic-v1", lines: [], address: null };
const runtime = { version: 1, orderFlowEnabled: true, paymentAvailable: false, paymentOnboarding: "IN_PROGRESS", currency: "CNY",
  scope: "verified_isolated_test", isolatedMoneyOperationsAvailable: true, isolatedTransferAvailable: true, isolatedCreditCheckoutAvailable: true };
type Name = "management" | "commission" | "order-detail";
let page: any, core: ReturnType<typeof deferred>, auxiliary: ReturnType<typeof deferred>, attention: ReturnType<typeof deferred>, aborts: Map<string, ReturnType<typeof vi.fn>>;
async function loadPage(name: Name) {
  if (name === "management") await import("../../apps/miniprogram/pages/management/index");
  else if (name === "commission") await import("../../apps/miniprogram/pages/commission/index");
  else { await import("../../apps/miniprogram/pages/order-detail/index"); page.onLoad({ id }); }
  return page;
}
const coreValue = (name: Name) => name === "management" ? authority : name === "commission" ? membership : order;
const corePath = (name: Name) => name === "management" ? "/v1/me/authority" : name === "commission" ? "/v1/me/commercial-membership" : `/v1/me/orders/${id}`;
const facts = (name: Name) => name === "management" ? page.data.authority : name === "commission" ? page.data.status : page.data.order;
const closed = (name: Name) => {
  if (name === "management") expect(page.data.canFinance).toBe(false);
  else if (name === "commission") { expect(page.data.isolatedTransfer).toBe(false); expect(page.data.isolatedCredit).toBe(false); }
  else expect(page.data.isolatedPayment).toBe(false);
};
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); mocks.token = "member-a"; storage.clear(); core = deferred(); auxiliary = deferred(); attention = deferred(); aborts = new Map();
  mocks.request.mockImplementation((options: any) => {
    const abort = vi.fn(); aborts.set(options.path, abort); options.registerAbort?.(abort);
    if (options.path === "/v1/me/profile") return Promise.resolve({ id });
    if (options.path.startsWith("/v1/me/commerce/command-receipts/")) return Promise.resolve({ version: 1, memberId: id, kind: options.path.split("/").pop().split("?")[0], status: "not_observed", record: null });
    if (options.path === "/v1/commerce/orders/status") return auxiliary.promise;
    if (options.path === "/v1/management/attention") return attention.promise;
    if (["/v1/me/authority", "/v1/me/commercial-membership", `/v1/me/orders/${id}`].includes(options.path)) return core.promise;
    if (options.path.includes("refund-requests")) return Promise.resolve({ items: [], totalCount: 0, nextCursor: null });
    if (options.path.includes("settlement-requests")) return Promise.resolve({ items: [], totalCount: 0, nextCursor: null });
    if (options.path.includes("credit-conversions")) return Promise.resolve({ items: [], totalCount: 0, availableCents: 0, nextCursor: null });
    throw new Error(`Unexpected synthetic request: ${options.path}`);
  });
  (globalThis as any).getApp = () => ({ globalData: { sessionToken: mocks.token, apiBaseUrl: "https://synthetic.invalid", cloudFunction: null } });
  (globalThis as any).wx = { getStorageSync: (key: string) => storage.get(key), setStorageSync: (key: string, value: unknown) => storage.set(key, structuredClone(value)), removeStorageSync: (key: string) => storage.delete(key), navigateTo: vi.fn(), navigateBack: vi.fn(), switchTab: vi.fn(), showToast: vi.fn(), showModal: vi.fn().mockResolvedValue({ confirm: true }) };
  (globalThis as any).Page = (definition: any) => { page = { ...definition, data: structuredClone(definition.data), setData(patch: any, callback?: () => void) { Object.assign(this.data, patch); callback?.(); } }; };
});
it('keeps management attention separate from core access and drops old-account results',async()=>{
  await loadPage('management');void page.load();core.resolve(authority);await flush();
  expect(page.data.coreReady).toBe(true);expect(page.data.attention).toBeNull();
  mocks.token='member-b';attention.resolve({version:1,counts:{support:{count:7}}});await flush();
  expect(page.data.attention).toBeNull();
  attention=deferred();core=deferred();void page.load();core.resolve(authority);await flush();
  attention.resolve({version:1,counts:{support:{count:2},newAftersales:{count:1}}});await flush();
  expect(page.data.attention).toMatchObject({support:{count:2},newAftersales:{count:1}});
  expect(page.data.attentionHasItems).toBe(true);
  page.onHide();expect(page.data.attention).toBeNull();expect(page.data.attentionHasItems).toBe(false);
});
it.each(['authority first','runtime first','grants changed'])('revalidates the retained menu without flashing finance or pending work (%s)',async sequence=>{
 const grants={...authority,capabilities:[...authority.capabilities,'commerce.order.read']};
 const counts={pendingRefunds:{count:2},support:{count:3}};
 await loadPage('management');void page.load();
 core.resolve(grants);auxiliary.resolve(runtime);attention.resolve({version:1,counts});await flush();
 expect(page.data).toMatchObject({canFinance:true,attention:counts,attentionHasItems:true});
 page.openOrders();page.onHide();core=deferred();auxiliary=deferred();attention=deferred();
 page.onShow();await flush();
 expect(page.data).toMatchObject({canFinance:true,attention:counts,coreReady:false,financeChecking:true});
 if(sequence==='runtime first'){auxiliary.resolve(runtime);await flush();}
 page.openFinance();page.openOrders();expect(wx.navigateTo).toHaveBeenCalledOnce();
 core.resolve(sequence==='grants changed'?{...authority,capabilities:['support.read']}:grants);await flush();
 expect(page.data.coreReady).toBe(true);
 if(sequence==='grants changed'){
  expect(page.data).toMatchObject({canFinance:false,canOrders:false,attention:null,attentionHasItems:false});
  auxiliary.resolve(runtime);await flush();page.openFinance();
  expect(wx.navigateTo).toHaveBeenCalledOnce();return;
 }
 expect(page.data).toMatchObject({canFinance:true,attention:counts,attentionHasItems:true});
 if(sequence==='authority first'){
  page.openFinance();expect(wx.navigateTo).toHaveBeenCalledOnce();
  auxiliary.resolve(runtime);await flush();
 }
 attention.resolve({version:1,counts:{support:{count:1}}});await flush();
 expect(page.data.attention).toEqual({support:{count:1}});
 page.openFinance();expect(wx.navigateTo).toHaveBeenCalledTimes(2);
});
it('shows a refund reminder only while the existing finance action is available',async()=>{
  await loadPage('management');void page.load();core.resolve(authority);await flush();
  attention.resolve({version:1,counts:{pendingRefunds:{count:1}}});await flush();
  expect(page.data.attentionHasItems).toBe(false);
  auxiliary.resolve(runtime);await flush();
  expect(page.data.canFinance).toBe(true);
  expect(page.data.attentionHasItems).toBe(true);
  expect(readFileSync('apps/miniprogram/pages/management/index.wxml','utf8')).toContain('wx:if="{{canFinance && attention.pendingRefunds');
  page.openFinance({currentTarget:{dataset:{attention:"refund"}}});
  expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:"/pages/management-finance/index?section=refund"}));
  page.setData({runtimeState:'error',runtimeStatus:null});page.applyRuntime();
  expect(page.data.attentionHasItems).toBe(false);
});
it('keeps finance status out of the support-only management view',async()=>{
  await loadPage('management');void page.load();
  core.resolve({...authority,capabilities:['support.read']});auxiliary.resolve(runtime);await flush();
  expect(page.data.coreReady).toBe(true);
  expect(page.data.hasFinanceCapability).toBe(false);
  expect(page.data.canFinance).toBe(false);
  expect(readFileSync('apps/miniprogram/pages/management/index.wxml','utf8')).toContain('<block wx:if="{{hasFinanceCapability && !canFinance}}"><read-notice');
});
it('shows settlement and credit conversion history on the same Beijing date boundary',async()=>{
  const createdAt='2026-11-29T16:10:00.000Z';
  mocks.request.mockImplementation((options:any)=>{
    if(options.path.startsWith('/v1/me/commission/settlement-requests'))return Promise.resolve({items:[{id:'settlement',amountCents:1200,state:'requested',createdAt}],totalCount:1,nextCursor:null});
    if(options.path.startsWith('/v1/me/commission/credit-conversions'))return Promise.resolve({items:[{id:'credit',amountCents:1200,availableCents:100,createdAt}],totalCount:1,nextCursor:null,availableCents:100});
    return Promise.resolve({status:'not_observed'});
  });
  await loadPage('commission');
  page.lastSessionRevision=(await import('../../apps/miniprogram/services/commerce-command-store')).commerceContextRevision();
  page.setData({coreReady:true});
  await page.loadRequests(page.data.epoch,mocks.token);
  await page.loadCredits(page.data.epoch,mocks.token);
  expect(page.data.requests[0]?.createdLabel).toBe('2026-11-30 00:10');
  expect(page.data.creditRows[0]?.createdLabel).toBe('2026-11-30 00:10');
});
describe.each<Name>(["management", "commission", "order-detail"])("PERF-11/12: %s", name => {
  it("renders core facts and their actual display fields while runtime never settles", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); await flush();
    expect(page.data.loading).toBe(false); expect(facts(name)).toMatchObject(coreValue(name));
    expect(page.data.runtimeState).toBe("loading"); closed(name);
    if (name === "commission") expect(page.data.availableLabel).toBe("12.00");
    if (name === "order-detail") expect(page.data.order).toMatchObject({ totalYuan: "12.00", statusLabel: "已支付" });
    if (name === "management") expect(page.data.canSupport).toBe(true);
  });
  it("keeps core usable on runtime failure and retries only the auxiliary request", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.reject(new Error("synthetic offline")); await flush();
    expect(page.data.runtimeState).toBe("error"); expect(facts(name)).toMatchObject(coreValue(name)); closed(name);
    auxiliary = deferred(); page.retryRuntime(); await flush();
    expect(mocks.request.mock.calls.filter(([o]) => o.path === corePath(name))).toHaveLength(1);
    expect(facts(name)).toMatchObject(coreValue(name)); auxiliary.resolve(runtime); await flush();
    expect(page.data.runtimeState).toBe("ready");
  });
  it("does not open financial actions when runtime precedes unresolved or failed core", async () => {
    await loadPage(name); void page.load(); auxiliary.resolve(runtime); await flush(); closed(name);
    core.reject(new Error("synthetic unavailable core")); await flush(); closed(name); expect(page.data.error).not.toBe("");
  });
  it.each(["hide", "unload", "session"])("rejects late reads after %s and requests cancellation of its read subscriptions", async kind => {
    await loadPage(name); void page.load(); await flush();
    if (kind === "hide") page.onHide(); else if (kind === "unload") page.onUnload(); else mocks.token = "member-b";
    if (kind !== "session") { expect(aborts.get(corePath(name))).toHaveBeenCalledTimes(1); expect(aborts.get("/v1/commerce/orders/status")).toHaveBeenCalledTimes(1); }
    core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush(); expect(facts(name)).toBeNull(); closed(name);
  });
  it("does not let a stale runtime retry reopen a newer closed gate", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); await flush();
    const old = auxiliary; auxiliary = deferred(); page.retryRuntime(); auxiliary.resolve({ ...runtime, scope: "disabled", isolatedMoneyOperationsAvailable: false, isolatedTransferAvailable: false, isolatedCreditCheckoutAvailable: false }); await flush();
    old.resolve(runtime); await flush(); expect(page.data.runtimeMode).toBe("disabled"); closed(name);
  });
  it.each([{ ...runtime, scope: "formal" }, { ...runtime, version: 2 }, { ...runtime, paymentAvailable: true }, { ...runtime, isolatedMoneyOperationsAvailable: "true" }])("fails closed on unsupported or malformed capability contract %j", async value => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.resolve(value); await flush();
    closed(name); expect(page.data.runtimeState).toBe("error"); expect(page.data.runtimeMode).toBe("unknown");
  });
  it("renders runtime status without a manual retry control", () => {
    const wxml = readFileSync(`apps/miniprogram/pages/${name}/index.wxml`, "utf8");
    expect(wxml).toContain("runtimeCopy");
    expect(wxml).not.toMatch(/bind(?:tap|:retry)="retryRuntime"/);
    if(name==="management")expect(wxml).toContain(`wx:if="{{runtimeState==='error'}}" message="{{runtimeCopy}}"`);
  });
});

describe.each<Name>(["management", "commission", "order-detail"])("positive and refresh boundaries: %s", name => {
  it("opens only the existing isolated capabilities after both verified facts arrive", async () => {
    await loadPage(name); void page.load(); auxiliary.resolve(runtime); core.resolve(coreValue(name)); await flush();
    expect(page.data.coreReady).toBe(true); expect(page.data.runtimeMode).toBe("test");
    if (name === "management") expect(page.data.canFinance).toBe(true);
    else if (name === "commission") expect(page.data).toMatchObject({ isolatedTransfer: true, isolatedCredit: true });
    else expect(page.data.isolatedPayment).toBe(true);
  });
  it("starts a new core read rather than authorizing an old account's snapshot on runtime retry", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush();
    mocks.token = "member-b"; core = deferred(); auxiliary = deferred(); page.retryRuntime(); await flush();
    expect(facts(name)).toBeNull(); closed(name); expect(page.data.coreReady).toBe(false);
    auxiliary.resolve(runtime); await flush(); closed(name);
  });
  it("does not let hidden reads publish on a later return to the same account", async () => {
    await loadPage(name); void page.load(); const oldCore = core, oldRuntime = auxiliary;
    page.onHide(); core = deferred(); auxiliary = deferred(); page.onShow();
    oldCore.resolve(coreValue(name)); oldRuntime.resolve(runtime); await flush();
    expect(facts(name)).toBeNull(); closed(name);
    core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush(); expect(page.data.coreReady).toBe(true);
  });
  it("does not make an extra core request when a runtime retry is cancelled", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); await flush();
    const firstAbort = aborts.get("/v1/commerce/orders/status")!; auxiliary = deferred(); page.retryRuntime(); await flush();
    expect(firstAbort).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls.filter(([o]) => o.path === corePath(name))).toHaveLength(1);
    page.onHide(); auxiliary.resolve(runtime); await flush(); closed(name);
  });
});
describe.each<Name>(["commission", "order-detail"])("read continuity: %s", name => {
  it("preserves already-read facts during refresh but closes actions until core and runtime are current", async () => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush();
    core = deferred(); auxiliary = deferred(); void page.load(); await flush();
    expect(page.data.loading).toBe(false); expect(facts(name)).toMatchObject(coreValue(name)); expect(page.data.coreReady).toBe(false); closed(name);
    auxiliary.resolve(runtime); await flush(); closed(name);
    core.reject(new Error("synthetic offline refresh")); await flush(); expect(facts(name)).toMatchObject(coreValue(name)); closed(name);
  });
  it.each([401, 403, 404])("scrubs cached private core data after an authoritative %s", async status => {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush();
    core = deferred(); void page.load(); core.reject({ status, title: "synthetic denied" }); await flush();
    expect(facts(name)).toBeNull(); expect(page.data.coreReady).toBe(false); closed(name);
  });
});
it("retains a newer order display without authorizing an older business version", async () => {
  await loadPage("order-detail"); void page.load(); core.resolve(order); auxiliary.resolve(runtime); await flush();
  core = deferred(); void page.load(); core.resolve({ ...order, version: 1, totalCents: 1 }); await flush();
  expect(page.data.order).toMatchObject({ version: 2, totalYuan: "12.00" }); expect(page.data.coreReady).toBe(false); closed("order-detail");
});
it("keeps formal refunds on the aftersale route even when money commands are available", async () => {
  await loadPage("order-detail"); void page.load(); core.resolve(order);
  auxiliary.resolve({version:2,orderFlowEnabled:true,paymentAvailable:true,paymentOnboarding:"READY",currency:"CNY",
    scope:"formal_commerce",formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,
    isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
  await flush();
  expect(page.data.runtimeMode).toBe("formal");
  page.showRefundForm(); expect(page.data.refundFormVisible).toBe(false);
  page.setData({refundFormVisible:true,refundAmount:"2.00",refundReason:"合成正式退款原因"});
  await page.submitRefund();
  expect(mocks.request.mock.calls.some(([options])=>options.method==="POST")).toBe(false);
});
it("revoked management authority closes financial and ordinary navigation despite a successful runtime", async () => {
  await loadPage("management"); void page.load(); core.resolve(authority); auxiliary.resolve(runtime); await flush();
  core = deferred(); void page.load(); core.resolve({ version: 1, managementAvailable: false, capabilities: [] }); await flush();
  expect(page.data).toMatchObject({ canFinance: false, canSupport: false, authority: null, coreReady: false });
  page.openSupport(); page.openFinance(); expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
});
describe.each<"commission" | "order-detail">(["commission", "order-detail"])("write ownership is not read ownership: %s", name => {
  async function prepare() {
    await loadPage(name); void page.load(); core.resolve(coreValue(name)); auxiliary.resolve(runtime); await flush();
    if (name === "commission") page.setData({ creditFormVisible: true, creditAmount: "2.00" });
    else page.setData({ refundFormVisible: true, refundAmount: "2.00", refundReason: "合成退款测试原因" });
  }
  const submit = () => name === "commission" ? page.submitCredit() : page.submitRefund();
  it("does not cancel an in-flight POST on hide and recovers busy state after returning", async () => {
    await prepare(); const write = deferred(), original = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(o => o.method === "POST" ? write.promise : original(o));
    const promise = submit(); await flush();
    const options = mocks.request.mock.calls.find(([o]) => o.method === "POST")![0];
    expect(options.registerAbort).toBeUndefined(); expect(page.data.busy).toBe(true);
    page.onHide(); page.onShow(); expect(page.data.busy).toBe(true);
    write.reject({ code: "NETWORK_TIMEOUT" }); await promise; await flush();
    expect(page.data.busy).toBe(false);
    const key = name === "commission" ? page.data.creditRequestKey : page.data.refundKey;
    expect(key).toBe(options.idempotencyKey);
    const replay = submit(); await flush(); await replay;
    const writes = mocks.request.mock.calls.filter(([o]) => o.method === "POST").map(([o]) => o);
    expect(writes).toHaveLength(2); expect(writes[1].idempotencyKey).toBe(key); expect(writes[1].data).toEqual(writes[0].data);
  });
  it("ignores double taps during the confirmation dialog and performs only one write", async () => {
    await prepare(); const answer = deferred(); (globalThis as any).wx.showModal.mockReturnValue(answer.promise);
    const first = submit(), second = submit(); await flush();
    expect((globalThis as any).wx.showModal).toHaveBeenCalledTimes(1);
    answer.resolve({ confirm: true }); await Promise.all([first, second]); await flush();
    expect(mocks.request.mock.calls.filter(([o]) => o.method === "POST")).toHaveLength(1);
  });
  it("does not start a write from a confirmation that arrives after hiding", async () => {
    await prepare(); const answer = deferred(); (globalThis as any).wx.showModal.mockReturnValue(answer.promise);
    const first = submit(); page.onHide(); answer.resolve({ confirm: true }); await first;
    expect(mocks.request.mock.calls.filter(([o]) => o.method === "POST")).toHaveLength(0);
  });
});

it("management blocks all stale-account navigation before onShow runs", async () => {
  await loadPage("management"); void page.load();
  core.resolve({...authority,capabilities:["support.read","commerce.refund.approve","commerce.product.manage","commerce.order.read","member.profile.read"]});
  auxiliary.resolve(runtime); await flush(); mocks.token="member-b";
  page.openSupport();page.openCatalog();page.openOrders();page.openMembers();page.openFinance();
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
});
it("a verified payment refresh releases busy before reloading the authoritative order", async () => {
  await loadPage("order-detail");void page.load();core.resolve({...order,status:"pending_payment"});auxiliary.resolve(runtime);await flush();
  const original=mocks.request.getMockImplementation()!;
  core=deferred();mocks.request.mockImplementation(o=>o.path.endsWith("/payment-intent")?Promise.resolve({state:"paid"}):original(o));
  await page.recheckPayment();await flush();expect(page.data.busy).toBe(false);expect(page.data.coreReady).toBe(false);
  core.resolve({...order,version:3});await flush();expect(page.data.order.version).toBe(3);expect(page.data.coreReady).toBe(true);
});

describe.each<Name>(["commission","order-detail"])("historical facts without a money provider: %s",name=>{
  it.each(["pending","disabled","error"])("loads owner history while runtime is %s without opening actions",async state=>{
    await loadPage(name);void page.load();core.resolve(coreValue(name));
    if(state==="disabled")auxiliary.resolve({...runtime,scope:"disabled",isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
    if(state==="error")auxiliary.reject(new Error("synthetic unavailable provider"));
    await flush();closed(name);
    const paths=mocks.request.mock.calls.map(([o])=>o.path);
    if(name==="commission"){
      expect(paths).toContain("/v1/me/commission/settlement-requests?limit=10");
      expect(paths).toContain("/v1/me/commission/credit-conversions?limit=10");
      expect(page.data).toMatchObject({requestsLoading:false,creditLoading:false,totalCount:0,creditTotal:0});
    }else {expect(paths).toContain(`/v1/me/refund-requests?orderId=${id}&limit=10`);expect(page.data.refundLoading).toBe(false);}
  });
  it("retains core facts when a historical read fails, without displaying a successful empty history",async()=>{
    const original=mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(o=>o.path.includes("requests?")||o.path.includes("conversions?")?Promise.reject(new Error("synthetic history unavailable")):original(o));
    await loadPage(name);void page.load();core.resolve(coreValue(name));await flush();
    expect(facts(name)).toMatchObject(coreValue(name));expect(page.data.coreReady).toBe(true);
    if(name==="commission"){expect(page.data.listError).not.toBe("");expect(page.data.creditError).not.toBe("");}
    else expect(page.data.refundError).not.toBe("");closed(name);
  });
});
it("never launches native payment UI from a response received while hidden",async()=>{
  await loadPage("order-detail");void page.load();core.resolve({...order,status:"pending_payment"});auxiliary.resolve(runtime);await flush();
  const write=deferred(),original=mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation(o=>o.method==="POST"?write.promise:original(o));
  (globalThis as any).wx.requestPayment=vi.fn().mockResolvedValue({});
  const pending=page.preparePayment();page.onHide();write.resolve({state:"prepared",simulation:false,requestPayment:{}});await pending;
  expect((globalThis as any).wx.requestPayment).not.toHaveBeenCalled();expect(page.data.busy).toBe(false);
});
describe("isolated commission receipt confirmation", () => {
  const valid = {
    requestId: id, state: "WAIT_USER_CONFIRM", appId: "synthetic-app",
    mchId: "synthetic-merchant", package: "synthetic-package", simulation: true
  };
  const event = { currentTarget: { dataset: { id } } };
  const path = `/v1/me/commission/settlement-requests/${id}/confirmation`;

  async function prepare(response: Record<string, unknown>) {
    await loadPage("commission");
    void page.load(); core.resolve(membership); auxiliary.resolve(runtime); await flush();
    expect(page.data.isolatedTransfer).toBe(true);
    page.setData({ requests: [{ id, canConfirm: true }] });
    const fallback = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(options => options.path === path ? Promise.resolve(response) : fallback(options));
    const launch = vi.fn();
    Object.assign((globalThis as any).wx, {
      canIUse: (name: string) => name === "requestMerchantTransfer",
      getAccountInfoSync: () => ({ miniProgram: { appId: valid.appId } }),
      requestMerchantTransfer: launch
    });
    return launch;
  }

  it("opens the matching simulated receipt only once and unlocks on native completion", async () => {
    const launch = await prepare(valid);
    await Promise.all([page.confirmReceipt(event), page.confirmReceipt(event)]);
    expect(mocks.request.mock.calls.filter(([o]) => o.path === path)).toHaveLength(1);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: valid.appId, mchId: valid.mchId, package: valid.package
    }));
    expect(page.data.busy).toBe(true);
    launch.mock.calls[0]![0].complete();
    await flush();
    expect(page.data.busy).toBe(false);
    expect(mocks.request.mock.calls.some(([o]) => o.method === "POST")).toBe(false);
  });

  it.each([
    { field: "requestId", value: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    { field: "simulation", value: false },
    { field: "simulation", value: "true" },
    { field: "simulation", value: undefined },
    { field: "package", value: undefined },
    { field: "package", value: "   " },
    { field: "mchId", value: "   " },
    { field: "mchId", value: undefined },
    { field: "appId", value: "other-app" },
    { field: "state", value: "PROCESSING" }
  ])("rejects $field = $value before opening the native dialog", async ({ field, value }) => {
    const response: Record<string, unknown> = { ...valid };
    if (value === undefined) delete response[field];
    else response[field] = value;
    const launch = await prepare(response);
    await page.confirmReceipt(event);
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ path }));
    expect(launch).not.toHaveBeenCalled();
    expect(page.data.busy).toBe(false);
    expect(page.data.actionError).not.toBe("");
    expect(mocks.request.mock.calls.some(([o]) => o.method === "POST")).toBe(false);
  });
});
it.each([false,true])("never launches stale transfer confirmation after hide (reopened %s)",async reopened=>{
  await loadPage("commission");void page.load();core.resolve(membership);auxiliary.resolve(runtime);await flush();
  page.setData({requests:[{id,canConfirm:true}]});const confirmation=deferred(),original=mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation(o=>o.path.endsWith("/confirmation")?confirmation.promise:original(o));
  Object.assign((globalThis as any).wx,{canIUse:()=>true,getAccountInfoSync:()=>({miniProgram:{appId:"synthetic-app"}}),requestMerchantTransfer:vi.fn()});
  const pending=page.confirmReceipt({currentTarget:{dataset:{id}}});page.onHide();if(reopened)page.onShow();
  confirmation.resolve({requestId:id,state:"WAIT_USER_CONFIRM",appId:"synthetic-app",mchId:"synthetic-merchant",package:"synthetic-package",simulation:true});await pending;
  expect((globalThis as any).wx.requestMerchantTransfer).not.toHaveBeenCalled();expect(page.data.busy).toBe(false);
});
it("order-detail renders an unknown refund count while history is pending, not a false zero",async()=>{
  const history=deferred(),fallback=mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation((options:any)=>options.path.startsWith("/v1/me/refund-requests?")?history.promise:fallback(options));
  await loadPage("order-detail");void page.load();core.resolve(order);await flush();
  expect(page.data.refundCountLabel).toBe("正在核对记录数量");
  expect(readFileSync("apps/miniprogram/pages/order-detail/index.wxml","utf8")).toContain("{{refundCountLabel}}");
  history.resolve({items:[],totalCount:0,nextCursor:null});await flush();
  expect(page.data.refundCountLabel).toBe("本单申请 0 项");
});
it("order-detail does not present a failed refund-history read as zero requests",async()=>{
  const history=deferred(),fallback=mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation((options:any)=>options.path.startsWith("/v1/me/refund-requests?")?history.promise:fallback(options));
  await loadPage("order-detail");void page.load();core.resolve(order);await flush();
  history.reject({status:503,title:"合成历史读取失败"});await flush();
  expect(page.data.refundCountLabel).toBe("记录数量暂未核实");expect(page.data.refundError).toBeTruthy();
});

describe('native shipment and explicit receipt boundaries',()=>{
  async function ready(){await loadPage('order-detail');void page.load();core.resolve(order);await flush();}
  it.each(['hide','session','shipment'])('rejects a late provider trajectory after %s changes',async kind=>{
    await ready();page.setData({shipment:{id,orderId:id,version:1,logisticsState:'shipped'},shipmentLoading:false});
    const tracking=deferred(),base=mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation((o:any)=>o.path.endsWith('/tracking?version=1')?tracking.promise:base(o));
    const pending=page.loadTracking();
    if(kind==='hide')page.onHide();else if(kind==='session')mocks.token='member-b';else page.setData({shipment:null});
    tracking.resolve({orderId:id,shipmentId:id,source:'wechat_logistics',observedAt:new Date().toISOString(),events:[]});await pending;
    expect(page.data.tracking).toBeNull();
  });
  it('shows no invented events for an empty response and permits retry after failure',async()=>{
    await ready();page.setData({shipment:{id,orderId:id,version:1,logisticsState:'shipped'},shipmentLoading:false});
    const base=mocks.request.getMockImplementation()!;let fail=true;
    mocks.request.mockImplementation((o:any)=>o.path.endsWith('/tracking?version=1')?fail?Promise.reject(Error('offline')):Promise.resolve({orderId:id,shipmentId:id,source:'wechat_logistics',observedAt:new Date().toISOString(),events:[]}):base(o));
    await page.loadTracking();expect(page.data.trackingError).toBe('暂时无法获取物流信息，可联系售后');expect(page.data.trackingLoading).toBe(false);
    fail=false;await page.loadTracking();expect(page.data.tracking.events).toEqual([]);expect(page.data.trackingError).toBe('');
    expect(page.data.shipment.logisticsState).toBe('shipped');expect(page.data.shipment.receiptConfirmedAt).toBeUndefined();
  });
  it.each(['hide','session'])('does not reveal late tracking after %s',async kind=>{
    const shipping=deferred();const base=mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation((o:any)=>o.path.endsWith('/shipment')?shipping.promise:base(o));
    await ready();if(kind==='hide')page.onHide();else mocks.token='member-b';
    shipping.resolve({id,orderId:id,version:1,logisticsState:'shipped',trackingNumber:'SYNTHETIC123'});await flush();
    expect(page.data.shipment).toBeNull();
  });
  it('blocks receipt after session changes during confirmation',async()=>{
    await ready();page.setData({shipment:{id,orderId:id,version:1,logisticsState:'shipped'},shipmentLoading:false});
    const modal=deferred();(globalThis as any).wx.showModal=vi.fn(()=>modal.promise);
    const action=page.confirmReceipt();mocks.token='member-b';modal.resolve({confirm:true});await action;
    expect(mocks.request.mock.calls.some(([o])=>o.path.endsWith('/confirm-receipt'))).toBe(false);
  });
  it('uses the same key and version after an unknown receipt response without enabling money',async()=>{
    await ready();page.setData({shipment:{id,orderId:id,version:1,logisticsState:'shipped'},shipmentLoading:false});
    (globalThis as any).wx.showModal=vi.fn(async()=>({confirm:true}));
    const base=mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation((o:any)=>o.path.endsWith('/confirm-receipt')?Promise.reject(Error('timeout')):base(o));
    page.finishAction=()=>page.setData({busy:false});
    await page.confirmReceipt();await page.confirmReceipt();
    const calls=mocks.request.mock.calls.filter(([o])=>o.path.endsWith('/confirm-receipt')).map(([o])=>o);
    expect(calls).toHaveLength(2);expect(calls[0].idempotencyKey).toBe(calls[1].idempotencyKey);expect(calls[1].data).toEqual({expectedVersion:1});expect(page.data.isolatedPayment).toBe(false);
  });
});

const formalRuntime={version:2,scope:'formal_commerce',currency:'CNY',orderFlowEnabled:true,paymentAvailable:true,paymentOnboarding:'READY',formalMoneyOperationsAvailable:true,formalRecoveryAvailable:true,isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false};

it.each([
 ['commerce.fulfillment.manage', formalRuntime],
 ['commission.settlement.approve', {...runtime,isolatedTransferAvailable:false}],
])('shows no finance link for %s when all of its sections are unavailable',async(capability,status)=>{
 await loadPage('management');void page.load();
 core.resolve({...authority,capabilities:[capability]});auxiliary.resolve(status);await flush();
 expect(page.data).toMatchObject({coreReady:true,runtimeState:'ready',canFinance:false,hasFinanceCapability:false});
 page.openFinance();expect(wx.navigateTo).not.toHaveBeenCalled();
});
describe('formal owner payment recovery with money commands suspended',()=>{
  async function ready(){
    await loadPage('order-detail');void page.load();core.resolve({...order,status:'pending_payment'});
    auxiliary.resolve({...formalRuntime,orderFlowEnabled:false,paymentAvailable:false,paymentOnboarding:'IN_PROGRESS',formalMoneyOperationsAvailable:false});await flush();
    const original=mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(o=>o.path.endsWith('/payment-intent')?Promise.resolve({state:'notpay'}):original(o));
  }
  it('queries the original payment without enabling prepare, cancel or refund',async()=>{
    await ready();await page.recheckPayment();await page.preparePayment();await page.cancel();page.showRefundForm();
    const calls=mocks.request.mock.calls.map(([o])=>o);
    expect(calls.filter(o=>o.path.endsWith('/payment-intent'))).toEqual([expect.objectContaining({path:`/v1/me/orders/${id}/payment-intent`})]);
    expect(calls.some(o=>o.method==='POST')).toBe(false);expect(page.data.isolatedPayment).toBe(false);expect(page.data.refundFormVisible).toBe(false);
    expect(page.data.actionStatus).toBe('渠道仍未确认付款。');
  });
  it.each(['hide','session','refresh','runtime-error'])('closes the query after %s',async boundary=>{
    await ready();
    if(boundary==='hide')page.onHide();else if(boundary==='session'){mocks.token='member-b';page.syncSession();}
    else if(boundary==='refresh'){core=deferred();auxiliary=deferred();void page.load();await flush();}
    else{auxiliary=deferred();page.retryRuntime();auxiliary.reject(Error('offline'));await flush();}
    await page.recheckPayment();expect(mocks.request.mock.calls.some(([o])=>o.path.endsWith('/payment-intent'))).toBe(false);
  });
});
it('opens only explicit v2 formal actions without automatically invoking WeChat payment',async()=>{
 await loadPage('order-detail');void page.load();core.resolve({...order,status:'pending_payment'});auxiliary.resolve(formalRuntime);await flush();
 (wx as any).requestPayment=vi.fn();expect(page.data).toMatchObject({runtimeMode:'formal',isolatedPayment:true});expect(wx.requestPayment).not.toHaveBeenCalled();
 const {validateRuntime,runtimeActions}=await import('../../apps/miniprogram/services/commerce-runtime');
 expect(runtimeActions(validateRuntime(formalRuntime))).toEqual({money:true,recovery:true,transfer:false,credit:false});
 for(const bad of [{...formalRuntime,version:1},{...formalRuntime,isolatedMoneyOperationsAvailable:true},{...formalRuntime,formalMoneyOperationsAvailable:false},{...formalRuntime,formalRecoveryAvailable:undefined}])expect(()=>validateRuntime(bad)).toThrow();
});
it('retains formal historical management reads when new money commands are suspended',async()=>{
 await loadPage('management');void page.load();core.resolve(authority);auxiliary.resolve({...formalRuntime,orderFlowEnabled:false,paymentAvailable:false,paymentOnboarding:'IN_PROGRESS',formalMoneyOperationsAvailable:false});await flush();
 expect(page.data.canFinance).toBe(true);expect(page.data.canSupport).toBe(true);
 const {runtimeActions,validateRuntime}=await import('../../apps/miniprogram/services/commerce-runtime');
 expect(runtimeActions(validateRuntime({...formalRuntime,orderFlowEnabled:false,paymentAvailable:false,paymentOnboarding:'IN_PROGRESS',formalMoneyOperationsAvailable:false}))).toMatchObject({money:false,recovery:true,transfer:false,credit:false});
});

it("restores the commission position only after the last recovery section has settled",async()=>{
  await loadPage("commission");void page.load();core.resolve(membership);auxiliary.resolve(runtime);await flush();
  const scroll=vi.fn(),recorded=deferred();
  Object.assign((globalThis as any).wx,{nextTick:(fn:()=>void)=>fn(),pageScrollTo:scroll});
  page.onPageScroll({scrollTop:189});page.onHide();
  page.loadRecordedHistory=()=>recorded.promise;
  page.onShow();page.onPageScroll({scrollTop:117});await flush();
  expect(scroll).not.toHaveBeenCalled();
  recorded.resolve(undefined);await flush();
  expect(scroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({scrollTop:189,duration:0}));
});
