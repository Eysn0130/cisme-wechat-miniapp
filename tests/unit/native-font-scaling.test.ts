import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import app from "../../apps/miniprogram/app.json";

const routes = [
  ...app.pages,
  ...app.subPackages.flatMap(({ root, pages }) => pages.map(page => root + "/" + page))
];
const read = (path: string) => readFileSync("apps/miniprogram/" + path, "utf8");

function declarations(page: string, selector: string) {
  const css = read((page.startsWith("components/") ? "" : "pages/") + page + "/index.wxss").replace(/\s+/g, " ");
  const bodies = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .filter(([, names]) => names!.split(",").some(name => name.trim() === selector))
    .map(([, , body]) => body!.replace(/\s+/g, ""));
  expect(bodies.length, page + " " + selector).toBeGreaterThan(0);
  return bodies.join(";");
}

describe("fixed native type scale across all page roots", () => {
  it("includes the main package, subpackages, nested pages and retired redirects", () => {
    expect(new Set(routes).size).toBe(48);
    expect(routes).toEqual(expect.arrayContaining([
      "pages/management-members/detail/index", "pages/management-members/commercial/index",
      "pages/task/index", "pages/submit/index", "pages/progress/index"
    ]));
  });

  it.each(routes)("%s pins the default 16px root once, before any rendered node", route => {
    const source = read(route + ".wxml").replace(/<!--[\s\S]*?-->/g, "").trimStart();
    const metas = source.match(/<page-meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/g) ?? [];
    expect(metas).toHaveLength(1);
    expect(source.startsWith(metas[0]!)).toBe(true);
    expect(metas[0]).toMatch(/\sroot-font-size="16px"(?=\s|\/?>)/);
    expect(metas[0]!.match(/\sroot-font-size\s*=/g)).toHaveLength(1);
    expect(metas[0]).not.toMatch(/wx:(if|elif|for)=/);
  });

  it.each([
    ["community", "publishEntryOpen"],
    ["management-members", "sheet||inspectorVisible"],
    ["management-sharing", "sheet"],
    ["sharing-officer", "agreementOpen||sheet"]
  ])("keeps %s scrolling locked only while its sheet is open", (page, condition) => {
    const meta = read("pages/" + page + "/index.wxml").split("/>")[0]!.replace(/[\s;]/g, "");
    expect(meta).toContain(`page-style="{{${condition}?'overflow:hidden':''}}"`);
  });

  it.each([
    ["account", ".account-row__title"],
    ["account", ".account-legal-entry"],
    ["account", ".account-row__meta"],
    ["legal", ".legal-block"],
    ["community-compose", ".composer-body-input"],
    ["checkout", ".quote-card .quote-total"],
    ["components/read-notice", ".read-notice"],
    ["orders", ".order-amount__value"],
    ["sharing-officer", ".officer-agreement-body"],
    ["management-members", ".users-role"],
    ["management-members/components/member-inspector", ".inspector-record-body"]
  ])("uses relative type and line spacing for %s %s", (page, selector) => {
    if (page === "components/read-notice") {
      expect(read("pages/order-detail/index.wxml")).toContain('<read-notice wx:if="{{receiptQueryError}}" message="{{receiptQueryError}}"');
      expect(declarations(page,selector)).toContain('line-height:1.5');
    }
    const rules = declarations(page, selector);
    if (page === "components/read-notice") expect(rules).toContain("font-size:var(--cisme-text-body,14px)");
    else expect(rules).toMatch(/font-size:(?:[\d.]+rem|var\(--cisme-text-(?:action|body|small|micro)\))/);
    expect(rules).not.toMatch(/(?:font-size|line-height):[\d.]+r?px/);
  });

  it("keeps clear beside two flexible date fields and reflows the full member shortcuts", () => {
    const orders = "management-orders";
    expect(declarations(orders, ".management-order-dates")).not.toContain("flex-wrap:wrap");
    expect(declarations(orders, ".management-order-dates .text-button")).toContain("flex:none");
    expect(declarations(orders, ".management-order-dates picker")).toContain("flex:110;min-width:0");
    expect(declarations(orders, ".management-order-dates picker view")).toContain("overflow-wrap:anywhere");
    const inspector = "management-members/components/member-inspector";
    expect(declarations(inspector, ".inspector-full .inspector-links")).toContain("flex-wrap:wrap");
    expect(declarations(inspector, ".inspector-full .inspector-links .inspector-section-link"))
      .toContain("flex:117rem;min-width:45%;white-space:normal");
    const warning = read("pages/privacy-rights/index.wxml").match(/class="rights-input-hint">([^<]+)/)?.[1];
    expect(warning).toMatch(/勿填.*密码.*证件号.*他人资料/);
    expect(warning!.length).toBeLessThanOrEqual(15);
  });

  it("only bounds the two campaign cards while preserving full-width proportional images", () => {
    expect(read("pages/shop/index.wxml")).toContain("item.materials ? 'aspectFill' : 'aspectFit'");
    expect(declarations("shop", ".shop-product--campaign .shop-product__media")).toContain("width:100%");
    expect(declarations("shop", ".shop-product__name")).toContain("font-size:var(--cisme-text-action)");
    const campaign = declarations("shop", ".shop-product--campaign .shop-product__name");
    expect(campaign).toContain("min(var(--cisme-text-action),19.5px)");
    expect(campaign).toContain("min(.9375rem,5.25vw)");
    expect(declarations("shop", ".shop-product--campaign .shop-product__subtitle"))
      .toContain("min(.8125rem,15.75px,4.4vw)");
  });

  it("keeps amounts and member codes together when the available space shrinks", () => {
    const inspector = "management-members/components/member-inspector";
    expect(declarations(inspector, ".inspector-metrics")).toContain("flex-wrap:wrap");
    expect(declarations(inspector, ".inspector-metric")).toContain("flex:105rem");
    expect(declarations("checkout", ".checkout-card.order-product")).toContain("flex-wrap:wrap");
    const product = read("styles/order-product.wxss");
    expect(product).toMatch(/\.order-product\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(product).toMatch(/\.order-product__amount\s*\{[^}]*max-width:\s*100%/);
    expect(declarations("invite", ".invite-validity")).toContain("flex-wrap:wrap");
    expect(declarations("order-detail", ".order-payment-note .payment-unavailable")).toContain("flex-wrap:wrap");
    const card = read("components/fulfillment-order-card/index.wxss");
    expect(card).toMatch(/\.buyer\s*\{[^}]*flex-wrap:wrap/);
    expect(card).toMatch(/\.buyer-code\s*\{[^}]*flex:none;[^}]*max-width:100%/);
    expect(read("components/fulfillment-order-card/index.wxml")).toContain('class="buyer-code">{{buyerCode}}</text>');
    expect(card).not.toMatch(/font-size:\s*[.\d]+r?px/);
  });

  it("preserves the status and constrains the two-line chat header to the native bar", () => {
    expect(declarations("support", ".support-presence__active")).toContain("flex:none");
    expect(declarations("support", ".support-presence")).toContain("font-size:min(.75rem,14px)");
    expect(declarations("management-support-chat", ".operator-heading")).toContain("--operator-title-line:21px");
    expect(declarations("management-support-chat", ".operator-status")).toContain("font-size:min(var(--cisme-text-micro),13px)");
    expect(declarations("records", ".records-nav__title")).toContain("font-size:min(var(--records-type-title),20px)");
  });

  it("lets financial amounts and permission actions grow with large text", () => {
    expect(declarations("checkout", ".quote-card view")).toContain("flex-wrap:wrap");
    const inspector = "management-members/components/member-inspector";
    for (const selector of [".inspector-value", ".inspector-record-amount"]) {
      const amount = declarations(inspector, selector);
      expect(amount).toContain("overflow-wrap:anywhere");
      expect(amount).not.toMatch(/white-space:nowrap|text-overflow:ellipsis/);
    }
    const action = declarations(inspector, ".administrator-save");
    expect(action).toContain("min-height:46px");
    expect(action).not.toMatch(/(?:^|;)(?:height|line-height):[\d.]+r?px/);
  });
});

it("keeps member names and column headings on one line in the aligned scrollable table", () => {
  const view = read("pages/management-members/index.wxml");
  const css = read("pages/management-members/index.wxss");
  expect(css).toMatch(/\.users-name\{[^}]*white-space:nowrap[^}]*text-overflow:ellipsis/);
  expect(view).toMatch(/aria-label="[^"]*item.displayName[^"]*"/);
  expect(css).toMatch(/\.users-table-head \.users-cell\{[^}]*white-space:nowrap/);
  expect(css).toMatch(/\.users-identity\{[^}]*position:sticky[^}]*calc\(\d+px \+ [\d.]+rem\)/);
  expect(view).toContain('class="users-table" scroll-x="{{true}}"');
  expect(view).toContain('width:{{item.width / 16}}rem');
  expect(view).toContain('width:{{cell.width / 16}}rem');
});
