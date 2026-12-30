import { readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const read = (file: string) => readFileSync("apps/miniprogram/" + file, "utf8");
const source = stripTypeScriptTypes(read("services/package-navigation.ts")
  .replace(/^import .*$/gm, "").replace(/^export /gm, ""));
const url = "/pages/points/index?guide=1&return=%2Fpages%2Fcommunity%2Findex";
type Marker = {shape: string};
type Request = {url: string; fail?: (error: unknown) => void; success?: () => void; complete?: () => void};

function deferred() {
  let resolve!: (marker: Marker) => void, reject!: (error: Error) => void;
  const promise = new Promise<Marker>((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

// Execute the real helper with the Mini Program module loader substituted. No page
// or API module is evaluated to simulate a package arriving across the network.
function harness(supported = true) {
  const pending = deferred();
  const load = vi.fn((_path: string) => pending.promise);
  const navigateTo = vi.fn<(_options: Request) => void>();
  const state = {sessionToken: "synthetic", revision: 0, allowed: true};
  const tab = {setData: vi.fn()};
  const data = {packageOpening: "", navigating: true, accountOpening: true};
  const page = {
    data, lastPackageLoad: undefined as {outcome: string; ms: number} | undefined,
    setData: vi.fn((patch: Partial<typeof data>) => { Object.assign(data, patch); }),
    getTabBar: () => tab
  };
  const api = runInNewContext(source + "\n;({openPackage, stopOpening})", {
    require: supported ? {async: load} : {}, wx: {navigateTo}, setTimeout, clearTimeout, Date,
    getApp: () => ({globalData: state}), getCurrentPages: () => [page],
    commerceContextRevision: () => state.revision
  });
  const open = (options: Request = {url}) => api.openPackage(page, options, () => state.allowed);
  const stop = () => api.stopOpening(page);
  return {open, stop, load, pending, navigateTo, page, tab, state};
}

describe("native package navigation", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("does not flash or artificially hold a fast route, and keeps all navigation parameters", async () => {
    const h = harness();
    const options = {url, animationType: "slide-in-right", events: {selected: vi.fn()}, success: vi.fn(), complete: vi.fn()};
    h.open(options);
    expect(h.load).toHaveBeenCalledWith("../pages/points/ready.js");
    await vi.advanceTimersByTimeAsync(119);
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(0);
    expect(h.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(options));
    expect(h.page.lastPackageLoad?.outcome).toBe("ready");
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.page.setData).not.toHaveBeenCalled();
    expect(h.navigateTo).toHaveBeenCalledTimes(1);
  });

  it("holds a single destination skeleton through native handoff and releases on hide", async () => {
    const h = harness();
    h.open();
    h.open({url: "/pages/orders/index"});
    await vi.advanceTimersByTimeAsync(119);
    expect(h.page.data.packageOpening).toBe("");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.page.data.packageOpening).toBe("points");
    expect(h.navigateTo).not.toHaveBeenCalled();
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(0);
    h.open();
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(h.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url}));
    expect(h.page.data.packageOpening).toBe("points");
    h.stop();
    expect(h.page.data.packageOpening).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1, 150])("cancels at %i ms without letting a stale result replace a later route", async delay => {
    const h = harness();
    h.open();
    await vi.advanceTimersByTimeAsync(delay);
    h.stop();
    expect(h.page.data).toMatchObject({packageOpening: "", navigating: false, accountOpening: false});
    expect(h.tab.setData).toHaveBeenCalledWith({externalBusy: false});
    expect(vi.getTimerCount()).toBe(0);
    const next = deferred();
    h.load.mockReturnValueOnce(next.promise);
    h.open({url: "/pages/sharing-officer/index?mode=referrer"});
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(120);
    expect(h.page.data.packageOpening).toBe("promotion");
    expect(h.navigateTo).not.toHaveBeenCalled();
    next.resolve({shape: "promotion"});
    await vi.advanceTimersByTimeAsync(0);
    expect(h.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url: "/pages/sharing-officer/index?mode=referrer"}));
  });

  it.each(["throw", "rejection", "wrong marker", "timeout"])("falls back once on %s and keeps native failure handling", async mode => {
    const h = harness(), fail = vi.fn();
    if (mode === "throw") h.load.mockImplementationOnce(() => { throw Error("loader failed"); });
    h.open({url, fail});
    if (mode === "rejection") h.pending.reject(Error("offline"));
    if (mode === "wrong marker") h.pending.resolve({shape: "other"});
    if (mode === "timeout") {
      await vi.advanceTimersByTimeAsync(3499);
      expect(h.navigateTo).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(h.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url}));
    expect(fail).not.toHaveBeenCalled();
    const error = {errMsg: "navigateTo:fail"};
    h.navigateTo.mock.calls[0]![0].fail!(error);
    expect(fail).toHaveBeenCalledExactlyOnceWith(error);
    expect(h.page.data.packageOpening).toBe("");
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.navigateTo).toHaveBeenCalledTimes(1);
    h.open();
    expect(h.load).toHaveBeenCalledTimes(2);
  });

  it.each(["sessionToken", "revision", "permission"])("drops the old action after a change in %s", async reason => {
    const h = harness(), fail = vi.fn();
    h.open({url, fail});
    await vi.advanceTimersByTimeAsync(120);
    if (reason === "sessionToken") h.state.sessionToken = "another";
    if (reason === "revision") h.state.revision++;
    if (reason === "permission") h.state.allowed = false;
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.navigateTo).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(h.page.data).toMatchObject({packageOpening: "", navigating: false, accountOpening: false});
    expect(h.tab.setData).toHaveBeenCalledWith({externalBusy: false});
  });

  it("does not show a hint or use the timeout fallback after losing the session", async () => {
    const h = harness();
    h.open();
    h.state.sessionToken = "";
    await vi.advanceTimersByTimeAsync(120);
    expect(h.page.data.packageOpening).toBe("");
    await vi.advanceTimersByTimeAsync(3500);
    expect(h.navigateTo).not.toHaveBeenCalled();
    expect(h.page.data.navigating).toBe(false);
    expect(h.tab.setData).toHaveBeenCalledWith({externalBusy: false});
  });

  it.each([true,false])("unlocks the tab bar on navigation failure (async supported: %s)",async supported=>{
    const h=harness(supported), fail=vi.fn();
    h.open({url, fail});
    h.tab.setData({externalBusy:true});
    if(supported)h.pending.resolve({shape:"points"});
    await vi.advanceTimersByTimeAsync(0);
    const err={errMsg:"navigateTo:fail"};
    h.navigateTo.mock.calls[0]![0].fail!(err);
    expect(fail).toHaveBeenCalledExactlyOnceWith(err);
    expect(h.tab.setData).toHaveBeenLastCalledWith({externalBusy:false});
  });
  it.each(["hidden", "new session"])("ignores a late native failure after %s", async reason => {
    const h = harness(), fail = vi.fn();
    h.open({url, fail});
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(0);
    const stale = h.navigateTo.mock.calls[0]![0].fail!;
    if (reason === "hidden") {
      h.stop();
      h.load.mockReturnValueOnce(deferred().promise);
      h.open({url: "/pages/orders/index"});
      await vi.advanceTimersByTimeAsync(120);
    } else h.state.sessionToken = "changed";
    stale({errMsg: "navigateTo:fail"});
    expect(fail).not.toHaveBeenCalled();
    expect(h.page.data.packageOpening).toBe(reason === "hidden" ? "orders" : "");
    h.stop();
  });

  it("releases a failed native handoff even if the host throws synchronously", async () => {
    const h = harness(), fail = vi.fn();
    h.navigateTo.mockImplementationOnce(() => { throw Error("native error"); });
    h.open({url, fail});
    await vi.advanceTimersByTimeAsync(120);
    h.pending.resolve({shape: "points"});
    await vi.advanceTimersByTimeAsync(0);
    expect(fail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({errMsg: "navigateTo:fail"}));
    expect(h.page.data.packageOpening).toBe("");
    h.open();
    expect(h.load).toHaveBeenCalledTimes(2);
  });

  it("routes unsupported hosts and unrelated URLs natively without an asynchronous import", () => {
    for (const [supported, route] of [[false, url], [true, "/pages/account/index"], [true, "/pages/post/index-other"]] as const) {
      const h = harness(supported);
      h.open({url: route});
      expect(h.load).not.toHaveBeenCalled();
      expect(h.navigateTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url: route}));
      expect(h.page.setData).not.toHaveBeenCalled();
    }
  });

  it("only imports inert, matching markers from the target package, never a Page or business module", async () => {
    const markers = readdirSync("apps/miniprogram/pages", {recursive:true, encoding:"utf8"}).filter(p => p.endsWith("/ready.ts"));
    const expected = markers.map(p => "../pages/" + p.replace(/\.ts$/, ".js"));
    const imports = [...source.matchAll(/require\.async\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1]!);
    expect(imports.sort()).toEqual(expected.sort());
    expect(markers).toContain("points/ready.ts");
    for (const marker of markers) {
      const body = read("pages/" + marker).trim();
      const shape = /^export const shape\s*=\s*["']([a-z-]+)["'];?$/.exec(body)?.[1];
      expect(shape, marker).toBeDefined();
      const h = harness();
      h.open({url: "/pages/" + marker.replace(/ready\.ts$/, "index")});
      expect(h.load).toHaveBeenCalledExactlyOnceWith("../pages/" + marker.replace(/\.ts$/, ".js"));
      h.pending.resolve({shape: shape!});
      await vi.advanceTimersByTimeAsync(0);
      expect(h.page.lastPackageLoad?.outcome, marker).toBe("ready");
      h.stop();
    }
  });
});
