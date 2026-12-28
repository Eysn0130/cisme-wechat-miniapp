// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { emptyAddressDraft, mergeAddressDraft } from "../../apps/miniprogram/pages/settings/address-draft";

const simulate=createRequire(import.meta.url)("miniprogram-simulate");
const read=(file:string)=>readFileSync("apps/miniprogram/"+file,"utf8");
const request=vi.hoisted(()=>vi.fn());
vi.mock("../../apps/miniprogram/services/api",()=>({ request }));
vi.mock("../../apps/miniprogram/services/layout",()=>({ currentChromeStyle:()=>"",shouldReduceMotion:()=>false }));
const address={id:"local",recipientName:"合成收件人",phone:"13800000000",province:"上海市",city:"上海市",district:"浦东新区",detail:"示例路 8 号",
  provinceCode:"310000",cityCode:"310100",districtCode:"310115",version:3,label:"home",isDefault:true};
const other={...address,province:"广东省",city:"深圳市",district:"南山区"};
afterEach(()=>{vi.unstubAllGlobals();request.mockReset();});

it.each([
  "components/checkout-addresses/template.wxml","pages/points/index.wxml","pages/management-points/index.wxml",
  "pages/rewards/index.wxml","pages/management-rewards/index.wxml"
])("prints a same-name municipality once and retains a distinct city in %s",file=>{
  const template=read(file).match(/<text>[^<>]*\.province[^<>]*<\/text>/g);
  expect(template).toHaveLength(1);
  const project=(a:typeof address)=>({item:{...a,address:a},claim:{address:a},detail:{address:a}});
  const view=simulate.render(simulate.load({template:template![0],data:project(address)}));
  view.attach(document.body);
  try{
    expect(view.dom.textContent.replaceAll(" ","")).toBe("上海市浦东新区示例路8号");
    view.setData(project(other));
    expect(view.dom.textContent.replaceAll(" ","")).toBe("广东省深圳市南山区示例路8号");
    view.setData(project({...address,detail:"上海市示例路 8 号"}));
    expect(view.dom.textContent.replaceAll(" ","")).toBe("上海市浦东新区上海市示例路8号");
  }finally{view.detach();}
});

it("uses the same checkout address presentation for product orders and reward claims",()=>{
  for(const file of ["pages/checkout/index.wxml","pages/checkout/components/reward-checkout/index.wxml"])
    expect(read(file)).toContain('<include src="/components/checkout-addresses/template.wxml"/>');
});

it("keeps the three native region-picker values and codes with a concise label",()=>{
  const region=[address.province,address.city,address.district],regionCodes=["310000","310100","310115"];
  const draft=mergeAddressDraft(emptyAddressDraft(),{region,regionCodes,regionSource:"picker"});
  const id=simulate.load(resolve("apps/miniprogram/components/address-editor/index"),{compiler:"simulate"});
  const view=simulate.render(id,{draft});view.attach(document.body);
  try{
    expect(view.querySelector(".picker-value").dom.textContent).toBe("上海市 浦东新区");
    expect(read("components/address-editor/index.wxml")).toContain('<picker mode="region" value="{{draft.region}}" bindchange="emitRegion"');
    expect(draft).toMatchObject({region,regionCodes});
  }finally{view.detach();}
});

it("displays the short address book summary but submits the unmodified municipality and codes",async()=>{
  let page:any;
  vi.stubGlobal("getApp",()=>({globalData:{sessionToken:"isolated-test"}}));
  vi.stubGlobal("wx",{removeStorageSync:vi.fn()});
  vi.stubGlobal("Page",(config:any)=>{page={...config,data:{...config.data,pageAlive:true},
    syncUnloadGuard:vi.fn(),clearAddressDraftRecovery:vi.fn(),setData(patch:object){Object.assign(this.data,patch);}};});
  request.mockResolvedValue({enabled:true,addresses:[address,other]});
  await import("../../apps/miniprogram/pages/settings/index");
  await page.loadAddresses();
  expect(page.data.addresses.map((a:any)=>a.summary)).toEqual(["上海市浦东新区 示例路 8 号","广东省深圳市南山区 示例路 8 号"]);
  page.editAddress({currentTarget:{dataset:{id:address.id}}});
  expect(page.data.addressDraft.region).toEqual(["上海市","上海市","浦东新区"]);
  await page.saveAddress();
  expect(request).toHaveBeenCalledWith(expect.objectContaining({path:"/v1/me/addresses/local",method:"PUT",data:expect.objectContaining({
    province:"上海市",city:"上海市",district:"浦东新区",provinceCode:"310000",cityCode:"310100",districtCode:"310115",detail:address.detail
  })}));
});

it("keeps contact and fulfillment permissions on copied delivery addresses", async()=>{
  const copy=vi.fn();
  vi.stubGlobal("wx",{setClipboardData:copy});
  let member:any,admin:any;
  vi.stubGlobal("Component",(definition:any)=>{member={...definition.methods,current:()=>true,
    properties:{memberId:"member"},data:{scope:{contact:false}},setData(patch:object){Object.assign(this.data,patch);}};});
  vi.stubGlobal("Page",(definition:any)=>{admin={...definition,current:()=>true,
    data:{detail:{address},manager:{permissions:{fulfill:false}}}};});
  await import("../../apps/miniprogram/pages/management-members/components/member-inspector/index");
  await import("../../apps/miniprogram/pages/management-rewards/index");
  await member.copyContact("address",address.id);
  admin.copyDelivery();
  expect(request).not.toHaveBeenCalled();
  expect(copy).not.toHaveBeenCalled();
  request.mockResolvedValue({address});
  member.data.scope.contact=true;admin.data.manager.permissions.fulfill=true;
  await member.copyContact("address",address.id);
  admin.copyDelivery();
  expect(copy).toHaveBeenCalledTimes(2);
  for(const [o] of copy.mock.calls)expect(o.data.replaceAll(" ","")).toContain("上海市浦东新区示例路8号");
  for(const [o] of copy.mock.calls)expect(o.data.replaceAll(" ","")).not.toContain("上海市上海市");
});
