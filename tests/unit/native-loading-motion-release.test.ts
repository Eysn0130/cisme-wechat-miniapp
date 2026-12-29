// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const source = (file: string) => readFileSync(`apps/miniprogram/${file}`, "utf8");
const mounted: { detach(): void }[] = [];

function render(template: string, data: Record<string, unknown>, usingComponents = {}) {
  const view = simulate.render(simulate.load({ template, data, usingComponents }));
  view.attach(document.body);
  mounted.push(view);
  return view;
}

afterEach(() => {
  for (const view of mounted.splice(0)) view.detach();
  vi.unstubAllGlobals();
});

// Parse declarations to check selector scope, including matching specificity in
// the reduced-motion overrides. This does not measure WeChat rendering or timing.
function styles(file: string) {
  const style = document.createElement("style");
  style.textContent = source(file);
  document.head.appendChild(style);
  const rules = Array.from(style.sheet!.cssRules);
  style.remove();
  const reduced = rules.flatMap(rule =>
    rule instanceof CSSMediaRule && /prefers-reduced-motion:\s*reduce\)/.test(rule.conditionText)
      ? Array.from(rule.cssRules) : []);
  return (selector: string, property: string, reduce = false) =>
    (reduce ? reduced : rules).flatMap(rule =>
      rule instanceof CSSStyleRule && rule.selectorText.split(/,\s*/).includes(selector)
        ? [rule.style.getPropertyValue(property)] : []).filter(Boolean).at(-1);
}

