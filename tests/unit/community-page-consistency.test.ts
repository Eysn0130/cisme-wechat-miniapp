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
  view = simulate.render(simulate.load({template:markup(name), usingComponents:{
    ...nativePageComponents(simulate),
    // These fixtures stay on the drafts list or the buyer case, outside the editors and shipment form.
    "community-text-card":simulate.load({template:"<view/>"}),
    "community-image-editor":simulate.load({template:"<view/>"}),
    "shipment-form":simulate.load({template:"<view/>"})
  }, data, methods}));
  view.attach(document.body);
  return view;
}

afterEach(() => { view?.detach(); });

describe("community source, privacy and recovery surfaces", () => {
  it("keeps the care detail limited to the actual products and separates earned from pending points", () => {
    const usageDetail={productNames:["净润洗发水","净屑洗发水","护理精华"],note:"仅自己可见的感受",rewards:null,rewardLabel:"积分状态待确认"};
    const page=render("records",{usageDetail});
    expect(page.querySelectorAll(".usage-detail__products .usage-detail__product")).toHaveLength(3);
    expect(page.querySelectorAll(".usage-detail__product--divided")).toHaveLength(2);
    expect(page.querySelector(".usage-detail__reward-total").dom.textContent).toBe("待确认");
    expect(page.querySelector(".usage-detail").dom.textContent.match(/待确认/g)).toHaveLength(1);
    page.setData({usageDetail:{...usageDetail,rewards:{pending:true,pointsGranted:0},rewardLabel:"积分处理中"}});
    expect(page.querySelector(".usage-detail__reward-total").dom.textContent).toBe("处理中");
    expect(page.querySelector(".usage-detail").dom.textContent.match(/处理中/g)).toHaveLength(1);
    for(const [status,notice] of [[{pending:true},"部分处理中"],[{pointsReversed:5},"已撤回 5 分"],[{debtOffset:5},"含冲抵 5 分"]] as const){
      page.setData({usageDetail:{...usageDetail,rewards:{pointsGranted:15,...status},rewardLabel:"当日已发 15 分 · "+notice}});
      expect(page.querySelector(".usage-detail").dom.textContent).toContain(notice);
    }
    expect(page.querySelectorAll(".usage-detail__actions .text-button")).toHaveLength(1);
    page.setData({usageDetail:{...usageDetail,productNames:["护理精华"],rewards:{pointsGranted:15},canAdjust:true}});
    expect(page.querySelectorAll(".usage-detail__product")).toHaveLength(1);
    expect(page.querySelectorAll(".usage-detail__product--divided")).toHaveLength(0);
    expect(page.querySelector(".usage-detail__reward-total").dom.textContent).toBe("+15");
    expect(page.querySelectorAll(".usage-detail__actions .text-button")).toHaveLength(2);
  });

  it("marks image and text drafts while protecting a still-public version from draft deletion", () => {
    const drafts=[
      {id:"first",state:"draft",status:"草稿",title:"图文笔记",imageCount:3},
      {id:"next",state:"draft",status:"草稿",title:"文字笔记",imageCount:0,publicVersionActive:true}
    ];
    const page=render("community-compose",{listMode:true,drafts,publicGateEnabled:true,draftFilters:[]});
    expect(page.querySelectorAll(".composer-list-row__type")).toHaveLength(2);
    expect(page.querySelectorAll(".composer-list-row__delete")).toHaveLength(1);
    expect(page.querySelectorAll(".composer-list-row__meta")[1].dom.textContent).toContain("旧版仍公开");
  });

  it("never folds the refund amount, old-address warning or reason with the surplus product rows", () => {
    const lines=Array.from({length:8},(_,i)=>({lineId:String(i),productName:"商品"+i,quantity:1}));
    const selected={id:"one",kind:"return_refund",lines,returnTracking:"fixture",returnRouteReviewRequired:true,
      reasonLabel:"商品问题",amountLabel:"2,384.00",resolved:false};
    const page=render("aftersale",{coreReady:true,selected,copyLabels:{},expandedCaseId:""});
    expect(page.querySelectorAll(".buyer-case-products .case-product")).toHaveLength(2);
    expect(page.querySelector(".buyer-product-toggle").dom.textContent).toContain("其余 6 项");
    expect(page.querySelector(".buyer-case-money").dom.textContent).toContain("退款金额");
    expect(page.querySelector(".buyer-route-warning").dom.textContent).toContain("客服正在核对");
    expect(page.querySelector(".buyer-case-reason__value").dom.textContent).toBe("商品问题");
    page.setData({expandedCaseId:selected.id});
    expect(page.querySelectorAll(".buyer-case-products .case-product")).toHaveLength(8);
    page.setData({selected:{...selected,id:"two"}});
    expect(page.querySelectorAll(".buyer-case-products .case-product")).toHaveLength(2);
    page.setData({selected:{...selected,lines:lines.slice(0,2)}});
    expect(page.querySelector(".buyer-product-toggle")).toBeFalsy();
  });

  it("aligns the stock limit with quantity and keeps the selected address unique", () => {
    const selectedSku={id:"size",label:"100 mL",availableQuantity:14,active:true,inStock:true,purchaseEnabled:true};
    const addresses=[{id:"first",recipientName:"甲",phoneLabel:"138****1357",phone:"13800001357"},{id:"other",recipientName:"乙"}];
    const page=render("checkout",{product:{variants:[selectedSku]},selectedSku,addresses,selectedAddressId:"first",
      unitPriceYuan:"298",quantity:1,runtimeEnabled:true,formalPayment:true});
    expect(page.querySelector(".quantity-title .quantity__limit").dom.textContent).toBe("最多 14 件");
    expect(page.querySelector(".order-product__amount").dom.textContent).toBe("¥298/件");
    expect(page.querySelectorAll(".address-check")).toHaveLength(1);
    expect(page.querySelector(".address-option").dom.textContent).toContain("138****1357");
    expect(page.querySelector(".address-option").dom.textContent).not.toContain("13800001357");
    page.setData({selectedSku:{...selectedSku,availableQuantity:103},selectedAddressId:""});
    expect(page.querySelector(".quantity__limit").dom.textContent).toBe("最多 99 件");
    expect(page.querySelectorAll(".address-check")).toHaveLength(0);
    page.setData({selectedSku:{...selectedSku,purchaseEnabled:false,inStock:false,availableQuantity:0}});
    expect(page.querySelector(".quantity__limit")).toBeFalsy();
  });

  it("keeps following and editing exclusive on the author page", () => {
    const author={name:"测试作者",canFollow:true,following:false};
    const page=render("community-author",{author,feedColumns:[[],[]]});
    expect(page.querySelector(".author-follow").dom.textContent).toBe("关注");
    page.setData({author:{...author,following:true}});
    expect(page.querySelector(".author-follow--active").dom.textContent).toBe("已关注");
    page.setData({author:{...author,isMine:true}});
    expect(page.querySelector(".author-follow")).toBeFalsy();
    expect(page.querySelector(".author-edit")).toBeTruthy();
  });

  it("distinguishes an invalid old article from a temporary navigation fault", async () => {
    const open = vi.fn();
    const page = render("community-post", { error:"帖子链接无效。", invalid:true }, {open});
    const retry = () => page.querySelector(".cisme-empty .primary");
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
