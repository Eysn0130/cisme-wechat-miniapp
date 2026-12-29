import { commerceContextRevision, invalidateCommerceRecoveryContext, redactCommerceCommandPayloads } from "./commerce-command-store";
import { measurementClock, metricAction, recordClientMetric } from "./performance-metrics";
import { clearMemberIdentity } from "./member-identity";
import { clearMemberEntry, memberEntryReady } from "./member-entry";
import { clearMemberAvatarCache } from "./member-avatar";
import { clearAllUgcBackups } from "./ugc-local-backup";
import { RequestCoordinator } from "./request-coordinator";
import { noteReadFailure } from "./read-recovery";
import { sendJsonRequest, type TransportHandle } from "./http";
import { guestCommunityRouteAllowed } from "./route-access";
import { clearSupportDraftHandoffs } from "./support-draft-handoff";
import { releaseShareVisitSession } from "./share-visit-store";
import { clearSessionRejection, recordSessionRejection, rejectedSessionFor, requestEnvironment } from "./session-rejection";
const app = { get globalData() { return getApp<IAppOption>().globalData; } };
const authReturnKey = "cisme.authReturnUrl";
const tabRoutes = new Set(["/pages/home/index", "/pages/shop/index", "/pages/community/index", "/pages/profile/index"]);
const reads = new RequestCoordinator();
const privateDownloads = new Set<() => void>();
let authRedirecting = false;
let suppressedAuthRedirectPath = "";
type AuthenticationIntent = "login" | "renew";
let authenticationSequence = 0;
let authenticationFlow: { id: string; returnUrl: string; intent: AuthenticationIntent; environment: string; token: string; claimed: boolean } | null = null;

function safeAuthenticationReturn(url: string, fallback = "/pages/home/index"): string {
  return url.startsWith("/pages/") && !url.startsWith("/pages/account/") ? url : fallback;
}

function authenticationPage(returnUrl: string, intent: AuthenticationIntent): string {
  const id = `${Date.now().toString(36)}-${++authenticationSequence}`;
  authenticationFlow = { id, returnUrl: safeAuthenticationReturn(returnUrl), intent,
    environment: requestEnvironment(), token: app.globalData.sessionToken, claimed: false };
  // This legacy key is a compatibility mirror, never the source of a new flow.
  wx.setStorageSync(authReturnKey, authenticationFlow.returnUrl);
  authRedirecting = true;
  return `/pages/account/index?intent=${intent}&authFlow=${encodeURIComponent(id)}`;
}

function normalizedAuthPath(url: string): string {
  return url.split("?")[0] ?? url;
}

export function setSessionToken(token: string, allowAnonymousShareRecovery = false): void {
  if (app.globalData.sessionToken && app.globalData.sessionToken !== token) {
    releaseShareVisitSession(allowAnonymousShareRecovery);
  }
  clearSessionRejection();
  for (const release of privateDownloads) release();
  invalidateCommerceRecoveryContext();
  clearSupportDraftHandoffs();
  if(!token){clearAllUgcBackups();try{redactCommerceCommandPayloads();}catch{/* Keep malformed recovery records fail-closed; never retain the auth session. */}}
  clearMemberAvatarCache();
  clearMemberIdentity();
  clearMemberEntry();
  reads.invalidate();
  app.globalData.sessionToken = token;
  app.globalData.privacyRightsToken = "";
  wx.setStorageSync(app.globalData.sessionStorageKey || "cisme.sessionToken", token);
  wx.removeStorageSync(`${app.globalData.sessionStorageKey || "cisme.sessionToken"}.privacyRightsToken`);
  if (token) {
    wx.removeStorageSync("cisme.guestBrowsing");
    authRedirecting = false;
    suppressedAuthRedirectPath = "";
  }
}

export function setPrivacyRightsToken(token:string):void {
  setSessionToken("");
  app.globalData.privacyRightsToken=token;
  const key=`${app.globalData.sessionStorageKey || "cisme.sessionToken"}.privacyRightsToken`;
  if(token)wx.setStorageSync(key,token);else wx.removeStorageSync(key);
}

function currentPage() {
  const pages = typeof getCurrentPages === "function" ? getCurrentPages() : undefined;
  return pages?.[pages.length - 1];
}
function currentRouteUrl(page = currentPage()): string {
  if (!page?.route) return "/pages/community/index";
  const query = Object.entries(page.options ?? {}).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join("&");
  return `/${page.route}${query ? `?${query}` : ""}`;
}

