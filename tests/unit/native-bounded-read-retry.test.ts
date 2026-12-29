import { afterEach, beforeEach, expect, it, vi } from "vitest";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../apps/miniprogram/services/read-recovery", () => ({ noteReadFailure: note }));

const id = "abcd1234-1234-4321-8899-abcdef009999";
const catalog = "/v1/management/catalog/products";
let api: typeof import("../../apps/miniprogram/services/api");
let app: { globalData: { sessionToken: string; privacyRightsToken: string; apiBaseUrl: string } };
let pages: { route: string; options: { id: string } }[];
type Reply = { statusCode: number; data: unknown };
const sent: Array<{ method: string; url: string; timeout: number; success(response: Reply): void; fail(error: unknown): void }> = [];
const abort = vi.fn();

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  sent.length = 0;
  note.mockReset();
  abort.mockClear();
  pages = [{ route: "pages/management-catalog/index", options: { id } }];
  app = { globalData: { sessionToken: "isolated", privacyRightsToken: "", apiBaseUrl: "https://synthetic.invalid" } };
  vi.stubGlobal("getApp", () => app);
  vi.stubGlobal("getCurrentPages", () => pages);
  vi.stubGlobal("wx", { request: (options: typeof sent[number]) => { sent.push(options); return { abort }; } });
  api = await import("../../apps/miniprogram/services/api");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["credit","credit-cancel","settlement"])("automatically rereads only the same history slice for %s", async kind => {
  const path = "/v1/me/commerce/recorded-commands/" + kind + "?limit=10&cursor=cursor_1";
  const result = api.request({path});
  sent[0]!.success({statusCode:503,data:{}});
  await vi.advanceTimersByTimeAsync(185);
  expect(sent.map(r=>r.method)).toEqual(["GET","GET"]);
  expect(sent[1]!.url).toBe(sent[0]!.url);
  expect(sent[1]!.url).toContain(path);
  sent[1]!.success({statusCode:200,data:{items:[]}});
  await expect(result).resolves.toEqual({items:[]});
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "/v1/catalog", "/v1/catalog/purple-care", catalog + "?limit=20", catalog + "/" + id,
  "/v1/me/care-usage-records?limit=20", "/v1/me/care-usage-calendar?from=2026-11-01",
  "/v1/me/rewards", "/v1/management/rewards", "/v1/me/authority",
  "/v1/me/community-profile", "/v1/community/authors/" + id, "/v1/ugc/posts/" + id,
  "/v1/me/ugc/posts?state=published", "/v1/me/ugc/activity/comments?postId=" + id
])("spends one shared GET retry inside the deadline for %s", async path => {
  const a = api.request({ path }), b = api.request({ path });
  expect(sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(160);
  sent[0]!.success({ statusCode: 504, data: "gateway timeout" });
  await vi.advanceTimersByTimeAsync(39);
  expect(sent).toHaveLength(1);
  expect(note).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ method: "GET", url: sent[0]!.url, timeout: 11800 });
  sent[1]!.success({ statusCode: 200, data: { fresh: true } });
  await expect(Promise.all([a,b])).resolves.toEqual([{ fresh: true }, { fresh: true }]);
  expect(note).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "/v1/me", "/v1/identity/dev", "/v1/identity/wechat", "/v1/identity/capabilities",
  "/v1/me/orders", "/v1/management/commerce/orders/" + id, "/v1/commerce/orders/status",
  "/v1/me/sharing-officer/orders", "/v1/me/sharing-officer/commands/original",
  "/v1/me/commerce/recorded-commands/checkout-order", "/v1/me/commerce/command-receipts/cancel",
  "/v1/me/aftersales", "/v1/me/points/club", "/v1/bootstrap/profile",
  "/v1/management/users/" + id, "/v1/me/rewards/claims/" + id + "/tracking",
  "/v1/management/support/conversations/" + id + "/messages?wait=1", "/v1/me/support/messages",
  catalog + "/create", catalog + "/%2e%2e", catalog + "/" + id + "/stock",
  "/v1/me/ugc/activity/share", "/v1/ugc/posts/" + id + "/reaction"
])("does not expand automatic gateway retries to %s", async path => {
  const pending = api.request({ path }).catch(reason => reason);
  sent[0]!.success({ statusCode: 504, data: {} });
  await vi.advanceTimersByTimeAsync(400);
  expect(sent).toHaveLength(1);
  expect(await pending).toMatchObject({ status: 504 });
});

it.each(["POST","PUT","DELETE"] as const)("never retries or schedules page recovery for %s", async method => {
  const options: Parameters<typeof api.request>[0] = { method, path: catalog };
  const pending = api.request(options).catch(reason => reason);
  options.method = "GET";
  sent[0]!.fail({ errMsg: "request:fail timeout" });
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toHaveLength(1);
  expect(await pending).toMatchObject({ code: "NETWORK_TIMEOUT" });
  expect(note).not.toHaveBeenCalled();
});

