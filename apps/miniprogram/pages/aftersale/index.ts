import {carrierMark} from "../../services/carrier-mark";
import { watchSessionRejection, stopWatchingSessionRejection } from "../../services/session-rejection";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { authorityProjection, type Capability } from '../../services/authority';
import { clearAuthenticationRedirectSuppression, historicalCommerceClosed, historicalCommerceToken, request, requireHistoricalCommerceAccess } from '../../services/api';
import { pageRead, cancelPageReads } from '../../services/page-requests';
import { currentChromeStyle, shouldReduceMotion } from '../../services/layout';
import { clientOperationKey, scanShipmentNumber } from '../../services/orders';
import { commerceContextRevision } from '../../services/commerce-command-store';
import { centsToYuan } from '../../services/commerce';
import { orderThumbnail } from '../../services/catalog';
import { sectionTabValue } from '../../services/section-tabs';
import { aftersaleContact, aftersaleSpecification, managementAftersaleActions, managementAftersaleLabels, managementPrimaryActions, pendingRefundDecision, refundApprovalAction, type RefundReviewCase } from '../../services/order-aftersale';
const caps:Capability[]=['commerce.aftersale.review','commerce.return.receive','commerce.return.inspect'];
const labels:Record<string,string>={requested:'等待商家处理',need_info:'请补充信息',awaiting_instruction:'待客服发送退货指引',awaiting_return:'请选择寄回方式',return_in_transit:'退货运输中',return_received:'云仓已收件',quality_checked:'验收完成，待退款',refund_exception_approved:'无需寄回，待退款审批',refund_pending:'退款处理中',rejected:'申请未通过',cancelled:'已撤回'};
const actions:Record<string,string>={cancel:'撤回申请',provide_info:'提交补充说明',report_old_route:'已按旧版指引寄出，联系客服协助',ship_return:'登记退货运单',request_info:'请用户补充说明',reject:'不予受理并说明',approve_return:'确认需寄回核对',approve_refund_without_return:'核对无需寄回例外',resolve_old_route:'记录旧地址处理结果',receive_return:'确认实际收到退货',inspect_return:'记录质检结果',request_refund:'提交退款审批',reopen_refund:'恢复原售后案件'};
const managementActions:Record<string,string>=managementAftersaleLabels;
const stages=[{value:'all',label:'全部'},{value:'review',label:'待处理'},{value:'returns',label:'退货中'},{value:'refunds',label:'退款中'},{value:'closed',label:'已结束'}];
const dateLabel=(value?:string)=>{if(!value||!Number.isFinite(new Date(value).getTime()))return '';return new Date(new Date(value).getTime()+8*3600000).toISOString().slice(5,16).replace('T',' ');};
const progressDate=(value?:string|null)=>{const short=dateLabel(value??undefined);return short?short.replace(/^(\d\d)-(\d\d) /,(_,month,day)=>`${Number(month)}月${Number(day)}日 `):'';};
const reasons:Record<string,string>={no_reason:'七日无理由退货',quality:'商品问题',wrong_item:'错发商品',missing_item:'漏发商品',delivery_issue:'物流问题',other:'其他'};
const buyerProgressLabels:Record<string,string>={request:'提交申请',request_refund:'提交退款审核',approve_return:'同意退货',
 receive_return:'云仓已收件',inspect_return:'退货已验收',send_return_instruction:'已发送退货指引',ship_return:'已寄回商品',
 provide_info:'已补充说明',request_info:'请补充信息',reject:'申请未通过',cancel:'已撤回申请',
 jd_pickup_handoff:'京东已揽收',report_old_route:'已登记寄件情况',resolve_old_route:'寄件问题已处理',approve_refund_without_return:'已确认无需寄回',reopen_refund:'已恢复处理'};
const attentionLabels:Record<string,string>={requested:'待受理',instruction:'待发送退货指引',old_route:'旧地址寄件待协助',receiving:'待收件',inspection:'待质检'};
type PickupBooking={id:string;state:string;waybill:string|null;start:string;end:string;canCancel:boolean;canRefresh:boolean;checkedAt:string|null;label?:string;windowLabel?:string};
type PickupOption={start:string;end:string;offer:string};
type PickupDay={label:string;slots:Array<PickupOption & {time:string;label:string}>};
type CopyTarget='pickup'|'return'|'address'|'order';
const emptyPickup={pickupDays:[] as PickupDay[],pickupRange:[] as string[][],pickupWheel:[0,0] as [number,number],
 pickupChoice:[0,0] as [number,number],pickupLabel:''};
const returnCarriers=['请选择快递公司','顺丰速运','京东快递','中通快递','圆通速递','申通快递','韵达快递','极兔速递',
 '中国邮政 EMS','中国邮政','德邦快递','其他快递公司'];
const manualCarrierIndex=returnCarriers.length-1;
const emptyMail={carrier:'',carrierIndex:0,carrierAuto:false,tracking:'',mailError:'',mailScanError:''};
type ReturnScan={caseId:string;caseVersion:number;instructionVersion:number;token:string;revision:number;
 hidden:boolean;draft:typeof emptyMail;result?:{number:string;error?:string}};

const returnNumber=/^[A-Za-z0-9-]{6,64}$/;
const carrierPatterns:Array<[RegExp,string]>=[
  [/^SF[0-9]{13}$/i,'顺丰速运'],[/^JDX[0-9]{12}$/i,'京东快递'],[/^YT[0-9]{13}$/i,'圆通速递'],
  [/^JT[0-9]{13}$/i,'极兔速递'],[/^E[A-Z][0-9]{9}CN$/i,'中国邮政 EMS']
];
function recognizeReturnCarrier(tracking:string){
 return returnCarriers.indexOf(carrierPatterns.find(([pattern])=>pattern.test(tracking))?.[1]??'请选择快递公司');
}
type PickupAddress={name:string;phone:string;fullAddress:string};
type PickupAddressOption={id?:string;version?:number;label:string};
const pickupLabels:Record<string,string>={
 creating:'预约提交中',uncertain:'预约待核对',rejected:'未预约',booked:'已预约',canceling:'取消处理中',
 cancel_pending:'取消待确认',canceled:'预约已取消',collected:'京东已揽收',delivered:'已送达云仓',exception:'退货物流异常'
};
function pickupWindowLabel(start:string,end:string){
 const first=progressDate(start),last=progressDate(end);
 return first&&last?first+'–'+(first.slice(0,-5)===last.slice(0,-5)?last.slice(-5):last):'';
}
function groupPickupDays(options:PickupOption[]):PickupDay[]{
 const days=new Map<string,PickupDay>();
 for(const slot of options){
  const label=pickupWindowLabel(slot.start,slot.end);
  const separator=label.indexOf(' ');
  if(separator<0)continue;
  const day=label.slice(0,separator);
  const group=days.get(day)??{label:day,slots:[]};
  group.slots.push({...slot,label,time:label.slice(separator+1)});
  days.set(day,group);
 }
 return [...days.values()];
}
function pickupWheelRange(days:PickupDay[],day:number){
 return [days.map(item=>item.label),['请选择时段',...(days[day]?.slots.map(slot=>slot.time)??[])]];
}
function activePickup(booking?:PickupBooking|null){
 return Boolean(booking&&!['rejected','canceled'].includes(booking.state));
}
function displayPickup(booking:PickupBooking){
 return {...booking,label:pickupLabels[booking.state]??'进度待核对',windowLabel:pickupWindowLabel(booking.start,booking.end)};
}
type ReturnInstruction={version:number;recipientName:string;phone:string;region:string;address:string;freightPayer:string;instructions:string;issuedAt?:string};
type BuyerMilestone={id:string;label:string;date:string;note?:string;complete?:boolean};
type Row=Omit<RefundReviewCase,'lines'>&{orderNumber?:string;fulfillment?:{state:string;canRefundWithoutReturn:boolean};state:string;kind:string;version:number;reason:string;claimBasis:string;supportConversationId:string|null;requestedAt:string;amountCents:number;resolved:boolean;refund:any;returnDestination:ReturnInstruction|null;returnInstructionHistory?:ReturnInstruction[];returnCarrier:string|null;returnTracking:string|null;shippedInstructionVersion:number|null;defaultReturnWarehouse?:Omit<ReturnInstruction,'version'>|null;merchantReturnFreight?:boolean;returnRouteReviewRequired:boolean;routeReviewOutcome:string|null;routeReviewedAt:string|null;canReviewOldRoute?:boolean;qualityResult:string|null;exceptionResolution:null|{kind:string;evidenceReference:string;approvedAt:string};lines:Array<{lineId:string;productName:string;skuLabel:string;quantity:number;specification?:string;productCode?:string;image?:string}>;events?:any[];historyTruncated?:boolean;label?:string;amountLabel?:string;dateLabel?:string;productSummary?:string;fulfillmentLabel?:string;
  terminal?:boolean;reasonLabel?:string;buyerTimeline?:BuyerMilestone[];jdPickup?:{enabled:boolean;booking:PickupBooking|null};pickupActive?:boolean;pickupNeedsSupport?:boolean};