export function beginAuthentication(returnUrl = currentRouteUrl()): void {
  const authPath = normalizedAuthPath(returnUrl);
  if (suppressedAuthRedirectPath === authPath) {
    return;
  }
  if (authRedirecting) return;
  const url = authenticationPage(returnUrl, "login");
  wx.navigateTo({
    url,
    fail: () => {
      wx.reLaunch({
        url,
        fail: () => {
          cancelAuthentication();
          wx.showToast({ title: "登录页面暂时无法打开，请重试", icon: "none" });
        }
      });
    }
  });
}

/** Legal renewal keeps the current verified member session and never accepts
 * documents until that member explicitly confirms them on Account. */
export function beginLegalRenewal(returnUrl = currentRouteUrl()): void {
  clearAuthenticationRedirectSuppression();
  if (!app.globalData.sessionToken) { beginAuthentication(returnUrl); return; }
  if (authRedirecting) return;
  const url = authenticationPage(returnUrl, "renew");
  wx.navigateTo({ url, fail:()=>wx.reLaunch({
    url,fail:()=>{cancelAuthentication();wx.showToast({title:"协议确认页暂时无法打开，请重试",icon:"none"});}
  }) });
}

export interface CurrentLegalDocument { documentType:"terms"|"privacy"; version:string }
export async function acceptCurrentLegalDocuments(consents:CurrentLegalDocument[]):Promise<void> {
  // The route requires a valid session on the server. Account handles an expired
  // session itself, so a 401 must not automatically open another Account above it.
  const result=await request<{accepted:boolean;documents:CurrentLegalDocument[]}>({path:"/v1/me/legal-acceptances",method:"POST",authMode:"optional",cacheTags:["member"],data:{consents}});
  if(result?.accepted!==true||!Array.isArray(result.documents)||result.documents.length!==consents.length||
    !consents.every(item=>result.documents.some(value=>value.documentType===item.documentType&&value.version===item.version)))throw new Error("CURRENT_LEGAL_ACCEPTANCE_RESPONSE_INVALID");
}

const snapshotOwners = new WeakMap<object, string>();
export function retainMemberSnapshot(page: object): boolean {
  const token = app.globalData.sessionToken;
  const owner = JSON.stringify([token, commerceContextRevision(), requestEnvironment()]);
  const retain = Boolean(token && snapshotOwners.get(page) === owner);
  snapshotOwners.set(page, owner);
  return retain;
}

export function requireMemberAccess(returnUrl = currentRouteUrl()): boolean {
  if (memberEntryReady()) return true;
  // A member may explicitly leave Account and return to the protected source
  // that opened it. Honour that one suppressed automatic redirect; an explicit
  // member action can call resumeAuthentication() to open Account again.
  beginAuthentication(returnUrl);
  return false;
}

export function isGuestCommunityBrowsing():boolean {
  return !app.globalData.sessionToken&&wx.getStorageSync("cisme.guestBrowsing")===true;
}

/** Public browsing is identical on cold, shared, direct and resumed entry.
 * Explicit guest choice does not grant access to member data or writes. */
export function requireGuestCommunityAccess(returnUrl=currentRouteUrl()):boolean {
  if(guestCommunityRouteAllowed(returnUrl))return true;
  if(isGuestCommunityBrowsing()){resumeAuthentication(returnUrl);return false;}
  return requireMemberAccess(returnUrl);
}

/** Fresh WeChat re-identification after closure reaches historical orders and
 * aftersales only. The server independently enforces the narrow route scope. */
export function historicalCommerceToken():string {
  return app.globalData.sessionToken||app.globalData.privacyRightsToken||"";
}
export function historicalCommerceClosed():boolean {
  return Boolean(!app.globalData.sessionToken&&app.globalData.privacyRightsToken);
}
export function requireHistoricalCommerceAccess(returnUrl=currentRouteUrl()):boolean {
  if(historicalCommerceToken())return true;
  beginAuthentication(returnUrl);return false;
}

export function cancelAuthentication(flowId?: string): void {
  // An unloading old Account must not cancel a newer Account flow.
  if (flowId !== undefined && authenticationFlow && authenticationFlow.id !== flowId) return;
  authRedirecting = false;
  authenticationFlow = null;
  wx.removeStorageSync(authReturnKey);
}

export function suppressAuthenticationRedirectOnce(returnUrl: string): void {
  const authPath = normalizedAuthPath(returnUrl);
  suppressedAuthRedirectPath = authPath.startsWith("/pages/") && !authPath.startsWith("/pages/account/") ? authPath : "";
}

export function clearAuthenticationRedirectSuppression(): void {
  suppressedAuthRedirectPath = "";
}

