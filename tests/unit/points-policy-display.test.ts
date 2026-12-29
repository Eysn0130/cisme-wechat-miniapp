// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nativePageComponents, nativePageTemplate } from '../helpers/native-page-template';
import { clubRulesV1, clubRulesV2 } from '../../services/api/src/pointsLedger';

const simulate = createRequire(import.meta.url)('miniprogram-simulate');
const m = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), confirm: vi.fn() }));
vi.mock('../../apps/miniprogram/services/api', () => ({request:m.write,requireMemberAccess:()=>true,retainMemberSnapshot:()=>true}));
vi.mock('../../apps/miniprogram/services/page-requests', () => ({pageRead:m.read,cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority', () => ({
  authorityProjection:async()=>({version:1,managementAvailable:true,capabilities:['commerce.money.reconcile']}),
  hasCapability:(p:any,c:string)=>p.capabilities.includes(c)
}));
vi.mock('../../apps/miniprogram/services/layout', () => ({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/orders', () => ({clientOperationKey:()=> 'mock-key'}));
let page:any, view:any;
const current={state:'active',version:'published-2026',starts_at:'2026-01-01T16:30:00Z',rules:clubRulesV2};
const draft={...current,state:'draft',version:'proposal-'+ 'z'.repeat(71),starts_at:'2031-01-01T00:00:00Z',rules:{...clubRulesV2,daily:0}};
const previous={...current,state:'retired',version:'legacy-alpha',starts_at:'2025-01-01T08:00:00Z',retired_at:current.starts_at,rules:clubRulesV1,
  monthly_issuance:[{month:'2025-01',issued:'100',overReminder:true}]};
const event=(id:string)=>({currentTarget:{dataset:{id}}});
async function open(policies:unknown[]){
  m.read.mockResolvedValue({offers:[],policies,reconciliation:[],defaultRules:clubRulesV2});
  page.visible=true;
  page.token='operator';
  await page.load();
  view=simulate.render(simulate.load({template:nativePageTemplate('apps/miniprogram/pages/management-points/index.wxml'),data:page.data,usingComponents:nativePageComponents(simulate),methods:{retryCommand:()=>page.retryCommand()}}));
  view.attach(document.body);
}
beforeEach(async()=>{
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-28T10:00:00Z'));
  vi.stubGlobal('getApp',()=>({globalData:{sessionToken:'operator'}}));
  vi.stubGlobal('wx',{showModal:m.confirm});
  vi.stubGlobal('Page',(definition:any)=>{page={...definition,data:structuredClone(definition.data),
    setData(values:any){Object.assign(this.data,values);view?.setData(values);}};});
  await import('../../apps/miniprogram/pages/management-points/index');
});
afterEach(()=>{view?.detach();view=undefined;vi.restoreAllMocks();vi.unstubAllGlobals();});

it('keeps exact current and draft versions visible and folds retired versions under one count',async()=>{
  await open([previous,draft,current,{...previous,version:'legacy-beta'}]);
  const text=view.dom.textContent;
  expect(text).toContain('历史规则（2）');
  expect(text).not.toContain('legacy-');
  expect(text).toContain(current.version);
  expect(text).toContain('2026-01-02 00:30（北京时间）');
  expect(text).toContain(draft.version);
  expect(text).toContain('待复核');
  expect(text).toContain('拟生效 2031-01-01 08:00（北京时间）');
  expect(view.querySelectorAll('.policy-approve')).toHaveLength(1);
  page.togglePolicy(event(previous.version));
  expect(page.data.expandedPolicy).toBe('');
  page.toggleHistory();
  expect(view.dom.textContent).toContain('legacy-alpha');
  expect(view.dom.textContent).toContain('legacy-beta');
  expect(view.dom.textContent).toContain('已达预算提醒值，不影响应得奖励');
  expect(view.querySelectorAll('.policy-approve')).toHaveLength(1);
  page.togglePolicy(event(previous.version));
  expect(view.querySelector('.policy-detail').dom.textContent).toContain('现行');
  expect(page.data.details.filter((r:any)=>r.value!=='—')).toHaveLength(Object.keys(clubRulesV1).length);
  expect(page.data.details).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'streak7',current:20,value:50,changed:true}),
    expect.objectContaining({id:'firstPost',current:20,value:'—',changed:true})
  ]));
  page.toggleHistory();
  expect(page.data.details).toEqual([]);
  expect(view.dom.textContent).not.toContain('legacy-');
  expect(m.write).not.toHaveBeenCalled();
});

it('keeps a still-effective predecessor outside history until the successor takes effect',async()=>{
  const next={...current,version:'future-2027',starts_at:'2027-01-01T00:00:00Z'};
  await open([next,{...current,state:'retired',retired_at:next.starts_at}]);
  expect(view.querySelector('.policy-history')).toBeFalsy();
  expect(view.dom.textContent).toContain('停用 2027-01-01 08:00（北京时间）');
  expect(page.data.policies.map((r:any)=>r.stateLabel)).toEqual(['待生效','生效版本']);
  vi.mocked(Date.now).mockReturnValue(Date.parse(next.starts_at));
  await page.load();
  expect(page.data.policies[0]).toMatchObject({version:next.version,stateLabel:'生效版本'});
  expect(view.dom.textContent).toContain('历史规则（1）');
  expect(view.dom.textContent).not.toContain(current.version);
});

