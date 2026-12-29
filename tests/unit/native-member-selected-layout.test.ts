// @vitest-environment jsdom
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const mounted: { detach(): void }[] = [];
function render(route: string, data: Record<string, unknown>) {
  const template = nativePageTemplate("apps/miniprogram/pages/" + route + "/index.wxml");
  const usingComponents = nativePageComponents(simulate);
  if (route === "management-members") {
    usingComponents["member-inspector"] = simulate.load({
      template: nativePageTemplate("apps/miniprogram/pages/management-members/components/member-inspector/index.wxml"),
      usingComponents: { ...usingComponents }
    });
  }
  const view = simulate.render(simulate.load({ template, data, usingComponents }));
  view.attach(document.body);
  mounted.push(view);
  return view;
}
afterEach(() => mounted.splice(0).forEach(view => view.detach()));

it("keeps the profile ID, member number and role available while selecting a long nickname", () => {
  const row = { id: "person", displayName: "长昵称".repeat(16), administrator: true,
    cardNumber: "No. 12345678", userCode: "CM1234567890", cells: [] };
  const view = render("management-members", {
    scope: { profile: true }, query: { view: "profile" }, tabs: [{ id: "profile", label: "资料" }],
    items: [row], selected: [], fields: [], identityWidth: 171
  });
  expect(view.dom.querySelector(".section-tabs__tab--active").textContent).toBe("资料");
  for (const selecting of [false, true]) {
    view.setData({ selecting });
    const person = view.querySelector(".users-person").dom;
    expect(person.querySelector(".users-name").textContent).toBe(row.displayName);
    expect(person.querySelector(".users-role").textContent).toBe("管理员");
    expect(person.querySelector(".users-codes").textContent).toBe(row.cardNumber + row.userCode);
    expect(person.querySelectorAll(".users-codes .users-number")).toHaveLength(2);
  }
});

it("keeps direct referrals outside the name and hides the count without commission access", () => {
  const view = render("management-members/commercial", { items: [{ id: "x", displayName: "会员", directReferralCount: 15 }],
    membersLoaded: true, summary: { all: 1, members: 0, ordinary: 1 }, canReadCommission: false,
    filter: "all", filters: [{ id: "all", label: "全部" }, { id: "members", label: "会员" }, { id: "ordinary", label: "普通用户" }] });
  const tabs = view.querySelector("#page-tabs");
  expect(tabs.querySelector(".section-tabs__tab--active").dom.textContent).toBe("全部");
  view.setData({ filter: "ordinary" });
  expect(tabs.querySelector(".section-tabs__tab--active").dom.textContent).toBe("普通用户");
  expect(tabs.querySelectorAll(".section-tabs__marker--active")).toHaveLength(1);
  expect(view.querySelector(".members-direct")).toBeFalsy();
  view.setData({ canReadCommission: true });
  expect(view.querySelector(".members-direct").dom.textContent).toContain("15");
  expect(view.querySelector(".members-row__copy").dom.textContent).not.toContain("直接推荐");
});

it("puts the real owner beside the name, unread count on the avatar and priority next to the time", () => {
  const item = { id: "s1", memberDisplayName: "会员甲", status: "human_active", statusLabel: "我在接待",
    timeLabel: "14:07", priority: "urgent", teamUnreadCount: 7, unreadLabel: "7" };
  const view = render("management-support", { items: [item], coreReady: true });
  expect(view.querySelector(".queue-row .queue-status").dom.textContent).toBe(item.statusLabel);
  expect(view.querySelector(".queue-avatar-wrap .queue-unread").dom.textContent).toBe("7");
  expect(view.querySelector(".queue-meta").dom.textContent).toContain("14:07紧急");
  view.setData({ items: [{ ...item, teamUnreadCount: 0, priority: "normal" }] });
  expect(view.querySelector(".queue-unread")).toBeFalsy();
  expect(view.querySelector(".queue-meta").dom.textContent).not.toContain("紧急");
});

it("marks only the selected question of the active handler and hides the mark while reconciling", () => {
  const messages = ["user", "user", "admin", "user"].map((senderType, i) => ({
    senderType, sequence: i + 1, id: String(i + 1), body: "消息" + (i + 1), attachments: [], sender: {}
  }));
  const view = render("management-support-chat", { messages, conversation: { status: "human_active" },
    presence: {}, aftersaleCases: [], contextStartSequence: 1, assignedToMe: true, canReply: true });
  expect(view.querySelectorAll(".operator-question")).toHaveLength(2);
  expect(view.querySelector(".operator-question--selected")).toBeFalsy();
  view.setData({ replyTarget: { id: "2", summary: "消息2" } });
  expect(view.querySelector(".operator-question--selected").dom.textContent).toContain("消息2");
  expect(view.querySelector(".operator-reply-target__summary").dom.textContent).toBe("消息2");
  view.setData({ replyTargetNeedsRefresh: true });
  expect(view.querySelector(".operator-question--selected")).toBeFalsy();
  expect(view.querySelector(".operator-reply-target")).toBeFalsy();
  view.setData({ assignedToMe: false });
  expect(view.querySelector(".operator-question")).toBeFalsy();
});

it("keeps pending privacy requests and account help reachable with the form collapsed", () => {
  const view = render("privacy-rights", { authenticated: true, formCollapsed: true, labels: ["查阅或复制个人信息"],
    selected: 0, consentGrants: [], records: [{ id: "r1", shortId: "001", label: "查阅或复制个人信息", statusLabel: "已提交" }] });
  expect(view.querySelector(".rights-input")).toBeFalsy();
  expect(view.querySelector(".rights-contact")).toBeTruthy();
  expect(view.querySelector(".rights-status").dom.textContent).toBe("已提交");
  expect(view.querySelector(".rights-copy-id").dom.textContent).toContain("001");
  view.setData({ formCollapsed: false });
  expect(view.querySelector(".rights-input")).toBeTruthy();
});
