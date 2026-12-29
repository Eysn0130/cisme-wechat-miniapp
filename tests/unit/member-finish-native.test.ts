// @vitest-environment jsdom
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const pages: { detach(): void }[] = [];
function render(name: string, data: Record<string, unknown>) {
  let template = nativePageTemplate("apps/miniprogram/pages/" + name + "/index.wxml");
  if (name === "commission") {
    // The inline WXML simulator cannot resolve the page's external import.
    template = template.replace('<import src="../../templates/recorded-commands.wxml"/>',
      nativePageTemplate("apps/miniprogram/templates/recorded-commands.wxml"));
  }
  const element = simulate.render(simulate.load({ template, data, usingComponents: nativePageComponents(simulate) }));
  element.attach(document.body);
  pages.push(element);
  return element;
}
afterEach(() => { for (const page of pages.splice(0)) page.detach(); });

it("keeps unconfirmed care totals out of the summary and offers today's action only for today", () => {
  const page = render("records", { usageReady: false, usageLoading: true, usageVisibleRows: [], usageDays: [] });
  expect(page.querySelector(".usage-stats")).toBeFalsy();
  expect(page.querySelector(".usage-empty")).toBeFalsy();
  page.setData({ usageReady: true, usageLoading: false, usageTotal: 8, usageStreak: null,
    usageServerDay: "2026-12-26", usageSelectedDay: "2026-12-26" });
  expect(page.querySelector(".usage-stats").dom.textContent).toContain("累计记录");
  expect(page.querySelector(".usage-stats").dom.textContent).not.toContain("连续护理");
  expect(page.querySelector(".usage-empty .text-button")).toBeTruthy();
  page.setData({ usageStreak: 0, usageSelectedDay: "2026-12-20" });
  expect(page.querySelector(".usage-stats").dom.textContent).toContain("连续护理");
  expect(page.querySelector(".usage-history-link").dom.textContent).toContain("2026-12-20");
  expect(page.querySelector(".usage-empty .text-button")).toBeFalsy();
});

it("only shows a dated invitation after the link is ready", () => {
  const page = render("invite", { invitationReady: true, shareReady: false, history: [], expiryLabel: "2027-01-26 13:09" });
  expect(page.dom.textContent).not.toContain("2027-01-26");
  expect(page.dom.textContent).toContain("生成分享卡片");
  page.setData({ shareReady: true });
  expect(page.dom.textContent).toContain("2027-01-26 13:09");
  expect(page.dom.textContent).toContain("北京时间");
  expect(page.dom.textContent).toContain("分享给朋友");
});

it("keeps the irreversible relationship warning and removes confirmation on a conflicting referral", () => {
  const page = render("referral", { code: "CM23456789AB" });
  expect(page.dom.textContent).toContain("确认后不能更换推荐人");
  expect(page.dom.textContent).toContain("电话、地址、私聊或完整订单");
  page.setData({ preview: { sponsorLabel: "示例", relationState: "already_bound_other" } });
  expect(page.querySelector(".referral-name").dom.textContent).toBe("示例");
  expect(page.querySelector(".primary")).toBeFalsy();
  expect(page.dom.textContent).toContain("无法更换");
});

it("keeps a long sponsor name complete beside its label without moving the irreversible action", () => {
  const sponsorLabel = "山茶花与头皮护理日记CISME20261228上海浦东";
  const page = render("referral", { code: "CM23456789AB", preview: { sponsorLabel, relationState: "unbound" } });
  expect(page.querySelector(".referral-name").dom.textContent).toBe(sponsorLabel);
  expect(page.querySelector(".primary").dom.textContent).toContain("确认推荐人");
  const css = readFileSync("apps/miniprogram/pages/referral/index.wxss", "utf8");
  expect(css).toMatch(/\.referral-result\s*\{[^}]*grid-template-columns:auto minmax\(0,1fr\)/);
  expect(css).toMatch(/\.referral-name\s*\{[^}]*text-align:right;[^}]*overflow-wrap:anywhere/);
});

it("keeps form choices, account erasure consequences and scoped withdrawal mutually exclusive", () => {
  const page = render("privacy-rights", { authenticated: true, closedRights: false, records: [],
    labels: ["查阅或复制个人信息", "删除个人信息", "撤回个人信息处理同意"], selected: 0,
    deleteScopes: ["清除账户资料", "申请处理其他数据"], deleteScopeIndex: 0, consentGrants: [] });
  expect(page.querySelector(".rights-form-head .rights-contact")).toBeTruthy();
  expect(page.querySelector(".rights-input")).toBeTruthy();
  page.setData({ selected: 1 });
  expect(page.querySelector(".rights-input")).toBeFalsy();
  expect(page.dom.textContent).toContain("交易记录按必要期限保留");
  page.setData({ selected: 2, consentGrants: [{ label: "测试授权" }], consentGrantIndex: 0 });
  expect(page.querySelector(".rights-input")).toBeFalsy();
  expect(page.dom.textContent).toContain("已发布或发送的内容需另行处理");
  expect(page.dom.textContent).not.toContain("清除账户资料");
});

it("keeps test funds identified, with no conversion controls in the read-only view", () => {
  const page = render("commission", {
    status: { membershipState: "active", eligible: true, commission: { availableCents: 1234 } },
    availableLabel: "12.34", runtimeMode: "test", runtimeState: "ready", runtimeCopy: "测试环境，不会真实扣款或转账。",
    coreReady: true, recoveryRows: [], recordedGroups: [], creditRows: [], requests: [],
    isolatedCredit: true, creditFormVisible: true
  });
  expect(page.querySelector(".commission-amount").dom.textContent).toBe("¥12.34");
  expect(page.dom.textContent).toContain("测试记录，不涉及真实结算或提现。");
  expect(page.dom.textContent).not.toContain("测试环境，不会真实扣款或转账。");
  expect(page.dom.textContent).toContain("退款争议可能减少下单可用额");
  expect(page.querySelector(".commission-form")).toBeTruthy();
  page.setData({ runtimeMode: "formal", isolatedCredit: false, creditTotal: 1 });
  expect(page.querySelector(".commission-form")).toBeFalsy();
  expect(page.dom.textContent).toContain("暂不支持结算和提现");
});
