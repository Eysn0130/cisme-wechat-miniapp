// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const read = (name: string) => readFileSync("apps/miniprogram/" + name, "utf8");
const simulate = createRequire(import.meta.url)("miniprogram-simulate");
let page: ReturnType<typeof simulate.render>;
function mount(route: string, data: Record<string, unknown>, methods = {}) {
  page = simulate.render(simulate.load({
    template: nativePageTemplate("apps/miniprogram/pages/" + route + "/index.wxml"),
    usingComponents: nativePageComponents(simulate), data, methods
  }));
  page.attach(document.body);
  return page;
}
afterEach(() => page?.detach());

it("binds the approved designs to the exact navigation order and eight component choices", () => {
  const chosen = JSON.parse(readFileSync("docs/design/native-reference/selection.json", "utf8"));
  const app = JSON.parse(read("app.json"));
  const routes = app.pages.concat(...app.subPackages.map((s: { root:string; pages:string[] }) =>
    s.pages.map(r => s.root + "/" + r)));
  expect(chosen.edition).toBe("436b0d28b08a");
  expect(chosen.pages.map((p:{route:string})=>p.route)).toEqual(routes);
  expect(chosen.pages.map((p:{choice:string})=>p.choice).join("")).toBe("CBCCCBBDCCCDBDBCDCDCDBDCDCDDDCCDBDDDBBBCBDCCBBDB");
  expect(Object.keys(chosen.components)).toHaveLength(8);
  expect(read("app.wxss")).toContain("--cisme-product-thumb: " + chosen.components.productImagePx + "px");
  expect(read("styles/order-product.wxss")).toContain("var(--cisme-product-thumb)");
});

it.each(["task", "submit", "progress"])("only offers a single recovery action on interruption for %s", async route => {
  const returnToCommunity = vi.fn();
  const p = mount(route, {returnFailed:false}, {returnToCommunity});
  expect(p.querySelector(".redirect-failure")).toBeFalsy();
  p.setData({returnFailed:true});
  expect(p.querySelector(".page-read-loading")).toBeFalsy();
  expect(p.querySelectorAll(".redirect-failure .text-button")).toHaveLength(1);
  p.querySelector(".redirect-failure .text-button").dispatchEvent("tap");
  await simulate.sleep(12);
  expect(returnToCommunity).toHaveBeenCalledOnce();
});

it("keeps pending credit, limits and the right hand action under the correct task", async () => {
  const openTask = vi.fn();
  const p = mount("points", {
    points:{projection:{available:12345678,frozen:1,reserved:2,debt:3},expiring:{points:0}},
    balanceClass:"points-hero__balance--compact",section:"earn",guideMode:false,
    taskRows:[
      {id:"care",title:"护理记录",amount:10,condition:"首条记录",statusLabel:"积分入账中",actionLabel:""},
      {id:"visit",title:"邀请好友",amount:8,condition:"邀请",statusLabel:"1 / 3",actionLabel:"继续完成"}
    ]
  }, {openTask});
  expect(p.querySelector(".points-hero__balance--compact").dom.textContent).toBe("12345678");
  expect(p.querySelector(".points-hero").dom.textContent).toContain("订单预占");
  const [pending,active] = p.querySelectorAll(".guide-task");
  expect(pending.dom.textContent).toContain("积分入账中");
  expect(pending.dom.textContent).not.toContain("继续完成");
  expect(p.querySelectorAll(".guide-task__action")).toHaveLength(1);
  expect(active.dom.textContent).toContain("1 / 3");
  p.querySelector(".guide-task__action").dispatchEvent("tap");
  await simulate.sleep(15);
  expect(openTask).toHaveBeenCalledOnce();
  expect(openTask.mock.calls[0]![0].currentTarget.dataset.id).toBe("visit");
  p.setData({guideMode:true, points:null});
  expect(p.querySelector(".points-hero")).toBeFalsy();
});

it("routes fulfillment copies through a permission check, including the three private address fields", () => {
  const view = read("pages/management-order-detail/index.wxml");
  for (const field of ["deliveryAddress.recipientName", "deliveryAddress.phone", "deliveryAddress.region", "shipment.trackingNumber", "order.orderNumber"]) {
    const sensitiveText = [...view.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)].filter(m => m[2]!.includes("{{" + field));
    expect(sensitiveText.length).toBeGreaterThan(0);
    expect(sensitiveText.map(m=>m[1]).join("")).not.toMatch(/\b(?:user-select|selectable)\b/);
  }
  for(const handler of ["copyDeliveryAddress","copyManagedNumber","copyManagedWaybill"]) {
    expect(view).toContain('bindtap="' + handler + '"');
  }
});