it('compares actual draft values including zero and submits only its exact version after confirmation',async()=>{
  await open([current,draft]);
  page.togglePolicy(event(draft.version));
  expect(page.data.details[0]).toMatchObject({id:'daily',current:10,value:0,changed:true});
  expect(view.querySelector('.policy-line--changed').dom.textContent).toContain('每日护理');
  expect(view.querySelector('.policy-approve').dom.dataset.id).toBe(draft.version);
  m.confirm.mockResolvedValueOnce({confirm:false}).mockResolvedValueOnce({confirm:true,content:'已核对完整积分规则与权益'});
  await page.approve(event(draft.version));
  expect(m.write).not.toHaveBeenCalled();
  await page.approve(event(draft.version));
  expect(m.write).toHaveBeenCalledWith(expect.objectContaining({path:'/v1/management/points/policies/'+draft.version+'/approve',method:'POST',data:{evidence:'已核对完整积分规则与权益'}}));
});

it('removes stale comparisons after revocation and gates the history on member-specific views',async()=>{
  await open([previous,current,draft]);
  page.setData({targetMemberId:'member'});
  page.toggleHistory();
  expect(page.data.historyOpen).toBe(false);
  expect(view.querySelector('.policy-board')).toBeFalsy();
  page.setData({targetMemberId:''});
  page.toggleHistory();
  page.togglePolicy(event(previous.version));
  page.revokeAccess({status:403});
  expect(page.data).toMatchObject({historyOpen:false,historyPolicies:[],policies:[],expandedPolicy:'',details:[]});
  expect(view.querySelector('.policy-board')).toBeFalsy();
  await page.approve(event(draft.version));
  expect(m.confirm).not.toHaveBeenCalled();
  expect(m.write).not.toHaveBeenCalled();
});

it.each(['redeem','shopping'])('keeps the %s offer editor within the safe-area shell and closes without saving',async mode=>{
  await open([current]);
  page.setData({offerSelected:{name:'测试商品',displayLabel:'100 mL',displayImage:'/assets/commerce/product2-hero-v2.jpg'},offerMode:mode});
  const sheet=view.dom.querySelector('.management-ui.manager-root > .sheet');
  expect(sheet).toBeTruthy();
  expect(sheet.querySelector('.offer-panel > .offer-sheet-head').textContent).toContain('关闭');
  expect(sheet.querySelector('.offer-sheet-head').textContent).toContain(mode==='shopping'?'购物积分活动':'积分兑换设置');
  expect(sheet.querySelector('.sheet-scroll .offer-image')).toBeTruthy();
  expect(sheet.querySelector('.sheet-scroll .offer-name').textContent).toBe('测试商品');
  expect(sheet.querySelector('.sheet-scroll .offer-spec').textContent).toBe('100 mL');
  expect(sheet.querySelector('.sheet-scroll .primary')).toBeFalsy();
  expect(sheet.querySelector('.offer-panel > .offer-footer .primary').textContent).toContain('保存设置');
  page.close();
  expect(view.querySelector('.sheet')).toBeFalsy();
  expect(m.write).not.toHaveBeenCalled();
});

it.each(['shopping','redeem'])('keeps a single reachable retry for an uncertain %s write with its original key',async mode=>{
  await open([current]);
  const offer={skuId:'sku',productId:'product',skuVersion:4,productVersion:5,name:'测试商品'};
  page.setData({canProduct:true,offerSelected:offer,offerMode:mode,offerPoints:'2300',offerLimit:'0',promoChoice:'daily'});
  m.write.mockRejectedValueOnce({status:504});
  await page.saveOffer();
  expect(page.data.commandPending).toBe(true);
  expect(page.data.busy).toBe(false);
  const sheet=view.dom.querySelector('.offer-panel');
  expect(view.querySelector('.command-recovery')).toBeFalsy();
  expect(sheet.querySelectorAll('.offer-footer .primary')).toHaveLength(1);
  expect(sheet.querySelector('.offer-footer .primary').textContent).toBe('确认提交原操作');
  expect(sheet.querySelector('.offer-error').textContent).toContain('结果待核对');
  expect(sheet.querySelector('.offer-sheet-head .control--disabled')).toBeTruthy();
  page.setData({loading:true});
  expect(sheet.querySelector('.offer-footer .primary--disabled')).toBeTruthy();
  page.retryCommand();
  expect(m.write).toHaveBeenCalledTimes(1);
  page.setData({loading:false,authority:null});
  expect(sheet.querySelector('.offer-footer .primary--disabled')).toBeTruthy();
  page.retryCommand();
  expect(m.write).toHaveBeenCalledTimes(1);
  page.setData({authority:{version:1,managementAvailable:true,capabilities:['commerce.product.manage']}});
  let finish!:()=>void;
  m.write.mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve;}));
  const action=view.querySelector('.offer-footer .primary');
  action.dispatchEvent('tap');
  action.dispatchEvent('tap');
  await simulate.sleep(20);
  expect(m.write).toHaveBeenCalledTimes(2);
  expect(m.write.mock.calls[1]![0]).toEqual(m.write.mock.calls[0]![0]);
  expect(m.write.mock.calls[1]![0].idempotencyKey).toBe('mock-key');
  expect(sheet.querySelector('.offer-footer .primary--disabled')).toBeTruthy();
  finish();
  await simulate.sleep(20);
  expect(view.querySelector('.offer-panel')).toBeFalsy();
  expect(view.dom.textContent).not.toContain('确认提交原操作');
});