function buyerTimeline(row:Row):BuyerMilestone[]{
 const approvedAt=progressDate(row.refund?.approvedAt);
 const events=(row.events??[]).map(event=>({
  id:`event-${event.version}`,label:buyerProgressLabels[event.action]??'进度更新',at:event.createdAt as string,
  note:['reject','request_info'].includes(event.action)?String(event.note??''):undefined,action:event.action
 }));
 const milestones=events.filter(event=>!(event.action==='request_refund'&&approvedAt&&progressDate(event.at)===approvedAt))
  .map(({id,label,at,note})=>({id,label,at,note,complete:false}));
 if(approvedAt)milestones.push({id:'approval',label:'同意退款',at:row.refund.approvedAt,note:undefined,complete:false});
 milestones.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
 if(row.resolved)milestones.push({id:'refund',label:row.refund?.executionKind==='local_credit'?'购物权益已退回':'退款成功',
  at:row.refund?.completedAt??'',note:undefined,complete:true});
 return milestones.map(({id,label,at,note,complete})=>({id,label,date:progressDate(at),...(note?{note}:{}),complete}));
}
Page({
  dismissNativeKeyboardOnTap,
 visible:false,leaving:false,openedFromList:false,epoch:0,token:'',revision:-1,timer:null as ReturnType<typeof setInterval>|null,
 copyTimers:{} as Partial<Record<CopyTarget,ReturnType<typeof setTimeout>>>,
 returnScan:null as ReturnScan|null,
 pickupAttempt:null as {offer:string;key:string}|null,
 pending:null as {key:string;path:string;caseId:string;refundAction:boolean;data:Record<string,unknown>}|null,requestedAction:"",selection:'',attention:'',
 data:{expandedCaseId:'',returnScanning:false,motionActive:true,reducedMotion:shouldReduceMotion(),chromeStyle:currentChromeStyle(),management:false,orderId:'',attentionLabel:'',items:[] as Row[],selected:null as Row|null,nextCursor:null as string|null,hasOpenCase:false,capabilities:[] as Capability[],
  stages,stage:'all',totalCount:0,actionId:'',actionTitle:'',actionNoteRequired:false,actionDirectRefund:false,recipientName:'',returnPhone:'',returnRegion:'',returnAddress:'',returnInstructions:'',freightIndex:0,freightOptions:['选择运费承担方','商家承担','会员承担'],
  canOrder:false,canChat:false,canFinance:false,
  pickupOpen:false,pickupLoading:false,pickupSaving:false,pickupError:'',pickupAddressIndex:0,...emptyPickup,
  pickupAddresses:[{label:'订单收货地址'}] as PickupAddressOption[],pickupAddress:null as PickupAddress|null,
  returnCarriers,manualCarrierIndex,copyLabels:{} as Partial<Record<CopyTarget,string>>,
  loading:true,busy:false,coreReady:false,error:'',notice:'',note:'',...emptyMail,mailOpen:false,shipmentIndex:0,shipmentOptions:[] as string[],shipmentInstruction:null as ReturnInstruction|null,qualityIndex:0,kindIndex:0,basisIndex:0,
  exceptionIndex:0,exceptionEvidence:'',exceptionOptions:['请选择无法寄回的情形','物流丢件','漏发商品','承运商拦截退回','确实无法合理寄回'],
  kindOptions:['仅退款','退货退款'],basisOptions:['请选择问题类型','七日无理由','商品问题','错发','漏发','物流问题','其他'],
  qualityOptions:['请选择质检结果','可售','不可售'],routeOutcomeIndex:0,routeOutcomeOptions:['请选择实际处理结果','已联系承运商','已协调转寄','已妥善收到'],available:[] as {action:string;label:string;primary?:boolean}[],needsReconcile:false,reconciliationReady:false,locked:false},
 onLoad(options:Record<string,string>){this.copyTimers={};this.selection=/^[0-9a-f-]{36}$/i.test(options.caseId??'')?options.caseId!:'';
  const action=options.action??'';
  const known=options.mode==='management'?Object.prototype.hasOwnProperty.call(managementActions,action):['ship_return','provide_info'].includes(action);
  this.requestedAction=known?action:'';
  this.attention=options.mode==='management'&&Object.prototype.hasOwnProperty.call(attentionLabels,options.attention??'')?options.attention!:'';
  this.setData({management:options.mode==='management',orderId:/^[0-9a-f-]{36}$/i.test(options.orderId??'')?options.orderId!:'',attentionLabel:attentionLabels[this.attention]??''});},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 async onShow(){
  this.visible=true;this.leaving=false;
  this.setData({motionActive:true,reducedMotion:shouldReduceMotion()});
  await this.load();
  this.applyReturnScan();
 },
 onHide(){stopWatchingSessionRejection(this);if(this.returnScan)this.returnScan.hidden=true;this.visible=false;this.setData({motionActive:false});this.epoch++;this.stop();cancelPageReads(this);if(this.pending)this.setData({needsReconcile:true});this.pending=null;this.pickupAttempt=null;this.setData({reconciliationReady:false});this.clear();},
 onUnload(){this.returnScan=null;this.onHide();},
 current(epoch?:number,token?:string){epoch ??= this.epoch;token ??= this.token;return this.visible&&this.epoch===epoch&&this.token===token&&token===historicalCommerceToken()&&this.revision===commerceContextRevision();},
 canAct(){return this.current()&&this.data.coreReady&&!this.data.busy&&!this.data.pickupSaving&&!this.data.loading&&!this.data.error;},
 stop(){if(this.timer!==null)clearInterval(this.timer);this.timer=null;},
 clearCopyFeedback(){
  for(const field of ['pickup','return','address','order'] as const)clearTimeout(this.copyTimers[field]);
  this.copyTimers={};
  this.setData({copyLabels:{}});
 },
 clear(){this.clearCopyFeedback();this.setData({expandedCaseId:'',returnScanning:false,items:[],selected:null,nextCursor:null,totalCount:0,hasOpenCase:false,capabilities:[],canOrder:false,canChat:false,canFinance:false,pickupOpen:false,pickupLoading:false,pickupSaving:false,pickupError:'',
  pickupAddresses:[{label:'订单收货地址'}],pickupAddressIndex:0,...emptyPickup,pickupAddress:null,available:[],actionId:'',actionTitle:'',note:'',recipientName:'',returnPhone:'',returnRegion:'',returnAddress:'',returnInstructions:'',freightIndex:0,...emptyMail,mailOpen:false,shipmentIndex:0,shipmentOptions:[],shipmentInstruction:null,qualityIndex:0,basisIndex:0,routeOutcomeIndex:0,exceptionIndex:0,exceptionEvidence:'',coreReady:false,busy:false,locked:false});},
 clearRejectedCases(token:string){
  if(!this.visible||this.token!==token||historicalCommerceToken())return;
  // Invalidate finally blocks before cancelling reads: a rejected session must not start a second login.
  this.epoch++;this.token='';this.revision=-1;this.pickupAttempt=null;this.requestedAction='';
  this.deny(false);
  this.setData({notice:'',reconciliationReady:false,error:'登录状态已失效，请重新登录查看售后记录。'});
 },
 deny(redirect=true){
  this.returnScan=null;this.stop();cancelPageReads(this);
  if(this.pending)this.setData({needsReconcile:true});
  this.pending=null;this.clear();this.setData({loading:false,error:''});
  if(!redirect||!this.visible||this.leaving)return;
  if(!this.data.management&&!historicalCommerceToken()){
   // This helper owns both the login navigation and its return URL. A second
   // redirect would replace the buyer's case with an unrelated login page.
   this.setData({error:'请先登录查看售后记录。'});
   requireHistoricalCommerceAccess();
   return;
  }
  this.leaving=true;
  const target=historicalCommerceToken()?(this.data.management?'/pages/management/index':'/pages/orders/index'):'/pages/account/index';
  wx.redirectTo({url:target,fail:()=>wx.switchTab({url:'/pages/profile/index'})});
 },
 base(){return this.data.management?'/v1/management/aftersales':'/v1/me/aftersales';},
 normalize(row:Row){
  const booking=row.jdPickup?.booking;
  return {...row,returnMark:row.returnTracking?carrierMark(row.returnCarrier):"",
  ...(row.jdPickup?{jdPickup:{enabled:row.jdPickup.enabled,booking:booking?displayPickup(booking):null},pickupActive:activePickup(booking),pickupNeedsSupport:!!booking&&['exception','uncertain','cancel_pending'].includes(booking.state)}:{}),
  dateLabel:dateLabel(row.requestedAt),productSummary:row.lines?.map(line=>`${line.productName} × ${line.quantity}`).join('、')??'',
  lines:(row.lines??[]).map(line=>({...line,specification:aftersaleSpecification(line.productName??'',line.skuLabel??''),image:orderThumbnail(line.productCode,line.image,'/pages/aftersale/assets')})),
  terminal:row.resolved||row.state==='rejected'||row.state==='cancelled',
  reasonLabel:row.reason?.trim()||reasons[row.claimBasis]||'',
  buyerTimeline:this.data.management?[]:buyerTimeline(row),
  fulfillmentLabel:row.fulfillment?.state==='shipped'?'已发货':row.fulfillment?.state==='unshipped'?'未发货':'',
  events:(row.events??[]).map(event=>({...event,actionLabel:managementActions[event.action]??actions[event.action]??buyerProgressLabels[event.action]??(event.action==='request'?'提交申请':'进度更新'),dateLabel:dateLabel(event.createdAt)})),
  canReviewOldRoute:['awaiting_return','return_in_transit','return_received'].includes(row.state)
  &&row.shippedInstructionVersion!==null&&row.shippedInstructionVersion<Number(row.returnDestination?.version??0)
  &&(row.routeReviewOutcome===null||row.routeReviewOutcome==='carrier_contacted'),
  label:row.resolved?(row.refund?.executionKind==='local_credit'?'购物权益已退回':'已退款'):row.refund?.reviewState==='rejected'?'退款复核未通过':row.refund?.channelState==='closed'?'退款已关闭':row.refund?.channelState==='abnormal'||row.refund?.requiresAttention?'退款待处理':row.returnRouteReviewRequired?(row.returnTracking?'旧址退货待处理':'待补退货运单'):row.refund?.reviewState==='requested'?'待退款复核':(row.state==='awaiting_return'&&booking&&activePickup(booking)?pickupLabels[booking.state]:undefined)??labels[row.state]??'进度暂未更新',amountLabel:centsToYuan(row.amountCents)};},
 selectActions(row:Row){
  if(this.data.management){
   const actions=managementAftersaleActions(row,this.data.capabilities);
   const available=activePickup(row.jdPickup?.booking)
    ?actions.filter(item=>!['send_return_instruction','approve_refund_without_return'].includes(item.action)):actions;
   const primary=available.find(item=>managementPrimaryActions.includes(item.action));
   return primary?[{...primary,primary:true},...available.filter(item=>item!==primary)]:available;
  }
  const out:string[]=[];
  if(row.resolved||activePickup(row.jdPickup?.booking))return [];
  if(row.state==='need_info')out.push('provide_info');
  if(row.state==='awaiting_return'){
   out.push('ship_return');
   if(row.shippedInstructionVersion==null&&Number(row.returnDestination?.version)>1)out.push('report_old_route');
  }
  if(['requested','need_info','awaiting_instruction','awaiting_return'].includes(row.state)&&row.shippedInstructionVersion==null)out.push('cancel');
  return out.map(action=>({action,label:actions[action]!}));
 },
 firstPageOnly:true,checking:-1,
 readCases(cursor:string|null){
  return pageRead<{items:Row[];nextCursor:string|null;totalCount?:number}>(this,{path:`${this.base()}?limit=20${this.data.orderId?`&orderId=${this.data.orderId}`:''}${this.attention?`&attention=${this.attention}`:''}${this.data.management&&this.data.stage!=='all'?`&stage=${this.data.stage}`:''}${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`});
 },
 applyCases(page:{items:Row[];nextCursor:string|null;totalCount?:number},next:boolean,previous:Row[]){
  this.firstPageOnly=!next;const seen=new Set(previous.map(row=>row.id));
    this.setData({items:next?[...previous,...page.items.filter(row=>!seen.has(row.id)).map(row=>this.normalize(row))]:page.items.map(row=>this.normalize(row)),
      totalCount:page.totalCount??page.items.length,nextCursor:page.nextCursor,selected:null,available:[],
      hasOpenCase:(next&&this.data.hasOpenCase)||page.items.some(row=>!['cancelled','rejected'].includes(row.state)&&!row.resolved),coreReady:true,reconciliationReady:true});
 },
 async recheck(){if(!this.visible||this.data.loading||this.data.busy||this.data.pickupSaving)return;if(!this.current()){this.deny();return;}
  if(!this.data.coreReady||this.checking===this.epoch)return;
  if(this.pending||this.data.needsReconcile){
   if(!this.data.reconciliationReady&&!this.data.error)await this.load();
   return;
  }
  const epoch=this.epoch,token=this.token;this.checking=epoch;
  try{
   if(this.data.management){
    const a=await authorityProjection(this);if(!this.current(epoch,token))return;
    if(a.version!==1||!a.managementAvailable||!caps.some(c=>a.capabilities.includes(c)))throw {status:403};
    this.setData({capabilities:a.capabilities,canOrder:a.capabilities.includes('commerce.order.read'),
     canChat:(['support.read','support.reply','commerce.aftersale.review'] as const).every(capability=>a.capabilities.includes(capability)),canFinance:a.capabilities.includes('commerce.money.reconcile')});
    if(this.data.selected)this.setData({available:this.selectActions(this.data.selected)});
    if(this.data.actionId&&!this.data.available.some(item=>item.action===this.data.actionId))this.closeAction();
   }
   const selection=this.selection;
   if(this.pending||this.data.busy||this.data.actionId||this.data.needsReconcile||(!this.data.management&&this.data.selected?.resolved))return;
   if(!selection){
    if(!this.firstPageOnly||this.data.error)return;
    const page=await this.readCases(null);
    if(this.current(epoch,token)&&!this.selection&&!this.pending&&!this.data.busy&&!this.data.needsReconcile){
     this.applyCases(page,false,[]);
     if(this.data.notice==='售后进度暂未更新，请稍后重试。')this.setData({notice:''});
    }
    return;
   }
   const selected=await pageRead<Row>(this,{path:`${this.base()}/${selection}`});
   if(!this.current(epoch,token)||selected.id!==this.selection||this.data.busy||this.data.pickupSaving||this.pending||this.data.actionId)return;
   const history=selected.returnInstructionHistory??[],previousVersion=this.data.shipmentInstruction?.version;
   const index=Math.max(0,history.findIndex(item=>item.version===previousVersion));
   this.setData({selected:this.normalize(selected),available:this.selectActions(selected),shipmentIndex:index,
    ...(this.data.notice==='售后进度暂未更新，请稍后重试。'?{notice:''}:{}),
    shipmentOptions:history.map(item=>`第 ${item.version} 版 · ${item.region} ${item.address}`),shipmentInstruction:history[index]??null});
  }catch(error){if(this.current(epoch,token)){
   if([401,403].includes((error as {status?:number})?.status??0))this.deny();
   else if(!this.data.busy&&!this.pending)this.setData({notice:'售后进度暂未更新，请稍后重试。'});
  }}finally{if(this.checking===epoch)this.checking=-1;}
 },
 async load(next=false){if(!this.visible||this.data.busy)return;if(!historicalCommerceToken()||(this.data.management&&historicalCommerceClosed())){this.deny();return;}
  const cursor=next?this.data.nextCursor:null;if(next&&!cursor)return;
  const preserve=this.current()&&this.data.coreReady,previous=preserve?this.data.items:[];
  this.stop();cancelPageReads(this);const epoch=++this.epoch,token=historicalCommerceToken();this.token=token;this.revision=commerceContextRevision();
  watchSessionRejection(this,rejected=>this.clearRejectedCases(rejected));
  this.setData({loading:true,error:'',coreReady:preserve,...(!preserve?{items:[],selected:null,available:[]}:{}),qualityIndex:this.pending?this.data.qualityIndex:0});
  try{
   if(this.data.management){const a=await authorityProjection(this);if(!this.current(epoch,token))return;if(a.version!==1||!a.managementAvailable||!caps.some(c=>a.capabilities.includes(c)))throw {status:403};
    this.setData({capabilities:a.capabilities,canOrder:a.capabilities.includes('commerce.order.read'),
     canChat:(['support.read','support.reply','commerce.aftersale.review'] as const).every(capability=>a.capabilities.includes(capability)),canFinance:a.capabilities.includes('commerce.money.reconcile')});}
   if(this.selection){const selected=await pageRead<Row>(this,{path:`${this.base()}/${this.selection}`});if(!this.current(epoch,token))return;
    const history=selected.returnInstructionHistory??[],recorded=history.findIndex(item=>item.version===selected.shippedInstructionVersion),
      shipmentIndex=recorded>=0?recorded:Math.min(this.data.shipmentIndex,Math.max(0,history.length-1));
    const available=this.selectActions(selected);
    this.setData({selected:this.normalize(selected),available,coreReady:true,reconciliationReady:true,shipmentIndex,
      shipmentOptions:history.map(item=>`第 ${item.version} 版 · ${item.region} ${item.address}`),shipmentInstruction:history[shipmentIndex]??null});
   }else{
    const page=await this.readCases(cursor);
    if(this.current(epoch,token))this.applyCases(page,next,previous);
   }
  }catch(e){if(this.current(epoch,token)){
   if([401,403].includes((e as any)?.status))this.deny();
   else if((e as any)?.status===404&&this.selection){this.selection='';this.setData({selected:null,items:[],coreReady:false,error:'这条记录已更新，请返回列表查看。'});}
   else this.setData({error:'售后记录暂未更新，请重试。',coreReady:preserve});
  }}finally{if(this.visible&&epoch===this.epoch){
   const showBuyerAction=!this.data.management&&Boolean(this.data.selected)&&!this.data.error
     &&this.data.available.some(item=>item.action===this.requestedAction);
   this.setData({loading:false,...(showBuyerAction&&this.requestedAction==='ship_return'?{mailOpen:true}:{})},showBuyerAction?()=>{
     if(this.current(epoch,token))wx.pageScrollTo({selector:'#buyer-aftersale-action',duration:0});
   }:undefined);
   if(!this.current(epoch,token))this.deny();
   else{
    if(this.data.selected&&this.requestedAction&&!this.data.error){
     const action=this.requestedAction;this.requestedAction='';
     if(this.data.management)this.activateAction(action);
    }
    this.timer=setInterval(()=>void this.recheck(),6000);
   }
  }}
 },
 toggleCaseProducts(){
  const {management,coreReady,selected,expandedCaseId}=this.data;
  if(management||!coreReady||!selected||selected.id!==this.selection||(selected.lines?.length??0)<=2)return;
  this.setData({expandedCaseId:expandedCaseId===selected.id?'':selected.id});
 },
 open(e:WechatMiniprogram.TouchEvent){if(!this.canAct()||this.pending)return;const id=String(e.currentTarget.dataset.id??'');if(!this.data.items.some(r=>r.id===id))return;this.selection=id;this.returnScan=null;this.clearCopyFeedback();this.openedFromList=true;this.setData({expandedCaseId:'',note:'',...emptyMail,mailOpen:false,shipmentIndex:0,shipmentOptions:[],shipmentInstruction:null,qualityIndex:0,routeOutcomeIndex:0,exceptionIndex:0,exceptionEvidence:'',notice:''});void this.load();},
 list(){if(!this.canAct()||this.pending)return;this.selection='';this.returnScan=null;this.clearCopyFeedback();this.openedFromList=false;this.setData({expandedCaseId:'',selected:null,available:[],actionId:'',note:'',...emptyMail,mailOpen:false,shipmentIndex:0,shipmentOptions:[],shipmentInstruction:null,qualityIndex:0,routeOutcomeIndex:0,exceptionIndex:0,exceptionEvidence:''});void this.load();},
 clearAttention(){if(!this.canAct()||this.pending)return;this.attention='';this.selection='';this.setData({attentionLabel:''});void this.load();},
 edit(e:WechatMiniprogram.Input){
  if(!this.canAct()||this.pending||this.data.needsReconcile)return;
  const field=e.currentTarget.dataset.field;
  if(field==='tracking'){this.editReturnTracking(e.detail.value);return;}
  if(field==='carrier'&&this.data.carrierIndex===manualCarrierIndex){this.setData({carrier:e.detail.value,mailError:''});return;}
  if(['note','exceptionEvidence','recipientName','returnPhone','returnRegion','returnAddress','returnInstructions'].includes(field))
   this.setData({[field]:e.detail.value});
 },
 chooseKind(e:WechatMiniprogram.PickerChange){if(this.canAct()&&!this.pending&&!this.data.needsReconcile)this.setData({kindIndex:Number(e.detail.value)});},
 chooseBasis(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.needsReconcile)return;
  const basisIndex=Number(e.detail.value);this.setData({basisIndex,kindIndex:basisIndex===1?1:this.data.kindIndex});},
 chooseQuality(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.needsReconcile)return;const value=String(e.detail.value);this.setData({qualityIndex:value==='1'?1:value==='2'?2:0});},
 chooseRouteOutcome(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.needsReconcile)return;
  const index=Number(e.detail.value);this.setData({routeOutcomeIndex:Number.isInteger(index)&&index>=0&&index<=3?index:0});},
 chooseShipmentInstruction(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.needsReconcile)return;
  const index=Number(e.detail.value),history=this.data.selected?.returnInstructionHistory??[];
  if(Number.isInteger(index)&&index>=0&&index<history.length){this.clearCopyFeedback();this.setData({shipmentIndex:index,shipmentInstruction:history[index]!});}
 },
 pickReturnCarrier(e:WechatMiniprogram.PickerChange){
  const index=Number(e.detail.value);
  if(!this.canAct()||this.pending||this.data.needsReconcile||!this.data.mailOpen||!Number.isInteger(index)||!returnCarriers[index])return;
  this.setData({carrierIndex:index,carrierAuto:false,carrier:index>0&&index<manualCarrierIndex?returnCarriers[index]:'',mailError:''});
 },
 editReturnTracking(value:string){
  const tracking=value.normalize('NFKC').trim();
  const changesCarrier=this.data.carrierIndex===0||this.data.carrierAuto;
  const match=changesCarrier?recognizeReturnCarrier(tracking):0;
  this.setData({tracking:value,mailError:'',mailScanError:'',...(changesCarrier?{
   carrierIndex:match,carrier:match?returnCarriers[match]:'',carrierAuto:match>0
  }:{})});
 },
 returnWaybillInput(e:WechatMiniprogram.CustomEvent<{field:string;value:string}>){
  if(!this.canAct()||this.pending||this.data.needsReconcile||!this.data.mailOpen)return;
  if(e.detail.field==='trackingNumber')this.editReturnTracking(e.detail.value);
 },
 async scanReturnTracking(){
  const row=this.data.selected,instruction=this.data.shipmentInstruction;
  if(this.returnScan||!this.canAct()||this.data.management||!row||!instruction||!this.data.mailOpen
    ||this.pending||this.data.needsReconcile||!this.data.available.some(item=>item.action==='ship_return'))return;
  const {carrier,carrierIndex,carrierAuto,tracking,mailError,mailScanError}=this.data;
  const scan:ReturnScan={caseId:row.id,caseVersion:row.version,instructionVersion:instruction.version,
   token:this.token,revision:this.revision,hidden:false,draft:{carrier,carrierIndex,carrierAuto,tracking,mailError,mailScanError}};
  this.returnScan=scan;
  this.setData({returnScanning:true,mailScanError:''});
  try{scan.result={number:await scanShipmentNumber()};}
  catch(error){scan.result={number:'',error:(error as {title?:string}).title??'扫码未完成，请手动输入运单号。'};}
  if(this.returnScan===scan)this.applyReturnScan();
 },
 applyReturnScan(){
  const scan=this.returnScan;
  if(!scan?.result||!this.visible||this.data.loading)return;
  this.returnScan=null;
  this.setData({returnScanning:false});
  const row=this.data.selected;
  if(!this.canAct()||this.pending||this.data.needsReconcile||this.data.management||!row||scan.caseId!==row.id
    ||scan.caseVersion!==row.version||scan.token!==this.token||scan.revision!==this.revision
    ||!this.data.available.some(item=>item.action==='ship_return'))return;
  if(scan.hidden){
   const history=row.returnInstructionHistory??[];
   const shipmentIndex=history.findIndex(item=>item.version===scan.instructionVersion);
   if(shipmentIndex<0)return;
   this.setData({...scan.draft,mailOpen:true,shipmentIndex,shipmentInstruction:history[shipmentIndex]!});
  }else if(!this.data.mailOpen||this.data.shipmentInstruction?.version!==scan.instructionVersion||
    this.data.tracking!==scan.draft.tracking)return;
  if(scan.result.number)this.editReturnTracking(scan.result.number);
  else if(scan.result.error)this.setData({mailScanError:scan.result.error});
 },
 toggleMail(){
  if(!this.canAct()||this.pending||this.data.needsReconcile||this.returnScan)return;
  this.setData({mailOpen:!this.data.mailOpen,mailError:'',mailScanError:'',pickupOpen:false});
 },
 async togglePickup(){
  const row=this.data.selected;
  if(!this.canAct()||this.data.management||!row?.jdPickup?.enabled||row.pickupActive||this.data.pickupLoading||this.returnScan)return;
  const open=!this.data.pickupOpen;
  this.setData({pickupOpen:open,mailOpen:false,pickupError:''});
  if(!open)return;
  const epoch=this.epoch,token=this.token;
  if(this.data.pickupAddresses.length===1) {
   void pageRead<{addresses:Array<{id:string;version:number;recipientName:string;province:string;city:string;district:string;detail:string}>}>(this,{path:'/v1/me/addresses'})
    .then(result=>{
      if(this.current(epoch,token)&&this.data.selected?.id===row.id){
       this.setData({pickupAddresses:[{label:'订单收货地址'},...result.addresses.map(address=>({
        id:address.id,version:address.version,label:[address.recipientName,address.district,address.detail].filter(Boolean).join(' · ')
       }))]});
      }
    }).catch(()=>undefined);
  }
  await this.loadPickupOptions();
 },
 async choosePickupAddress(e:WechatMiniprogram.PickerChange){
  const index=Number(e.detail.value);
  if(!this.canAct()||!this.data.pickupOpen||this.data.pickupLoading||!Number.isInteger(index)||!this.data.pickupAddresses[index])return;
  this.pickupAttempt=null;
  this.setData({pickupAddressIndex:index});
  await this.loadPickupOptions();
 },
 movePickupWheel(e:WechatMiniprogram.PickerColumnChange){
  const {column,value}=e.detail,days=this.data.pickupDays;
  const [day,slot]=this.data.pickupWheel;
  if(!this.data.pickupOpen||this.data.pickupLoading||!Number.isInteger(value)||value<0)return;
  if(column===0&&days[value])this.setData({pickupWheel:[value,value===day?slot:0],pickupRange:pickupWheelRange(days,value)});
  else if(column===1&&value<=(days[day]?.slots.length??0))this.setData({pickupWheel:[day,value]});
 },
 restorePickupWheel(){
  const pickupWheel=this.data.pickupChoice;
  this.setData({pickupWheel,pickupRange:pickupWheelRange(this.data.pickupDays,pickupWheel[0])});
 },
 choosePickupOption(e:WechatMiniprogram.PickerChange){
  if(!this.canAct()||!this.data.pickupOpen||this.data.pickupLoading||!Array.isArray(e.detail.value))return;
  const [day=NaN,slot=NaN]=e.detail.value.map(Number);
  if(!Number.isInteger(day)||!Number.isInteger(slot))return;
  const option=this.data.pickupDays[day]?.slots[slot-1];
  if(!option){this.restorePickupWheel();return;}
  this.setData({pickupChoice:[day,slot],pickupWheel:[day,slot],pickupRange:pickupWheelRange(this.data.pickupDays,day),
   pickupLabel:option.label,pickupError:''});
 },
 async loadPickupOptions(){
  const row=this.data.selected;
  if(!this.canAct()||!row?.jdPickup?.enabled||row.pickupActive||!this.data.pickupOpen||this.data.pickupLoading)return;
  const epoch=this.epoch,token=this.token,address=this.data.pickupAddresses[this.data.pickupAddressIndex];
  this.pickupAttempt=null;
  this.setData({pickupLoading:true,...emptyPickup,pickupAddress:null,pickupError:''});
  try{
   const result=await request<{slots:PickupOption[];address:PickupAddress}>({
    path:`/v1/me/aftersales/${row.id}/return-pickup/options`,method:'POST',
    data:{expectedVersion:row.version,...(address?.id?{addressId:address.id,addressVersion:address.version}:{})}
   });
   if(this.current(epoch,token)&&this.data.selected?.id===row.id&&this.data.pickupOpen){
    const pickupDays=groupPickupDays(result.slots);
    this.setData({pickupAddress:result.address,pickupDays,pickupRange:pickupWheelRange(pickupDays,0),
     pickupError:pickupDays.length?'':'暂无可约时段，可自行寄回。'});
   }
  }catch(error){
   if(this.current(epoch,token)&&this.data.selected?.id===row.id)this.setData({pickupError:(error as {title?:string}).title??'暂时查不到可约时段，请重试。'});
  }finally{if(this.current(epoch,token))this.setData({pickupLoading:false});}
 },
 async bookPickup(){
  const row=this.data.selected,[day,slot]=this.data.pickupChoice,option=this.data.pickupDays[day]?.slots[slot-1];
  if(!this.canAct()||!row?.jdPickup?.enabled||row.pickupActive||!option||this.data.pickupLoading)return;
  const epoch=this.epoch,token=this.token;
  this.setData({pickupSaving:true,pickupError:''});
  try{
   const yes=await new Promise<boolean>(resolve=>wx.showModal({title:'确认上门取件',content:`${option.label}
取件联系人、电话与地址将提供给京东快递。`,
    confirmText:'确认预约',success:result=>resolve(result.confirm),fail:()=>resolve(false)}));
   if(!yes||!this.current(epoch,token)||this.data.selected?.id!==row.id)return;
   if(this.pickupAttempt?.offer!==option.offer)this.pickupAttempt={offer:option.offer,key:clientOperationKey('jd-return')};
   const result=await request<PickupBooking>({path:`/v1/me/aftersales/${row.id}/return-pickup/book`,
    method:'POST',idempotencyKey:this.pickupAttempt.key,data:{offer:option.offer}});
   if(!this.current(epoch,token))return;
   this.pickupAttempt=null;
   this.setData({pickupSaving:false,pickupOpen:false});
   await this.load();
   if(this.current()&&result.state==='rejected')this.setData({pickupError:'预约未成功，请重新选择时段。'});
  }catch(error){
   if(this.current(epoch,token)){
    this.setData({pickupSaving:false});
    await this.load();
    if(this.current()&&!this.data.selected?.pickupActive){
     const failure=error as {code?:string;title?:string};
     if(failure.code==='JD_RETURN_OFFER_EXPIRED'||failure.code==='VERSION_CONFLICT'){
      await this.loadPickupOptions();
      if(this.current()&&this.data.pickupDays.length)this.setData({pickupError:'时段已更新，请重新选择。'});
     }else this.setData({pickupError:failure.title??'预约结果待核对。可重试同一次预约。'});
    }
   }
  }finally{if(this.current())this.setData({pickupSaving:false});}
 },
 async cancelPickup(){
  const row=this.data.selected,booking=row?.jdPickup?.booking;
  if(!this.canAct()||this.data.management||!row||!booking?.canCancel||row.resolved)return;
  const epoch=this.epoch,token=this.token;
  this.setData({pickupSaving:true,pickupError:''});
  try{
   const yes=await new Promise<boolean>(resolve=>wx.showModal({title:'取消京东上门取件',content:'取消后可重新预约或选择自行寄回。',
      confirmText:'取消取件',cancelText:'保留预约',success:result=>resolve(result.confirm),fail:()=>resolve(false)}));
   if(!yes||!this.current(epoch,token)||this.data.selected?.id!==row.id||
      this.data.selected.jdPickup?.booking?.id!==booking.id)return;
   const result=await request<PickupBooking>({path:`/v1/me/aftersales/${row.id}/return-pickup/cancel`,
    method:'POST',data:{bookingId:booking.id}});
   if(!this.current(epoch,token))return;
   this.setData({pickupSaving:false,pickupOpen:false});
   await this.load();
   if(this.current()&&result.state==='booked')this.setData({pickupError:'暂未取消，可稍后重试。'});
  }catch(error){
   if(this.current(epoch,token)){
    this.setData({pickupSaving:false});
    await this.load();
    if(this.current())this.setData({pickupError:(error as {title?:string}).title??'京东进度暂未更新，请稍后核对。'});
   }
  }finally{if(this.current())this.setData({pickupSaving:false});}
 },
 copyCaseValue(target:CopyTarget,value:string){
  const caseId=this.data.selected?.id,epoch=this.epoch,token=this.token;
  if(!this.canAct()||!caseId||!value)return;
  const showLabel=(label:string)=>{
   if(!this.current(epoch,token)||this.data.selected?.id!==caseId)return;
   clearTimeout(this.copyTimers[target]);
   this.setData({['copyLabels.'+target]:label});
   this.copyTimers[target]=setTimeout(()=>{
    if(this.current()&&this.data.selected?.id===caseId)this.setData({['copyLabels.'+target]:''});
    delete this.copyTimers[target];
   },2200);
  };
  wx.setClipboardData({data:value,success:()=>{
   wx.hideToast();showLabel('已复制');
  },fail:()=>showLabel('重试')});
 },
 copyPickupWaybill(){this.copyCaseValue('pickup',this.data.selected?.jdPickup?.booking?.waybill??'');},
 copyReturnAddress(){
  const address=this.data.shipmentInstruction;
  if(address)this.copyCaseValue('address',[address.recipientName,address.phone,[address.region,address.address].filter(Boolean).join(' ')].join('\n'));
 },
 copyReturnTracking(){this.copyCaseValue('return',this.data.selected?.returnTracking??'');},
 chooseException(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.needsReconcile)return;
  const value=Number(e.detail.value);this.setData({exceptionIndex:Number.isInteger(value)&&value>=0&&value<=4?value:0});},
 chooseOrderItems(){if(!this.canAct()||this.data.management||!this.data.orderId||this.data.hasOpenCase||this.pending)return;
  const pages=typeof getCurrentPages==='function'?getCurrentPages():[];
  const previous=pages.length>1?pages[pages.length-2]:null;
  if(previous?.route==='pages/order-detail/index'&&(previous as any).data?.id===this.data.orderId){
   wx.navigateBack({delta:1,fail:()=>wx.redirectTo({url:`/pages/order-detail/index?id=${this.data.orderId}&aftersale=1`})});
  }else wx.redirectTo({url:`/pages/order-detail/index?id=${this.data.orderId}&aftersale=1`});
 },
 async submit(e?:WechatMiniprogram.TouchEvent){if(!this.canAct()||this.data.needsReconcile)return;
  const action=String(e?.currentTarget.dataset.action??''),row=this.data.selected;
  if(!this.pending){
   if(!row||!this.data.available.some(a=>a.action===action))return;
   const refundAction=action==='request_refund'||action==='approve_pending_refund';
   const directApproval=refundApprovalAction(row,this.data.capabilities)===action;
   if(action==='approve_pending_refund'&&!directApproval)return;
   const rejection=action==='reject'||action==='reject_pending_refund';
   const required=rejection||['provide_info','request_info','approve_refund_without_return'].includes(action);
   const entered=this.data.note.trim(),why=entered||(!required?(managementActions[action]??actions[action]??''):'');
   if(Array.from(why).length<3){this.setData({notice:'请填写至少 3 字的说明。'});return;}
   const issuesAddress=this.data.management&&['approve_return','send_return_instruction'].includes(action);
   const instruction=issuesAddress?{recipientName:this.data.recipientName.trim(),phone:this.data.returnPhone.trim(),
    region:this.data.returnRegion.trim(),address:this.data.returnAddress.trim(),instructions:this.data.returnInstructions.trim(),
    freightPayer:this.data.freightIndex===1?'merchant':'member'}:null;
   if(instruction&&(!instruction.recipientName||!/^\+?[0-9]+(?:-[0-9]+)*$/.test(instruction.phone)
      ||instruction.phone.replace(/\D/g,'').length<7||instruction.phone.replace(/\D/g,'').length>15||
      instruction.region.length<2||instruction.address.length<5||!this.data.freightIndex)){
    this.setData({notice:'请核对收件人、地址和联系电话。'});return;
   }
   // Inspection is an explicit fact, not a default or a selection from another case.
   if(action==='inspect_return'&&![1,2].includes(this.data.qualityIndex)){this.setData({notice:'请选择本次实际质检结果，再提交记录。'});return;}
   if(action==='approve_refund_without_return'&&(!this.data.exceptionIndex||!/^[A-Za-z0-9._:/-]{8,200}$/.test(this.data.exceptionEvidence.trim()))){
    this.setData({notice:'请选择无法寄回的情形，并填写可核对的物流或客服记录编号。'});return;}
   if(action==='resolve_old_route'&&!this.data.routeOutcomeIndex){this.setData({notice:'请选择实际处理结果。'});return;}
   if(['ship_return','report_old_route'].includes(action)&&!this.data.shipmentInstruction){this.setData({notice:'请先选择实际寄件时使用的退货指引。'});return;}
   if(action==='ship_return'&&(!this.data.carrier.trim()||!returnNumber.test(this.data.tracking.normalize('NFKC').trim()))){this.setData({mailError:!this.data.carrier.trim()?(this.data.carrierIndex===manualCarrierIndex?'填写快递公司':'选择快递公司'):'核对运单号，支持 6–64 位字母、数字或连字符'});return;}
   if(action==='report_old_route'&&this.data.shipmentInstruction!.version>=Number(row?.returnDestination?.version??0)){
    this.setData({notice:'请选择已使用的旧版有效退货指引；当前版本无需人工改址协助。'});return;}
   const data:Record<string,unknown>={action,expectedVersion:row.version,note:why,...(instruction?(action==='approve_return'?{returnInstruction:instruction}:instruction):{}),...(action==='request_refund'&&directApproval?{approveRefund:true}:{}),...(['ship_return','report_old_route'].includes(action)?{instructionVersion:this.data.shipmentInstruction!.version}:{}),...(action==='ship_return'?{carrier:this.data.carrier.trim(),tracking:this.data.tracking.normalize('NFKC').trim()}:{}),...(action==='inspect_return'?{qualityResult:this.data.qualityIndex===2?'unsellable':'sellable'}:{}),
     ...(action==='approve_refund_without_return'?{exceptionKind:['','lost_in_transit','item_missing','carrier_intercepted','return_impracticable'][this.data.exceptionIndex],evidenceReference:this.data.exceptionEvidence.trim()}:{})};
   if(action==='resolve_old_route')data.routeOutcome=['','carrier_contacted','rerouted','received'][this.data.routeOutcomeIndex];
   const epoch=this.epoch,token=this.token;this.setData({busy:true});
   const extra=['ship_return','report_old_route'].includes(action)?`实际使用第 ${this.data.shipmentInstruction!.version} 版指引。${this.data.shipmentInstruction!.version<Number(row?.returnDestination?.version??0)?'旧版地址将通知客服协助核对。':''}${action==='report_old_route'?'稍后可补充运单号。':''}\n`:
    action==='inspect_return'?`质检结果：${this.data.qualityOptions[this.data.qualityIndex]}。\n`:
    action==='resolve_old_route'?`处理结果：${this.data.routeOutcomeOptions[this.data.routeOutcomeIndex]}。\n`:
    action==='approve_refund_without_return'?`例外：${this.data.exceptionOptions[this.data.exceptionIndex]}。\n依据：${this.data.exceptionEvidence.trim()}。\n此操作不等于已退款。\n`:'';
   const yes=await new Promise<boolean>(resolve=>wx.showModal({title:this.data.available.find(item=>item.action===action)?.label??actions[action]!,
    content:refundAction?`订单 ${row.orderNumber||row.id}\n金额 ¥${centsToYuan(row.amountCents)}\n${directApproval?'同意后将提交原路退款，进度会自动更新。':'提交退款复核，核准后再原路退回。'}`:extra+(rejection?`拒绝说明\n${why}`:issuesAddress?'确认将此退货地址发送给买家？':'确认记录本次处理结果？'),
    confirmText:'确认提交',success:r=>resolve(r.confirm),fail:()=>resolve(false)}));
   if(!this.current(epoch,token)){if(this.visible&&epoch===this.epoch)this.deny();return;}this.setData({busy:false});if(!yes)return;
   const command=action==='approve_pending_refund'||action==='reject_pending_refund'
     ?pendingRefundDecision(row,action==='approve_pending_refund'?'approve':'reject',why)
     :{path:`${this.base()}/${row.id}/actions`,data};
   this.pending={key:clientOperationKey('aftersale'),...command,caseId:row.id,refundAction};
  }
  const pending=this.pending,epoch=this.epoch,token=this.token;this.setData({busy:true,locked:true,reconciliationReady:false,notice:''});
  try{const result=await request<Row>({path:pending.path,method:'POST',idempotencyKey:pending.key,data:pending.data,cacheTags:['orders','support']});if(!this.current(epoch,token))return;
   this.selection=pending.caseId;this.pending=null;this.setData({busy:false,locked:false,actionId:'',note:'',...emptyMail,mailOpen:false,qualityIndex:0,exceptionIndex:0,exceptionEvidence:'',notice:pending.refundAction?(result.refund?.reviewState==='requested'?'已提交退款审批。':'已同意，退款进度会自动更新。'):''});await this.load();
  }catch(error){if(this.current(epoch,token)){
   if([401,403].includes((error as any)?.status))this.deny();
   else if([400,404,409,422].includes((error as any)?.status)&&(error as any)?.code!=='TRANSACTION_OUTCOME_UNKNOWN'){
    // Even explicit rejection does not erase a previous uncertain attempt.
    this.setData({notice:(error as any)?.title??'请核对原案件后重试。',needsReconcile:true});this.pending=null;this.setData({locked:false});
   }else this.setData({notice:'提交结果还未确认。请核对售后记录，不要重复申请。'});
  }}finally{if(this.visible&&epoch===this.epoch){this.setData({busy:false});if(!this.current(epoch,token))this.deny();}}
 },
 async reconcile(){if(!this.canAct())return;if(!this.data.reconciliationReady){this.setData({notice:'请先核对原案件。'});return;}const epoch=this.epoch,token=this.token;this.setData({busy:true});
  const yes=await new Promise<boolean>(resolve=>wx.showModal({title:'核对原售后记录',content:'请查看原售后申请和处理记录。确认后将结束本页重试，不会撤回已提交的操作。',confirmText:'已核对',success:r=>resolve(r.confirm),fail:()=>resolve(false)}));
  if(this.current(epoch,token)){if(yes){this.pending=null;this.setData({needsReconcile:false,reconciliationReady:false,locked:false,note:'',...emptyMail,qualityIndex:0,notice:''});}this.setData({busy:false});}
 },
 selectStage(e:WechatMiniprogram.TouchEvent){if(!this.canAct()||this.pending||this.data.actionId)return;const stage=sectionTabValue(e,'stage');if(!stages.some(item=>item.value===stage)||stage===this.data.stage)return;this.attention='';this.selection='';this.setData({stage,attentionLabel:'',items:[],selected:null,nextCursor:null,coreReady:false,notice:''});void this.load();},
 prepareAction(e:WechatMiniprogram.TouchEvent){this.activateAction(String(e.currentTarget.dataset.action??''));},
 activateAction(action:string){if(!this.canAct()||this.pending||this.data.needsReconcile)return;const allowed=this.data.available.find(item=>item.action===action);if(!allowed)return;
  const row=this.data.selected,showAddress=['approve_return','send_return_instruction'].includes(action);
  const warehouse=showAddress?(row?.returnDestination??row?.defaultReturnWarehouse):null;
  this.setData({actionId:action,actionTitle:allowed.label,actionDirectRefund:row?refundApprovalAction(row,this.data.capabilities)===action:false,
    actionNoteRequired:['request_info','reject','reject_pending_refund','approve_refund_without_return'].includes(action),note:'',notice:'',qualityIndex:0,
    routeOutcomeIndex:0,exceptionIndex:0,exceptionEvidence:'',recipientName:warehouse?.recipientName??'',returnPhone:warehouse?.phone??'',
    returnRegion:warehouse?.region??'',returnAddress:warehouse?.address??'',returnInstructions:warehouse?.instructions??'',
    freightIndex:showAddress?(row?.merchantReturnFreight||warehouse?.freightPayer!=='member'?1:2):0});},
 closeAction(){if(this.data.busy||this.pending||this.data.locked)return;this.setData({actionId:'',note:'',notice:'',recipientName:'',returnPhone:'',returnRegion:'',returnAddress:'',returnInstructions:'',exceptionEvidence:''});},
 swallow(){},
 submitPrepared(){if(!this.data.actionId||!this.data.management)return;void this.submit({currentTarget:{dataset:{action:this.data.actionId}}} as unknown as WechatMiniprogram.TouchEvent);},
 chooseFreight(e:WechatMiniprogram.PickerChange){if(!this.canAct()||this.pending||this.data.selected?.merchantReturnFreight)return;const index=Number(e.detail.value);if(index===1||index===2)this.setData({freightIndex:index});},
 openOrder(){
  if(!this.canAct()||!this.data.selected||this.pending||this.data.management&&!this.data.canOrder)return;
  const route=this.data.management?'pages/management-order-detail/index':'pages/order-detail/index';
  const orderId=this.data.selected.orderId;
  const previous=getCurrentPages().slice(-2,-1)[0] as {route?:string;data?:{id?:string}}|undefined;
  if(previous?.route===route&&previous.data?.id===orderId){wx.navigateBack();return;}
  wx.navigateTo({url:`/${route}?id=${orderId}`});
 },
 openFinance(){if(!this.canAct()||!this.data.canFinance||this.pending)return;wx.navigateTo({url:'/pages/management-finance/index?section=issues'});},
 copyOrder(){this.copyCaseValue('order',this.data.selected?.orderNumber??'');},
 retry(){
  if(!this.visible||this.data.busy||this.data.loading)return;
  if(!this.data.management&&!historicalCommerceToken())clearAuthenticationRedirectSuppression();
  void this.load();
 },next(){if(this.canAct()&&!this.pending){this.selection='';void this.load(true);}},
 async openChat(){
  const selection=this.data.selected;
  if(!selection||!this.canAct()||this.pending)return;
  if(!this.data.management){
   if(!selection.supportConversationId&&!selection.pickupNeedsSupport)return;
   const previous=getCurrentPages().slice(-2,-1)[0] as {route?:string;aftersaleViewId?:string}|undefined;
   if(previous?.route==='pages/support/index'&&previous.aftersaleViewId===selection.id){wx.navigateBack();return;}
   wx.navigateTo({url:`/pages/support/index?orderId=${selection.orderId}&caseId=${selection.id}${selection.supportConversationId&&!historicalCommerceClosed()?'&aftersaleView=1':''}`});
   return;
  }
  if(!this.data.canChat||selection.resolved||selection.canReview===false)return;
  const epoch=this.epoch,token=this.token;this.setData({busy:true,notice:''});
  try{
   const contact=await aftersaleContact(selection.id);
   if(!this.current(epoch,token))return;
   if(contact.caseId!==selection.id||contact.orderId!==selection.orderId||!/^[0-9a-f-]{36}$/i.test(contact.conversationId))throw Error('Invalid support link');
   wx.navigateTo({url:`/pages/management-support-chat/index?id=${contact.conversationId}&caseId=${selection.id}`,
    fail:()=>{if(this.current(epoch,token))this.setData({notice:'暂时无法打开客服会话，请重试。'});}});
  }catch(error){if(this.current(epoch,token))this.setData({notice:(error as {title?:string}).title??'暂时无法打开客服会话，请重试。'});}
  finally{if(this.current(epoch,token))this.setData({busy:false});}
 },
 back(){if(this.data.busy||this.data.pickupSaving)return;if(this.selection&&this.openedFromList&&this.canAct()&&!this.pending){this.list();return;}wx.navigateBack({fail:()=>wx.redirectTo({url:this.data.management?'/pages/management/index':'/pages/orders/index'})});}
});
