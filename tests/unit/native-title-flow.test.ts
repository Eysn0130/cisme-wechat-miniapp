// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {afterEach,expect,it,vi} from 'vitest';
import {nativePageComponents,nativePageTemplate} from '../helpers/native-page-template';

vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireGuestCommunityAccess:()=>true,requireMemberAccess:()=>true}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogList:async()=>({items:[{
  id:'aigerong-moisture-shampoo-280',code:'aigerong-moisture-shampoo-280',sourceKind:'admin',
  name:'净润小紫瓶 280mL',subtitle:'买 280 mL，享 600 mL',price:19800
},{
  id:'live',code:'serum',name:'精华 30ml',subtitle:'另赠 12.5 毫升',price:26900
}]})}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/read-presentation',()=>({retainReadPresentation:()=>false}));

const simulate=createRequire(import.meta.url)('miniprogram-simulate');
const path=(page:string)=>'apps/miniprogram/pages/'+page+'/index';
const styles=(page:string)=>readFileSync(path(page)+'.wxss','utf8').replace(/\s+/g,'');
let view:any;
function render(page:string,data:Record<string,unknown>){
  const template=nativePageTemplate(path(page)+'.wxml');
  const usingComponents:Record<string,string>=nativePageComponents(simulate);
  if(page==='management-orders'){
    const card='apps/miniprogram/components/fulfillment-order-card/index';
    runInNewContext(readFileSync(card+'.ts','utf8'),{Component:(definition:object)=>{
      usingComponents['fulfillment-order-card']=simulate.load({...definition,usingComponents:{'member-avatar':usingComponents['member-avatar']},template:nativePageTemplate(card+'.wxml')});
    }});
  }
  view=simulate.render(simulate.load({template,data,usingComponents}));
  view.attach(document.body);
  return view;
}
afterEach(()=>{view?.detach();view=undefined;vi.unstubAllGlobals();});

it('keeps volume and unit together in both the campaign and live catalog without changing copy',async()=>{
  let page:any;
  vi.stubGlobal('Page',(options:any)=>{page={...options,setData(v:object){Object.assign(this.data,v);}};});
  await import('../../apps/miniprogram/pages/shop/index');
  const shop=render('shop',structuredClone(page.data));
  const volumes=()=>shop.querySelectorAll('.shop-volume').map((node:any)=>node.dom.textContent);
  expect(shop.querySelectorAll('.shop-product')).toHaveLength(0);
  await page.load();
  shop.setData(page.data);
  expect(shop.querySelector('.shop-product__name').dom.textContent).toBe('净润小紫瓶 280mL');
  expect(shop.querySelector('.shop-product__subtitle').dom.textContent).toBe('买 280 mL，享 600 mL');
  expect(volumes()).toEqual(['280mL','280 mL','600 mL','30ml','12.5 毫升']);
  expect(page.data.items[1]).toMatchObject({id:'live',name:'精华 30ml',displayPrice:'269'});
  expect(styles('shop')).toMatch(/\.shop-volume\{[^}]*display:inline-block;[^}]*white-space:nowrap/);
});

it('stacks identity under one accessible full nickname without eliding the member number',()=>{
  const name='CISME 验收会员与很长的微信昵称';
  const profile=render('profile',{member:{id:'m',display_name:name,completed_at:'2026-11-01',card_number:'000001'},
    points:{projection:{available:'12345678'}},profileIdentityLabel:'CISME 商业会员',commercialState:'ready',authorityState:'ready'});
  expect(profile.querySelector('.profile-identity__edit .profile-identity__title').dom.textContent).toBe(name);
  expect(profile.querySelector('.profile-identity__edit .profile-identity__role').dom.textContent).toBe('CISME 商业会员');
  expect(profile.querySelector('.member-card__number').dom.textContent).toBe('No. 000001');
  expect(nativePageTemplate(path('profile')+'.wxml')).toMatch(/class="profile-identity__edit[^>]*bindtap="openAccount"[^>]*aria-label="[^"]*member.display_name/);
  expect(styles('profile')).toMatch(/\.profile-identity__edit\{[^}]*flex-direction:column/);
  expect(styles('profile')).toMatch(/\.profile-identity__title\{[^}]*text-overflow:ellipsis;[^}]*font-size:[\d.]+rem/);
  profile.setData({profileIdentityLabel:''});
  expect(profile.querySelector('.profile-identity__role')).toBeFalsy();
});

it('groups order actions separately from the count and keeps existing permission gates',()=>{
  const orders=render('management-orders',{totalCount:1234,coreReady:true,canAftersale:true,canRewards:true,items:[],stages:[]});
  expect(orders.querySelector('.management-order-count').dom.textContent).toContain('1234');
  const actions=()=>orders.querySelectorAll('.management-orders-actions .text-button').map((node:any)=>node.dom.textContent);
  expect(actions()).toEqual(['售后申请','礼遇订单','批量发货']);
  orders.setData({canAftersale:false});
  expect(actions()).toEqual(['礼遇订单','批量发货']);
  orders.setData({canAftersale:true,canRewards:false});
  expect(actions()).toEqual(['售后申请']);
  orders.setData({canAftersale:false});
  expect(orders.querySelector('.management-orders-actions')).toBeFalsy();
  expect(styles('management-orders')).toMatch(/\.management-orders-actions\{[^}]*flex:none;[^}]*max-width:100%;margin-left:auto/);
});

it('allows a full community author beside a separate date at large system text sizes',()=>{
  const author='CISME 验收会员与很长的微信昵称';
  const posts=render('management-community',{ready:true,rows:[{id:'story',author,dateLabel:'2026/12/28'}]});
  expect(posts.querySelector('.post-row__name').dom.textContent).toBe(author);
  expect(posts.querySelector('.post-row__date').dom.textContent).toBe('2026/12/28');
  const style=styles('management-community');
  expect(style).toMatch(/\.post-row__identity\{flex:115rem;min-width:0/);
  expect(style).toMatch(/\.post-row__date\{flex:none;max-width:100%;margin-left:auto/);
  expect(style).toMatch(/\.post-row__name\{[^}]*overflow-wrap:anywhere/);
});

it('keeps order identity, number and amount separate and prevents disabled card actions',()=>{
  const name='旅行洗护体验记录 · 很长很长的昵称';
  const base='apps/miniprogram/components/fulfillment-order-card/index';
  let definition:object={};
  runInNewContext(readFileSync(base+'.ts','utf8'),{Component:(value:object)=>{definition=value;}});
  const card=view=simulate.render(simulate.load({...definition,usingComponents:nativePageComponents(simulate),
    template:nativePageTemplate(base+'.wxml')}),{
    buyer:name,buyerCode:'No.01000',title:'旅行洗护套装',amount:true,
    orderCode:'CM202612280001',footer:'¥298.00',spec:'100 mL × 1'
  });
  card.attach(document.body);
  expect(card.querySelector('.buyer-name').dom.textContent).toBe(name);
  expect(card.querySelector('.buyer-code').dom.textContent).toBe('No.01000');
  expect(card.querySelector('.amount').dom.textContent).toContain('298.00');
  expect(card.instance.data.buyerIdentity).toBe('');
  const choose=vi.spyOn(card.instance,'triggerEvent');
  card.setData({disabled:true});
  card.instance.choose();
  expect(choose).not.toHaveBeenCalled();
  card.setData({disabled:false,buyer:'',buyerCode:''});
  expect(card.querySelector('.buyer')).toBeFalsy();
  card.instance.choose();
  expect(choose).toHaveBeenCalledWith('choose');
});