export function resumeAuthentication(returnUrl = currentRouteUrl()): void {
  clearAuthenticationRedirectSuppression();
  beginAuthentication(returnUrl);
}

export function consumeAuthReturnUrl(flowId = "", intent: AuthenticationIntent = "login"): string {
  const fallback = intent === "renew" ? "/pages/community/index" : "/pages/home/index";
  const flow = authenticationFlow;
  if (!flowId) { cancelAuthentication(); return fallback; }
  if (!flow) { cancelAuthentication(flowId); return fallback; }
  if (flow.id !== flowId || flow.claimed) return fallback;
  if (flow.intent !== intent || flow.environment !== requestEnvironment() || flow.token !== app.globalData.sessionToken) {
    cancelAuthentication(flowId); return fallback;
  }
  flow.claimed = true;
  wx.removeStorageSync(authReturnKey);
  return flow.returnUrl;
}

export function navigateAfterAuthentication(url: string): Promise<"target" | "failed"> {
  const path = url.split("?")[0] ?? url;
  return new Promise((resolve) => {
    const failed = () => { wx.showToast({ title: "身份已确认，页面暂时无法打开，请重试", icon: "none" }); resolve("failed"); };
    if (tabRoutes.has(path)) {
      wx.switchTab({ url: path, success: () => resolve("target"), fail: failed });
      return;
    }
    const pages = getCurrentPages();
    const previous = pages[pages.length - 2] as { route?: string } | undefined;
    if (previous?.route === path.slice(1)) {
      // Authentication is an overlay on the protected page. Pop that overlay so
      // the original page (and any unsaved local state) remains the only copy.
      wx.navigateBack({
        delta: 1,
        success: () => resolve("target"),
        fail: () => wx.reLaunch({ url, success: () => resolve("target"), fail: failed })
      });
      return;
    }
    wx.redirectTo({ url, success: () => resolve("target"), fail: failed });
  });
}

export type RequestOptions = { path: string; method?: "GET" | "POST" | "PUT" | "DELETE"; data?: WechatMiniprogram.IAnyObject; idempotencyKey?: string; authMode?: "required" | "optional" | "public"; cacheTags?: string[]; budgetMs?: number; registerAbort?: (abort: () => void) => void };

