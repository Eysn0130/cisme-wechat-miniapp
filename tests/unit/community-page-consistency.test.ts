// @vitest-environment jsdom
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const markup = (name: string) => nativePageTemplate(`apps/miniprogram/pages/${name}/index.wxml`);
const styles = (name: string) => readFileSync(`apps/miniprogram/pages/${name}/index.wxss`, "utf8").replace(/\s/g, "");
let view: ReturnType<typeof simulate.render>;
function render(name: string, data: Record<string, unknown>, methods = {}) {
  view = simulate.render(simulate.load({template:markup(name), usingComponents:nativePageComponents(simulate), data, methods}));
  view.attach(document.body);
  return view;
}

afterEach(() => { view?.detach(); });

describe("community source, privacy and recovery surfaces", () => {
  it("distinguishes an invalid old article from a temporary navigation fault", async () => {
    const open = vi.fn();
    const page = render("community-post", { error:"帖子链接无效。", invalid:true }, {open});
    const retry = () => page.querySelector(".cisme-empty .text-button");
    expect(retry().dom.textContent).toBe("返回社区");
    retry().dispatchEvent("tap");
    await simulate.sleep(10);
    expect(open).toHaveBeenCalledTimes(1);
    page.setData({error:"暂时无法打开帖子，请重试。",invalid:false});
    expect(retry().dom.textContent).toBe("重新打开");
    page.setData({error:""});
    expect(retry()).toBeFalsy();
    expect(page.querySelector(".page-read-loading")).toBeTruthy();
  });

  it("shows a single actionable retry only after an old review redirect fails", async () => {
    const returnToCommunity=vi.fn();
    const page=render("community-review", { editorialSource:false,moderationSource:false,returnFailed:false }, {returnToCommunity});
    expect(page.querySelector(".page-read-loading")).toBeTruthy();
    expect(page.querySelectorAll(".text-button")).toHaveLength(0);
    page.setData({returnFailed:true});
    expect(page.querySelectorAll(".text-button")).toHaveLength(1);
    const action=page.querySelector(".cisme-empty .text-button");
    expect(action.dom.textContent).toBe("返回社区");
    action.dispatchEvent("tap");
    await simulate.sleep(10);
    expect(returnToCommunity).toHaveBeenCalledTimes(1);
    expect(page.querySelector(".page-read-loading")).toBeFalsy();
    page.setData({moderationSource:true,governanceTab:"reports",governanceItems:[],loading:false,error:""});
    expect(page.querySelector(".cisme-empty .text-button")).toBeFalsy();
    expect(page.querySelector(".governance-row")).toBeFalsy();
  });

  it("keeps private activity deletion separate from reading and only on allowed sources", () => {
    const page=render("community-activity",{activityReady:true,source:"ugc",section:"comments",items:[{
      id:"entry",postId:"story",postTitle:"日常护理",state:"published",stateLabel:"已公开",body:"睡前记录"
    }],sources:[],tabs:[],loading:false,busy:false});
    expect(page.querySelector(".activity-row__actions .text-button").dom.textContent).toBe("查看内容");
    expect(page.querySelector(".activity-row__remove").dom.textContent).toBe("删除评论");
    page.setData({source:"editorial"});
    expect(page.querySelector(".activity-row__remove")).toBeFalsy();
    page.setData({source:"ugc",items:[{id:"entry",state:"deleted",postTitle:"",body:""}]});
    expect(page.querySelectorAll(".activity-row__actions .text-button")).toHaveLength(0);
  });

  it("supports long authors, status and date without shrinking avatars or clipping actions", () => {
    const review=styles("community-review");
    expect(review).toMatch(/\.review-comment-identity\{[^}]*min-width:0/);
    expect(review).toMatch(/\.review-comment-identitytext\{[^}]*overflow-wrap:anywhere/);
    expect(review).toMatch(/\.review-comment-author\{[^}]*flex-wrap:wrap/);
    expect(styles("management-community")).toMatch(/\.post-row__date\{[^}]*white-space:nowrap/);
  });

  it("keeps the fixed checkout action opaque through the bottom safe area", () => {
    const css=styles("checkout");
    const rule=css.match(/\.checkout-action\{([^}]+)\}/)?.[1];
    expect(rule).toContain("bottom:0");
    expect(rule).toContain("background:var(--cisme-page)");
    expect(rule).toContain("var(--cisme-safe-bottom,env(safe-area-inset-bottom))");
    expect(css).toMatch(/\.checkout-page\{[^}]*--cisme-safe-bottom/);
  });
});
