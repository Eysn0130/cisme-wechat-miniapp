// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { nativePageComponents, nativePageTemplate } from '../helpers/native-page-template';
import { trackingView } from '../../apps/miniprogram/services/order-tracking';

const simulate = createRequire(import.meta.url)('miniprogram-simulate');
const pagePath=(name:string)=>'apps/miniprogram/pages/'+name+'/index';
const style=(name:string)=>readFileSync(pagePath(name)+'.wxss','utf8').replace(/\s+/g,'');
const usingComponents=nativePageComponents(simulate);
beforeAll(async()=>{
  let definition:object={};
  vi.stubGlobal('Component',(options:object)=>{definition=options;});
  try{
    await vi.importActual('../../apps/miniprogram/components/fulfillment-order-card/index');
    usingComponents['fulfillment-order-card']=simulate.load({...definition,
      usingComponents:{'member-avatar':usingComponents['member-avatar']},
      template:nativePageTemplate('apps/miniprogram/components/fulfillment-order-card/index.wxml')});
    await vi.importActual('../../apps/miniprogram/pages/management-order-detail/components/shipment-form/index');
    usingComponents['shipment-form']=simulate.load({...definition,
      usingComponents:{'read-skeleton':usingComponents['read-skeleton'],'read-notice':usingComponents['read-notice']},
      template:nativePageTemplate(pagePath('management-order-detail/components/shipment-form')+'.wxml')});
  }finally{vi.unstubAllGlobals();}
});
let view:any;
// miniprogram-simulate's inline loader does not expand imported templates.
const trackingTemplates=nativePageTemplate('apps/miniprogram/templates/shipment-tracking.wxml');
function withScanDetails(source:string){
  const body=trackingTemplates.match(/<template name="scan-detail">([\s\S]*?)<\/template>/)![1]!;
  return source.replace(/<template(?: wx:if="([^"]+)")? is="scan-detail" data="{{scan:([^,]+),styleName:'([^']+)'}}"\/>/g,
    (_tag,condition:string,scan:string,name:string)=>{
      const text=body.replaceAll('scan.',scan+'.').replace('{{styleName}}',name);
      return condition?'<block wx:if="'+condition+'">'+text+'</block>':text;
    });
}
function render(name:string,data:object,methods:object={}){
  const template=withScanDetails(nativePageTemplate(pagePath(name)+'.wxml'));
  view=simulate.render(simulate.load({template,data,methods,usingComponents}));
  view.attach(document.body);
  return view;
}
afterEach(()=>{view?.detach();view=null;});

it('preserves the gated activity share action as a labelled native icon',async()=>{
  const openIssue=vi.fn();
  const page=render('management-rewards',{
    manager:{permissions:{issue:true},activities:[],vouchers:[],claims:[],bundles:[]},
    activity:{title:'旅行礼遇',state:'published'},tab:'activity'
  },{openIssue});
  const action=page.querySelector('.reward-quick-share');
  // The native component simulator strips accessibility attributes on host elements.
  const source=nativePageTemplate(pagePath('management-rewards')+'.wxml');
  expect(source).toMatch(/<button [^>]*bindtap="openIssue"[^>]*aria-label="分享礼遇"><image src="\/assets\/icons\/share-network-plum\.svg"/);
  expect(action.dom.querySelector('wx-image')).toBeTruthy();
  action.dispatchEvent('tap');
  await simulate.sleep(20);
  expect(openIssue).toHaveBeenCalledOnce();
  page.setData({'activity.state':'paused'});
  expect(page.querySelector('.reward-quick-share')).toBeFalsy();
  page.setData({'activity.state':'published','manager.permissions.issue':false});
  expect(page.querySelector('.reward-quick-share')).toBeFalsy();
});

it('uses the square preview size in the product editor with enough specificity to override workbench images',()=>{
  const page=render('management-product',{name:'净润洗护',skuLabel:'280 mL',priceYuan:'198.00',imagePath:'/assets/icons/spray-bottle-plum.svg'});
  expect(page.querySelector('.product-preview .image-preview')).toBeTruthy();
  expect(page.querySelector('.product-preview').dom.textContent).toContain('280 mL');
  expect(style('management-product')).toMatch(/\.product-preview\.image-preview\{[^}]*width:var\(--cisme-product-thumb\);height:var\(--cisme-product-thumb\)/);
});

