import {commerceContextRevision} from "./commerce-command-store";

type Failure = {at: number; target: string};
type Attempts = {count: number; last: Failure};
type PageReads = {
  failure?: Failure;
  attempts: Map<string, Attempts>;
  owns(): boolean;
};
const pages = new WeakMap<object,PageReads>();
const delays = [2600, 9000];
const pageNow = () => typeof getCurrentPages === "function" ? getCurrentPages()?.slice(-1)[0] : undefined;

export function transientReadFailure(error: unknown): boolean {
  const e = error as {status?:number; code?:string; retryAfterSeconds?:number}|null;
  if (!e || e.retryAfterSeconds != null ||
      /^(AUTH_|CAPABILITY_|RATE_LIMIT|REQUEST_|NETWORK_(TLS|DOMAIN|DNS)|FORBIDDEN|PERMISSION|SESSION_)|(_DENIED|_REVOKED|_NOT_AUTHORIZED|_FORBIDDEN|_NOT_CONFIGURED)$/.test(e.code || "")) return false;
  return e.status ? [408,500,502,503,504].includes(e.status)
    : e.code === "NETWORK_ERROR" || e.code === "NETWORK_TIMEOUT";
}

// The request layer reports a terminal GET rejection, never a callable request.
// No query string, credential, response or replay callback goes into page data.
export function noteReadFailure(owner: object, error: unknown, path: string) {
  if (owner !== pageNow()) return;
  const target = path.split("?")[0] || "";
  const previous = pages.get(owner);
  if (!transientReadFailure(error) || !target.startsWith("/v1/") ||
      /(?:\/commands?\/|command-receipts|recorded-commands|\/payments?\/|\/identity\/|\/transfers?\/|\/refunds?\/|\/receipt\b)/.test(target)) {
    if (previous) delete previous.failure;
    return;
  }
  if (previous?.owns()) { previous.failure = {target,at:Date.now()}; return; }
  const g = getApp<IAppOption>().globalData;
  const {sessionToken,privacyRightsToken,apiBaseUrl,cloudFunction} = g;
  const revision = commerceContextRevision();
  pages.set(owner, {
    failure: {target,at:Date.now()}, attempts:new Map(),
    owns() {
      const data = getApp<IAppOption>().globalData;
      return data.sessionToken === sessionToken && data.privacyRightsToken === privacyRightsToken &&
        data.apiBaseUrl === apiBaseUrl && data.cloudFunction === cloudFunction && commerceContextRevision() === revision;
    }
  });
}

// Only explicitly opted-in, repeatable reads may be requested by a visible notice.
// Attempts outlive component remounts during a failed load. A real reconnect gets
// one fresh opportunity, never a loop of synthetic "network available" events.
export function watchReadRecovery(key: string, run: () => void, readPath = "") {
  const owner = pageNow();
  const state = owner && pages.get(owner);
  const failure = state?.failure;
  if (!owner || !state || !key || !failure || !state.owns() || Date.now() - failure.at > 5000) return;
  if (readPath && failure.target !== readPath) return;
  const selection = () => {
    const data = owner.data as Record<string, unknown>;
    return [data.id, data.orderId, data.section, data.mode, data.type, data.tab, data.stateIndex,
      data.filter, data.category, data.keyword, data.nextCursor, data.selectedDay, data.usageSelectedDay];
  };
  const original = selection();
  const last = state.attempts.get(key);
  const count = last && failure.at - last.last.at < 60000 ? last.count : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let offline = false;
  let statusSeen = false;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clear();
    wx.offNetworkStatusChange?.(network);
  };
  const schedule = (ms:number) => {
    clear();
    timer = setTimeout(() => {
      if (stopped || offline) return;
      stop();
      const data = owner.data as Record<string, unknown>;
      if (pageNow() !== owner || state !== pages.get(owner) || !state.owns() ||
          state.failure !== failure || state.attempts.get(key) !== last ||
          selection().some((v, i) => v !== original[i])) return;
      if (data.busy || data.saving || data.submitting || data.navigating || data.uploadBusy ||
          data.sending || data.dispatchBusy || data.refreshing || data.working || data.visible === false) return;
      state.attempts.set(key, {count: count + 1,last: failure});
      run();
    }, ms + Math.floor(Math.random()*240));
  };
  function network({isConnected}: {isConnected?:boolean;errMsg?:string}) {
    if (stopped || typeof isConnected !== "boolean") return;
    statusSeen = true;
    if (!isConnected) { offline = true; clear(); }
    else if (offline) { offline = false; schedule(260); }
  }
  wx.onNetworkStatusChange?.(network);
  if (count < delays.length && last?.last !== failure) schedule(delays[count]!);
  wx.getNetworkType?.({success({networkType}) {
    if (!stopped && !statusSeen && networkType === "none") network({isConnected:false});
  }});
  return stop;
}