describe("native loading and motion release contracts", () => {
  it("keeps the chat retry target from inheriting the full width of a stand-alone text button", () => {
    const rules=styles("components/read-notice/index.wxss");
    expect(rules(".read-notice__action","width")).toBe("auto");
    expect(rules(".read-notice__action","min-width")).toBe("var(--cisme-hit-target,44px)");
    expect(rules(".read-notice__action","min-height")).toBe("var(--cisme-hit-target,44px)");
    expect(rules(".read-notice__copy","min-width")).toBe("0");
  });
  it("reserves space for pending content below search or tab controls", () => {
    const rules = styles("styles/read-loading.wxss");
    expect(rules(".page-read-loading--inline", "position")).toBe("static");
    for (const page of ["management-members/commercial", "community-compose", "community-review", "community-activity", "product"]) {
      const template=source("pages/"+page+"/index.wxml");
      expect(template).toContain("page-read-loading page-read-loading--inline");
      expect(template).not.toContain('class="page-read-loading"');
    }
  });

  it("announces agreement loading once, keeping the failure visible without requiring another tap", () => {
    const screen=source("pages/account/index.wxml");
    expect(screen.match(/正在(?:读取|加载)协议/g)).toHaveLength(1);
    expect(screen).toContain("!legalTextsReady && !legalLoading");
    expect(screen).toContain("协议暂时无法加载");
    expect(screen).toContain('bind:recover="syncLegalDocuments"');
    expect(screen).not.toContain('action="重试"');
  });

  it("shares one local performance decision across startup, launch and page resizes without changing geometry", async () => {
    vi.resetModules();
    const getDeviceInfo = vi.fn(() => ({ benchmarkLevel: 20 }));
    const windowInfo = { windowWidth: 393, statusBarHeight: 59, screenHeight: 852, safeArea: { bottom: 818 } };
    const menu = { top: 63, left: 296, width: 87, height: 32 };
    vi.stubGlobal("wx", {
      getDeviceInfo, getWindowInfo: () => windowInfo, getMenuButtonBoundingClientRect: () => menu,
      getAccountInfoSync: () => ({ miniProgram: { envVersion: "trial" } }),
      getStorageSync: vi.fn(), setStorageSync: vi.fn(), removeStorageSync: vi.fn()
    });
    let app!: { globalData: { chromeStyle: string, chromeMetrics: unknown }, onLaunch(options: object): void };
    vi.stubGlobal("App", (definition: typeof app) => { app = definition; });
    vi.stubGlobal("getApp", () => app);
    await import("../../apps/miniprogram/app");
    const layout = await import("../../apps/miniprogram/services/layout");
    const geometry = await import("../../apps/miniprogram/services/layout-metrics");
    const check = () => {
      const expected = geometry.deriveChromeMetrics(windowInfo, menu);
      expect(app.globalData.chromeMetrics).toEqual(expected);
      expect(app.globalData.chromeStyle.startsWith(geometry.chromeStyle(expected) + ";")).toBe(true);
      expect(app.globalData.chromeStyle).toContain("--cisme-load-repeat:0");
      for (const token of ["motion-press", "motion-fade", "motion-sheet", "load-progress", "load-arrival"]) {
        expect(app.globalData.chromeStyle).toContain(`--cisme-${token}:0ms`);
      }
    };
    check();
    app.onLaunch({});
    check();
    windowInfo.windowWidth = 375;
    expect(layout.currentChromeStyle()).toBe(app.globalData.chromeStyle);
    check();
    expect(layout.shouldReduceMotion()).toBe(true);
    expect(layout.motionDuration(220)).toBe(0);
    expect(getDeviceInfo).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, -1, 0, 21])("preserves normal motion for device grade %s", async benchmarkLevel => {
    vi.resetModules();
    const getDeviceInfo = vi.fn(() => ({ benchmarkLevel }));
    vi.stubGlobal("wx", { getDeviceInfo });
    const layout = await import("../../apps/miniprogram/services/layout");
    const geometry = await import("../../apps/miniprogram/services/layout-metrics");
    const metrics = geometry.deriveChromeMetrics({});
    expect(layout.shouldReduceMotion()).toBe(false);
    expect(layout.chromeStyle(metrics)).toBe(geometry.chromeStyle(metrics));
    expect(getDeviceInfo).toHaveBeenCalledTimes(1);
  });

  it("does not turn an unavailable device API into a permanent motion preference", async () => {
    vi.resetModules();
    const getDeviceInfo = vi.fn(() => ({ benchmarkLevel: 1 })).mockImplementationOnce(() => { throw Error("unavailable"); });
    vi.stubGlobal("wx", { getDeviceInfo });
    const layout = await import("../../apps/miniprogram/services/layout");
    expect(layout.shouldReduceMotion()).toBe(false);
    expect(layout.shouldReduceMotion()).toBe(true);
    expect(layout.shouldReduceMotion()).toBe(true);
    expect(getDeviceInfo).toHaveBeenCalledTimes(2);
  });

  it("keeps common durations local to their roles and removes interpolation on reduced motion", () => {
    const app = styles("app.wxss");
    for (const token of ["motion-press", "motion-fade", "motion-sheet", "load-progress", "load-arrival"]) {
      expect(app("page", `--cisme-${token}`)).toMatch(/^[1-9]\d*ms$/);
      expect(app("page", `--cisme-${token}`, true)).toBe("0ms");
    }
    expect(app("page", "--cisme-load-shine")).toContain("linear-gradient");
    expect(app("page", "--cisme-load-ease")).toBe("cubic-bezier(.33,1,.68,1)");
    expect(styles("components/care-campaign/index.wxss")(".campaign__photo", "transition")).toContain("--cisme-load-arrival");
  });

  it("moves only the highlight and leaves the read indicator non-blocking and static when requested", () => {
    const rule = styles("styles/read-loading.wxss");
    expect(rule(".loading-bone", "animation")).toBeUndefined();
    expect(rule(".loading-bone", "overflow")).toBe("hidden");
    for (const layer of [".loading-bone::after", ".loading-shine"]) {
      expect(rule(layer, "position")).toBe("absolute");
      expect(rule(layer, "pointer-events")).toBe("none");
      expect(rule(layer, "background")).toContain("--cisme-load-shine");
      expect(rule(layer, "animation")).toContain("--cisme-load-sweep");
      expect(rule(layer, "animation")).toContain("--cisme-load-repeat");
      expect(rule(layer, "display", true)).toBe("none");
      expect(rule(`.loading--still ${layer}`, "display")).toBe("none");
    }
    const spinner = ".page-read-loading__indicator";
    expect(rule(".page-read-loading", "pointer-events")).toBe("none");
    expect(rule(spinner, "pointer-events")).toBe("none");
    expect(rule(spinner, "animation")).toContain("--cisme-load-spin");
    expect(rule(spinner, "animation")).toContain("--cisme-load-repeat");
    expect(styles("components/community-text-card/index.wxss")(".text-card-spinner", "animation")).toContain("--cisme-load-repeat");
    expect(rule(spinner, "animation", true)).toBe("none");
    expect(rule(`.loading--still ${spinner}`, "animation")).toBe("none");
  });

  it("retains disabled feedback while the previous press is still active", () => {
    const app = styles("app.wxss");
    const actions = styles("styles/action-hierarchy.wxss");
    expect(actions(".action-pressed", "transform", true)).toBe("none");
    for (const button of [".text-button--disabled", ".secondary--disabled"]) {
      const opacity = app(button, "opacity");
      expect(opacity).toBeDefined();
      expect(app(button + ":active", "opacity")).toBe(opacity);
      expect(actions(".action-pressed" + button, "transform")).toBe("none");
      expect(actions(".action-pressed" + button, "opacity")).toBe(opacity);
    }
    expect(actions(".action-pressed.primary--disabled", "transform")).toBe("none");
    const address = styles("components/address-editor/index.wxss");
    expect(address(".is-disabled:active", "opacity")).toBe(address(".is-disabled", "opacity"));
    expect(address(".form-button:active", "transform")).toBeUndefined();
  });

  it("uses one shared highlight per cold community card and retains loaded content through a failed refresh", () => {
    const feed = render(nativePageTemplate("apps/miniprogram/pages/community/index.wxml"), {
      mode: "featured", loading: true, motionActive: true, feedColumns: [[], []], displayFeedCount: 0
    }, nativePageComponents(simulate));
    const cards = feed.dom.querySelectorAll(".community-skeleton__card");
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) expect(card.querySelectorAll(".loading-shine")).toHaveLength(1);
    feed.setData({ motionActive: false });
    expect(feed.querySelector(".community-page").dom.classList.contains("loading--still")).toBe(true);
    feed.setData({ loading: false, motionActive: true, feedReady: true, displayFeedCount: 1,
      feedColumns: [[{ id: "fixture", title: "护理日记", author: "示例" }], []] });
    const original = feed.querySelector(".feed-card").dom;
    feed.setData({ loading: true, reducedMotion: true });
    expect(feed.querySelector(".community-page").dom.classList.contains("loading--still")).toBe(true);
    expect(feed.querySelector(".loading-shine")).toBeFalsy();
    expect(feed.querySelector(".feed-card").dom).toBe(original);
    feed.setData({ loading: false, error: "离线" });
    expect(feed.querySelector(".community-sync-error").dom.textContent).toContain("离线");
    expect(feed.querySelector(".feed-card").dom).toBe(original);
  });

  it("stops profile shimmer when hidden or reduced and retains the member card on refresh", () => {
    const profile = render(nativePageTemplate("apps/miniprogram/pages/profile/index.wxml"),
      { loading: true, motionActive: true, member: null }, nativePageComponents(simulate));
    const root = profile.querySelector(".profile-page").dom;
    const bone = profile.querySelector(".loading-bone").dom;
    expect(root.classList.contains("loading--still")).toBe(false);
    for (const state of [{ motionActive: false }, { motionActive: true, reducedMotion: true }]) {
      profile.setData(state);
      expect(root.classList.contains("loading--still")).toBe(true);
      expect(profile.querySelector(".loading-bone").dom).toBe(bone);
    }
    profile.setData({ loading: false, member: { id: "fixture" }, points: { projection: { available: 15 } } });
    const card = profile.querySelector(".member-card").dom;
    profile.setData({ loading: true });
    expect(profile.querySelector(".loading-bone")).toBeFalsy();
    expect(profile.querySelector(".member-card").dom).toBe(card);
  });

  it("keeps the upload fill mounted across real targets and removes the meter for confirmation and retry", () => {
    const markup = source("pages/community-compose/index.wxml");
    const start = markup.indexOf('<scroll-view class="composer-media-scroll"');
    const media = markup.slice(start, markup.indexOf("</scroll-view>", start) + "</scroll-view>".length);
    const uploading = { id: "media", state: "uploading", uploadPhase: "uploading" };
    const composer = render(media, { files: [uploading], mediaDragOffsets: [] });
    expect(composer.querySelector(".composer-upload__fill")).toBeFalsy();
    const target = (progress: number) => composer.setData({ files: [{ ...uploading, progressKnown: true, progress }] });
    target(20);
    const fill = composer.querySelector(".composer-upload__fill").dom;
    expect(fill.style.transform).toBe("translateX(-80%)");
    target(87);
    expect(composer.querySelector(".composer-upload__fill").dom).toBe(fill);
    expect(fill.style.transform).toBe("translateX(-13%)");
    for (const uploadPhase of ["assembling", "confirming"]) {
      composer.setData({ files: [{ ...uploading, uploadPhase, progressKnown: true, progress: 100 }] });
      expect(composer.querySelector(".composer-upload__fill")).toBeFalsy();
      expect(composer.dom.textContent).not.toContain("100%");
    }
    composer.setData({ files: [{ id: "media", state: "failed", localPath: "/fixture.jpg" }] });
    expect(composer.querySelector(".composer-media__retry")).toBeTruthy();
    target(5);
    expect(composer.querySelector(".composer-upload__fill").dom).not.toBe(fill);
    expect(composer.querySelector(".composer-upload__fill").dom.style.transform).toBe("translateX(-95%)");
  });

  it("can show the confirmed amount and check immediately during the initial spinning phase", () => {
    const credit = render(source("components/points-celebration/index.wxml"),
      { showing: true, phase: "spinning", displayAmount: 0, amount: 15, glints: [] });
    const rule = styles("components/points-celebration/index.wxss");
    const check = ".credit-moment--spinning .credit-moment__check";
    expect(credit.querySelector(".credit-moment__check")).toBeTruthy();
    expect(credit.querySelector(".credit-moment__number--final").dom.textContent).toBe("15");
    expect(rule(check, "display")).toBe("none");
    expect(rule(check, "display", true)).toBe("block");
    expect(rule(".credit-moment--spinning .credit-moment__opal", "animation", true)).toBe("none");
    expect(rule(".credit-moment__number--counted", "display", true)).toBe("none");
    expect(rule(".credit-moment__number--final", "display", true)).toBe("block");
    credit.setData({ showing: false });
    expect(credit.querySelector(".credit-moment__check")).toBeFalsy();
  });
});