it('shows warehouse ownership without manual dispatch and blocks only the refund approval until intercepted',()=>{
  const order={id:'ord',status:'paid',orderNumber:'CM00001',transactionSourceKind:'verified_commerce',lines:[]};
  const page=render('management-order-detail',{order,canReadShipment:true,canDispatch:false,
    shipment:{logisticsState:'not_ready',holdReason:'warehouse'},shipmentLabel:'云仓处理中',
    warehouseHint:'',warehouseRefundBlocked:true});
  expect(page.querySelector('.manage-order-status').dom.textContent).toContain('云仓处理中');
  expect(page.querySelector('.shipment-card')).toBeFalsy();
  page.setData({'order.aftersale':{caseId:'case'},decision:'approve_pending_refund',decisionLabel:'同意退款',
    decisionInline:true,decisionApprovesRefund:true,canReject:true,rejectLabel:'拒绝退款'});
  expect(page.querySelector('.order-aftersale__controls').dom.textContent).toContain('请先核实云仓已拦截');
  expect(page.querySelector('.order-aftersale__actions .primary-button.control--disabled')).toBeTruthy();
  expect(page.querySelector('.order-aftersale__reject').dom.textContent).toContain('拒绝退款');
  expect(page.querySelector('.order-aftersale__reject.control--disabled')).toBeFalsy();
  page.setData({warehouseRefundBlocked:false,shipmentLabel:'云仓已拦截'});
  expect(page.querySelector('.order-aftersale__actions .primary-button.control--disabled')).toBeFalsy();
  expect(page.querySelector('.order-aftersale__controls').dom.textContent).not.toContain('请先核实');
});

it('keeps the buyer timeline above the carrier row and copies from the separate waybill row',async()=>{
  const copyWaybill=vi.fn(),carrierName='配送服务'.repeat(14),trackingNumber='SF'+'1234567890'.repeat(6)+'89';
  const shipment={id:'parcel',carrierName,trackingNumber,mark:'/assets/commerce/sf-express-mark.png'};
  const event={key:'scan',pos:0,label:'已揽收',shortDate:'12月30日 09:00'};
  const page=render('order-detail',{order:{status:'paid',lines:[]},shipment,coreReady:true,logisticsOpen:true,
    tracking:{events:[event],preview:[event]}},{copyWaybill});
  const card=page.querySelector('.shipment-card');
  expect(card.dom.textContent.indexOf('已揽收')).toBeGreaterThan(-1);
  expect(card.dom.textContent.indexOf('承运商')).toBeGreaterThan(card.dom.textContent.indexOf('已揽收'));
  const meta=(selector:string)=>page.querySelector('.shipment-card__meta '+selector);
  const number=(selector:string)=>page.querySelector('.shipment-card__number '+selector);
  expect(meta('.shipment-card__carrier-mark')).toBeTruthy();
  expect(meta('.shipment-card__carrier-name').dom.textContent).toBe(carrierName);
  expect(meta('.detail-link')).toBeFalsy();
  expect(number('.shipment-card__label').dom.textContent).toBe('运单号');
  expect(number('.shipment-card__tracking').dom.textContent).toBe(trackingNumber);
  number('.detail-link').dispatchEvent('tap');
  await simulate.sleep(20);
  expect(copyWaybill).toHaveBeenCalledOnce();
  page.setData({'shipment.mark':''});
  expect(meta('.shipment-card__carrier-mark')).toBeFalsy();
  expect(meta('.shipment-card__carrier-name').dom.textContent).toBe(carrierName);
  page.setData({logisticsOpen:false});
  expect(page.querySelector('.shipment-card__waybill')).toBeFalsy();
  expect(card.dom.textContent).toContain('已揽收');
});