function tagsForPath(path: string): string[] {
  const tags = new Set<string>();
  if (path.includes("feed") || path.includes("community") || path.includes("follow")) tags.add("feed");
  if (path.includes("care")) tags.add("care");
  if (path.includes("points") || path.includes("task")) tags.add("points");
  if (path.includes("submission") || path.includes("upload")) tags.add("submission");
  if (path.includes("support")) tags.add("support");
  if (path.includes("order") || path.includes("quote")) tags.add("orders");
  if (path.includes("authority")) tags.add("authority");
  if (path.includes("profile") || path.includes("phone") || path.includes("address") || path.includes("consent") || path === "/v1/me") tags.add("member");
  if (!tags.size) tags.add("public");
  return [...tags];
}
function readPolicy(_path: string, tags: string[]) {
  // Pages do not yet subscribe to background refreshes or label stale results.
  // Keep session/tag isolation and concurrent coalescing, but do not silently
  // serve completed permission, price, inventory, care or legal snapshots.
  // Avatar/file caches remain separate and unchanged.
  return { ttlMs: 0, staleMs: 0, tags };
}
export function request<T>(options: RequestOptions): Promise<T> { return requestCancelable<T>(options).promise; }
function requestId(): string { return `wx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
// Only reviewed, side-effect-free projections get the additional gateway timeout policy.
// Some GETs settle points, audit access to private fields or consult a payment provider.
const projectionReads = new Set([
  "/v1/bootstrap/home", "/v1/bootstrap/settings", "/v1/community/featured", "/v1/capabilities", "/v1/legal", "/v1/catalog",
  "/v1/me/authority", "/v1/me/consents", "/v1/me/privacy-requests",
  "/v1/ugc/status", "/v1/management/attention", "/v1/management/privacy-requests",
  "/v1/management/ugc/posts", "/v1/management/ugc/reports", "/v1/management/ugc/appeals",
  "/v1/me/care-usage-records", "/v1/me/care-usage-calendar", "/v1/me/ugc/posts", "/v1/me/community-profile",
  "/v1/me/rewards", "/v1/management/rewards", "/v1/management/catalog/products"
]);
const approvedRetryReads = new Set([
  "/v1/bootstrap/profile", "/v1/me", "/v1/identity/capabilities", "/v1/me/support/summary",
  "/v1/management/points", "/v1/management/points/redemptions", "/v1/management/points/suggestions"
]);
function retryDelayMs(error: unknown, options: RequestOptions): number | null {
  if ((options.method ?? "GET") !== "GET" || options.idempotencyKey || options.data) return null;
  const path = options.path.split("?")[0] ?? "";
  const projection = projectionReads.has(path) ||
    /^\/v1\/me\/ugc\/activity\/(?:comments|saves|reports|blocks|appeals)$/.test(path) ||
    /^\/v1\/(?:community\/authors|ugc\/posts|management\/catalog\/products)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(path) ||
    /^\/v1\/catalog\/[a-z0-9][a-z0-9-]{2,63}$/.test(path);
  const approved = projection || approvedRetryReads.has(path) ||
    /^\/v1\/(?:me|management)\/sharing-officer(?:\/orders(?:\/[0-9a-f-]{36})?)?$/i.test(path) ||
    /^\/v1\/(?:me|management(?:\/commerce)?)\/aftersales(?:\/[0-9a-f-]{36})?$/i.test(path) ||
    /^\/v1\/(?:me\/ugc\/posts\/[0-9a-f-]{36}|management\/support\/conversations\/[0-9a-f-]{36}\/messages|me\/commerce\/recorded-commands\/[a-z-]+)$/i.test(path);
  if (!approved) return null;
  const problem = error as { status?: number; code?: string; retryAfterSeconds?: number } | null;
  if (problem?.status === 429) {
    const seconds = problem.retryAfterSeconds;
    return problem.code === "RATE_LIMITED" && Number.isInteger(seconds) && seconds! > 0 && seconds! <= 2 ? seconds! * 1000 : null;
  }
  if (problem?.retryAfterSeconds != null) return null;
  // HTTP status wins over payload fields. A rejected read must never become a
  // transport retry just because its response contains a network-like code.
  if (problem?.status == null) {
    if (problem?.code !== "NETWORK_ERROR" && problem?.code !== "NETWORK_TIMEOUT") return null;
  } else {
    if (problem.status !== 502 && problem.status !== 503 && !(projection && problem.status === 504)) return null;
    if (problem.code && /^(?:AUTH|CAPABILITY|PERMISSION|SESSION|REQUEST_|NETWORK_(?:TLS|DOMAIN|DNS)|RATE_LIMIT)|(?:^|_)(?:FORBIDDEN|DENIED|REVOKED|NOT_CONFIGURED|NOT_AUTHORIZED|DISABLED)$/.test(problem.code)) return null;
  }
  return 40 + Math.floor(Math.random() * 81);
}
const cancelledProblem = (method: string) => ({ code: "REQUEST_ABORTED", title: method === "GET" ? "已停止加载。" : "已停止等待。已提交的操作可能仍在处理，请先查看记录。" });
const deadlineProblem = (method: string) => ({ code: "NETWORK_TIMEOUT", title: method === "GET" ? "加载超时，请检查网络后重新加载。" : "暂未确认操作结果，请先查看记录，勿重复提交。" });

/** Identifies the exact rejected credential even when a sibling read only sees cancellation. */
export function wasSessionRejected(token: string): boolean {
  return Boolean(token && rejectedSessionFor(token));
}

function redirectRejectedSession(session:string,environment:string,origin:string,authMode:string):void {
  if(authMode==="required"&&session&&rejectedSessionFor(session)?.mayRedirect
    &&requestEnvironment()===environment&&currentRouteUrl()===origin)beginAuthentication(origin);
}

function performRequest<T>(options: RequestOptions): { promise: Promise<T>; abort(): void } {
  const method = options.method ?? "GET", authMode = options.authMode ?? "required";
  const session = app.globalData.sessionToken, revision = commerceContextRevision(), environment = requestEnvironment();
  const path=options.path.split("?")[0]||options.path;
  const rightsPath=/^\/v1\/me\/privacy-requests(?:\/|$)/.test(path)||
    (method==="GET"&&(
      path==="/v1/me/orders"||path==="/v1/me/orders/resolve"||/^\/v1\/me\/orders\/[0-9a-f-]{36}$/i.test(path)||
      /^\/v1\/me\/orders\/[0-9a-f-]{36}\/(?:aftersales\/availability|shipment(?:\/tracking)?)$/i.test(path)||
      path==="/v1/me/aftersales"||/^\/v1\/me\/aftersales\/[0-9a-f-]{36}$/i.test(path)||
      path==="/v1/me/refund-requests"||path==="/v1/me/commercial-membership"||path==="/v1/me/support/messages"||
      /^\/v1\/me\/support\/media\/[0-9a-f-]{36}$/i.test(path)||
      path==="/v1/me/commission/settlement-requests"||path==="/v1/me/commission/credit-conversions"))||
    (method==="POST"&&(/^\/v1\/me\/orders\/[0-9a-f-]{36}\/aftersales$/i.test(path)||
      /^\/v1\/me\/aftersales\/[0-9a-f-]{36}\/actions$/i.test(path)||path==="/v1/me/support/messages"));
  const rightsSession=app.globalData.privacyRightsToken;
  const token = authMode === "public" ? "" : session || (rightsPath ? rightsSession : "");
  const origin = currentRouteUrl();
  const budgetMs = options.budgetMs ?? 12_000;
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 60_000)
    return { promise: Promise.reject({ code: "INVALID_REQUEST_BUDGET", title: "暂时无法发起请求，请稍后重试" }), abort() {} };
  const deadline = measurementClock() + budgetMs;
  let stopped: unknown = null, transport: TransportHandle | null = null, interrupt: ((reason: unknown) => void) | null = null;
  const stop = (reason: unknown) => { if (stopped) return; stopped = reason; interrupt?.(reason); transport?.abort(); };
  const timer = setTimeout(() => stop(deadlineProblem(method)), budgetMs);
  const remaining = () => {
    if (stopped) throw stopped;
    if (commerceContextRevision() !== revision || app.globalData.sessionToken !== session) {
      redirectRejectedSession(session,environment,origin,authMode);
      throw { code: "REQUEST_SESSION_CHANGED", title: "登录状态已变化，请重新加载" };
    }
    if (requestEnvironment() !== environment)
      throw { code: "REQUEST_ENVIRONMENT_CHANGED", title: "连接已变化，请核对操作结果" };
    if (token === rightsSession && rightsSession && app.globalData.privacyRightsToken !== rightsSession)
      throw { code: "REQUEST_SESSION_CHANGED", title: "身份验证状态已变化，请重新加载" };
    const left = Math.ceil(deadline - measurementClock());
    if (left <= 0) throw deadlineProblem(method);
    return left;
  };
  const once = (): Promise<T> => new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => { if (settled) return; settled = true; if (interrupt === fail) interrupt = null; reject(error); };
    interrupt = fail;
    try {
      const timeoutMs = remaining();
      if (authMode === "required" && !token) { beginAuthentication(origin); fail({ status: 401, code: "AUTHENTICATION_REQUIRED", title: "请先登录" }); return; }
      transport = sendJsonRequest({ path: options.path, origin: app.globalData.apiBaseUrl, cloud: app.globalData.cloudFunction ?? null,
        method, ...(options.data ? { data: options.data } : method !== "GET" ? { data: {} } : {}), timeoutMs,
        header: { Authorization: token ? `Bearer ${token}` : "", "Idempotency-Key": options.idempotencyKey ?? "", "Content-Type": "application/json", "X-Request-Id": requestId() },
        success: response => {
          if (settled) return;
          try { remaining(); } catch (error) { fail(error); return; }
          if (response.statusCode >= 200 && response.statusCode < 300) { settled = true; if (interrupt === fail) interrupt = null; resolve(response.data as T); return; }
          const problem = response.data as Record<string, unknown>;
          // AUTH_REVOKED identifies this session. MEMBER_NOT_ACTIVE can refer
          // to an admin's target member and must not sign the admin out.
          const accountUnavailable=problem?.code === "AUTH_REVOKED";
          const ownMemberMissing=response.statusCode===404&&path==="/v1/me"&&problem?.code === "MEMBER_NOT_FOUND";
          if ((response.statusCode === 401 || ownMemberMissing) && token && app.globalData.sessionToken === token) {
            setSessionToken("", problem?.code === "AUTH_EXPIRED");
            recordSessionRejection({token,environment,revision,mayRedirect:!accountUnavailable});
            if (!accountUnavailable && authMode === "required" && currentRouteUrl() === origin) beginAuthentication(origin);
          }else if(response.statusCode===401&&token&&app.globalData.privacyRightsToken===token){
            setPrivacyRightsToken("");
          }
          fail({ ...problem, status: response.statusCode });
        }, fail });
    } catch (error) { fail(error); }
  });
  const delay = (milliseconds: number) => new Promise<void>((resolve, reject) => {
    const started = measurementClock();
    let timeout: ReturnType<typeof setTimeout>;
    const cancelled = (reason: unknown) => { clearTimeout(timeout); if (interrupt === cancelled) interrupt = null; reject(reason); };
    interrupt = cancelled;
    timeout = setTimeout(() => {
      if (interrupt === cancelled) interrupt = null;
      try { remaining(); recordClientMetric({ action: metricAction(options.path), stage: "retry_wait", durationMs: measurementClock() - started }); resolve(); } catch (error) { reject(error); }
    }, milliseconds);
  });
  const promise = (async () => {
    try { return await once(); }
    catch (error) {
      const milliseconds = retryDelayMs(error, options);
      if (milliseconds === null || stopped) throw error;
      if (remaining() <= milliseconds) throw error;
      await delay(milliseconds);
      return once(); // At most one approved safe-GET retry, inside the same budget.
    }
  })().finally(() => { clearTimeout(timer); interrupt = null; });
  return { promise, abort: () => stop(cancelledProblem(method)) };
}

export function requestCancelable<T>(options: RequestOptions): { promise: Promise<T>; abort(): void } {
  // A caller may reuse its options object. Pin the verb and target for the flight.
  options = { ...options };
  const method = options.method ?? "GET", tags = options.cacheTags ?? tagsForPath(options.path);
  const owner = currentPage(), path = options.path;
  const session = app.globalData.sessionToken, rightsSession = app.globalData.privacyRightsToken, origin = currentRouteUrl(owner);
  const revision = commerceContextRevision(), environment = requestEnvironment();
  let task: { promise: Promise<T>; abort(reason?: unknown): void };
  if (method === "GET") {
    const key = JSON.stringify([environment, revision, session, rightsSession, options.path, options.data, options.authMode ?? "required", options.budgetMs ?? 12_000, options.idempotencyKey]);
    const subscription = reads.acquire(key, () => performRequest<T>(options), readPolicy(options.path, tags));
    task = subscription;
    if (subscription.coalesced) recordClientMetric({ action: metricAction(options.path), stage: "coalesced", durationMs: 0 });
  } else {
    reads.invalidate(tags);
    const write = performRequest<T>(options);
    task = { promise: write.promise.finally(() => reads.invalidate(tags)), abort: write.abort };
  }
  // Context belongs to each consumer. A departed first reader cannot suppress
  // another page's shared retry. Lifecycle owners can cancel immediately.
  const current = () => commerceContextRevision() === revision && requestEnvironment() === environment &&
    app.globalData.sessionToken === session && app.globalData.privacyRightsToken === rightsSession && currentRouteUrl() === origin;
  const monitor = method === "GET" ? setInterval(() => {
    if (!current()) {
      redirectRejectedSession(session,environment,origin,options.authMode??"required");
      task.abort({ code: "REQUEST_CONTEXT_CHANGED", title: "页面或登录状态已变化，请重新加载" });
    }
  }, 100) : null;
  const promise = task.promise.then(value => {
    if (monitor) clearInterval(monitor);
    return value;
  }, error => {
    if (monitor) clearInterval(monitor);
    // Observe each surviving reader, never the shared transport or a write.
    try {
      if (method === "GET" && owner && currentPage() === owner && current() && error?.code !== "REQUEST_ABORTED")
        noteReadFailure(owner, error, path);
    } catch { /* Recovery is optional. Preserve the original rejection. */ }
    throw error;
  });
  const abort = () => { recordClientMetric({ action: metricAction(options.path), stage: "cancel", durationMs: 0 }); task.abort(cancelledProblem(method)); };
  options.registerAbort?.(abort);
  return { promise, abort };
}

function uploadProblem(response:{statusCode:number;data:unknown},url:string){
  const problem={status:response.statusCode,code:"UPLOAD_FAILED",title:"图片暂时无法上传，请稍后重试"};
  const origin=app.globalData.apiBaseUrl.replace(/\/$/,"");
  if(!origin||!url.startsWith(`${origin}/v1/uploads/`))return problem;
  try{
    const value=typeof response.data==="string"?(response.data.length<=8192?JSON.parse(response.data):null):response.data;
    if(value&&typeof value==="object"&&!Array.isArray(value)){
      if(typeof value.code==="string"&&/^[A-Z][A-Z0-9_]{1,63}$/.test(value.code))problem.code=value.code;
      if(typeof value.title==="string"&&value.title.length<=180&&/^[\u3400-\u9fff]/.test(value.title))problem.title=value.title;
    }
  }catch{/* Proxy HTML and provider XML are not user-facing error messages. */}
  return problem;
}

export interface UploadProgressState {
  phase:"uploading"|"assembling"|"uploaded";
  percent:number|null;
  sentBytes:number|null;
  totalBytes:number|null;
}
export async function uploadAuthorized(filePath: string, authorization: { url: string; method?: "POST" | "PUT"; fields: Record<string, string>; headers?: Record<string,string>; mediaId?: string }, options: {
  onProgress?: (percent: number) => void;
  onState?: (state:UploadProgressState) => void;
  registerAbort?: (abort: () => void) => void;
} = {}): Promise<void> {
  let cancelled = false;
  let abortTransport = () => {};
  options.registerAbort?.(() => { cancelled = true; abortTransport(); });
  const assertActive = () => { if (cancelled) throw { code: "UPLOAD_CANCELLED", errMsg: "upload:fail abort" }; };
  const state=(phase:UploadProgressState["phase"],percent:number|null,sentBytes:number|null=null,totalBytes:number|null=null)=>{
    if(!cancelled)options.onState?.({phase,percent,sentBytes,totalBytes});
  };
  assertActive();
  options.onProgress?.(0);
  state("uploading",null);
  if (authorization.method === "PUT") {
    const data = await new Promise<ArrayBuffer>((resolve, reject) => wx.getFileSystemManager().readFile({ filePath, success: result => resolve(result.data as ArrayBuffer), fail: reject }));
    if (!data.byteLength || data.byteLength > 10 * 1024 * 1024) throw new Error("文件须在 10 MiB 以内");
    assertActive();
    await new Promise<void>((resolve, reject) => {
      const task = wx.request({
      url: authorization.url, method: "PUT", data, header: authorization.headers ?? {}, timeout: 60_000,
      success: response => response.statusCode >= 200 && response.statusCode < 300 ? resolve() : reject(uploadProblem(response,authorization.url)), fail: reject
      });
      abortTransport = () => task.abort();
    });
    assertActive();
    options.onProgress?.(100);
    state("uploaded",100,data.byteLength,data.byteLength);
    return;
  }
  if (app.globalData.cloudFunction && authorization.fields.token) {
    const mediaId = authorization.mediaId || /\/v1\/uploads\/([0-9a-f-]{36})$/.exec(authorization.url)?.[1];
    if (!mediaId) throw new Error("暂时无法确认上传结果，请重新选择文件");
    const fs = wx.getFileSystemManager();
    const info = await new Promise<WechatMiniprogram.GetFileInfoSuccessCallbackResult>((resolve,reject) => fs.getFileInfo({ filePath, success:resolve, fail:reject }));
    if (!info.size || info.size > 10*1024*1024) throw new Error("文件须在 10 MiB 以内");
    const chunkSize = 512*1024;
    const chunkCount = Math.ceil(info.size/chunkSize);
    let confirmedBytes=0;
    for (let index=0; index<chunkCount; index++) {
      assertActive();
      const base64 = await new Promise<string>((resolve,reject) => fs.readFile({ filePath, encoding:"base64", position:index*chunkSize, length:Math.min(chunkSize,info.size-index*chunkSize), success: result => resolve(String(result.data)), fail:reject }));
      assertActive();
      await request({ path:`/v1/uploads/${mediaId}/chunks`, method:"POST", authMode:"public", data:{ token:authorization.fields.token, index, totalBytes:info.size, base64 } });
      assertActive();
      confirmedBytes+=Math.min(chunkSize,info.size-index*chunkSize);
      const percent=Math.floor(confirmedBytes/info.size*100);
      options.onProgress?.(percent);
      state("uploading",percent,confirmedBytes,info.size);
    }
    assertActive();
    state("assembling",null,confirmedBytes,info.size);
    await request({ path:`/v1/uploads/${mediaId}/assemble`, method:"POST", authMode:"public", data:{token:authorization.fields.token} });
    assertActive();
    options.onProgress?.(100);
    state("uploaded",100,info.size,info.size);
    return;
  }
  return new Promise((resolve, reject) => {
    let task:WechatMiniprogram.UploadTask|undefined,settled=false;
    let lastPercent=-1,lastBytes=-1,byteTotal:number|null=null,changedDenominator=false;
    const progress=(event:WechatMiniprogram.UploadTaskOnProgressUpdateListenerResult)=>{
      if(settled||cancelled)return;
      const hasBytes=event.totalBytesSent!==undefined||event.totalBytesExpectedToSend!==undefined;
      const measured=Number.isFinite(event.totalBytesExpectedToSend)&&event.totalBytesExpectedToSend>0&&Number.isFinite(event.totalBytesSent)&&event.totalBytesSent>=0&&event.totalBytesSent<=event.totalBytesExpectedToSend;
      if(changedDenominator||hasBytes&&!measured)return;
      if(measured&&byteTotal!==null&&byteTotal!==event.totalBytesExpectedToSend){
        // Conflicting totals cannot support an honest percentage for this attempt.
        changedDenominator=true;state("uploading",null);return;
      }
      if(!measured&&(byteTotal!==null||!Number.isFinite(event.progress)||event.progress<0||event.progress>100))return;
      const percent=Math.floor(measured?event.totalBytesSent/event.totalBytesExpectedToSend*100:event.progress);
      if(percent<lastPercent||measured&&event.totalBytesSent<lastBytes)return;
      lastPercent=percent;
      if(measured){byteTotal=event.totalBytesExpectedToSend;lastBytes=event.totalBytesSent;}
      options.onProgress?.(Math.min(99,percent));
      state("uploading",percent,measured?event.totalBytesSent:null,measured?event.totalBytesExpectedToSend:null);
    };
    const finish=(error?:unknown)=>{
      if(settled)return;settled=true;task?.offProgressUpdate?.(progress);
      if(error){reject(error);return;}
      if(cancelled){reject({code:"UPLOAD_CANCELLED",errMsg:"upload:fail abort"});return;}
      options.onProgress?.(100);state("uploaded",100);resolve();
    };
    task = wx.uploadFile({
      url: authorization.url,
      filePath,
      name: "file",
      formData: authorization.fields,
      success: (response) => finish(response.statusCode >= 200 && response.statusCode < 300 ? undefined : uploadProblem(response,authorization.url)),
      fail: finish
    });
    abortTransport = () => {task?.offProgressUpdate?.(progress);task?.abort();};
    if(!settled)task.onProgressUpdate?.(progress);
  });
}

/** Temporary private files live only until their caller releases them or identity changes. */
/** Register an app-owned financial export with the existing session cleanup. */
export function registerPrivateExport(path:string):()=>void{
 if(!path.startsWith(`${wx.env.USER_DATA_PATH}/`)||!/^(?:sharing-settlement|user-management)-\d+\.csv$/.test(path.slice(path.lastIndexOf('/')+1)))throw {title:'导出文件路径无效'};
 const cleanup=()=>{try{wx.getFileSystemManager().unlinkSync(path);}catch{}privateDownloads.delete(cleanup);};
 privateDownloads.add(cleanup);return cleanup;
}
export function downloadPrivateMedia(path: string,allowClosedRights=false): { promise: Promise<string>; abort(): void } {
  const currentToken=()=>app.globalData.sessionToken||(allowClosedRights?app.globalData.privacyRightsToken:'');
  const token = currentToken(), revision = commerceContextRevision();
  const origin = app.globalData.apiBaseUrl.replace(/\/$/, "");
  let task: WechatMiniprogram.DownloadTask | null = null, cancelled = false, file = "";
  let rejectPending: (reason: unknown) => void = () => {};
  const remove = (filePath: string) => { if (filePath) { try { wx.getFileSystemManager().unlink({filePath, fail: () => {}}); } catch { /* Temporary file may already be removed by WeChat. */ } } };
  const abort = () => { cancelled = true; privateDownloads.delete(abort); rejectPending({code:"REQUEST_ABORTED"}); task?.abort(); remove(file); file=""; };
  const promise = new Promise<string>((resolve, reject) => {
    rejectPending = reject;
    if (!token) { reject({ code: "AUTHENTICATION_REQUIRED" }); return; }
    if (app.globalData.cloudFunction) { reject({ code: "SUPPORT_MEDIA_PREVIEW_TRANSPORT_UNAVAILABLE" }); return; }
    privateDownloads.add(abort);
    task = wx.downloadFile({ url: `${origin}${path}`, header: { Authorization: `Bearer ${token}` }, timeout: 30_000,
      success: (response) => {
        if (cancelled || currentToken() !== token || commerceContextRevision() !== revision) {
          remove(response.tempFilePath); privateDownloads.delete(abort);
          reject({code:cancelled?"REQUEST_ABORTED":"REQUEST_SESSION_CHANGED"}); return;
        }
        if (response.statusCode >= 200 && response.statusCode < 300) { file=response.tempFilePath; resolve(file); }
        else { remove(response.tempFilePath); privateDownloads.delete(abort); reject({ status: response.statusCode, code: "SUPPORT_MEDIA_PREVIEW_FAILED" }); }
      }, fail: error => { privateDownloads.delete(abort); reject(error); } });
  });
  return { promise, abort };
}
