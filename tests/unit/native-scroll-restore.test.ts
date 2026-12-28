import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ authority: vi.fn(), token: 'member', revision: 1 }));
vi.mock('../../apps/miniprogram/services/authority', () => ({
  authorityProjection: mock.authority, hasCapability: (v: any, c: string) => !!v?.capabilities.includes(c)
}));
vi.mock('../../apps/miniprogram/services/api', () => ({
  requireMemberAccess: () => true, retainMemberSnapshot: () => true,
  request: async () => ({ counts: {}, version: 1, items: [], nextCursor: null, offers: [], policies: [], defaultRules: {} })
}));
vi.mock('../../apps/miniprogram/services/layout', () => ({ currentChromeStyle: () => '' }));
vi.mock('../../apps/miniprogram/services/commerce', () => ({ packagedCatalogImages: ['sample'] }));
vi.mock('../../apps/miniprogram/services/commerce-command-store', () => ({ commerceContextRevision: () => mock.revision }));
vi.mock('../../apps/miniprogram/services/orders', () => ({
  orderRuntimeStatus: async () => ({
    version: 1, scope: 'disabled', currency: 'CNY', orderFlowEnabled: false, paymentOnboarding: 'IN_PROGRESS',
    paymentAvailable: false, isolatedTransferAvailable: false, isolatedMoneyOperationsAvailable: false,
    isolatedCreditCheckoutAvailable: false
  })
}));

const pages = {
  management: () => import('../../apps/miniprogram/pages/management/index'),
  product: () => import('../../apps/miniprogram/pages/management-product/index'),
  fulfillment: () => import('../../apps/miniprogram/pages/management-fulfillment/index'),
  points: () => import('../../apps/miniprogram/pages/management-points/index')
};
const next: Array<() => void> = [];
const scroll = vi.fn();
const render = () => next.splice(0).forEach(callback => callback());
async function settle() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}
let page: any;
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  next.length = 0;
  scroll.mockReset();
  mock.token = 'member';
  mock.revision = 1;
  mock.authority.mockReset().mockResolvedValue({
    version: 1, managementAvailable: true, capabilities: ['commerce.fulfillment.manage', 'commerce.product.manage']
  });
  vi.stubGlobal('getApp', () => ({globalData: {sessionToken: mock.token}}));
  vi.stubGlobal('Page', (definition: any) => {
    page = {...definition, data: structuredClone(definition.data),
      setData(patch: object, done?: () => void) {Object.assign(this.data, patch); done?.();}};
  });
  vi.stubGlobal('wx', {nextTick: (fn: () => void) => next.push(fn), pageScrollTo: scroll,
    disableAlertBeforeUnload: vi.fn(), navigateBack: vi.fn(), showToast: vi.fn()});
});
afterEach(() => {vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();});

describe.each(Object.entries(pages))('resume %s', (_name, load) => {
  beforeEach(async () => {
    await load();
    page.onLoad?.({});
    await page.onShow();
    await settle();
    render();
    expect(scroll).not.toHaveBeenCalled();
    page.onPageScroll({scrollTop: 173.5});
    page.cancelScrollRestore(); // a tap to open another page must not erase the current position
    page.onHide();
  });

  it('restores exactly once after current authorization and content return', async () => {
    const pending = page.onShow();
    page.onPageScroll({scrollTop: 0}); // shrinking permission placeholder
    await pending;
    await settle();
    expect(scroll).not.toHaveBeenCalled();
    render();
    expect(scroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({scrollTop: 173.5, duration: 0}));
    page.onPageScroll({scrollTop: 0});
    page.onHide();
    await page.onShow();
    await settle();
    render();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it.each(['touch','scroll','owner','unload','hide'])('cancels a queued restore after %s', async event => {
    await page.onShow();
    await settle();
    expect(next.length).toBeGreaterThan(0);
    if (event === 'touch') page.cancelScrollRestore();
    if (event === 'scroll') page.onPageScroll({scrollTop: 38});
    if (event === 'owner') mock.token = 'another';
    if (event === 'unload') page.onUnload();
    if (event === 'hide') page.onHide();
    render();
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each(['session', 'denied', 'changed view'])('rejects %s before the next read', async event => {
    if (event === 'session') mock.token = 'another';
    if (event === 'denied') mock.authority.mockRejectedValueOnce({status: 403});
    if (event === 'changed view') {
      if (_name === 'points') page.data.state = 'different';
      if (_name === 'fulfillment') page.data.stateIndex++;
      if (_name === 'product') page.data.baseRevision = 'next';
      if (_name === 'management') mock.revision++;
    }
    await page.onShow();
    await settle();
    render();
    expect(scroll).not.toHaveBeenCalled();
  });
});

it.each([false,true])('waits for the auto-height product form to settle without overriding a new gesture (touch %s)', async touch => {
  const {rememberPageScroll,pausePageScroll,resumePageScroll,cancelPageScrollRestore} =
    await import('../../apps/miniprogram/services/native-scroll-restore');
  const {waitForProductForm}=await import('../../apps/miniprogram/pages/management-product/form-layout');
  const instance={},heights=[1580,1663,1663];
  Object.assign(wx,{createSelectorQuery:()=>({
    select:(name:string)=>({boundingClientRect:(read:(value:{height:number})=>void)=>({
      exec:()=>{expect(name).toBe('.product-admin');read({height:heights.shift()!});}
    })})
  })});
  rememberPageScroll(instance,{scrollTop:878});pausePageScroll(instance,'product');
  resumePageScroll(instance,'product',()=>true,waitForProductForm);render();
  vi.advanceTimersByTime(80);
  expect(scroll).not.toHaveBeenCalled();
  if(touch)cancelPageScrollRestore(instance);
  vi.runAllTimers();
  if(touch)expect(scroll).not.toHaveBeenCalled();
  else expect(scroll).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({scrollTop:878}));
});
