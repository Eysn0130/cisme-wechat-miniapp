// @vitest-environment jsdom
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const api = vi.hoisted(() => ({request: vi.fn()}));
vi.mock("../../apps/miniprogram/services/api", () => api);
vi.mock("../../apps/miniprogram/services/layout", () => ({currentChromeStyle: () => ""}));
const pageSource = nativePageTemplate("apps/miniprogram/pages/commission/index.wxml");
// Expand the external template at the real call site for miniprogram-simulate.
const history = nativePageTemplate("apps/miniprogram/templates/recorded-commands.wxml")
  .match(/<template name="recorded-commands">([\s\S]+)<\/template>/)![1]!;
const template = pageSource.replace('<import src="../../templates/recorded-commands.wxml"/>', '')
  .replace('<template wx:if="{{coreReady}}" is="recorded-commands" data="{{recordedGroups,recordedChecking,recordedEmpty,recordedFailure}}"/>',
    '<block wx:if="{{coreReady}}">' + history + '</block>');
const response = (kind:string, items:unknown[]=[], nextCursor:string|null=null) => ({
  version:1, kind, coverage:"retained_recorded_facts_only", absenceIsFailure:false, items, nextCursor, hasMore:!!nextCursor
});
const kindOf = (path:string) => path.split("/").pop()!.split("?")[0]!;
const fact = { id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", objectId:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  state:"reserved", recordVersion:1, commandCreatedAt:"2026-09-21T00:00:00Z" };
let page:any, view:any;
const text = () => view.dom.textContent as string;

beforeEach(async () => {
  vi.resetModules();
  api.request.mockReset().mockImplementation(async ({path}) => response(kindOf(path)));
  vi.stubGlobal("getApp", () => ({globalData:{sessionToken:"member-a",apiBaseUrl:"https://synthetic.invalid"}}));
  vi.stubGlobal("Page", (options:any) => {
    page = {...options, data:{...options.data, coreReady:true, loading:false}, setData(patch:object) {
      Object.assign(page.data, patch);
      view?.setData(patch);
    }};
  });
  await import("../../apps/miniprogram/pages/commission/index");
  page.syncSession();
  page.data.coreReady = true;
  view = simulate.render(simulate.load({template,data:page.data,usingComponents:nativePageComponents(simulate)}));
  view.attach(document.body);
});
afterEach(() => { view?.detach(); view = undefined; vi.unstubAllGlobals(); });

it("waits for all three reads before showing a single empty result with the payment caution", async () => {
  const pending = page.loadRecordedHistory();
  expect(text()).toContain("正在核对");
  expect(text()).not.toContain("暂无记录");
  await pending;
  expect(api.request).toHaveBeenCalledTimes(3);
  expect(text().match(/暂无记录/g)).toHaveLength(1);
  expect(text()).not.toMatch(/正在核对|结算意向记录|权益转换记录|权益撤销记录/);
  expect(text()).toContain("付款及到账情况以订单和收款账户为准。");
  page.setData({coreReady:false});
  expect(text()).not.toContain("历史处理记录");
});

it("keeps the status, date, selectable ID and pagination for the one populated group across failures", async () => {
  api.request.mockResolvedValueOnce(response("settlement", [fact], "cursor_1"));
  await page.loadRecordedHistory();
  expect(text()).toContain("结算意向记录");
  expect(text()).not.toMatch(/权益转换记录|权益撤销记录|暂无记录/);
  expect(text()).toContain("已预占，尚未确认到账");
  expect(text()).toContain(page.data.recordedGroups[0].rows[0].createdLabel);
  expect(text()).toContain(fact.id);
  expect(template).toContain('selectable="{{true}}">记录编号 {{fact.id}}');
  const more = () => page.moreRecordedCommands({currentTarget:{dataset:{kind:"settlement"}}});
  api.request.mockRejectedValueOnce(new Error("offline"));
  const pending = more();
  expect(text()).toContain("正在核对");
  await pending;
  expect(text()).toContain("结果未确认前，请勿重复提交");
  expect(text()).toContain("继续查看结算意向记录");
  expect(text()).toContain(fact.id);
  api.request.mockResolvedValueOnce(response("settlement", [{...fact,id:fact.objectId}]));
  await more();
  expect(api.request.mock.calls.slice(-2).map(([req]) => req.path))
    .toEqual(Array(2).fill("/v1/me/commerce/recorded-commands/settlement?limit=10&cursor=cursor_1"));
  expect(text()).toContain(fact.id);
  expect(text()).toContain(fact.objectId);
  expect(text()).not.toMatch(/继续查看|暂无记录|重试加载|结果未确认/);
});

it("exposes first-page errors and never treats an unconfirmed group as empty", async () => {
  api.request.mockRejectedValueOnce(new Error("offline"));
  await page.loadRecordedHistory();
  expect(text()).toContain("结算意向记录");
  expect(text()).toContain("请勿重复提交");
  expect(text()).not.toContain("重新查询全部记录");
  expect(template).not.toContain('bindtap="loadRecordedHistory"');
  expect(text()).not.toContain("暂无记录");
  await page.loadRecordedHistory();
  expect(text()).toContain("暂无记录");
  expect(text()).not.toContain("请勿重复提交");
});

it("identifies all failed groups without repeating the same money warning or refresh control", async () => {
  api.request.mockRejectedValue(new Error("offline"));
  await page.loadRecordedHistory();
  expect(text()).toContain("结算意向记录、权益转换记录、权益撤销记录");
  expect(text().match(/请勿重复提交/g)).toHaveLength(1);
  expect(text()).not.toMatch(/重新查询全部记录|重试查询/);
  expect(text()).not.toContain("暂无记录");
});

it("does not call an empty first slice final until the retained cursor is exhausted", async () => {
  api.request.mockResolvedValueOnce(response("settlement", [], "cursor_1"));
  await page.loadRecordedHistory();
  expect(text()).toContain("继续查看结算意向记录");
  expect(text()).not.toContain("暂无记录");
  await page.moreRecordedCommands({currentTarget:{dataset:{kind:"settlement"}}});
  expect(text()).toContain("暂无记录");
  expect(text()).not.toContain("继续查看");
});

it("shows successful records alongside partial failures without granting money actions", async () => {
  api.request.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(response("credit", [fact]));
  await page.loadRecordedHistory();
  expect(text()).toContain("权益转换记录");
  expect(text()).toContain(fact.id);
  expect(text()).toContain("结算意向记录");
  expect(text()).toContain("结果未确认前，请勿重复提交");
  expect(text()).not.toMatch(/暂无记录|权益撤销记录|登记结算意向|确认测试转换/);
  expect(api.request.mock.calls.every(([options]) => !options.method && !options.data && !options.idempotencyKey)).toBe(true);
});
