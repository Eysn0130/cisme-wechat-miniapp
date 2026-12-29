// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { createRequire } from "node:module";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const mounted: { detach(): void }[] = [];
function page(name: string, data: Record<string,unknown>) {
  const template = nativePageTemplate("apps/miniprogram/pages/" + name + "/index.wxml");
  const view = simulate.render(simulate.load({ template, data, usingComponents:nativePageComponents(simulate) }));
  view.attach(document.body);
  mounted.push(view);
  return view;
}
afterEach(()=>{for (const v of mounted.splice(0)) v.detach();});

it("replaces the cold order skeleton with one stable list, including a failed background read", () => {
  const view = page("orders",{loading:true,items:[],hasSnapshot:false,refreshing:false,error:""});
  expect(view.querySelectorAll(".order-placeholder").length).toBe(3);
  expect(view.querySelectorAll(".loading-shine").length).toBe(3);
  expect(view.querySelector(".error-scene")).toBeFalsy();
  const items=[{id:"local",createdLabel:"今天",products:[],amountLabel:"实付",amountYuan:"20.00"}];
  view.setData({loading:false,items,hasSnapshot:true,coreReady:true});
  expect(view.querySelector(".order-placeholder")).toBeFalsy();
  const first = view.querySelector(".order-card").dom;
  view.setData({refreshing:true,coreReady:false});
  expect(view.querySelector(".order-card").dom).toBe(first);
  expect(view.querySelector(".order-placeholder")).toBeFalsy();
  view.setData({refreshing:false,error:"连接中断"});
  expect(view.dom.querySelector(".read-notice__copy").textContent).toContain("连接中断");
  expect(view.querySelector(".order-card").dom).toBe(first);
  view.setData({hasSnapshot:false,items:[],error:"请重新登录"});
  expect(view.querySelector(".order-card")).toBeFalsy();
  expect(view.querySelector(".error-scene")).toBeFalsy();
  view.setData({hasSnapshot:true,error:""});
  expect(view.querySelector(".error-scene")).toBeTruthy();
});

it("keeps the legal navigation available while waiting and removes the placeholder on either outcome",()=>{
  const view = page("legal",{loading:true,legalDoc:null,legalBlocks:[],error:"",documentTabs:[{id:"terms",label:"用户协议"}],type:"terms"});
  expect(view.querySelectorAll(".legal-placeholder__line").length).toBe(8);
  expect(view.querySelector(".legal-document")).toBeFalsy();
  view.setData({loading:false,error:"请稍后再试"});
  expect(view.querySelector(".legal-placeholder")).toBeFalsy();
  expect(view.dom.querySelector(".read-notice__copy").textContent).toContain("请稍后再试");
  view.setData({error:"",loading:true});
  view.setData({loading:false,legalDoc:{title:"用户协议",version:"A"}});
  expect(view.querySelector(".legal-placeholder")).toBeFalsy();
  expect(view.querySelector(".legal-title").dom.textContent).toBe("用户协议");
});