it('offers one on-demand WeChat entry for JD alongside a stored timeline, never for closed or synthetic accounts',()=>{
  const shipment={id:'parcel',carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JD123456789001'};
  const scan={key:'scan',label:'已揽收',shortDate:'12月30日 09:00'};
  const page=render('order-detail',{order:{status:'paid',transactionSourceKind:'verified_commerce',lines:[]},
    shipment,coreReady:true,logisticsOpen:true,tracking:{events:[scan],preview:[scan]}});
  const text=()=>page.querySelector('.shipment-card').dom.textContent;
  expect(text()).not.toContain('微信物流详情');
  page.setData({showWechatTracking:true});
  expect(text().match(/微信物流详情/g)).toHaveLength(1);
  expect(text()).toContain('查看全部 1 条轨迹');
  page.setData({tracking:{events:[],preview:[]}});
  expect(text()).toContain('微信物流详情');
  page.setData({closedRights:true});
  expect(text()).not.toContain('微信物流详情');
  page.setData({closedRights:false,'order.transactionSourceKind':'synthetic_nonproduction'});
  expect(text()).not.toContain('微信物流详情');
});

it('labels express shipping separately from pickup and exposes no fulfillment details after access is lost',()=>{
  const order={id:'ord',status:'paid',orderNumber:'CM00001',lines:[],createdLabel:'2026-12-27 09:45'};
  const shipment={id:'parcel',deliveryMethod:'express',carrierName:'快递公司',trackingNumber:'000001234567890'};
  const page=render('management-order-detail',{order,shipment,canReadShipment:true,shippedLabel:'2026-12-28 10:00:53',carrierMark:''});
  const waybill=()=>page.querySelector('.shipment-admin__waybill')?.dom.textContent;
  for(const copy of ['承运商','运单号','000001234567890','交寄时间','2026-12-28 10:00:53'])expect(waybill()).toContain(copy);
  expect(waybill()).not.toContain('北京时间');
  expect(page.querySelector('.manage-order-date').dom.textContent).toBe(order.createdLabel);
  expect(page.querySelector('.manage-order-number .manage-copy')).toBeTruthy();
  expect(style('management-order-detail')).toMatch(/\.manage-order-number\{grid-column:1\/-1;grid-row:2;/);
  page.setData({shipment:{id:'pickup',deliveryMethod:'pickup',carrierName:'用户自提',autoReceiptAt:'2027-01-04'}});
  expect(waybill()).toContain('配送方式');
  expect(waybill()).toContain('登记发货时间');
  expect(waybill()).not.toContain('北京时间');
  expect(waybill()).not.toMatch(/承运商|运单号|交寄时间/);
  expect(page.querySelector('.shipment-admin__number')).toBeFalsy();
  page.setData({canReadShipment:false,shipment:null});
  expect(waybill()).toBeUndefined();
  expect(page.querySelector('.manage-order-sync')).toBeFalsy();
});

it('keeps real shipping problems actionable without exposing WeChat job states or duplicate receipts',()=>{
  const order={id:'ord',status:'paid',orderNumber:'CM00001',lines:[]};
  const shipment={id:'parcel',deliveryMethod:'express',carrierName:'圆通速递',trackingNumber:'123456789',
    wechatReceipt:{label:'微信显示已发货'},logisticsMessageState:'review',wechatSyncState:'synced',logisticsState:'shipped'};
  const page=render('management-order-detail',{order,shipment,canReadShipment:true,canDispatch:true,
    carrierMark:'synthetic.png',messageLabel:'物流消息需人工核对',syncLabel:'微信已确认'});
  const card=()=>page.querySelector('.shipment-card').dom.textContent;
  expect(card()).not.toMatch(/微信显示|人工核对|消息|微信已确认/);
  expect(card()).toContain('圆通速递');
  expect(page.querySelector('.managed-carrier-mark')).toBeTruthy();
  page.setData({shipment:{...shipment,wechatSyncState:'manual_review',wechatSyncIssue:'order_not_found'}});
  expect(card()).toContain('微信未找到这笔交易');
  expect(card()).toContain('重新查询微信结果');
  expect(card()).not.toContain('物流消息需人工核对');
});

it('shows real handoff time without inventing a scan or duplicating a populated buyer timeline',()=>{
  const shipment={id:'parcel',trackingNumber:'YT000000123456',carrierName:'圆通速递',stateLabel:'已发货',shippedLabel:'2026-12-30 08:12'};
  const page=render('order-detail',{order:{status:'paid',lines:[]},shipment,coreReady:true,logisticsOpen:true});
  const text=()=>page.querySelector('.shipment-card').dom.textContent;
  expect(text()).toContain('交寄时间');
  expect(text()).toContain(shipment.shippedLabel);
  expect(text()).not.toMatch(/轨迹|北京时间|揽收/);
  const event={key:'scan',label:'已揽收',shortDate:'12月30日 09:00'};
  page.setData({tracking:{events:[event],preview:[event]}});
  expect(text()).toContain('已揽收');
  expect(text()).not.toContain('交寄时间');
});

it('reveals the managed timeline in place only to the operator with shipment access',async()=>{
  const scans=[{key:'a',label:'派送中',date:'2026.12.30 09:05',detail:'上海正在派送'},
    {key:'b',label:'已揽收',date:'2026.12.29 19:08',detail:'杭州已揽收'}];
  const toggleManagedTracking=vi.fn();
  const page=render('management-order-detail',{order:{id:'ord',status:'paid',lines:[]},canReadShipment:true,
    shipment:{id:'parcel',trackingNumber:'YT000000123456',scans,scansOpen:false}},{toggleManagedTracking});
  const text=()=>page.querySelector('.shipment-scans').dom.textContent;
  expect(text()).toContain('派送中');
  expect(page.querySelector('.shipment-scan__detail').dom.textContent).toBe('上海正在派送');
  expect(text()).not.toContain('已揽收');
  page.querySelector('.shipment-scans__toggle').dispatchEvent('tap');
  await simulate.sleep(20);
  expect(toggleManagedTracking).toHaveBeenCalledOnce();
  page.setData({'shipment.scansOpen':true});
  expect(text()).toContain('收起轨迹');
  expect(text()).toContain('已揽收');
  expect(text()).toContain('杭州已揽收');
  expect(text()).not.toContain('北京时间');
  page.setData({canReadShipment:false});
  expect(page.querySelector('.shipment-scans')).toBeFalsy();
});

it('places a wrapped courier action under its own time, including the newest one when folded',()=>{
  const preview=[{key:'a',pos:0,label:'运输中',shortDate:'12月30日 09:05',detail:'已从宁波转运中心发出，下一站上海'},
    {key:'b',pos:1,label:'已揽收',shortDate:'12月29日 19:08',detail:'杭州已揽收'}];
  const page=render('order-detail',{order:{status:'paid',lines:[]},shipment:{id:'p'},logisticsOpen:true,
    tracking:{events:preview,preview}});
  const card=()=>page.querySelector('.shipment-card').dom.textContent;
  expect(card()).toContain(preview[0]!.detail);
  expect(card()).toContain(preview[1]!.detail);
  expect(card().indexOf('12月30日 09:05')).toBeLessThan(card().indexOf(preview[0]!.detail));
  page.setData({logisticsOpen:false});
  expect(card()).toContain(preview[0]!.detail);
  expect(card()).not.toContain(preview[1]!.detail);
  page.setData({tracking:null});
  expect(page.querySelector('.tracking-preview__detail')).toBeFalsy();
  expect(style('order-detail')).toContain('.tracking-preview__detail{flex:00100%;');
  expect(style('management-order-detail')).toMatch(/\.shipment-scan__detail\{[^}]*overflow-wrap:anywhere/);
});

it('uses the shared timeline for each buyer action without enabling the field on unrelated pages',()=>{
  const template=withScanDetails(trackingTemplates.match(/<template name="shipment-tracking">([\s\S]*?)<\/template>/)![1]!);
  expect(nativePageTemplate(pagePath('order-detail')+'.wxml')).toMatch(/<template is="shipment-tracking"[^>]*showScanDetail:true/);
  const events=[{key:'a',label:'运输中',date:'2026.12.30 09:05',detail:'【杭州营业部】<a>测试</a> 00000000000'},
    {key:'b',label:'物流更新',date:'2026.12.30 09:05',detail:'派送进度 '.repeat(55)},
    {key:'c',label:'已揽收',date:'2026.12.29 19:08'}];
  view=simulate.render(simulate.load({template,data:{events,hideHeading:true,showScanDetail:true}}));
  view.attach(document.body);
  const timeline=view.querySelector('.parcel-timeline');
  expect(timeline.dom.textContent).toContain(events[0]!.detail);
  expect(timeline.dom.textContent).toContain(events[1]!.detail);
  expect(timeline.dom.querySelector('a,wx-navigator,wx-rich-text')).toBeNull();
  expect(timeline.dom.textContent).toContain('已揽收');
  expect(view.querySelectorAll('.parcel-detail')).toHaveLength(2);
  view.setData({showScanDetail:false});
  expect(view.querySelector('.parcel-detail')).toBeFalsy();
  expect(timeline.dom.textContent).not.toContain(events[0]!.detail);
});

it.each(['preview','folded','drawer','manager'])('renders each courier phone as its own text target in %s',async mode=>{
  const callCourier=vi.fn(),toggleManagedTracking=vi.fn(),detail='快递员 13800000001，网点:021-2345 6789。';
  const tracking=trackingView([{time:'2026-01-01T00:00:00Z',state:'unknown',detail,location:'上海'}]);
  const methods={callCourier,toggleManagedTracking};
  if(mode==='drawer'){
    const template=withScanDetails(trackingTemplates.match(/<template name="shipment-tracking">([\s\S]*?)<\/template>/)![1]!);
    view=simulate.render(simulate.load({template,data:{events:tracking.events,showScanDetail:true},methods}));
    view.attach(document.body);
  }else{
    render(mode==='manager'?'management-order-detail':'order-detail',{order:{status:'paid',lines:[]},
      shipment:{id:'parcel',scans:tracking.events},tracking,canReadShipment:true,logisticsOpen:mode!=='folded'},methods);
  }
  const phones=view.querySelectorAll('.tracking-phone');
  expect(phones.map((p:any)=>p.dom.textContent)).toEqual(['13800000001','021-2345 6789']);
  const node=phones[0].dom.parentNode;
  expect(node.textContent).toContain('上海');
  expect(node.textContent).toContain(detail);
  expect(node.tagName).toBe('WX-VIEW');
  phones[1].dispatchEvent('tap');
  await simulate.sleep(20);
  expect(callCourier).toHaveBeenCalledOnce();
  expect(callCourier.mock.calls[0]![0].currentTarget.dataset).toEqual({ref:tracking.events[0]!.parts![3]!.ref});
  expect(toggleManagedTracking).not.toHaveBeenCalled();
});
