import {carrierMark} from "../../services/carrier-mark";
import {dialCourier,sameWaybill,shipmentTracking} from "../../services/order-tracking";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { authorityProjection } from "../../services/authority";
import { watchSessionRejection, stopWatchingSessionRejection } from "../../services/session-rejection";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { centsToYuan } from "../../services/commerce";
import { orderThumbnail } from "../../services/catalog";
import { shipmentCarriers, matchShipmentCarrier, scanShipmentNumber, type ShipmentCarrier, clientOperationKey, orderLineSummary, orderPaymentReviewLabel, orderSkuLabel, type CommerceOrder, type ManagementOrderAddress, type NoCourierDelivery, type OrderShipment } from "../../services/orders";
import {managementOrder,managementShipment,dispatchShipment, reconcileShipment, type ShipmentDispatchInput, type ShipmentCorrection} from "./shipment";
import {beijingDateTimeLabel} from '../../services/business-time';
import { currentChromeStyle, shouldReduceMotion } from "../../services/layout";
import {cancelPageReads, pageRead} from "../../services/page-requests";
import { transientReadFailure } from "../../services/read-recovery";
import { nativeNetworkFailure } from "../../services/network-failure";
import { stopImageWait, waitImage } from "../../services/image-recovery";
import { downloadPrivateMedia, request } from "../../services/api";
import { aftersaleContact, aftersaleLabels, managementAftersaleActions, managementPrimaryActions, orderSupportImageIds, pendingRefundDecision, refundApprovalAction, type ManagementAftersaleAction, type OrderSupportImagePage, type RefundReviewCase } from "../../services/order-aftersale";
const labels:Record<string,string>={pending_payment:"待支付",cancelled:"已取消",expired:"已超时",paid:"支付已核验"};
const deliveryLabels:Record<string,string>={awaiting_dispatch:"待发货",not_ready:"尚不满足发货条件",shipped:"已交寄",delivered:"已签收",exception:"物流异常"};
const warehouseLabels={
 processing:["云仓处理中",""],
 review:["云仓待核对","请核对云仓原单，避免重复发货"],
 cancelled:["云仓已取消","请核实仓库是否已停止发货"],
 intercepted:["云仓已拦截",""]
} as const;
const emptyWarehouse={warehouseHint:"",warehouseRefundBlocked:false};
const interceptRequired="请先核实云仓已拦截，再同意退款。";
const orderIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const inlineActions = ['request_refund','approve_pending_refund','approve_return','reject','reject_pending_refund'];
const caseHeadlines:Record<string,string> = {
 need_info:"待补充资料",awaiting_instruction:"待发送退货地址",awaiting_return:"待买家寄回",
 return_in_transit:"退货运输中",return_received:"退货待质检",quality_checked:"退款待处理",
 refund_exception_approved:"退款待处理"
};
type DecisionAttempt = {key:string;caseId:string;subjectId:string;version:number;path:string;data:Record<string,unknown>;success:string;uncertain:boolean};
type CaseImage = {id:string;localPath:string;failed:boolean};
type CaseImageRead = {
 caseId:string;conversationId:string;generation:string;before:number|null;
 jobs:Map<string,()=>void>; attempts:Map<string,number>;
 failedRead?:{before:number|null;generation:string};
};
const emptyAftersale = {
 decision:"" as ManagementAftersaleAction|"",decisionLabel:"",decisionInline:false,decisionApprovesRefund:false,
 canReject:false,rejectAction:"",rejectLabel:"",canContact:false,caseType:"",caseHeadline:"",caseAmount:"",caseItems:"",caseReason:"",caseHint:"",caseError:""
};
const emptyForm=()=>({carrierCode:"",carrierName:"",trackingNumber:"",evidenceReference:""});
type DispatchScan={
 token:string; id:string; orderVersion:number; shipmentVersion:number|undefined; correcting:boolean;
 form:ReturnType<typeof emptyForm>; autoCarrier:boolean; manualCarrier:boolean; hidden:boolean; result?:{number:string;error?:string};
};
const refreshThreshold=56;
const refreshHandoffMs=200,refreshSpinMs=840,pullSampleMaxAgeMs=150;
type PullSample={angle:number;timeStamp:number|null;receivedAt:number;angularSpeed:number};
const idleOrderPull={pullPhase:"idle" as "idle"|"dragging"|"released",pullArmed:false,refreshAngle:0,releaseTurn:0,releaseEasing:"linear"};
function releaseMotion(angularSpeed:number){
 const startSpeed=Math.max(0,Math.min(1.25,angularSpeed));
 const spinSpeed=360/refreshSpinMs;
 const turn=(startSpeed+spinSpeed)*refreshHandoffMs/2;
 // Match both end velocities so the arrow continues into the waiting spin.
 const slopeScale=refreshHandoffMs/(3*turn);
 const startSlope=(startSpeed*slopeScale).toFixed(3);
 const endSlope=(1-spinSpeed*slopeScale).toFixed(3);
 return {releaseTurn:Number(turn.toFixed(2)),releaseEasing:"cubic-bezier(0.333, "+startSlope+", 0.667, "+endSlope+")"};
}
type ManagedShipment=OrderShipment&{scans:NonNullable<ReturnType<typeof shipmentTracking>>["events"];scansOpen:boolean;registeredLater:boolean};
type DeliveryAddress = NonNullable<Awaited<ReturnType<typeof managementShipment>>["deliveryAddress"]> & {region:string};
const noCourierOptions=[{method:"local_delivery",label:"同城配送"},{method:"pickup",label:"用户自提"}] as const;
function chooseNoCourierDelivery():Promise<NoCourierDelivery|null>{
 return new Promise((resolve,reject)=>wx.showActionSheet({itemList:noCourierOptions.map(option=>option.label),
  success:answer=>resolve(noCourierOptions[answer.tapIndex]?.method??null),
  fail:error=>{if(error.errMsg.includes("cancel"))resolve(null);else reject(error);}}));
}
Page({
  dismissNativeKeyboardOnTap,
 lastReadToken:"",lastRevision:-1,
 capabilities:[] as string[],
 refreshTimer:null as ReturnType<typeof setInterval>|null,
 refreshInFlight:null as Promise<void>|null,
 shipmentRead:0,warehouseConflict:false,
 pullRefreshAttempt:0,
 pullSample:null as PullSample|null,
 pendingDispatch:null as {key:string;input:ShipmentDispatchInput}|null,
 pendingShippingQuery:null as {key:string;evidence:string;correction?:ShipmentCorrection}|null,
 caseSnapshot:null as RefundReviewCase|null,
 caseImageRead:null as CaseImageRead|null,
 pendingDecision:null as DecisionAttempt|null,
 dispatchScan:null as DispatchScan|null,scanReady:true,
 data:{scanError:"",chromeStyle:currentChromeStyle(),refreshThreshold,refreshHandoffMs,refreshSpinMs,...idleOrderPull,refreshing:false,reducedMotion:false,id:"",order:null as any,shipment:null as ManagedShipment|null,shipmentLabel:"",shippedLabel:"",carrierMark:"",canReadShipment:false,canDispatch:false,canOpenAftersale:false,...emptyAftersale,
  ...emptyWarehouse,caseImages:[] as CaseImage[],caseImagesBusy:false,caseImagesMore:false,caseImagesError:false,caseImagePath:"",deliveryAddress:null as DeliveryAddress|null,
  decisionBusy:false,decisionRetry:false,decisionFeedback:"",shipmentLoading:false,shipmentError:"",carriers:[] as ShipmentCarrier[],carrierLabels:["请选择快递公司"],carrierIndex:0,carriersLoading:false,carriersError:"",carrierRecovery:false,dispatchBusy:false,dispatchRecovery:false,dispatchMessage:"",correcting:false,shippingQueryPending:false,autoCarrier:false,manualCarrier:false,carrierSuggestions:[] as ShipmentCarrier[],form:emptyForm(),loading:true,navigating:false,error:"",invalidId:false,pageAlive:true,epoch:0},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onLoad(query:Record<string,string|undefined>){const id=query.id??"";this.setData({id,invalidId:!orderIdPattern.test(id)});},
 async onShow(){
  this.data.pageAlive=true;this.setData({navigating:false,reducedMotion:shouldReduceMotion()});
  const load=this.load(),epoch=this.data.epoch;
  await load;
  if(this.data.pageAlive&&this.data.epoch===epoch){
   this.scanReady=true;
   this.applyScan();
  }
 },
 onHide(){
  this.data.pageAlive=false;
  this.scanReady=false;
  if(this.dispatchScan)this.dispatchScan.hidden=true;
  this.clearOrderView();
 },
 clearOrderView(){
  stopWatchingSessionRejection(this);
  if(this.refreshTimer!==null)clearInterval(this.refreshTimer);
  this.refreshTimer=null;this.refreshInFlight=null;this.pullRefreshAttempt+=1;this.pullSample=null;
  this.data.epoch+=1;this.pendingDispatch=null;this.capabilities=[];this.warehouseConflict=false;cancelPageReads(this);
  this.caseSnapshot=null;
  this.resetCaseImages();
  this.setData({carriers:[],carrierLabels:["请选择快递公司"],carrierIndex:0,carriersLoading:false,carriersError:"",carrierRecovery:false,order:null,shipment:null,deliveryAddress:null,
   ...emptyWarehouse,shipmentLabel:"",shippedLabel:"",carrierMark:"",scanError:"",loading:false,navigating:false,
   canReadShipment:false,canDispatch:false,canOpenAftersale:false,...emptyAftersale,decisionBusy:false,decisionRetry:false,decisionFeedback:"",
   form:emptyForm(),correcting:false,shippingQueryPending:false,autoCarrier:false,manualCarrier:false,carrierSuggestions:[],dispatchBusy:false,dispatchRecovery:false,dispatchMessage:"",shipmentLoading:false,shipmentError:"",refreshing:false,...idleOrderPull});
 },
 onUnload(){this.onHide();this.dispatchScan=null;this.pendingDecision=null;this.pendingShippingQuery=null;},
 revokeOrderAccess(epoch:number){
  if(!this.data.pageAlive||epoch!==this.data.epoch)return;
  this.clearOrderView();
  this.dispatchScan=null;this.pendingDecision=null;this.pendingShippingQuery=null;
  this.setData({error:"登录状态或订单权限已变化，请重新核验。"});
 },
 current(epoch:number,token:string){
  if(!this.data.pageAlive||this.data.epoch!==epoch||this.lastReadToken&&this.lastReadToken!==token)return false;
  if(token===getApp<IAppOption>().globalData.sessionToken&&(this.lastRevision<0||this.lastRevision===commerceContextRevision()))return true;
  if(this.lastReadToken===token)this.revokeOrderAccess(epoch);
  return false;
 },
 normalize(order:CommerceOrder<ManagementOrderAddress>){return {...order,statusLabel:order.aftersale?aftersaleLabels[order.aftersale.phase]:order.status==="paid"&&(order.refundedCents??0)>0?(order.refundedCents!>=order.totalCents?"已退款":"部分退款"):(orderPaymentReviewLabel(order)??labels[order.status]??order.status),totalYuan:centsToYuan(order.totalCents),creditYuan:centsToYuan(order.creditTenderCents),cashYuan:centsToYuan(order.cashPayableCents),createdLabel:beijingDateTimeLabel(order.createdAt),lines:order.lines.map(line=>({...line,skuLabel:orderSkuLabel(line),image:orderThumbnail(line.productCode,line.image,'/pages/management-order-detail/assets'),unitPriceYuan:centsToYuan(line.unitPriceCents),totalYuan:centsToYuan(line.totalCents)})),addressSummary:order.address?`${order.address.province}${order.address.city===order.address.province?'':order.address.city}${order.address.district}`:""};},
 async load(){
  if(this.data.dispatchBusy||this.data.decisionBusy)return;
  const epoch=++this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  const revision=commerceContextRevision();
  if(this.lastReadToken!==token||this.lastRevision!==revision){this.pendingDecision=null;this.pendingShippingQuery=null;this.dispatchScan=null;this.warehouseConflict=false;}
  this.lastReadToken=token;this.lastRevision=revision;
  watchSessionRejection(this,()=>this.revokeOrderAccess(epoch));
  this.pendingDispatch=null;this.capabilities=[];this.caseSnapshot=null;
  this.resetCaseImages();
  this.setData({carriersLoading:false,carriersError:"",carrierRecovery:false,order:null,shipment:null,shipmentLoading:false,deliveryAddress:null,canReadShipment:false,canDispatch:false,canOpenAftersale:false,...emptyAftersale,...emptyWarehouse,
   decisionRetry:false,decisionFeedback:"",scanError:"",correcting:false,autoCarrier:false,manualCarrier:false,form:emptyForm(),carrierSuggestions:[],shippingQueryPending:!!this.pendingShippingQuery,loading:true,error:"",shipmentError:"",dispatchRecovery:false,dispatchMessage:this.pendingShippingQuery?"上次查询结果待核对。":""});
  if(this.data.invalidId){if(this.current(epoch,token))this.setData({loading:false,error:"请从订单列表选择一笔订单。"});return;}
  try{
   const allowed=await authorityProjection(this);
   if(!this.current(epoch,token))return;
   if(!allowed?.capabilities.includes("commerce.order.read")){this.setData({loading:false,error:"当前账号没有订单查看权限。"});return;}
   const order=await managementOrder(this.data.id,this);
   if(!this.current(epoch,token))return;
   if(order.id!==this.data.id)throw Error("Invalid order details");
   this.capabilities=allowed.capabilities;
   const canReadShipment=allowed.capabilities.includes("commerce.fulfillment.manage");
   const caseId=order.aftersale?.caseId??order.aftersaleCaseId;
   const canOpenAftersale=Boolean(caseId)&&allowed.capabilities.some(capability=>
    ['commerce.aftersale.review','commerce.return.receive','commerce.return.inspect'].includes(capability));
   this.setData({order:this.normalize(order),canReadShipment,canDispatch:false,canOpenAftersale,loading:false,
    caseHint:caseId&&!canOpenAftersale?"请由售后管理员处理此申请。":""});
   await Promise.all([
    canReadShipment?this.readShipment(epoch,token):undefined,
    canOpenAftersale&&caseId?this.readAftersale(caseId,epoch,token):undefined
   ]);
   if(this.current(epoch,token)&&!this.refreshTimer)this.refreshTimer=setInterval(()=>void this.recheckOrder(),10_000);
  }catch(error){
   if(!this.current(epoch,token))return;
   if([401,403].includes((error as {status?:number})?.status??0))this.revokeOrderAccess(epoch);
   else this.setData({loading:false,error:(error as {title?:string}).title??"暂时无法查看订单详情，请重试或返回列表。"});
  }
 },
 canRefreshOrder(){
  return this.data.pageAlive&&!this.data.invalidId&&!this.data.loading&&!this.data.shipmentLoading&&!this.data.navigating
   &&!this.data.dispatchBusy&&!this.pendingDispatch&&!this.pendingShippingQuery&&!this.data.decisionBusy&&!this.pendingDecision;
 },
 beginOrderPull(event:{timeStamp?:number}){
  if(this.data.refreshing||!this.canRefreshOrder())return;
  this.pullSample={angle:0,timeStamp:event.timeStamp??null,receivedAt:Date.now(),angularSpeed:0};
 },
 onOrderPull(event:{detail?:{dy?:number};timeStamp?:number}){
  if(this.data.refreshing||!this.canRefreshOrder())return;
  const dy=event.detail?.dy;
  if(typeof dy!=="number"||!Number.isFinite(dy))return;
  const distance=Math.max(0,dy),pullArmed=distance>=refreshThreshold;
  const angle=this.data.reducedMotion?0:distance*180/refreshThreshold;
  const receivedAt=Date.now(),timeStamp=event.timeStamp??null;
  const previous=this.pullSample;
  const elapsed=previous?(timeStamp!==null&&previous.timeStamp!==null
   ?timeStamp-previous.timeStamp:receivedAt-previous.receivedAt):0;
  const angularSpeed=previous&&elapsed>0&&elapsed<=pullSampleMaxAgeMs?(angle-previous.angle)/elapsed:0;
  this.pullSample={angle,timeStamp,receivedAt,angularSpeed};
  const refreshAngle=Math.round(angle);
  if(this.data.pullPhase!=="dragging"||refreshAngle!==this.data.refreshAngle||pullArmed!==this.data.pullArmed){
   this.setData({pullPhase:"dragging",refreshAngle,pullArmed});
  }
 },
 resetOrderPull(){
  if(this.data.refreshing)return;
  this.pullSample=null;
  if(this.data.pullPhase!=="idle")this.setData(idleOrderPull);
 },
 async refreshOrder(event?:{timeStamp?:number}){
  if(!this.data.pageAlive||this.data.refreshing)return;
  const attempt=++this.pullRefreshAttempt;
  const sample=this.pullSample;
  const receivedAgo=sample?Date.now()-sample.receivedAt:Infinity;
  const sampleAge=sample?.timeStamp!=null&&event?.timeStamp!=null?event.timeStamp-sample.timeStamp:receivedAgo;
  const speed=sample&&sampleAge>=0&&sampleAge<=pullSampleMaxAgeMs&&receivedAgo<=pullSampleMaxAgeMs?sample.angularSpeed:0;
  this.pullSample=null;
  this.setData({refreshing:true,pullPhase:"released",pullArmed:true,...releaseMotion(speed)});
  try{
   await this.refreshInFlight;
   if(attempt!==this.pullRefreshAttempt||!this.canRefreshOrder())return;
   if(this.data.order&&this.current(this.data.epoch,this.lastReadToken))await this.recheckOrder(true);
   else await this.load();
  }finally{
   if(attempt===this.pullRefreshAttempt)this.setData({refreshing:false});
  }
 },
 async verifyDisplayedAccess(epoch:number,token:string,copy=false){
  try{
   const grant=await authorityProjection(this);
   if(!this.current(epoch,token))return false;
   const rights=grant?.capabilities;
   if(!Array.isArray(rights)||!rights.includes("commerce.order.read")
     ||this.data.canReadShipment&&!rights.includes("commerce.fulfillment.manage")){
    this.revokeOrderAccess(epoch);
    return false;
   }
   return true;
  }catch(error){
   if(!this.current(epoch,token))return false;
   if([401,403,404].includes((error as {status?:number})?.status??0))this.revokeOrderAccess(epoch);
   else if(copy)wx.showToast({title:"权限暂未确认，请重试",icon:"none"});
   return false;
  }
 },
 async recheckOrder(fromPull=false){
  const order=this.data.order,epoch=this.data.epoch,token=this.lastReadToken;
  if(!order||this.refreshInFlight||!this.current(epoch,token)||(!fromPull&&this.data.refreshing))return;
  const refresh=this.canRefreshOrder();
  // In transit the existing shipment read checks fulfillment access. Otherwise
  // check the lightweight projection without fetching the private address again.
  const verify=!fromPull&&this.data.canReadShipment&&(!refresh||!this.data.shipment?.id||this.data.shipment.receiptConfirmedAt);
  if(!refresh&&!verify)return;
  const read=(async()=>{
   if(verify&&!await this.verifyDisplayedAccess(epoch,token))return;
   if(refresh&&this.current(epoch,token)&&this.canRefreshOrder())await this.readOrderUpdate(order,epoch,token,fromPull);
  })();
  this.refreshInFlight=read;
  try{await read;}finally{if(this.refreshInFlight===read)this.refreshInFlight=null;}
 },
 async readOrderUpdate(order:CommerceOrder<ManagementOrderAddress>,epoch:number,token:string,fromPull:boolean){
  const current=()=>this.current(epoch,token)&&this.canRefreshOrder();
  try{
   if(fromPull){
    const {capabilities}=await authorityProjection(this);
    if(!current())return;
    if(!capabilities.includes("commerce.order.read")||capabilities.length!==this.capabilities.length
      ||capabilities.some(capability=>!this.capabilities.includes(capability))){await this.load();return;}
   }
   const latest=await managementOrder(this.data.id,this);
   if(!current())return;
   if(latest.id!==this.data.id||latest.version<order.version)throw Error("Invalid order refresh");
   if(latest.version!==order.version||latest.aftersale?.caseId!==order.aftersale?.caseId
     ||latest.aftersale?.phase!==order.aftersale?.phase||latest.aftersaleCaseId!==order.aftersaleCaseId
     ||latest.refundedCents!==order.refundedCents){await this.load();return;}
   // Warehouse ownership and interception change independently of the order version.
   const awaitingShipment=!this.data.shipment?.id&&latest.status==="paid"&&latest.transactionSourceKind==="verified_commerce";
   if(this.data.canReadShipment&&(fromPull||awaitingShipment||this.data.shipment?.id&&!this.data.shipment.receiptConfirmedAt)){
    const refreshed=await this.readShipment(epoch,token,true);
    if(!current())return;
    if(!refreshed)throw Error("Shipment refresh failed");
   }
   const caseId=latest.aftersale?.caseId??latest.aftersaleCaseId;
   if(caseId&&this.data.canOpenAftersale)await this.readAftersale(caseId,epoch,token);
  }catch(error){
   if(!this.current(epoch,token))return;
   if([401,403,404].includes((error as {status?:number})?.status??0))this.revokeOrderAccess(epoch);
   else if(fromPull&&current()&&this.data.order)wx.showToast({title:"订单暂未更新，请重试",icon:"none"});
  }
 },
 async readAftersale(caseId:string,epoch:number,token:string){
  if(!orderIdPattern.test(caseId))return;
  try{
   const row=await pageRead<RefundReviewCase>(this,{path:`/v1/management/aftersales/${caseId}`});
   if(!this.current(epoch,token))return;
   if(row.id!==caseId||row.orderId!==this.data.id)throw Error("Invalid aftersale details");
   const active=this.data.order?.aftersale?.caseId===row.id;
   const actions=active?managementAftersaleActions(row,this.capabilities):[];
   const primary=actions.find(item=>managementPrimaryActions.includes(item.action));
   const rejection=actions.find(item=>item.action==='reject'||item.action==='reject_pending_refund');
   const canReview=row.canReview!==false&&this.capabilities.includes('commerce.aftersale.review');
   const orderLines=(this.data.order?.lines??[]) as CommerceOrder['lines'];
   const caseLines=row.lines??[];
   const wholeOrder=caseLines.length===orderLines.length&&caseLines.every(line=>
    orderLines.some(item=>item.id===line.lineId&&item.quantity===line.quantity));
   this.caseSnapshot=row;
   if(this.pendingDecision&&this.pendingDecision.caseId!==row.id)this.pendingDecision=null;
   this.setData({
    decision:primary?.action??"",decisionLabel:primary?.label??"",decisionInline:inlineActions.includes(primary?.action??""),
    decisionApprovesRefund:primary?.action===refundApprovalAction(row,this.capabilities),
    canReject:Boolean(rejection),rejectAction:rejection?.action??"",rejectLabel:rejection?.label??"",
    caseType:row.kind==='return_refund'&&row.fulfillment?.state==='shipped'?'退货申请':'退款申请',
    caseHeadline:active?(row.state==='requested'
     ?(row.kind==='return_refund'&&row.fulfillment?.state==='shipped'?"退货待处理":"退款待处理")
     :caseHeadlines[row.state??""]??""):"",
    caseAmount:centsToYuan(row.amountCents??-1),caseItems:wholeOrder?"":caseLines.map(orderLineSummary).join("、"),caseReason:row.reason??"",
    caseHint:active&&row.canReview===false?"请由另一位售后管理员处理此申请。"
      :active&&row.refund?.reviewState==='requested'&&!primary?"待具备退款权限的管理员审批。"
      :active&&row.partialBeforeDispatch?"未发货订单需整单退款，请联系买家重新提交申请。"
      :active&&row.state==='awaiting_return'&&!primary?"待买家寄回商品。"
      :active&&row.refund?.submissionIssue==="balance_insufficient"?"微信商户余额不足，原退款尚未受理。":active&&row.refund?.reviewState==='approved'&&row.refund.requiresAttention?"退款待核对，请查看资金记录。"
      :active&&row.refund?.reviewState==='approved'&&this.data.order?.aftersale?.phase==='refunding'?"已同意退款，等待渠道确认。":"",
    canContact:canReview&&this.capabilities.includes('support.read')&&this.capabilities.includes('support.reply'),
    decisionRetry:Boolean(this.pendingDecision),caseError:""
   });
   const conversationId=row.supportConversationId??"";
   if(canReview&&this.capabilities.includes('support.read')&&orderIdPattern.test(conversationId)){
    if(this.caseImageRead?.caseId!==row.id||this.caseImageRead.conversationId!==conversationId){
     this.resetCaseImages();
     this.caseImageRead={caseId:row.id,conversationId,generation:"",before:null,jobs:new Map(),attempts:new Map()};
    }
    void this.loadCaseImages();
   }else if(this.caseImageRead)this.resetCaseImages();
  }catch(error){
   if(this.current(epoch,token)){
    const denied=[401,403].includes((error as {status?:number}).status??0);
    this.caseSnapshot=null;
    this.resetCaseImages();
    this.setData({...emptyAftersale,canOpenAftersale:!denied,decisionRetry:false,
     caseError:denied?"当前账号没有售后处理权限。":"暂时无法核对售后进度。"});
   }
  }
 },
 resetCaseImages(){
  if(this.caseImageRead)stopImageWait(this.caseImageRead);
  this.caseImageRead?.jobs.forEach(abort=>abort());
  this.caseImageRead=null;
  this.setData({caseImages:[],caseImagesBusy:false,caseImagesMore:false,caseImagesError:false,caseImagePath:""});
 },
 async loadCaseImages(older=false){
  const scope=this.caseImageRead,epoch=this.data.epoch,token=this.lastReadToken;
  if(!scope||this.data.caseImagesBusy||this.caseSnapshot?.id!==scope.caseId||!this.current(epoch,token))return;
  const before=older?scope.before:null;
  if(older&&!before)return;
  const owns=()=>this.current(epoch,token)&&this.caseImageRead===scope&&this.caseSnapshot?.id===scope.caseId;
  const path=`/v1/management/support/conversations/${scope.conversationId}/messages`;
  delete scope.failedRead;
  this.setData({caseImagesBusy:true,caseImagesError:false,caseImagePath:""});
  try{
   const page=await pageRead<OrderSupportImagePage>(this,{
    path:`${path}?limit=40${before?`&before=${before}`:""}`,
    cacheTags:["support"]
   });
   if(!owns())return;
   const ids=orderSupportImageIds(page,this.data.id,scope.conversationId);
   const generation=`${page.contextVersion}:${page.contextStartSequence}`;
   const changed=Boolean(scope.generation&&scope.generation!==generation);
   const known=changed?[]:this.data.caseImages;
   if(changed){stopImageWait(scope);scope.attempts.clear();scope.jobs.forEach(abort=>abort());scope.jobs.clear();}
   if(!scope.generation||changed||older)scope.before=page.olderCursor;
   scope.generation=generation;
   const existing=new Set(known.map(image=>image.id));
   const additions=ids.filter(id=>!existing.has(id)).map(id=>({id,localPath:"",failed:false}));
   this.setData({caseImages:older?[...additions,...known]:[...known,...additions],caseImagesMore:Boolean(scope.before)});
   for(const image of additions)this.loadCaseImage(image.id);
  }catch(error){
   if(!owns())return;
   if([401,403,404].includes((error as {status?:number}).status??0))this.resetCaseImages();
   else{
    if(transientReadFailure(error))scope.failedRead={before,generation:scope.generation};
    this.setData({caseImagesError:true,caseImagePath:scope.failedRead?path:""});
   }
  }finally{
   if(owns())this.setData({caseImagesBusy:false});
  }
 },
 moreCaseImages(){return this.loadCaseImages(true);},
 canRecoverImages(scope:CaseImageRead){
  return this.caseImageRead===scope&&this.caseSnapshot?.id===scope.caseId&&this.caseSnapshot.orderId===this.data.id&&
   this.caseSnapshot.supportConversationId===scope.conversationId&&this.data.canOpenAftersale&&this.capabilities.includes("support.read")&&
   !this.data.decisionBusy&&!this.data.decisionRetry&&!this.data.navigating&&!this.data.refreshing&&
   this.current(this.data.epoch,this.lastReadToken)&&getCurrentPages()?.slice(-1)[0]===this;
 },
 recoverCaseImages(){
  const scope=this.caseImageRead,failed=scope?.failedRead;
  if(!scope||!failed||!this.data.caseImagesError||scope.generation!==failed.generation||!this.canRecoverImages(scope))return;
  if(failed.before!==null&&scope.before!==failed.before)return;
  return this.loadCaseImages(failed.before!==null);
 },
 waitCaseImage(scope:CaseImageRead,id:string){
  const generation=scope.generation,attempt=scope.attempts.get(id)??0,epoch=this.data.epoch;
  if(attempt>=2)return;
  scope.attempts.set(id,attempt+1);
  waitImage(scope,id,attempt,()=>{
   if(epoch===this.data.epoch&&scope.generation===generation&&this.canRecoverImages(scope)&&
      this.data.caseImages.some(image=>image.id===id&&image.failed&&!image.localPath))this.loadCaseImage(id);
  });
 },
 caseImageFailed(event:WechatMiniprogram.CustomEvent){
  const scope=this.caseImageRead,{id,file}=event.currentTarget.dataset;
  if(!scope||!file||!this.canRecoverImages(scope))return;
  const index=this.data.caseImages.findIndex(image=>image.id===id&&image.localPath===file);
  if(index<0)return;
  scope.jobs.get(id)?.();scope.jobs.delete(id);
  this.setData({[`caseImages[${index}]`]:{id,localPath:"",failed:true}});
  this.waitCaseImage(scope,id);
 },
 loadCaseImage(id:string){
  const scope=this.caseImageRead,epoch=this.data.epoch,token=this.lastReadToken;
  if(!scope||!this.current(epoch,token)||scope.jobs.has(id)||!this.data.caseImages.some(image=>image.id===id))return;
  const generation=scope.generation;
  const job=downloadPrivateMedia(`/v1/management/support/conversations/${scope.conversationId}/media/${id}`);
  scope.jobs.set(id,job.abort);
  const owns=()=>this.current(epoch,token)&&this.caseImageRead===scope&&scope.generation===generation&&scope.jobs.get(id)===job.abort;
  const update=(localPath:string,failed:boolean)=>{
   const index=this.data.caseImages.findIndex(image=>image.id===id);
   if(index>=0)this.setData({[`caseImages[${index}]`]:{id,localPath,failed}});
  };
  // Keep the successful release handle until the case closes or its context changes.
  void job.promise.then(path=>{if(owns())update(path,false);else job.abort();},error=>{
   if(!owns())return;
   scope.jobs.delete(id);
   if(error?.status===401||error?.status===403){this.resetCaseImages();return;}
   update("",true);
   const cause=!error?.code&&!error?.status&&error?.errMsg?nativeNetworkFailure(error.errMsg):error;
   if(transientReadFailure(cause))this.waitCaseImage(scope,id);
  });
 },
 previewCaseImage(event:WechatMiniprogram.TouchEvent){
  const id=String(event.currentTarget.dataset.id??"");
  if(!this.caseImageRead||!this.current(this.data.epoch,this.lastReadToken))return;
  const image=this.data.caseImages.find(item=>item.id===id);
  if(image?.localPath)wx.previewImage({
   current:image.localPath,urls:this.data.caseImages.flatMap(item=>item.localPath?[item.localPath]:[])
  });
 },
 async decideAftersale(event:WechatMiniprogram.TouchEvent){
  const row=this.caseSnapshot,epoch=this.data.epoch,token=this.lastReadToken;
  const action=String(event.currentTarget.dataset.action??"");
  if(!row||row.orderId!==this.data.id||!this.current(epoch,token)||!this.data.canOpenAftersale
    ||this.data.navigating||this.data.dispatchBusy||this.data.decisionBusy||this.data.refreshing)return;
  if(this.pendingDecision&&(action||this.pendingDecision.caseId!==row.id))return;
  const option=managementAftersaleActions(row,this.capabilities).find(item=>item.action===action);
  if(!this.pendingDecision&&(!option||!inlineActions.includes(action)||this.data.order?.aftersale?.caseId!==row.id
    ||action!==this.data.decision&&action!==this.data.rejectAction||!Number.isSafeInteger(row.version)))return;
  this.setData({decisionBusy:true,decisionFeedback:""});
  try{
   if(!this.pendingDecision&&option){
    const rejection=action==='reject'||action==='reject_pending_refund';
    const refund=action==='request_refund'||action==='approve_pending_refund';
    if(refund&&(!Number.isSafeInteger(row.amountCents)||!row.amountCents||row.amountCents<1)){
     this.setData({decisionFeedback:"暂时无法确认退款金额，请稍后核对订单。"});
     return;
    }
    const direct=refundApprovalAction(row,this.capabilities)===action;
    const blocked=()=>direct&&(this.data.warehouseRefundBlocked||this.data.shipmentLoading||!!this.data.shipmentError);
    if(blocked())return;
    const title=option.label;
    const detail=refund?`退款金额 ¥${centsToYuan(row.amountCents??-1)}\n${direct?"退款将按原支付路径退回。":"提交后由退款审批人处理。"}`
      :"同意后可继续发送退货地址。";
    const answer=await wx.showModal(rejection?{
     title,editable:true,placeholderText:"填写拒绝原因",confirmText:"确认拒绝",confirmColor:"#9a3d55"
    }:{title,content:detail,confirmText:"确认"});
    if(!this.current(epoch,token)||this.caseSnapshot!==row||!answer.confirm||blocked())return;
    const why=rejection?(answer.content??"").trim():title;
    const size=Array.from(why).length;
    if(size<3||size>500){this.setData({decisionFeedback:"请填写 3 至 500 字的拒绝原因。"});return;}
    const review=action==='approve_pending_refund'||action==='reject_pending_refund';
    const command=review
     ?pendingRefundDecision(row,action==='approve_pending_refund'?'approve':'reject',why)
     :{path:`/v1/management/aftersales/${row.id}/actions`,
       data:{action,expectedVersion:row.version,note:why,...(action==='request_refund'&&direct?{approveRefund:true}:{})}};
    this.pendingDecision={...command,key:clientOperationKey("aftersale"),caseId:row.id,
     subjectId:review?row.refundRequestId!:row.id,version:command.data.expectedVersion!,uncertain:false,
     success:rejection?"已记录拒绝结果。":refund?(direct?"已同意退款，等待渠道确认。":"已提交退款复核。"):"已同意退货，请发送收件地址。"};
   }
   const attempt=this.pendingDecision;
   if(!attempt)return;
   const receipt=await request<{id:string;orderId:string;version:number}>({
    path:attempt.path,method:"POST",idempotencyKey:attempt.key,data:attempt.data,cacheTags:["orders","support"]
   });
   if(receipt?.id!==attempt.subjectId||receipt.orderId!==row.orderId||!Number.isSafeInteger(receipt.version)||receipt.version<=attempt.version)
    throw Error("Invalid aftersale receipt");
   if(this.pendingDecision===attempt)this.pendingDecision=null;
   if(!this.current(epoch,token))return;
   this.setData({decisionBusy:false,decisionRetry:false});
   const refreshEpoch=epoch+1;
   await this.load();
   if(this.current(refreshEpoch,token)&&this.data.order?.id===row.orderId)this.setData({decisionFeedback:attempt.success});
  }catch(error){
   if(!this.current(epoch,token))return;
   const issue=error as {status?:number;code?:string;title?:string};
   const attempt=this.pendingDecision;
   const gateDenied=issue.status===503&&/^FORMAL_(PAYMENT|COMMERCE)_/.test(issue.code??"");
   const known=issue.code!=="TRANSACTION_OUTCOME_UNKNOWN"&&[400,401,403,404,409,422].includes(issue.status??0);
   const intercept=issue.code==='WDT_INTERCEPT_REQUIRED';
   const stale=intercept||['VERSION_CONFLICT','REFUND_REQUEST_ALREADY_DECIDED'].includes(issue.code??'');
   if(attempt&&((gateDenied||known)&&!attempt.uncertain||stale)){
    this.pendingDecision=null;
    if(intercept)this.warehouseConflict=true;
    this.setData({decisionBusy:false,decisionRetry:false});
    const refreshEpoch=epoch+1;
    await this.load();
    if(this.current(refreshEpoch,token))this.setData({decisionFeedback:intercept?(this.data.warehouseHint?"":interceptRequired):gateDenied?"当前环境尚未获准执行此退款操作。":issue.title??"请查看最新售后状态。"});
   }else if(attempt){
    attempt.uncertain=true;
    this.setData({decisionRetry:true,decisionFeedback:"提交结果待确认。重试会沿用这次操作。"});
   }else this.setData({decisionFeedback:"暂时无法打开确认窗口，请重试。"});
  }finally{
   if(this.current(epoch,token))this.setData({decisionBusy:false});
  }
 },
 openAftersale(event?:WechatMiniprogram.TouchEvent){
  const caseId=this.data.order?.aftersale?.caseId??this.data.order?.aftersaleCaseId,token=getApp<IAppOption>().globalData.sessionToken;
  if(!this.data.canOpenAftersale||this.data.navigating||this.data.dispatchBusy||this.data.decisionBusy||this.lastReadToken!==token
    ||!this.current(this.data.epoch,token)||!orderIdPattern.test(caseId??""))return;
  const decision=event?.currentTarget.dataset.action??this.data.decision;
  if(decision&&decision!==this.data.decision&&decision!==this.data.rejectAction)return;
  const action=decision?`&action=${decision}`:"";
  this.setData({navigating:true});
  wx.navigateTo({url:`/pages/aftersale/index?mode=management&caseId=${caseId}${action}`,fail:()=>this.setData({navigating:false})});
 },
 async contactBuyer(){
  const epoch=this.data.epoch,token=this.lastReadToken,caseId=this.data.order?.aftersale?.caseId??this.data.order?.aftersaleCaseId;
  if(!this.data.canContact||!orderIdPattern.test(caseId??"")||this.data.navigating||this.data.dispatchBusy||this.data.decisionBusy||!this.current(epoch,token))return;
  this.setData({navigating:true,caseError:""});
  try{
   const contact=await aftersaleContact(caseId);
   if(!this.current(epoch,token))return;
   if(contact.caseId!==caseId||contact.orderId!==this.data.id||!orderIdPattern.test(contact.conversationId))throw Error("Invalid support link");
   wx.navigateTo({url:`/pages/management-support-chat/index?id=${contact.conversationId}&caseId=${caseId}`,
    fail:()=>{if(this.current(epoch,token))this.setData({navigating:false,caseError:"暂时无法打开客服会话，请重试。"});}});
  }catch(error){if(this.current(epoch,token))this.setData({navigating:false,caseError:(error as {title?:string}).title??"暂时无法打开客服会话，请重试。"});}
 },
 async readShipment(epoch:number,token:string,background=false){
  const read=++this.shipmentRead;
  if(!background)this.setData({shipmentLoading:true,shipmentError:"",deliveryAddress:null});
  try{const {deliveryAddress,deliveryEvents,...shipment}=await managementShipment(this.data.id,this,!background);if(!this.current(epoch,token)||!this.data.canReadShipment)return false;
   if(read!==this.shipmentRead||background&&this.pendingDispatch)return false;
   if(shipment.orderId!==this.data.id||!deliveryLabels[shipment.logisticsState])throw Error('Invalid shipment');
   const prior=this.data.shipment;
   if(shipment.id&&prior?.id===shipment.id&&(shipment.version??0)<(prior.version??0))return false;
   const timeline=shipmentTracking(shipment,deliveryEvents);
   const scans=timeline?.events??[];
   const registeredLater=!!shipment.shippedAt&&scans.some(scan=>scan.at<Date.parse(shipment.shippedAt!));
   const scansOpen=scans.length>1&&!!prior?.scansOpen&&sameWaybill(prior,shipment);
   const shippedLabel=shipment.shippedAt?beijingDateTimeLabel(shipment.shippedAt,'second'):'';
   // A conflict can arrive before the corresponding warehouse projection.
   if(shipment.id||shipment.warehouseState)this.warehouseConflict=false;
   const warehouse=!shipment.id&&(this.warehouseConflict||shipment.holdReason==="warehouse"||shipment.warehouseState)
    ?warehouseLabels[shipment.warehouseState??"review"]??warehouseLabels.review:null;
   const warehouseRefundBlocked=!!warehouse&&shipment.warehouseState!=="intercepted";
   const shipmentLabel=shipment.receiptConfirmedAt?"已完成"
    :warehouse?warehouse[0]
    :!shipment.id&&!this.data.order?.aftersale&&(this.data.order?.refundedCents??0)>0?"退款后暂停发货"
    :shipment.holdReason==='aftersale'?"售后处理中，暂停发货"
    :shipment.holdReason==='refund'?"退款处理中，暂停发货"
    :shipment.logisticsState==="shipped"&&timeline?.latestLabel==="已签收"?"已签收"
    :shipment.autoReceiptAt&&shipment.logisticsState==='shipped'?"已发货":deliveryLabels[shipment.logisticsState]??"状态待核对";
   const canDispatch=this.data.canReadShipment&&!this.data.order?.aftersale&&!shipment.holdReason&&!warehouse;
   const address=deliveryAddress?{...deliveryAddress,
    region:deliveryAddress.province+(deliveryAddress.city===deliveryAddress.province?'':deliveryAddress.city)+deliveryAddress.district}:null;
   if(warehouse){this.pendingDispatch=null;this.dispatchScan=null;}
   this.setData({shipment:{...shipment,scans,scansOpen,registeredLater},...(!background?{deliveryAddress:address}:{}),canDispatch,shippedLabel,shipmentLabel,shipmentError:"",
    warehouseHint:warehouse?.[1]??"",warehouseRefundBlocked,
    ...(warehouse?{form:emptyForm(),correcting:false,dispatchRecovery:false,dispatchMessage:"",scanError:"",carrierIndex:0,manualCarrier:false,autoCarrier:false,carrierSuggestions:[]}:{}),
    carrierMark:shipment.trackingNumber?carrierMark(shipment.carrierName,shipment.carrierCode):""});
   if((!background||!this.data.carriers.length)&&canDispatch&&shipment.logisticsState==="awaiting_dispatch"&&!this.data.order?.refundedCents&&this.data.order?.status==="paid"&&this.data.order.transactionSourceKind==="verified_commerce")void this.loadCarriers();
   if(shipment.id&&this.pendingDispatch){this.pendingDispatch=null;this.setData({form:emptyForm(),dispatchRecovery:false,dispatchMessage:"已核对到发货记录。"});}
   return true;
  }catch(error){if(this.current(epoch,token)){const status=(error as {status?:number}).status;
   const denied=status===401||status===403||status===404;
   if(denied)this.revokeOrderAccess(epoch);
   else if(!background)this.setData({...emptyWarehouse,shipment:null,deliveryAddress:null,canDispatch:false,shipmentError:(error as {title?:string}).title??"暂时无法核验履约状态，请稍后重试。"});}
   return false;
  }finally{if(!background&&this.current(epoch,token))this.setData({shipmentLoading:false});}
 },
 callCourier(event:WechatMiniprogram.TouchEvent){
  const {shipment,epoch,id}=this.data,token=this.lastReadToken;
  if(!shipment||!token||shipment.orderId!==id||shipment.holdReason)return;
  dialCourier(event.currentTarget.dataset.ref,shipment.scansOpen?shipment.scans:shipment.scans.slice(0,1),
   ()=>this.current(epoch,token)&&this.data.canReadShipment&&this.data.order?.id===id&&this.data.shipment===shipment
    &&!this.data.shipmentLoading&&!this.data.shipmentError&&!this.data.navigating&&!this.data.correcting
    &&!this.data.dispatchBusy&&!this.pendingDispatch&&!this.data.loading);
 },
 toggleManagedTracking(){
  const {shipment,epoch,canReadShipment,shipmentLoading}=this.data;
  if(!canReadShipment||shipmentLoading||!shipment||shipment.orderId!==this.data.id||shipment.scans.length<2||
    !this.current(epoch,this.lastReadToken))return;
  this.setData({shipment:{...shipment,scansOpen:!shipment.scansOpen}});
 },
 retryShipment(){
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  if(this.current(epoch,token)&&token===this.lastReadToken&&this.data.canReadShipment&&!this.data.shipmentLoading&&!this.data.dispatchBusy)
   return this.readShipment(epoch,token);
 },
 copyManagedNumber(){return this.copyManagedReference("number");},
 copyManagedWaybill(){return this.copyManagedReference("waybill");},
 copyDeliveryAddress(){return this.copyManagedReference("address");},
 async copyManagedReference(kind:"number"|"waybill"|"address"){
  const {id,epoch}=this.data,token=this.lastReadToken;
  const value=():string|undefined=>{
   const {order,shipment,deliveryAddress,canReadShipment,shipmentLoading,dispatchBusy}=this.data;
   if(!id||!token||!this.current(epoch,token)||this.data.id!==id||order?.id!==id||this.data.loading||this.data.refreshing)return;
   if(kind==="number")return order.orderNumber;
   if(!canReadShipment||shipmentLoading||dispatchBusy||shipment?.orderId!==id)return;
   if(kind==="waybill")return shipment.id?shipment.trackingNumber??undefined:undefined;
   if(deliveryAddress)return `${deliveryAddress.recipientName} ${deliveryAddress.phone}\n${deliveryAddress.region}${deliveryAddress.detail}`;
  };
  const data=value();
  if(typeof data!=="string"||!data.trim()||!await this.verifyDisplayedAccess(epoch,token,true)||data!==value())return;
  try{await wx.setClipboardData({data});}
  catch{if(this.current(epoch,token))wx.showToast({title:'复制未完成，请重试',icon:'none'});}
 },
 recoverCarriers(){
  const d=this.data;
  if(!d.carrierRecovery||!d.carriersError||d.manualCarrier||d.form.carrierName||d.form.carrierCode||d.carriers.length||
     d.dispatchBusy||d.refreshing||d.navigating||this.pendingDispatch||this.pendingShippingQuery||!d.canReadShipment||
     d.order?.id!==d.id||d.shipment?.orderId!==d.id||getCurrentPages()?.slice(-1)[0]!==this)return;
  return this.loadCarriers(true);
 },
 async loadCarriers(recovering=false){
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  if(!this.current(epoch,token)||token!==this.lastReadToken||!this.data.canDispatch||(!this.data.correcting&&this.data.shipment?.logisticsState!=="awaiting_dispatch")||this.data.carriersLoading)return;
  this.setData({carriersLoading:true,carrierRecovery:false,...(recovering?{}:{carriersError:""})});
  try{const result=await shipmentCarriers(this);
   if(!this.current(epoch,token)||!this.data.canDispatch)return;
   if(!Array.isArray(result.carriers)||!result.carriers.length||result.carriers.some(r=>!r||!r.id||!r.name))throw Error('CARRIER_LIST_INVALID');
   this.setData({carriersError:"",carriers:result.carriers,carrierLabels:["请选择快递公司",...result.carriers.map(r=>r.name)],carrierIndex:result.carriers.findIndex(r=>r.id===this.data.form.carrierCode)+1});
  }catch(error){if(this.current(epoch,token)){
   const denied=[401,403].includes((error as {status?:number})?.status??0);
   if(denied)this.revokeOrderAccess(epoch);
   else this.setData({carriers:[],carrierLabels:["请选择快递公司"],carrierIndex:0,carriersError:"快递列表暂未读取，可手动填写",carrierRecovery:transientReadFailure(error)});
  }}finally{if(this.current(epoch,token))this.setData({carriersLoading:false});}
 },
 toggleManualCarrier(){
  if(this.data.dispatchBusy||this.pendingDispatch||this.pendingShippingQuery||!this.data.canDispatch
   ||this.lastReadToken!==getApp<IAppOption>().globalData.sessionToken)return;
  this.setData({manualCarrier:!this.data.manualCarrier,autoCarrier:false,carrierIndex:0,carrierSuggestions:[],dispatchMessage:"",
   form:{...this.data.form,carrierCode:"",carrierName:""}});
 },
 selectCarrier(event:{detail:{value:string|number}}){
  if(this.data.dispatchBusy||this.pendingDispatch||this.pendingShippingQuery||!this.data.canDispatch||this.lastReadToken!==getApp<IAppOption>().globalData.sessionToken)return;
  const index=Number(event.detail.value),row=this.data.carriers[index-1];if(!Number.isSafeInteger(index)||!row)return;
  this.setData({carrierIndex:index,form:{...this.data.form,carrierCode:row.id,carrierName:row.name},autoCarrier:false,carrierSuggestions:[],dispatchMessage:"",scanError:""});
 },
 shipmentInput(event:WechatMiniprogram.Input){this.editShipmentField(event.currentTarget.dataset.field,event.detail.value);},
 shipmentFormInput(event:WechatMiniprogram.CustomEvent<{field:string;value:string}>){
  this.editShipmentField(event.detail.field,event.detail.value);
 },
 editShipmentField(rawField:string,rawValue:string){
  if(this.data.dispatchBusy||this.pendingDispatch||this.pendingShippingQuery||!this.data.canDispatch)return;
  if(!Object.prototype.hasOwnProperty.call(emptyForm(),rawField))return;
  const field=rawField as keyof ReturnType<typeof emptyForm>,value=rawValue.trim();
  if(field==="trackingNumber"){this.setTracking(value.normalize('NFKC'));return;}
  this.setData({form:{...this.data.form,[field]:field==='carrierCode'?value.normalize('NFKC').toUpperCase():value},dispatchMessage:"",...(field==='carrierCode'||field==='carrierName'?{autoCarrier:false,...(!this.data.carriers.length?{manualCarrier:true,carrierRecovery:false,carriersError:''}:{})}:{})});},
 setTracking(trackingNumber:string){
  const form={...this.data.form,trackingNumber};
  if(this.data.autoCarrier&&this.data.form.trackingNumber!==trackingNumber){
   form.carrierCode='';form.carrierName='';
   this.setData({autoCarrier:false,carrierIndex:0});
  }
  this.setData({form,carrierSuggestions:[],dispatchMessage:"",scanError:""});
 },

 async detectCarrier(){
  const trackingNumber=this.data.form.trackingNumber,epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  if(!/^[A-Za-z0-9-]{6,64}$/.test(trackingNumber)||this.data.manualCarrier||this.data.form.carrierCode||this.data.dispatchBusy||this.pendingDispatch||this.pendingShippingQuery||!this.data.canDispatch)return;
  const current=()=>this.current(epoch,token)&&this.data.canDispatch&&!this.data.manualCarrier&&!this.data.form.carrierCode&&this.data.form.trackingNumber===trackingNumber;
  try{
   const {available,ambiguous,candidates}=await matchShipmentCarrier(trackingNumber);
   if(!current())return;
   if(!available)return;
   const unique=!ambiguous&&candidates.length===1?candidates[0]:undefined;
   this.setData({carrierSuggestions:unique?[]:candidates,
    ...(unique?{autoCarrier:true,form:{...this.data.form,carrierCode:unique.id,carrierName:unique.name},carrierIndex:this.data.carriers.findIndex(x=>x.id===unique.id)+1}:{})});
  }catch{if(current())this.setData({carrierSuggestions:[]});}
 },
 selectSuggestion(event:WechatMiniprogram.CustomEvent<{id:string}>){
  const row=this.data.carrierSuggestions.find(c=>c.id===event.detail.id);
  if(!row||this.data.dispatchBusy||this.pendingShippingQuery||!this.data.canDispatch)return;
  this.setData({form:{...this.data.form,carrierCode:row.id,carrierName:row.name},autoCarrier:false,carrierIndex:this.data.carriers.findIndex(x=>x.id===row.id)+1,carrierSuggestions:[]});
 },
 async scanTracking(){
  const {id,order,shipment,form,correcting,autoCarrier,manualCarrier}=this.data;
  const token=getApp<IAppOption>().globalData.sessionToken;
  if(!order||!shipment||token!==this.lastReadToken||this.dispatchScan||!this.data.canDispatch
   ||this.data.dispatchBusy||this.pendingDispatch||this.pendingShippingQuery)return;
  const scan:DispatchScan={token,id,orderVersion:order.version,shipmentVersion:shipment.version,correcting,form,autoCarrier,manualCarrier,hidden:false};
  this.dispatchScan=scan;
  this.setData({scanError:""});
  try{scan.result={number:await scanShipmentNumber()};}
  catch(error){scan.result={number:"",error:(error as {title?:string}).title??"扫码未完成，请输入运单号。"};}
  if(this.dispatchScan===scan)this.applyScan();
 },
 applyScan(){
  const scan=this.dispatchScan;
  if(!scan?.result||!this.scanReady||!this.data.pageAlive)return;
  this.dispatchScan=null;
  const {order,shipment,canDispatch}=this.data;
  if(!order||!shipment||scan.token!==getApp<IAppOption>().globalData.sessionToken
   ||scan.id!==this.data.id||scan.orderVersion!==order.version||scan.shipmentVersion!==shipment.version
   ||!canDispatch||order.status!=="paid"||order.refundedCents||order.transactionSourceKind!=="verified_commerce"
   ||this.pendingShippingQuery||this.pendingDispatch||this.data.dispatchBusy)return;
  const eligible=scan.correcting
   ? shipment.logisticsState==="shipped"&&shipment.deliveryMethod==="express"&&!shipment.receiptConfirmedAt
   : shipment.logisticsState==="awaiting_dispatch";
  if(!eligible||(!scan.hidden&&scan.correcting!==this.data.correcting))return;
  if(scan.hidden){
   this.setData({form:scan.form,autoCarrier:scan.autoCarrier,manualCarrier:scan.manualCarrier,correcting:scan.correcting,
    carrierIndex:this.data.carriers.findIndex(carrier=>carrier.id===scan.form.carrierCode)+1});
   if(scan.correcting&&!this.data.carriers.length)void this.loadCarriers();
  }
  if(scan.result.error)this.setData({scanError:scan.result.error});
  if(scan.result.number){this.setTracking(scan.result.number);void this.detectCarrier();}
 },
 registerShipment(){return this.data.correcting?this.reconcile():this.submitShipment();},
 openCorrection(){
  const shipment=this.data.shipment;
  if(!this.data.canDispatch||this.data.dispatchBusy||this.pendingShippingQuery||this.data.order?.refundedCents||shipment?.deliveryMethod!=='express'||shipment.logisticsState!=='shipped'||shipment.receiptConfirmedAt)return;
  this.setData({correcting:true,autoCarrier:false,manualCarrier:false,carrierIndex:0,form:emptyForm(),carrierSuggestions:[],dispatchMessage:""});
  void this.loadCarriers();
 },
 closeCorrection(){if(!this.data.dispatchBusy&&!this.pendingShippingQuery)this.setData({correcting:false,autoCarrier:false,manualCarrier:false,form:emptyForm(),carrierSuggestions:[],dispatchMessage:""});},
 async reconcile(){
  if(this.data.refreshing)return;
  if(this.lastReadToken!==getApp<IAppOption>().globalData.sessionToken){await this.load();return;}
  const shipment=this.data.shipment;
  if(this.data.dispatchBusy||!this.data.pageAlive||!this.data.canReadShipment)return;
  let attempt=this.pendingShippingQuery;
  if(!attempt){
   const correcting=this.data.correcting;
   if(!this.data.canDispatch||!shipment||
     shipment.wechatSyncState!=="manual_review"&&(!correcting||shipment.wechatSyncState!=="synced"))return;
   const {carrierCode,carrierName,trackingNumber,evidenceReference}=this.data.form;
   if(correcting&&(!shipment.version||!/^[A-Z0-9_]{2,32}$/.test(carrierCode)||!carrierName||!/^[A-Za-z0-9-]{6,64}$/.test(trackingNumber))){
    this.setData({dispatchMessage:"请选择快递公司并填写更正后的运单号。"});return;
   }
   if(!/^[A-Za-z0-9._:-]{8,120}$/.test(evidenceReference)){this.setData({dispatchMessage:"请填写本次人工核对记录编号（8–120 位字母、数字或 . _ : -）。"});return;}
   attempt={key:clientOperationKey("shipping-query"),evidence:evidenceReference,
    ...(correcting?{correction:{shipmentVersion:shipment.version!,carrierCode,carrierName,trackingNumber}}:{})};
  }
  this.pendingShippingQuery=attempt;
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  this.setData({dispatchBusy:true,shippingQueryPending:true,dispatchMessage:""});
  try{
   const result=await reconcileShipment(this.data.id,attempt.evidence,attempt.key,attempt.correction);
   if(!this.current(epoch,token))return;
   this.pendingShippingQuery=null;
   this.setData({shippingQueryPending:false});
   if(attempt.correction){
    if(result.correctionRecorded)this.setData({correcting:false,autoCarrier:false,manualCarrier:false,form:emptyForm(),carrierSuggestions:[],dispatchMessage:"已核对微信并记录新运单。"});
    else this.setData({dispatchMessage:"微信记录尚未确认新运单，请在微信后台核对后重试。"});
   }else this.setData({dispatchMessage:result.state==="synced"?"已确认微信记录为同一包裹。":"微信尚未确认同一包裹，请核对平台原订单。"});
   await this.readShipment(epoch,token);
  }catch(error){if(this.current(epoch,token)){
   const status=(error as {status?:number}).status;
   if(status&&status<500){this.pendingShippingQuery=null;this.setData({shippingQueryPending:false});}
   if(status===401||status===403)this.revokeOrderAccess(epoch);
   else if(status===409){this.setData({correcting:false,dispatchMessage:(error as {title?:string}).title??"订单或运单状态已更新，请重新核对。"});await this.readShipment(epoch,token);}
   else this.setData({dispatchMessage:this.pendingShippingQuery?"查询结果待核对，重试会沿用原记录。":(error as {title?:string}).title??"暂时无法核对微信结果。"});
  }}finally{if(this.current(epoch,token))this.setData({dispatchBusy:false});}
 },
 submitShipment(){return this.submitDispatch('express');},
 submitWithoutLogistics(){return this.submitDispatch('no-courier');},
 async submitDispatch(mode:'express'|'no-courier'){
  if(this.data.refreshing)return;
  if(this.lastReadToken!==getApp<IAppOption>().globalData.sessionToken){await this.load();return;}
  const order=this.data.order;
  if(this.data.dispatchBusy||this.data.shipmentLoading||!this.data.pageAlive||!this.data.canDispatch||!order||order.status!=="paid"||order.refundedCents||order.transactionSourceKind!=="verified_commerce"||this.data.shipment?.logisticsState!=="awaiting_dispatch"||mode==='no-courier'&&this.pendingDispatch)return;
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken,form=this.data.form;
  if(!this.pendingDispatch&&mode==='express'&&(!/^[A-Z0-9_]{2,32}$/.test(form.carrierCode)
    ||!form.carrierName||form.carrierName.length>80||!/^[A-Za-z0-9-]{6,64}$/.test(form.trackingNumber))){
   this.setData({dispatchMessage:"请选择快递公司并填写实际运单号。"});return;
  }
  this.setData({dispatchBusy:true,dispatchMessage:""});
  try{
   if(!this.pendingDispatch){
    const method=mode==='no-courier'?await chooseNoCourierDelivery():null;
    if(!this.current(epoch,token)||!this.data.canDispatch||this.data.shipment?.logisticsState!=="awaiting_dispatch"||mode==='no-courier'&&!method)return;
    const title=method==='pickup'?"确认买家已取货":method==='local_delivery'?"确认同城配送已完成":"确认已交付快递";
    const content=method?`订单 ${order.orderNumber}\n发货满 7 天后自动确认收货，有退款或售后时暂停。`
      :`订单 ${order.orderNumber}\n${form.carrierName} · ${form.trackingNumber}\n确认后自动记录当前交寄时间。`;
    const decision=await new Promise<WechatMiniprogram.ShowModalSuccessCallbackResult>((resolve,reject)=>wx.showModal({
     title,content,confirmText:"登记发货",success:resolve,fail:reject}));
    if(!this.current(epoch,token)||!this.data.canDispatch||this.data.shipment?.logisticsState!=="awaiting_dispatch"||!decision.confirm)return;
    const key=clientOperationKey("shipment"),evidence={evidenceReference:`dispatch:${key}`,expectedOrderVersion:order.version};
    const input:ShipmentDispatchInput=method?{deliveryMethod:method,...evidence}
      :{carrierCode:form.carrierCode,carrierName:form.carrierName,trackingNumber:form.trackingNumber,...evidence};
    this.pendingDispatch={key,input};
   }
   await dispatchShipment(this.data.id,this.pendingDispatch.input,this.pendingDispatch.key);
   if(!this.current(epoch,token))return;
   this.pendingDispatch=null;this.setData({form:emptyForm(),dispatchRecovery:false,dispatchMessage:"发货记录已保存。"});
   await this.readShipment(epoch,token);
  }catch(error){if(this.current(epoch,token)){
   const problem=error as {status?:number;code?:string;title?:string};
   if(!this.pendingDispatch){this.setData({dispatchMessage:'确认窗口暂时无法打开，已保留待填写的信息。'});}
   else if(problem.status===401||problem.status===403)this.revokeOrderAccess(epoch);
   else if(problem.status===422){this.pendingDispatch=null;this.setData({dispatchRecovery:false,dispatchMessage:problem.title??"发货信息未通过校验，请核对后重试。"});}
   else if(problem.status===409){
    const owned=problem.code==="WDT_DISPATCH_OWNED";
    if(owned)this.warehouseConflict=true;
    this.setData({dispatchBusy:false});await this.load();
    if(!owned&&this.current(epoch+1,token)&&this.data.order)this.setData({dispatchMessage:problem.title??'订单状态已变化，请核对最新记录。'});
   }
   else{this.setData({dispatchRecovery:true,dispatchMessage:"登记结果待核对，重试会沿用原发货记录。"});await this.readShipment(epoch,token);}
  }}finally{if(this.current(epoch,token))this.setData({dispatchBusy:false});}
 },
 back(){if(this.data.navigating)return;this.setData({navigating:true});wx.navigateBack({fail:()=>wx.redirectTo({url:"/pages/management-orders/index"})});}
});
