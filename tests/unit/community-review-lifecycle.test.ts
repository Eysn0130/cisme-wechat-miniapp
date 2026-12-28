import {afterEach,beforeEach,it,expect,vi} from 'vitest';
const services=vi.hoisted(()=>({request:vi.fn(),requireMemberAccess:vi.fn(),pageRead:vi.fn(),cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>services);
vi.mock('../../apps/miniprogram/services/page-requests',()=>services);
vi.mock('../../apps/miniprogram/services/layout',()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>''}));
let page:any;
let switchTab:ReturnType<typeof vi.fn>;
beforeEach(async()=>{
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  switchTab=vi.fn();
  vi.stubGlobal("wx",{switchTab});
  vi.stubGlobal("getApp",()=>({globalData:{sessionToken:"synthetic-member"}}));
  vi.stubGlobal("Page",(definition:any)=>{
    page={...definition,data:{...definition.data},setData:vi.fn((patch:any)=>{Object.assign(page.data,patch);})};
  });
  await import("../../apps/miniprogram/pages/community-review/index");
  page.onLoad({id:"00000000-0000-4000-8000-000000000001"});
  page.onShow();
});
afterEach(()=>{
  try {
    expect(services.request).not.toHaveBeenCalled();
    expect(services.pageRead).not.toHaveBeenCalled();
    expect(services.requireMemberAccess).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
it("returns an old ordinary-post review link to Community without reading private candidates",()=>{
  expect(switchTab).toHaveBeenCalledExactlyOnceWith({
    url:"/pages/community/index",success:expect.any(Function),fail:expect.any(Function),complete:expect.any(Function)
  });
  for(const action of ["reviewMedia","reviewPost","publish"])expect(page[action]).toBeUndefined();
});
it("allows a retry on failure and never overwrites its success from a stale attempt",()=>{
  const first=switchTab.mock.calls[0]![0];
  first.fail();
  expect(page.data.returnFailed).toBe(true);
  page.returnToCommunity();
  page.returnToCommunity();
  expect(switchTab).toHaveBeenCalledTimes(2);
  const next=switchTab.mock.calls[1]![0];
  expect(next.url).toBe("/pages/community/index");
  first.fail();first.complete();
  expect(page.data.returnFailed).toBe(false);
  next.success();next.complete();next.fail();
  vi.advanceTimersByTime(8001);
  expect(page.data.returnFailed).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
it("exposes retry after a missing callback and cancels pending callbacks on unload",()=>{
  vi.advanceTimersByTime(7999);expect(page.data.returnFailed).toBe(false);
  vi.advanceTimersByTime(1);expect(page.data.returnFailed).toBe(true);
  page.returnToCommunity();
  const current=switchTab.mock.calls[1]![0];
  page.onUnload();
  page.setData.mockClear();
  current.fail();current.complete();
  vi.advanceTimersByTime(8001);
  expect(page.setData).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
