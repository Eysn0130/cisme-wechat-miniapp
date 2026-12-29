// @vitest-environment jsdom
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const path = (page: string) => `apps/miniprogram/pages/${page}/index`;
let rendered: ReturnType<typeof simulate.render>;
function mount(page: string, data: Record<string, unknown>, methods = {}) {
  const id = simulate.load({
    // j-component only locates custom component hosts by ID or class.
    template: nativePageTemplate(path(page) + ".wxml").replace('<section-tabs items="{{draftFilters}}"', '<section-tabs id="filters" items="{{draftFilters}}"'),
    usingComponents: {
      ...nativePageComponents(simulate),
      // The image and text editors are never opened from this list fixture.
      "community-text-card": simulate.load({template: "<view/>"}),
      "community-image-editor": simulate.load({template: "<view/>"}),
    },
    data, methods,
  });
  rendered = simulate.render(id);
  rendered.attach(document.body);
  return rendered;
}
afterEach(() => rendered?.detach());

it("keeps submission filters available during reads and only shows a confirmed count or empty state", async () => {
  const selectDraftFilter = vi.fn();
  const page = mount("community-compose", {
    listMode: true, draftFilters: [{value: "all", label: "全部"}, {value: "draft", label: "草稿"}],
    draftFilter: "all", listTotal: 0, drafts: [], draftsEnabled: true,
  }, { selectDraftFilter });
  expect(JSON.parse(readFileSync(path("community-compose") + ".json", "utf8")).usingComponents["section-tabs"]).toBe("/components/section-tabs/index");
  expect(page.querySelector(".composer-list-total")).toBeFalsy();
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("写一篇");
  const tabs = page.querySelector(".page-section-tabs").dom;
  page.querySelector("#filters").querySelectorAll(".section-tabs__tab")[1].dispatchEvent("tap");
  await vi.waitFor(() => expect(selectDraftFilter.mock.calls[0]?.[0].detail.value).toBe("draft"));
  page.setData({ loading: true, draftFilter: "draft" });
  expect(page.querySelector(".page-section-tabs").dom).toBe(tabs);
  expect(page.querySelector(".cisme-empty")).toBeFalsy();
  page.setData({ loading: false, error: "读取失败", draftsEnabled: false });
  expect(page.querySelector(".cisme-empty")).toBeFalsy();
  expect(page.querySelector(".composer-new")).toBeFalsy();
  page.setData({ error: "", listTotal: 1, drafts: [{id: "sample", state: "draft", title: "草稿"}] });
  expect(page.querySelector(".composer-list-total").dom.textContent).toContain("1 篇");
});

it("separates report and appeal queues and retains the reason when restoration is unavailable", () => {
  const page = mount("community-review", { moderationSource: true, governanceTab: "reports", governanceTotal: 0, governanceItems: [] });
  expect(page.querySelector(".governance-heading")).toBeFalsy();
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("暂无待处理举报");
  page.setData({ governanceTab: "appeals" });
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("暂无可复核申诉");
  page.setData({ error: "读取失败" });
  expect(page.querySelector(".cisme-empty")).toBeFalsy();
  expect(page.dom.querySelector(".read-notice__copy").textContent).toContain("读取失败");
  expect(page.dom.querySelector(".read-notice__action")).toBeNull();
  page.setData({ error: "", governanceTotal: 1, governanceItems: [{id: "sample", postState: "hidden"}], governancePublicEnabled: false });
  expect(page.querySelector(".governance-row").dom.textContent).toContain("当前暂不能恢复公开");
});

it("distinguishes a search miss from a failed read and keeps removal actions separate", () => {
  const page = mount("management-community", {tab: "recommend", q: "合成", ready: true, total: 0, rows: []});
  expect(page.querySelector(".posts-summary__count")).toBeFalsy();
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("没有找到相关帖子");
  page.setData({ error: "暂不可用" });
  expect(page.querySelector(".cisme-empty")).toBeFalsy();
  const row = {id: "sample", dateLabel: "2026/12/27", author: "作者", likeCount: 3, commentCount: 0};
  page.setData({ error: "", total: 1, rows: [{...row, state: "published"}] });
  expect(page.querySelector(".post-row__date").dom.textContent).toBe(row.dateLabel);
  expect(page.querySelector(".post-row__actions").dom.textContent).toMatch(/设为精选\s*下架\s*删除/);
  page.setData({ rows: [{...row, state: "hidden"}] });
  expect(page.querySelector(".post-row__actions").dom.textContent.trim()).toBe("删除");
});

it("switches activity empty copy without implying there are no records after a failed request", () => {
  const page = mount("community-activity", {
    source: "ugc", section: "comments", sources: [], tabs: [], activityReady: true, matchingTotal: 0, items: [],
  });
  expect(page.querySelector(".activity-count")).toBeFalsy();
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("还没有评论");
  page.setData({section: "saves"});
  expect(page.querySelector(".cisme-empty").dom.textContent).toContain("还没有收藏");
  page.setData({error: "网络暂不可用"});
  expect(page.querySelector(".cisme-empty")).toBeFalsy();
  expect(page.dom.querySelector(".read-notice__copy").textContent).toContain("网络暂不可用");
  expect(page.dom.querySelector(".read-notice__action")).toBeNull();
});