it.each([
  [403,{ code: "NETWORK_ERROR" }], [409,{ code: "NETWORK_TIMEOUT" }],
  [503,{ code: "CAPABILITY_REQUIRED" }], [503,{ code: "AUTH_REVOKED" }],
  [503,{ code: "SHIPPING_OUTBOUND_NOT_AUTHORIZED" }], [503,{ code: "PAYMENT_NOT_CONFIGURED" }],
  [502,{ code: "OPERATOR_FORBIDDEN" }], [504,{ code: "ACCESS_DENIED" }],
  [503,{ code: "REQUEST_ABORTED" }], [502,{ code: "NETWORK_TLS_ERROR" }],
  [504,{ code: "FEATURE_DISABLED" }], [503,{ retryAfterSeconds: 8 }],
  [429,{ code: "RATE_LIMITED", retryAfterSeconds: 0 }], [429,{ code: "RATE_LIMITED", retryAfterSeconds: 3 }],
  [429,{ code: "RATE_LIMITED", retryAfterSeconds: 1.5 }], [429,{ code: "UNAPPROVED", retryAfterSeconds: 1 }]
] as const)("honours permanent errors, cancellations and non-retryable cooldowns (%i, %o)", async (statusCode, data) => {
  const result = api.request({ path: catalog }).catch(reason => reason);
  sent[0]!.success({ statusCode, data });
  await vi.advanceTimersByTimeAsync(3000);
  expect(sent).toHaveLength(1);
  expect(await result).toMatchObject({ ...data, status: statusCode });
});

it("does not start an attempt at or beyond the original limit", async () => {
  const pending = api.request({ path: catalog, budgetMs: 2000 }).catch(reason => reason);
  sent[0]!.success({ statusCode: 429, data: { code: "RATE_LIMITED", retryAfterSeconds: 2 } });
  await vi.advanceTimersByTimeAsync(2000);
  expect(sent).toHaveLength(1);
  expect(await pending).toMatchObject({ status: 429 });
});

it("notifies each surviving reader once and preserves the exact rejection even if the observer throws", async () => {
  const owner = pages[0], options = { path: catalog };
  const a = api.request(options).catch(reason => reason), b = api.request(options).catch(reason => reason);
  const c = api.requestCancelable(options), cancelled = c.promise.catch(reason => reason);
  options.path = "/v1/me/orders";
  sent[0]!.success({ statusCode: 429, data: { code: "RATE_LIMITED", retryAfterSeconds: 2 } });
  await vi.advanceTimersByTimeAsync(1999);
  c.abort();
  expect(await cancelled).toMatchObject({ code: "REQUEST_ABORTED" });
  expect(sent).toHaveLength(1);
  expect(abort).not.toHaveBeenCalled();
  expect(note).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(sent[1]!.url).toBe(sent[0]!.url);
  const failure = { code: "NETWORK_TIMEOUT" };
  note.mockImplementationOnce(() => { throw Error("listener"); });
  sent[1]!.fail(failure);
  expect(await a).toBe(failure);
  expect(await b).toBe(failure);
  expect(note.mock.calls).toEqual([[owner, failure, catalog], [owner, failure, catalog]]);
  await vi.advanceTimersByTimeAsync(12000);
  expect(sent).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("can lose the original page while the matching reader on top still gets the failure", async () => {
  const a = api.request({ path: catalog }).catch(reason => reason);
  const top = { ...pages[0]! };
  pages.push(top);
  const b = api.request({ path: catalog }).catch(reason => reason);
  sent[0]!.fail({ errMsg: "request:fail connection reset" });
  await vi.advanceTimersByTimeAsync(40);
  sent[1]!.success({ statusCode: 503, data: {} });
  expect(await a).toBe(await b);
  expect(note).toHaveBeenCalledTimes(1);
  expect(note.mock.calls[0]![0]).toBe(top);
});

it.each(["session", "rights", "revision", "environment", "route", "query", "empty", "replacement"])(
  "does not attach the old reader's failure after a %s change", async change => {
    const { invalidateCommerceRecoveryContext } = await import("../../apps/miniprogram/services/commerce-command-store");
    const result = api.request({ path: catalog }).catch(reason => reason);
    sent[0]!.success({ statusCode: 403, data: { code: "CAPABILITY_REQUIRED" } });
    switch(change) {
      case "session": app.globalData.sessionToken = "other"; break;
      case "rights": app.globalData.privacyRightsToken = "other"; break;
      case "revision": invalidateCommerceRecoveryContext(); break;
      case "environment": app.globalData.apiBaseUrl = "https://other.invalid"; break;
      case "empty": pages = []; break;
      case "route": pages[0]!.route = "pages/community/index"; break;
      case "query": pages[0]!.options = { id: "another" }; break;
      case "replacement": pages = [{ ...pages[0]! }]; break;
    }
    expect(await result).toMatchObject({ status: 403, code: "CAPABILITY_REQUIRED" });
    expect(note).not.toHaveBeenCalled();
  });

it("propagates a failure during launch without a current page", async () => {
  pages = [];
  const x = api.request({ path: catalog, budgetMs: 10 }).catch(reason => reason);
  await vi.advanceTimersByTimeAsync(10);
  expect(await x).toMatchObject({ code: "NETWORK_TIMEOUT" });
  expect(note).not.toHaveBeenCalled();
});
