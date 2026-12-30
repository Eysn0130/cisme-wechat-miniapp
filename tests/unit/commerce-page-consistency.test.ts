// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativePageComponents, nativePageTemplate } from '../helpers/native-page-template';

const simulate = createRequire(import.meta.url)('miniprogram-simulate');
const m = vi.hoisted(() => ({ read:vi.fn(), write:vi.fn() }));
vi.mock('../../apps/miniprogram/services/api', () => ({
  request:m.write, requireMemberAccess:()=>true, retainMemberSnapshot:()=>true
}));
vi.mock('../../apps/miniprogram/services/page-requests', () => ({pageRead:m.read, cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority', () => ({
  authorityProjection:async()=>({version:1,managementAvailable:true,capabilities:['commerce.product.manage']}),
  hasCapability:(p:{capabilities:string[]},c:string)=>p.capabilities.includes(c)
}));
vi.mock('../../apps/miniprogram/services/layout', () => ({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/orders', () => ({clientOperationKey:()=> 'mock-key'}));

describe('points management through shared native controls', () => {
  let page:any, view:any;
  const spec = {
    productId:'p',skuId:'s',name:'头发紧致修护精华液',label:'头发紧致修护精华液 · 100 mL',
    image:'/assets/commerce/product2-glass-v4b.jpg',redeemable:true,points:29800,
    memberLimit:1,shoppingPointsMultiplier:3,publicationStatus:'published'
  };
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal('getApp',()=>({globalData:{sessionToken:'operator'}}));
    vi.stubGlobal('wx',{});
    vi.stubGlobal('Page',(definition:any)=>{
      page={...definition,data:structuredClone(definition.data),
        setData(patch:any){Object.assign(this.data,patch);view?.setData(patch);}};
    });
    await import('../../apps/miniprogram/pages/management-points/index');
    m.read.mockResolvedValue({
      offers:[spec,{...spec,skuId:'old',name:'旧规格',label:'旧规格',image:'/assets/cisme/deleted.jpg',redeemable:false}],
      policies:[],reconciliation:[],defaultRules:{}
    });
    page.visible=true;
    page.token='operator';
    await page.load();
    expect(page.data.error).toBe('');
    const template=nativePageTemplate('apps/miniprogram/pages/management-points/index.wxml');
    view=simulate.render(simulate.load({
      template:template.replace('<section-tabs items=', '<section-tabs id="redemptions" items=')
        .replace('<catalog-thumbnail src="{{item.displayImage}}"', '<catalog-thumbnail class="test-offer-photo" src="{{item.displayImage}}"'),
      usingComponents:nativePageComponents(simulate), data:page.data,
      methods:{selectState:(e:unknown)=>page.selectState(e),openOffer:(e:unknown)=>page.openOffer(e)}
    }));
    view.attach(document.body);
  });
  afterEach(()=>{
    view?.detach();view=undefined;
    vi.unstubAllGlobals();
    expect(m.write).not.toHaveBeenCalled();
  });

  it('selects one redemption filter, clears old pagination and blocks duplicate and stale events', async () => {
    expect(view.querySelector('#redemptions')).toBeFalsy();
    page.readRedemptions=vi.fn();
    page.setData({canFulfill:true,items:[{id:'old',item:{name:'旧兑换'},address:{}}],nextCursor:'prior'});
    const tabs=()=>view.querySelector('#redemptions');
    const select=async (n:number)=>{
      tabs().querySelectorAll('.section-tabs__tab')[n].dispatchEvent('tap');
      await simulate.sleep(20);
    };
    expect(tabs().querySelector('.section-tabs__tab--active').dom.textContent).toBe('待发货');
    await select(1);
    expect(page.data).toMatchObject({state:'return_requested',items:[],nextCursor:null});
    expect(tabs().querySelector('.section-tabs__tab--active').dom.textContent).toBe('退货待核对');
    expect(tabs().querySelectorAll('.section-tabs__marker--active')).toHaveLength(1);
    expect(tabs().data.scrollTarget).toBe('section-tab-1');
    await select(1);
    page.selectState({detail:{value:'missing'}});
    for (const key of ['loading','busy','commandPending']) {
      page.setData({[key]:true});
      expect(tabs().querySelectorAll('.section-tabs__tab--disabled')).toHaveLength(3);
      await select(2);
      page.selectState({detail:{value:'all'}});
      expect(page.data.state).toBe('return_requested');
      page.setData({[key]:false});
    }
    expect(page.readRedemptions).toHaveBeenCalledTimes(1);
    await select(2);
    expect(page.data.state).toBe('all');
    expect(page.readRedemptions).toHaveBeenCalledTimes(2);
  });

  it('shows the catalog cover and short spec while preserving exact SKU and separate editing modes', async () => {
    const first=view.querySelector('.offer-product');
    expect(first.dom.textContent.split(spec.name)).toHaveLength(2);
    expect(view.querySelector('.offer-spec').dom.textContent).toBe('100 mL');
    expect(first.dom.textContent).toContain('3 倍购物积分');
    expect(first.dom.textContent).toContain('29800 分兑换');
    expect(view.querySelectorAll('.offer-spec')).toHaveLength(1);
    expect(view.querySelectorAll('.offer-image')).toHaveLength(2);
    expect(nativePageTemplate('apps/miniprogram/pages/management-points/index.wxml'))
      .toContain('class="offer-image"><catalog-thumbnail src="{{item.displayImage}}" mode="aspectFit"');
    const [hero, fallback]=view.querySelectorAll('.test-offer-photo');
    expect(hero.querySelector('.catalog-thumbnail__image--essence')).toBeTruthy();
    expect(fallback.querySelector('.catalog-thumbnail__image--essence')).toBeFalsy();
    expect(view.data.offers.map((item:{displayImage:string})=>item.displayImage)).toEqual([
      '/assets/commerce/product2-hero-v2.jpg','/assets/icons/spray-bottle-plum.svg'
    ]);
    expect(view.querySelectorAll('.offer-product')[1].dom.textContent).toContain('未开放兑换');
    const actions=()=>view.querySelectorAll('.offer-actions .workbench-link');
    for (const [index,mode] of ['shopping','redeem'].entries()) {
      actions()[index].dispatchEvent('tap');
      await simulate.sleep(20);
      expect(page.data.offerSelected).toMatchObject(spec);
      expect(page.data.offerMode).toBe(mode);
      page.setData({offerSelected:null});
    }
    for (const key of ['busy','commandPending']) {
      page.setData({[key]:true});
      expect(view.querySelectorAll('.offer-actions .control--disabled')).toHaveLength(4);
      actions()[0].dispatchEvent('tap');
      await simulate.sleep(20);
      page.openOffer({currentTarget:{dataset:{id:'s',mode:'redeem'}}});
      expect(page.data.offerSelected).toBeNull();
      page.setData({[key]:false});
    }
    page.setData({canProduct:false});
    expect(view.querySelector('.offer-list')).toBeFalsy();
    page.openOffer({currentTarget:{dataset:{id:'s',mode:'redeem'}}});
    expect(page.data.offerSelected).toBeNull();
  });
});

it.each([
  ['rewards','openStock','manager.permissions.stock','busy || pending || loading'],
  ['catalog','create','canCreate','loading||navigating'],
  ['product','publication','','saving || conflict || !canSaveDraft || latestUnavailable || refreshing'],
  ['orders','openFulfillment','canRewards','navigating || !coreReady'],
  ['fulfillment','chooseXlsx','','busy || batchLocked']
])('keeps the management %s action guarded after restyling', (route,action,permission,lock)=>{
  const source=readFileSync('apps/miniprogram/pages/management-'+route+'/index.wxml','utf8');
  const buttons=(source.match(/<button\b[^>]+>/g)??[]).filter(s=>s.includes('bindtap="'+action+'"'));
  expect(buttons).toHaveLength(action==='publication'?2:1);
  for(const button of buttons){
    expect(button).toContain('workbench-link');
    expect(button).toContain('disabled="{{'+lock+'}}"');
    if(permission)expect(button).toContain('wx:if="{{'+permission+'}}"');
  }
});

it('offers exactly the available next step for a draft, a retry, a completed or an interrupted batch',()=>{
  const view=simulate.render(simulate.load({
    template:nativePageTemplate('apps/miniprogram/pages/management-fulfillment/index.wxml'),
    usingComponents:nativePageComponents(simulate),
    data:{coreReady:true,states:['待发货'],stateIndex:0,items:[],results:[],batchPending:false,batchLocked:false}
  }));
  view.attach(document.body);
  try {
    expect(view.dom.textContent).toContain('确认登记物流');
    expect(view.dom.textContent).not.toContain('开始另一批');
    view.setData({batchPending:true,batchLocked:true});
    expect(view.dom.textContent).toContain('确认登记原批次');
    expect(view.dom.textContent).toContain('核对后结束上批');
    expect(view.dom.textContent).not.toContain('开始另一批');
    view.setData({batchPending:false,completedRows:2,results:[{orderId:'one',resultLabel:'待核对'}]});
    expect(view.querySelector('.primary')).toBeFalsy();
    expect(view.dom.textContent).toContain('已处理 2 单');
    expect(view.dom.textContent).toContain('待核对');
    expect(view.dom.textContent).toContain('开始另一批');
    expect(view.dom.textContent).not.toContain('确认登记物流');
    view.setData({batchPending:true,batchLocked:false,results:[]});
    expect(view.dom.textContent).toContain('核对后结束上批');
    expect(view.dom.textContent).not.toContain('开始另一批');
    expect(view.querySelector('.primary')).toBeFalsy();
    expect(view.querySelector('.upload-action')).toBeFalsy();
  } finally {view.detach();}
});
