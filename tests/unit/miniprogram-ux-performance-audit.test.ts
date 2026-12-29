import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFile(path, "utf8");

describe("mini program user-perceived performance guardrails", () => {
  it("derives a unique route inventory from app.json without a fixed page count", async () => {
    const app = JSON.parse(await source("apps/miniprogram/app.json")) as { pages: string[]; subPackages: Array<{ root:string;pages: string[] }>; tabBar: {list:Array<{pagePath:string}>} };
    const tabRoutes = app.tabBar.list.map(entry=>entry.pagePath);
    expect(tabRoutes).toEqual(["pages/home/index","pages/shop/index","pages/community/index","pages/profile/index"]);
    expect(app.pages).toEqual(["pages/community/index","pages/home/index","pages/shop/index","pages/account/index","pages/profile/index"]);
    expect(app.subPackages.find(pack=>pack.root==="pages/records")?.pages).toEqual(["index"]);
    const preload=JSON.parse(await source("apps/miniprogram/app.json")).preloadRule["pages/home/index"];
    expect(preload.packages).toContain("pages/records");
    expect(preload.network).toBe("wifi");
    const routes=[...app.pages,...app.subPackages.flatMap(entry=>entry.pages.map(page=>`${entry.root}/${page}`))];
    expect(new Set(routes).size).toBe(routes.length);
    expect(routes.filter(route=>route==="pages/account/index")).toEqual(["pages/account/index"]);
    expect(routes).toContain("pages/checkout/index");
    expect(routes).toContain("pages/management-order-detail/index");
  });

  it("starts Profile secondary tasks without waiting for bootstrap and avatar file work", async () => {
    const profile = await source("apps/miniprogram/pages/profile/index.ts");
    const tasks = profile.indexOf("this.loadAuxiliary(attempt, token)");
    const bootstrap = profile.indexOf('pageRead<any>(this, { path: "/v1/bootstrap/profile"');
    const avatar = profile.indexOf("void this.loadAvatar", bootstrap);
    expect(tasks).toBeGreaterThan(0);
    expect(tasks).toBeLessThan(bootstrap);
    expect(bootstrap).toBeLessThan(avatar);
  });

  it("does not bridge a duplicate Community display list and defers offscreen card images", async () => {
    const logic = await source("apps/miniprogram/pages/community/index.ts");
    const view = await source("apps/miniprogram/pages/community/index.wxml");
    expect(logic).not.toMatch(/\bdisplayFeed:/);
    expect(logic).toContain("patch.displayFeedCount = items.length");
    expect(view).toContain("!displayFeedCount");
    expect((await source("apps/miniprogram/templates/community-feed.wxml")).match(/lazy-load="\{\{true\}\}"/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("invalidates hidden privacy reads and guards Community session-sensitive callbacks", async () => {
    const privacy = await source("apps/miniprogram/pages/privacy-rights/index.ts");
    const community = await source("apps/miniprogram/pages/community/index.ts");
    expect(privacy).toContain("onHide(){this.data.alive=false;this.stopTracking();cancelPageReads(this);this.data.loadAttempt+=1;this.data.consentAttempt+=1;this.data.operationAttempt+=1;");
    expect(privacy).toContain("consentGrants:[],consentGrantIndex:0,consentsLoading:false");
    expect(privacy).toContain("busy:false,replyBusy:false,exportBusy:false,exportRequestId:'',supportOpening:false");
    expect(privacy).toContain("...(changed?{formCollapsed:false,selected:0,deleteScopeIndex:0,consentGrantIndex:0,message:'',replyFor:'',replyDraft:'',replyKey:'',notice:'',error:''");
    expect(privacy).toMatch(/this\.data\.alive\s*&&\s*attempt===this\.data\.loadAttempt\s*&&\s*token===privacyToken\(\)/);
    expect(community).toContain("token!==getApp<IAppOption>().globalData.sessionToken || attempt!==this.data.feedAttempt");
    expect(community).toContain("const current=()=>this.readVisible&&attempt===this.data.feedAttempt");
  });
});
