// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { recordView } from "../../apps/miniprogram/pages/management-members/service";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const dir = "apps/miniprogram/pages/management-members/components/member-inspector";
const template = nativePageTemplate(dir + "/index.wxml");
const css = readFileSync(dir + "/index.wxss", "utf8");
const order = {
  kind: "order", id: "order-a", source: { kind: "order", id: "order-a" }, number: "CM202612280012345678",
  occurredAt: "2026-12-27T16:04:00Z", state: "pending_payment", amountCents: 29800, verifiedPayment: false,
  lines: [
    { lineNumber: 1, productName: "修护精华", skuLabel: "修护精华 100mL", quantity: 2, productCode: "aigerong-scalp-repair-essence-100" },
    { lineNumber: 2, productName: "洗护组合", skuLabel: "洗护组合", quantity: 1 }
  ]
};

let view: any;
const tapped = vi.fn();
function render(rows: unknown[], full = true) {
  view = simulate.render(simulate.load({
    template, usingComponents: nativePageComponents(simulate),
    data: { visible: true, full, tab: "business", section: "orders", records: rows.map(recordView),
      member: { displayName: "会员", cardNumber: "No. 00001" }, tabs: [{id:"business",label:"业务"}],
      sections: [{id:"orders",label:"订单"}] },
    methods: { openRecord(e: any) { tapped(e.currentTarget.dataset.id); }, stop() {} }
  }));
  view.attach(document.body);
  return view.querySelector(".inspector-order").dom;
}
afterEach(() => { view?.detach(); tapped.mockClear(); });

it.each([true, false])("renders both lines, one arrow and the correct order target with full=%s", async full => {
  const card = render([order, {...order, id:"order-b", source:{kind:"order",id:"order-b"}}], full);
  expect(card.querySelector(".inspector-order-date").textContent).toBe("2026-12-28 00:04");
  expect(card.querySelector(".inspector-order-status").textContent).toBe("待付款");
  const lines = card.querySelectorAll(".order-product");
  expect(lines).toHaveLength(2);
  expect(lines[0].querySelector(".order-product__name").textContent).toBe("修护精华");
  expect(lines[0].querySelector(".order-product__spec").textContent).toBe("100mL · × 2");
  expect(lines[1].querySelector(".order-product__spec").textContent).toBe("× 1");
  expect(card.querySelectorAll(".inspector-arrow")).toHaveLength(1);
  expect(card.querySelector(".inspector-order-number").textContent).toBe(order.number);
  expect(card.querySelector(".inspector-order-amount").textContent).toBe("待付¥298.00");
  view.querySelectorAll(".inspector-order")[1].dispatchEvent("tap");
  await simulate.sleep(1);
  expect(tapped).toHaveBeenCalledExactlyOnceWith("order-b");
});

it("keeps verified payment separate from refunds, discounts and points", () => {
  const card = render([{...order, state:"received", verifiedPayment:true, paidCents:25000,
    couponDiscountCents:1000, pointsSpent:3800, refundedCents:200}]);
  expect(card.querySelector(".inspector-order-status").textContent).toBe("已收货");
  expect(card.querySelector(".inspector-order-amount").textContent).toBe("实付¥250.00");
  const details = card.querySelector(".inspector-breakdown").textContent;
  for (const part of ["已退款 ¥2.00","优惠券 ¥10.00","使用 3,800 积分"]) expect(details).toContain(part);
});

it("preserves a verified zero payment and never falls back to the quoted price", () => {
  const card = render([{...order, state:"received", verifiedPayment:true, paidCents:0}]);
  expect(card.querySelector(".inspector-order-amount").textContent).toBe("实付¥0.00");
});

it("preserves aftersale context, referral balances and read-only indicators", () => {
  const card = render([{...order, kind:"aftersale", title:"退货退款", state:"refund_pending", body:"已退回商品"},
    {...order, id:"promotion", kind:"sharing_order", source:null, cashMerchandiseCents:29800, refundedMerchandiseCents:3000}]);
  expect(card.querySelector(".inspector-order-status").textContent).toBe("退货退款 · 退款中");
  expect(card.querySelector(".inspector-order-amount").textContent).toBe("售后金额¥298.00");
  expect(card.querySelector(".inspector-record-body").textContent).toBe("已退回商品");
  const promo = view.querySelectorAll(".inspector-order")[1].dom;
  expect(promo.querySelector(".inspector-order-amount").textContent).toBe("退款后实付¥268.00");
  expect(promo.textContent).toContain("已退商品款 ¥30.00");
  expect(promo.querySelector(".inspector-arrow")).toBeFalsy();
});

it("keeps the horizontal record-title flex basis out of vertical product copy and wraps whole footer fields", () => {
  const imported = css.match(/^@import "([^"]+order-product\.wxss)";/)![1]!;
  const shared = readFileSync(resolve(dir,imported), "utf8");
  const card = template.match(/<button wx:if="{{item\.commerce}}"[\s\S]*?<\/button>/)![0];
  expect(card).not.toContain("inspector-record-title");
  expect(card).toContain('class="order-product__content"');
  expect(shared).toMatch(/\.order-product__content\s*\{[^}]*min-width:\s*0;[^}]*flex-direction:\s*column/);
  const titleRules = [...(shared + css).matchAll(/\.order-product__name\s*\{([^}]*)\}/g)];
  for (const [,rule] of titleRules) expect(rule).not.toMatch(/(?:^|;)\s*(?:flex|flex-basis|height|min-height):/);
  expect(css).toMatch(/\.inspector-order-head,\.inspector-order-summary,[^{]+\{[^}]*flex-wrap:wrap/);
  expect(css).toMatch(/\.inspector-order-number,[^{]*\.inspector-order-value\s*\{[^}]*flex:none;max-width:100%;overflow-wrap:anywhere/);
  expect(css).toMatch(/\.inspector-order-date\s*\{[^}]*white-space:nowrap/);
  expect(css).not.toMatch(/\.inspector-order[^{}]*\{[^}]*(?:word-break:break-all|text-overflow:ellipsis|line-clamp:)/);
});
