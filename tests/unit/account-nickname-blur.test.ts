import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../apps/miniprogram/services/api", () => ({ request }));
vi.mock("../../apps/miniprogram/services/layout", () => ({ currentChromeStyle: () => "", shouldReduceMotion: () => false }));
let page: any;
const profile = { id: "local-owner", profile_revision: 2, display_name: "CISME 会员", avatar_data_url: "existing" };

beforeEach(async () => {
  vi.resetModules();
  request.mockReset().mockImplementation(async ({method}) => method === "PUT"
    ? {...profile, profile_revision: 3} : profile);
  vi.stubGlobal("getApp", () => ({ globalData: { sessionToken: "local-session" } }));
  vi.stubGlobal("Page", (definition: any) => {
    page = { ...definition, loginFlowToken: "local-session", loginOwnerId: profile.id,
      data: {...definition.data, loginStage: "nickname", pageAlive: true, pageVisible:true},
      advanceLogin: vi.fn(), setData(patch: object) { Object.assign(this.data, patch); } };
  });
  await import("../../apps/miniprogram/pages/account/index");
  page.editLoginName({type:"input", detail:{value:"待更换昵称"}});
  page.reviewLoginName({detail:{pass:false}});
});
afterEach(() => vi.unstubAllGlobals());

it.each(["待更换昵称"," 待更换昵称 ","待更换昵称  "])("keeps a rejected nickname blocked when blur repeats %j", async value => {
  const input=readFileSync("apps/miniprogram/pages/account/index.wxml","utf8").match(/<input[^>]*type="nickname"[^>]*>/)?.[0];
  expect(input).toContain('bindblur="editLoginName"');
  expect(input).toContain('bindnicknamereview="reviewLoginName"');
  page.editLoginName({type:"blur", detail:{value}});
  expect(page.data).toMatchObject({ loginNameInvalid: true, error: "请换一个昵称" });
  await page.saveLoginNickname({detail:{value}});
  await page.saveLoginNickname({detail:{value:{nickname:value}}});
  expect(request).not.toHaveBeenCalled();
  expect(page.advanceLogin).not.toHaveBeenCalled();
});

it("accepts an actual replacement supplied on blur but writes only after confirmation",async()=>{
  page.editLoginName({type:"blur",detail:{value:"新的昵称"}});
  expect(page.data).toMatchObject({ loginName:"新的昵称",loginNameInvalid:false,error:"" });
  expect(request).not.toHaveBeenCalled();
  await page.saveLoginNickname({detail:{value:{nickname:"新的昵称"}}});
  expect(request.mock.calls.filter(([q])=>q.method==="PUT")).toEqual([[
    {path:"/v1/me/profile",method:"PUT",data:{displayName:"新的昵称",expectedVersion:2}}
  ]]);
  expect(page.advanceLogin).toHaveBeenCalledTimes(1);
});
