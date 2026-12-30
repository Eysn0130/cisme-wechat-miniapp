import {fulfillmentOptions,allOrderMonths,orderMonths,timelineQuery,orderDay,legacyGross,officerOrderFacts,officerProfit,officerSupplement} from '../../services/sharing-officer';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {officerRewardOffers,prepareOfficerRewardShare,type OfficerRewardOffers} from '../../services/rewards';
import {prepareRewardDetailImages} from '../../services/reward-images';
import {clientOperationKey} from '../../services/orders';
import {requireMemberAccess,request} from '../../services/api';
import {watchSessionRejection,stopWatchingSessionRejection} from '../../services/session-rejection';
import {currentChromeStyle,shouldReduceMotion} from '../../services/layout';
import {cancelPageReads} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {catalogList} from '../../services/commerce';
import {catalogEdition,catalogShareCover,catalogSkuLabel,nativeCatalogImage,orderThumbnail} from '../../services/catalog';
import {approvedCommerceContent} from '../../services/commerce-content';
import {sectionTabValue} from '../../services/section-tabs';
import {beginQualificationPurchase,consumeQualificationReturn,discardQualificationPurchase,qualificationItem,qualificationPurchaseQuery} from '../../services/sharing-qualification-purchase';
import {officerRead,officerCommand,officerPending,resolveOfficerPending,officerMoney,officerDate,officerError,officerLabels,officerHistoryRow,officerOrderStatus,type OfficerPending} from '../../services/sharing-officer';
import {identityLabel,memberIdentityBadge} from '../../services/display-identity';
import {localMemberAvatar} from '../../services/member-avatar';

const tabs=[{id:'overview',label:'推广'},{id:'orders',label:'推广订单'},{id:'customers',label:'我的客户'}];
type SharedProfile={
 cardNumber?:string|null;
 nickname?:string|null;
 avatar?:string|null;
 avatarRevision?:string|null;
 displayIdentity?:string|null;
};
async function profileRow(profile:SharedProfile|null|undefined,placeholder:string){
 const card=profile?.cardNumber?'No.'+profile.cardNumber:'';
 const name=profile?.nickname?.trim()||card;
 if(!name)return {name:placeholder,card,avatar:'',badge:'',badgeLabel:''};
 const badge=memberIdentityBadge(profile?.displayIdentity);
 return {name,card,badge,badgeLabel:identityLabel(badge),avatar:await localMemberAvatar(profile?.avatar,profile?.avatarRevision)};
}
type CustomerRecord={id:string;effectiveAt:string;profile:SharedProfile|null;lastLoginAt:string|null;lastPaidAt:string|null;lastOrderedAt:string|null;paidCents:number;quantity:number;refundCents:number};
async function customerRow(row:CustomerRecord){
 const ordered=officerDate(row.lastOrderedAt);
 return {id:row.id,ordered,day:ordered.slice(0,10),effectiveDate:officerDate(row.effectiveAt).slice(0,10),profile:await profileRow(row.profile,'会员资料暂不可用'),
  login:officerDate(row.lastLoginAt)||'暂无记录',recent:officerDate(row.lastPaidAt)||'暂无购买',
  quantity:row.quantity,paid:officerMoney(row.paidCents),refunded:row.refundCents?officerMoney(row.refundCents):''};
}
type PurchasedLine={lineNumber:number;productName:string;productCode:string|null;productImage:string|null;
 skuLabel:string;quantity:number;unitPriceCents:number};
type PurchasedOrder={id:string;orderedAt:string;paidAt:string;paidCents:number;refundCents:number;lines:PurchasedLine[]};
function purchaseRow(r:PurchasedOrder){
 const ordered=officerDate(r.orderedAt),paidAt=officerDate(r.paidAt),day=ordered.slice(0,10);
 return {id:r.id,ordered,paidAt,day,orderTime:ordered.slice(11),paymentTime:paidAt.slice(0,10)===day?paidAt.slice(11):paidAt,
  paid:officerMoney(r.paidCents),refund:r.refundCents?officerMoney(r.refundCents):'',
  lines:r.lines.map(line=>({key:line.lineNumber,name:line.productName,code:line.productCode,
   variant:catalogSkuLabel(line.productName,line.skuLabel),quantity:line.quantity,unit:officerMoney(line.unitPriceCents),
   image:catalogEdition(line.productCode)?orderThumbnail(line.productCode,null,""):catalogShareCover(nativeCatalogImage(line.productImage),'/pages/sharing-officer/assets')}))};
}
type AgreementIdentity={version:string;digest:string;effectiveOn:string};
type AgreementDocument=Omit<AgreementIdentity,'effectiveOn'>&{
 effectiveOn:string|null;title:string;brand:string;subtitle:string;tagline:string[];draftNotice:string;parties:string[];
 introduction:string;sections:{heading:string;paragraphs:{kind:'paragraph'|'bullet'|'subheading';text:string}[]}[];closing:string[];
};
type QualificationMotion=''|'entry'|'achieved';
const reviewCheckIntervalMs=8_000;
const reviewApprovalMs=760;
const agreementReset={doc:null as AgreementDocument|null,agreementOpen:false,agreementClosing:false,agreementSeconds:10,agreementAtEnd:false,agreementReady:false,agreementReduced:false};
function sameAgreement(agreement:AgreementDocument|null,confirmation:AgreementIdentity|null) {
 return !!agreement?.effectiveOn&&!!confirmation&&agreement.version===confirmation.version&&agreement.digest===confirmation.digest&&agreement.effectiveOn===confirmation.effectiveOn;
}
function readableAgreement(value:AgreementDocument|undefined,profit:boolean):AgreementDocument|null{
 if(profit&&value?.version!=='V2.0.4')return null;
 return value?.title&&value.version&&value.digest&&Array.isArray(value.sections)&&value.sections.length&&
  value.sections.every(section=>section?.heading&&Array.isArray(section.paragraphs)&&section.paragraphs.length&&
   section.paragraphs.every(paragraph=>typeof paragraph?.text==='string'&&paragraph.text.trim()))
  ?value:null;
}
async function orderRow(r:any,wallet:any){
 const orderedAt=officerDate(r.orderedAt);
 const buyer=await profileRow(r.buyer,r.attributionReviewPending?'归属待核':'会员资料暂不可用');
 return {...orderAmounts(r,wallet),buyer,orderedAt,day:orderedAt.slice(0,10),time:orderedAt.slice(11)};
}
const profitIntervals=[5_000,10_000,20_000,30_000,60_000];
function awaitingProfit(row:any){
 return !!row?.profit&&!row.profit.review&&!row.profit.closed&&!row.profit.paidAt&&
  (row.profit.waiting||row.profit.awaiting||row.profitSharing?.state==='processing');
}
function canRequestProfit(row:any){
 const split=row?.profitSharing;
 return split?.canRequest===true&&split.requested!==true&&split.channel==='profit_sharing'&&split.state==='waiting'&&!split.paidAt&&
  row.profit?.waiting===true&&split.netCents>0&&row.orderStatus==='paid'&&!row.disputed&&!row.attributionReviewPending&&!row.legacyWechatPending&&
  !['unshipped','shipped'].includes(row.fulfillmentState);
}
function unrequestedLabel(row:any,detail:boolean,wallet:any){
 const split=row.profitSharing;
 if(row.disputed||row.attributionReviewPending)return '提取暂停';
 if(detail&&canRequestProfit(row))return '可提取';
 if(['unshipped','shipped'].includes(row.fulfillmentState))return '待买家确认收货';
 if(row.waitEnd&&Date.parse(row.eligibleAt)>Date.now())return '等待期内';
 if(row.profit.transfer){
  if(!row.receipt||!wallet.supplement)return '待核对';
  if(wallet.supplement.consentRequired)return '待确认协议';
  return row.availableCents>0?'补发待申请':'待解冻';
 }
 if(wallet.profitConsentRequired)return '待确认协议';
 if(detail&&split.canRequest===false)return '暂不可提取';
 if(!detail&&row.fulfillmentState==='received')return '查看提取条件';
 return '未申请';
}
function claims(source:any){
 const unified='earningsClaimableCount' in source;
 const n=unified?source.earningsClaimableCount:source.policy?.wechatProfitSharing===true&&source.claimableCount;
 return {unified,claimableCount:Number.isSafeInteger(n)&&n>0?n:0};
}
function walletAmounts(values:Record<string,number>){
 const metrics:Record<string,string>={};
 for(const key of Object.keys(values))metrics[key]=officerMoney(values[key]);
 metrics.pendingDisplay=officerMoney(Number.isSafeInteger(values.pendingCents)?(values.pendingCents??0)+(values.attributionReviewCents??0):null);
 return metrics;
}
function orderAmounts(r:any,wallet:any,detail=false){
 const available=r.availableCents??0;
 const profit=officerProfit(r.profitSharing);
 const label=officerOrderStatus(r),facts=officerOrderFacts(r);
 const split=r.profitSharing;
 const row={...r,...facts,profit,legacyGross:legacyGross(r),cash:officerMoney(facts.retained),
  receive:detail&&!!profit?.awaiting&&split.canConfirm===true&&!r.disputed,
  requestDeadline:'',
  extra:label!==facts.stage&&label!==profit?.label&&label!=='待核对'&&!r.attributionReviewPending?label:'',
  refund:officerMoney(r.refundedMerchandiseCents),attributionEstimate:officerMoney(r.attributionReviewCents),
  pending:officerMoney((r.pendingCents??0)+(r.attributionReviewCents??0)),
  available:officerMoney(available),
  recovery:officerMoney(r.outstandingRecoveryCents),
  recoveryCash:officerMoney(r.recoveryCashCents),recoveryTax:officerMoney(r.recoveryTaxCents),
  rate:(r.basisPoints/100).toFixed(2).replace(/\.00$/,''),label,
  image:orderThumbnail(r.productCode,r.productImage,'/pages/sharing-officer/assets'),variant:catalogSkuLabel(r.productName,r.skuLabel)};
 if(detail&&canRequestProfit(row)&&typeof split.requestDeadline==='string')row.requestDeadline=officerDate(split.requestDeadline);
 if(profit?.waiting&&!split.requested&&split.netCents>0){
  profit.label=unrequestedLabel(row,detail,wallet);
  if(profit.label==='待买家确认收货'&&r.fulfillmentState==='shipped')row.stage='';
 }
 return row;
}
function updatedOrder(selected:any,order:any,wallet:any){
 const {buyer,orderedAt,day,time,group}=selected;
 return {...orderAmounts(order,wallet,true),buyer,orderedAt,day,time,group};
}
const giftClear={giftActivities:[] as OfficerRewardOffers['activities'],giftActivityId:'',giftActivityTitle:'',giftActivityIndex:0,giftBundles:[] as any[],giftShare:null as any,giftShareBusy:false,giftError:'',giftAvailable:false,detailBusy:false};
const noProfitRequest={requestableOrder:'',requestNotice:'',historyOpen:false};
const emptyRecords={...noProfitRequest,items:[] as any[],nextCursor:null as string|null,hasMore:false,selected:null as any,history:[] as any[],historyCursor:null as string|null,historyMore:false,historyLoading:false};
const cleared={...giftClear,tab:'overview',tabs,orderMonth:null as string|null,monthOptions:[allOrderMonths],monthIndex:0,fulfillmentIndex:0,memberId:'',wallet:null as any,metrics:{} as Record<string,string>,...emptyRecords,products:[] as any[],productCursor:null as string|null,moreProducts:false,pending:null as OfficerPending|null,preview:null as any,assets:null as any,share:null as any,sheet:'',note:'',code:'',error:'',agreement:null as AgreementDocument|null,other:null as AgreementDocument|null,confirmingProfit:false,canConfirm:false,agreementChecked:false,qualificationMotion:'' as QualificationMotion,qualificationPurchaseNeeded:false,qualificationOpening:false,reviewMotion:false,reviewApproved:false,...agreementReset};
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,session:'',context:0,qrPath:'',
 qualificationKey:'',
 resumePurchases:'',purchaseAttempt:0,
 resumeOrder:'',receiptCheck:'',checkUntil:0,historyAttempt:0,profitChecks:0,profitCycle:0,
 profitTimer:null as ReturnType<typeof setTimeout>|null,
 reviewTimer:null as ReturnType<typeof setTimeout>|null,
 reviewApprovalTimer:null as ReturnType<typeof setTimeout>|null,
 reviewFailures:0,
 endCheck:null as ReturnType<typeof setTimeout>|null,
 agreementConsent:null as AgreementIdentity|null,agreementDeadline:0,agreementTick:null as ReturnType<typeof setInterval>|null,agreementExit:null as ReturnType<typeof setTimeout>|null,
 data:{rulesOpen:false,requestingAll:false,...cleared,agreementAttempt:0,chromeStyle:currentChromeStyle(),fulfillmentOptions,referrerOnly:false,loading:true,busy:false,stateLabel:'',hasDashboard:false,giftMode:false},
 onLoad(query:Record<string,string>){this.alive=true;this.setData({referrerOnly:query.mode==='referrer',giftMode:query.mode==='gift'});},
 onShow(){
  wx.hideShareMenu();
  if(this.visible&&this.data.sheet==='detail'&&this.data.selected){
   this.resumeOrder=this.data.selected.id;
   this.stopProfitPolling();
   this.setData({...emptyRecords,sheet:'',busy:false});
  }
  this.receiptCheck='';
  this.visible=true;
  this.epoch++;
  this.reviewFailures=0;
  const session=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();
  if(session!==this.session||context!==this.context){
   this.resumePurchases='';
   this.resumeOrder='';
   this.stopAgreementTimers();
   this.agreementConsent=null;
   discardQualificationPurchase(this.qualificationKey);
   this.qualificationKey='';
   this.setData({...cleared,rulesOpen:false});
  }
  this.session=session;
  this.context=context;
  watchSessionRejection(this,token=>{
   if(!this.alive||!this.visible||token!==this.session)return;
   this.stopVisibleWork();
   this.resumeOrder='';this.resumePurchases='';this.receiptCheck='';
   this.session='';
   discardQualificationPurchase(this.qualificationKey);this.qualificationKey='';
   this.setData({...cleared,rulesOpen:false,requestingAll:false,loading:false,busy:false,detailBusy:false,
    stateLabel:'',hasDashboard:false,error:'登录已失效，请重新登录'});
  });
  const resumingReview=this.isReviewPending();
  this.setData({reviewMotion:!shouldReduceMotion(),...(resumingReview?{loading:false,busy:false,error:''}:{})});
  if(requireMemberAccess())void this.load(false,resumingReview);
 },
 stopVisibleWork(){
  wx.hideShareMenu();
  stopWatchingSessionRejection(this);
  this.epoch++;
  this.stopProfitPolling();
  this.stopReviewPolling();
  this.stopReviewApproval();
  cancelPageReads(this);
  this.cleanupQr();
  this.stopAgreementTimers();
  this.agreementConsent=null;
 },
 onHide(){
  this.visible=false;
  if(this.data.sheet==='detail'&&this.data.selected)this.resumeOrder=this.data.selected.id;
  this.stopVisibleWork();
  this.setData({requestingAll:false,...(this.data.wallet?{wallet:{...this.data.wallet,claimableCount:0,supplement:null}}:{})});
  this.setData({...emptyRecords,sheet:'',busy:false,assets:null,giftShare:null,giftShareBusy:false,detailBusy:false,agreementChecked:false,qualificationMotion:'',qualificationOpening:false,reviewMotion:false,reviewApproved:false,...agreementReset});
 },
 onUnload(){this.onHide();this.resumeOrder='';discardQualificationPurchase(this.qualificationKey);this.alive=false;this.setData({...cleared});},
 onResize(){
  const attempt=this.data.agreementAttempt;
  this.setData({chromeStyle:currentChromeStyle()},()=>this.measureAgreementEnd(attempt));
 },
 current(epoch?:number){return this.alive&&this.visible&&(epoch===undefined||epoch===this.epoch)&&this.session===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 isReviewPending(){return !this.data.giftMode&&!this.data.referrerOnly&&this.data.wallet?.officer?.state==='pending';},
 stopReviewPolling(){
  if(this.reviewTimer!==null)clearTimeout(this.reviewTimer);
  this.reviewTimer=null;
 },
 scheduleReviewPolling(){
  if(!this.current()||!this.isReviewPending()||this.reviewTimer!==null)return;
  this.reviewTimer=setTimeout(()=>{
   this.reviewTimer=null;
   if(!this.current()||!this.isReviewPending())return;
   if(this.data.loading||this.data.busy||this.data.sheet){this.scheduleReviewPolling();return;}
   void this.load(false,true);
  },reviewCheckIntervalMs*2**this.reviewFailures);
 },
 stopReviewApproval(){
  if(this.reviewApprovalTimer!==null)clearTimeout(this.reviewApprovalTimer);
  this.reviewApprovalTimer=null;
 },
 async load(more=false,syncReview=false){
  if(!this.current())return;
  const epoch=syncReview?this.epoch:++this.epoch;
  const previous=this.data.wallet,previousTab=this.data.tab,previousMonth=this.data.monthOptions[this.data.monthIndex]?.id;
  const wasPending=this.isReviewPending();
  this.stopReviewPolling();
  this.stopProfitPolling();
  if(!syncReview)this.setData({loading:true,error:'',
   ...(!more&&['orders','customers'].includes(previousTab)?{...emptyRecords,...(this.data.sheet==='detail'?{sheet:''}:{})}:{})});
  try{
   const {applicationAgreement,profitAgreement,...response}=more&&previous
    ?{...previous,applicationAgreement:this.data.agreement,profitAgreement:this.data.agreement}
    :await officerRead(this,'/v1/me/sharing-officer');
   if(!this.current(epoch))return;
   const wallet:any={...(more&&previous?previous:claims(response)),
    supplement:this.data.giftMode||this.data.referrerOnly?null:officerSupplement(response.supplement)};
   for(const key of ['memberId','officer','metrics','orderMonths','customerCount','relation','pendingReferrer','linkReferrer',
    'qualification','applicationOpen','canApply','canShare','rootException','profitConsentRequired'])
    if(response[key]!==undefined)wallet[key]=response[key];
   if(response.policy)wallet.policy={enabled:response.policy.enabled,wechatProfitSharing:response.policy.wechatProfitSharing===true,
    releaseDays:response.policy.releaseDays??0,basisPoints:response.policy.basisPoints??0};
   this.reviewFailures=0;
   const sameMember=previous!==null&&previous.memberId===wallet.memberId;
   if(syncReview&&(this.data.busy||this.data.sheet||(sameMember&&wallet.officer?.state==='pending')))return;
   const canCelebrate=wallet.canShare===true&&wallet.officer?.state==='active'&&this.data.reviewMotion;
   const newlyApproved=canCelebrate&&sameMember&&wasPending;
   const reviewApproved=newlyApproved||(canCelebrate&&sameMember&&this.data.reviewApproved);
   if(!reviewApproved)this.stopReviewApproval();
   const confirmingProfit=wallet.profitConsentRequired===true;
   const extra=readableAgreement(wallet.supplement?.agreement,false);
   const normal=confirmingProfit||wallet.applicationOpen!==false&&wallet.canApply===true;
   const canConfirm=normal||!!extra;
   const effectiveAgreement=confirmingProfit?profitAgreement:applicationAgreement;
   const ordinary=readableAgreement(effectiveAgreement,confirmingProfit||wallet.policy?.wechatProfitSharing===true);
   const other=normal&&ordinary?.effectiveOn?extra:null;
   const agreement=other?ordinary:extra||ordinary;
   // Never transfer consent between documents.
   if(!sameMember)this.resumeOrder='';
   if(!canConfirm||!sameMember||confirmingProfit!==this.data.confirmingProfit||!sameAgreement(agreement,this.agreementConsent))this.agreementConsent=null;
   const inQualificationView=!this.data.giftMode&&!this.data.referrerOnly&&(!wallet.officer||wallet.officer.state==='rejected');
   wallet.qualifyingItem=qualificationItem(wallet.qualification);
   wallet.canReadBeforePurchase=inQualificationView&&wallet.applicationOpen!==false&&!!agreement?.effectiveOn&&
    !confirmingProfit&&!wallet.rootException&&wallet.policy?.enabled===true&&wallet.qualification?.met===false;
   const qualificationPurchaseNeeded=wallet.canReadBeforePurchase&&!!wallet.qualifyingItem;
   const returnedAfterCelebration=wallet.qualification?.met===true&&consumeQualificationReturn(this,wallet.memberId);
   let qualificationMotion:QualificationMotion='';
   if(inQualificationView&&wallet.applicationOpen!==false&&wallet.qualification?.met===true&&!shouldReduceMotion()){
    const newlyAchieved=!returnedAfterCelebration&&sameMember&&previous.qualification?.met===false;
    qualificationMotion=newlyAchieved?'achieved':this.data.qualificationMotion||'entry';
   }
   const metrics=walletAmounts(wallet.metrics);
   const hasCustomers=Number.isSafeInteger(wallet.customerCount)&&wallet.customerCount>=0;
   const currentTab=this.data.tab==='customers'&&!hasCustomers?'orders':this.data.tab;
   const monthOptions=orderMonths(wallet.orderMonths);
   const monthIndex=Math.max(0,this.data.orderMonth===null?Math.min(1,monthOptions.length-1):monthOptions.findIndex(option=>option.id===this.data.orderMonth));
   const dashboardTabs=tabs.filter(tab=>tab.id!=='customers'||hasCustomers).map(tab=>({
    ...tab,label:tab.id==='orders'?tab.label+' '+wallet.metrics.orderCount
     :tab.id==='customers'?tab.label+' '+wallet.customerCount:tab.label
   }));
   this.setData({
    wallet,tab:currentTab,tabs:dashboardTabs,monthOptions,monthIndex,agreement,other,confirmingProfit,canConfirm,agreementChecked:!!this.agreementConsent,qualificationMotion,qualificationPurchaseNeeded,reviewApproved,
    memberId:wallet.memberId,metrics,stateLabel:['active','promotion_only'].includes(wallet.officer?.state)&&!wallet.canShare?'推广已暂停':officerLabels[wallet.officer?.state]||'',
    hasDashboard:Boolean(wallet.officer&&(['active','promotion_only','suspended','terminated'].includes(wallet.officer.state)||wallet.metrics.orderCount>0)),
    pending:officerPending(wallet.memberId)
   });
   if(newlyApproved){
    this.stopReviewApproval();
    this.reviewApprovalTimer=setTimeout(()=>{
     this.reviewApprovalTimer=null;
     if(this.current())this.setData({reviewApproved:false});
    },reviewApprovalMs);
   }
   if(this.data.giftMode){await this.loadGiftOffers(epoch);return;}
   const showProducts=wallet.canShare&&['active','promotion_only'].includes(wallet.officer?.state);
   if(!this.data.referrerOnly&&showProducts&&this.data.tab==='overview')await this.loadProducts(false,epoch);
   if(!this.data.referrerOnly&&['customers','orders'].includes(currentTab)){
    const query=currentTab==='orders'?timelineQuery(20,monthOptions[monthIndex]?.id,this.data.fulfillmentIndex):['limit=20'];
    const append=more&&currentTab===previousTab&&(currentTab!=='orders'||previousMonth===monthOptions[monthIndex]?.id);
    if(append&&this.data.nextCursor)query.push('cursor='+encodeURIComponent(this.data.nextCursor));
    const page=await officerRead(this,`/v1/me/sharing-officer/${currentTab}?${query.join('&')}`);
    if(!this.current(epoch))return;
    const rows=this.data.tab==='orders'?await Promise.all(page.items.map((row:any)=>orderRow(row,wallet)))
     :await Promise.all(page.items.map(customerRow));
    if(!this.current(epoch))return;
    const merged:any[]=append?[...new Map([...this.data.items,...rows].map(row=>[row.id,row])).values()]:rows;
    const items=currentTab==='orders'?merged.map((row,index)=>({...row,
     group:row.day!==merged[index-1]?.day?orderDay(row.day,monthIndex===0):''
     })):merged.map((row,index)=>({...row,
     group:row.day===merged[index-1]?.day?'':row.day?orderDay(row.day,true):row.quantity?'':'暂无购买'
    }));
    this.setData({items,nextCursor:page.nextCursor,hasMore:page.hasMore});
    if(!more&&this.resumeOrder&&currentTab==='orders'&&this.data.hasDashboard){
     const id=this.resumeOrder;
     this.resumeOrder='';
     let selected=items.find(row=>row.id===id);
     if(!selected){
      const prior=await officerRead(this,'/v1/me/sharing-officer/orders?view=timeline&id='+encodeURIComponent(id)+'&limit=1');
      if(!this.current(epoch))return;
      const match=prior.items?.find((row:any)=>row.id===id);
      if(match)selected=await orderRow(match,wallet);
     }
     if(!this.current(epoch))return;
     if(selected)await this.showDetail(selected);
    }
    if(this.resumePurchases){
     const selected=currentTab==='customers'&&items.find(row=>row.id===this.resumePurchases);
     this.resumePurchases='';
     if(selected){this.setData({selected,sheet:'customer'});void this.purchases();}
    }
   }
  }catch(error){
   if(this.current(epoch)){
    if(!more&&previous&&this.data.wallet===previous)this.setData({wallet:{...previous,claimableCount:0,supplement:null}});
    if(syncReview&&this.isReviewPending())this.reviewFailures=Math.min(this.reviewFailures+1,2);
    else if([401,403].includes(Number((error as {status?:number})?.status))||(error as {code?:string})?.code==='SHARING_CUSTOMERS_UNAVAILABLE')
     this.setData({...emptyRecords,sheet:'',error:officerError(error)});
    else this.setData({error:officerError(error)});
   }
  }finally{
   if(this.current(epoch)){
    if(!syncReview)this.setData({loading:false,busy:false});
    this.scheduleReviewPolling();
    this.scheduleProfitPolling();
   }
   if(!syncReview)wx.stopPullDownRefresh();
  }
 },
 openGiftSharing(){if(this.current()&&this.data.wallet?.canShare&&!this.data.busy&&!this.data.pending)wx.navigateTo({url:'/pages/sharing-officer/index?mode=gift'});},
 async loadGiftOffers(epoch:number){
  if(!this.data.wallet?.canShare){this.setData({...giftClear});return;}
  const result=await officerRewardOffers(this);if(!this.current(epoch)||result.memberId!==this.data.memberId)return;
  const activity=result.activities.find(a=>a.id===this.data.giftActivityId)??result.activities[0];
  this.setData({giftActivities:result.activities,giftActivityId:activity?.id??'',giftActivityTitle:activity?.title??'',giftActivityIndex:Math.max(0,result.activities.findIndex(a=>a.id===activity?.id)),giftShare:null,giftBundles:(activity?.bundles??[]).map(b=>({...b,photo:`/pages/sharing-officer/assets/travel-${b.code}-pair-v3.png`,benefit:b.code==='moisture'?'温和净洗 · 柔顺有光':'控油净屑 · 洗后清爽'})),giftAvailable:activity?.bundles.some(b=>b.available)??false});
  if(this.data.giftAvailable)await this.prepareGiftShare(epoch);
 },
 async chooseGiftActivity(e:WechatMiniprogram.PickerChange){if(!this.current()||this.data.loading||this.data.giftShareBusy)return;const a=this.data.giftActivities[Number(e.detail.value)];if(!a||a.id===this.data.giftActivityId)return;this.setData({giftActivityId:a.id,giftShare:null,giftError:''});await this.load();},
 async prepareGiftShare(epoch?:number){
  epoch=epoch??this.epoch;
  if(!this.current(epoch)||!this.data.wallet?.canShare||!this.data.giftActivityId||!this.data.giftAvailable||this.data.giftShareBusy)return;
  const id=this.data.giftActivityId;this.setData({giftShareBusy:true,giftError:''});
  try{const share=await prepareOfficerRewardShare(id,clientOperationKey('gift-share'));if(this.current(epoch)&&id===this.data.giftActivityId&&share.activityId===id){this.setData({giftShare:share});wx.showShareMenu({menus:['shareAppMessage']});}}
  catch(error){if(this.current(epoch)){this.setData({giftShare:null,giftError:officerError(error)});if((error as {code?:string})?.code==='SHARING_OFFICER_INACTIVE')this.setData({...giftClear,wallet:null,error:'分享官资格已更新，请返回后重新查看'});}}
  finally{if(this.current(epoch))this.setData({giftShareBusy:false});}
 },
 retryGiftShare(){if(!this.data.loading)void this.prepareGiftShare();},
 async giftDetails(e:WechatMiniprogram.TouchEvent){const code=String(e.currentTarget.dataset.code);if(!['moisture','dandruff'].includes(code)||!this.current()||this.data.detailBusy)return;const epoch=this.epoch;this.setData({detailBusy:true});try{const images=await prepareRewardDetailImages('sharing-officer');if(this.current(epoch))wx.previewImage({current:images[code as 'moisture'|'dandruff'],urls:[images.moisture,images.dandruff]});}catch{if(this.current(epoch))wx.showToast({title:'图片暂不可用，请重试',icon:'none'});}finally{if(this.current(epoch))this.setData({detailBusy:false});}},
 async loadProducts(more=false,epoch?:number){const page=await catalogList(more&&this.data.productCursor?this.data.productCursor:undefined,this);if(!this.current(epoch))return;
  const products=page.items.map((product:any)=>{
   const image=approvedCommerceContent(product.code)?.hero??nativeCatalogImage(product.imagePath||product.image);
   const displayImage=catalogShareCover(image,'/pages/sharing-officer/assets');
   return {...product,displayImage,price:product.price!==null?officerMoney(product.price):''};
  });
  this.setData({products:[...(more?this.data.products:[]),...products],productCursor:page.nextCursor,moreProducts:Boolean(page.nextCursor)});},
 qualifyPurchase(){
  if(!this.current()||!this.data.qualificationPurchaseNeeded||this.data.wallet?.applicationOpen===false||!this.data.agreement?.effectiveOn||
    this.data.loading||this.data.busy||this.data.pending||this.data.qualificationOpening)return;
  const code=qualificationItem(this.data.wallet?.qualification)?.code;
  if(!code)return;
  const key=beginQualificationPurchase(this,this.data.memberId,code);
  if(!key)return;
  this.qualificationKey=key;
  this.setData({qualificationOpening:true});
  wx.navigateTo({url:`/pages/product/index?id=${code}${qualificationPurchaseQuery(key,code)}`,fail:()=>{
   discardQualificationPurchase(key);
   if(this.current()&&key===this.qualificationKey)this.setData({qualificationOpening:false,error:'商品页暂时无法打开，请重试。'});
  }});
 },
 retry(){
  if(!this.alive||!this.visible||this.data.busy)return;
  if(!this.current()||!this.session){this.onShow();return;}
  void this.load();
 },
 onPullDownRefresh(){if(!this.data.busy&&!this.data.sheet&&!this.data.agreementOpen&&!this.isReviewPending()&&!this.data.reviewApproved)void this.load();else wx.stopPullDownRefresh();},
 more(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 onReachBottom(){if(['orders','customers'].includes(this.data.tab)&&!this.data.error&&!this.data.sheet)this.more();},
 selectOrderFilter(e:WechatMiniprogram.PickerChange){
  if(this.data.loading||this.data.busy||this.data.pending||this.data.tab!=='orders')return;
  const index=Number(e.detail.value);
  if(!Number.isInteger(index))return;
  if(e.currentTarget.dataset.filter==='month'){
   const month=this.data.monthOptions[index];
   if(!month||index===this.data.monthIndex)return;
   this.setData({orderMonth:month.id,monthIndex:index});
  }else{
   if(!fulfillmentOptions[index]||index===this.data.fulfillmentIndex)return;
   this.setData({fulfillmentIndex:index});
  }
  cancelPageReads(this);
  this.setData({items:[],nextCursor:null,hasMore:false});
  wx.pageScrollTo?.({scrollTop:0,duration:0});
  void this.load();
 },

 async moreProducts(){if(this.data.loading||this.data.busy)return;this.setData({busy:true});try{await this.loadProducts(true);}catch(e){this.setData({error:officerError(e)});}finally{if(this.current())this.setData({busy:false});}},
 changeTab(e:unknown){const tab=sectionTabValue(e);if(this.data.busy||this.data.pending||!this.data.tabs.some(t=>t.id===tab)||tab===this.data.tab)return;cancelPageReads(this);this.epoch++;this.setData({tab,items:[],nextCursor:null,hasMore:false});wx.pageScrollTo?.({scrollTop:0,duration:0});void this.load();},
 edit(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);if(['note','code'].includes(field)&&!this.data.busy)this.setData({[field]:String(e.detail.value),...(field==='code'?{preview:null}:{})});},
 stopAgreementTimers(){
  if(this.endCheck!==null)clearTimeout(this.endCheck);
  this.endCheck=null;
  if(this.agreementTick!==null)clearInterval(this.agreementTick);
  if(this.agreementExit!==null)clearTimeout(this.agreementExit);
  this.agreementTick=null;
  this.agreementExit=null;
  this.agreementDeadline=0;
 },
 switchAgreement(){
  const {other,agreement,busy,pending,loading,agreementOpen}=this.data;
  if(!this.current()||!other||busy||pending||loading||agreementOpen)return;
  this.agreementConsent=null;
  this.setData({other:agreement,agreement:other,agreementChecked:false});
 },
 supplement({detail:{state}}:{detail:{state:string}}){
  const {wallet,selected,busy}=this.data;
  if(!this.current()||!wallet?.supplement||this.data.pending||this.data.loading||wallet.memberId!==this.data.memberId)return;
  if(state==='start'&&!busy&&this.data.sheet==='detail'&&selected?.receive&&!this.data.historyLoading&&!this.data.error)return this.selectComponent('#receipt')?.receive();
  if(!['next','busy','done','check'].includes(state)||state==='next'&&busy)return;
  if(state==='check'){this.receiptCheck=selected.id;this.checkUntil=Date.now()+30000;}
  this.stopProfitPolling();
  if(state==='busy'){this.setData({busy:true});return;}
  const id=state==='next'?wallet.supplement.awaitingOrderId:selected?.id;
  if(id){this.resumeOrder=id;this.setData({tab:'orders'});}
  return this.load();
 },
 openAgreement(){
  if(!this.current()||this.data.tab!=='overview'||this.data.giftMode||this.data.referrerOnly||this.data.loading||this.data.busy||this.data.pending||this.data.sheet||this.data.agreementOpen)return;
  const doc=this.data.agreement;
  if(!doc){wx.showToast({title:'协议暂时无法加载',icon:'none'});return;}
  const attempt=this.data.agreementAttempt+1;
  this.setData({...agreementReset,doc,agreementOpen:true,agreementReduced:shouldReduceMotion(),agreementAttempt:attempt},()=>{
   if(!this.readingAgreement(attempt))return;
   if(doc.effectiveOn&&this.data.canConfirm){
    this.agreementDeadline=Date.now()+10_000;
    this.agreementTick=setInterval(()=>this.updateAgreementTime(attempt),200);
   }
   this.measureAgreementEnd(attempt);
  });
 },
 measureAgreementEnd(attempt:number){
  if(!this.readingAgreement(attempt)||this.data.agreementAtEnd||!wx.createSelectorQuery)return;
  const q=wx.createSelectorQuery();
  q.select('#officer-agreement-scroll').boundingClientRect();
  q.select('.officer-agreement-end').boundingClientRect();
  q.exec(([frame,end])=>{
   if(frame?.height>0&&end?.height>0&&end.bottom>frame.top&&end.bottom<=frame.bottom+1)this.reachAgreementEnd(attempt);
  });
 },
 agreementScroll(e:WechatMiniprogram.CustomEvent){
  const attempt=Number(e.currentTarget.dataset.attempt);
  if(this.data.agreementAtEnd||!this.readingAgreement(attempt))return;
  if(this.endCheck!==null)clearTimeout(this.endCheck);
  this.endCheck=setTimeout(()=>{this.endCheck=null;this.measureAgreementEnd(attempt);},90);
 },
 readingAgreement(attempt:number){
  return this.current()&&this.data.agreementOpen&&!this.data.agreementClosing&&this.data.agreementAttempt===attempt;
 },
 updateAgreementTime(attempt:number){
  if(!this.readingAgreement(attempt)||!this.agreementDeadline)return;
  const seconds=Math.max(0,Math.ceil((this.agreementDeadline-Date.now())/1000));
  if(seconds!==this.data.agreementSeconds)this.setData({agreementSeconds:seconds,agreementReady:seconds===0&&this.data.agreementAtEnd});
  if(seconds===0&&this.agreementTick!==null){
   clearInterval(this.agreementTick);
   this.agreementTick=null;
   this.measureAgreementEnd(attempt);
  }
 },
 reachAgreementEnd(attempt:number){
  if(!this.readingAgreement(attempt)||this.data.agreementAtEnd)return;
  const ready=this.agreementDeadline>0&&Date.now()>=this.agreementDeadline;
  this.setData({agreementAtEnd:true,agreementReady:ready,...(ready?{agreementSeconds:0}:{})});
 },
 agreementEnd(e:WechatMiniprogram.CustomEvent){
  this.reachAgreementEnd(Number(e.currentTarget.dataset.attempt));
 },
 closeAgreement(){
  if(!this.data.agreementOpen||this.data.agreementClosing)return;
  this.stopAgreementTimers();
  this.setData({agreementClosing:true,agreementReady:false});
  if(this.data.agreementReduced)this.setData({...agreementReset});
  else this.agreementExit=setTimeout(()=>{this.agreementExit=null;this.setData({...agreementReset});},160);
 },
 toggleAgreement(){
  if(!this.current()||!this.data.canConfirm||this.data.loading||this.data.busy||this.data.pending)return;
  if(this.data.agreementChecked){
   this.agreementConsent=null;
   this.setData({agreementChecked:false});
  }else this.openAgreement();
 },
 agree(){
  const {doc:agreement}=this.data;
  if(!this.data.canConfirm||!this.readingAgreement(this.data.agreementAttempt)||!agreement?.effectiveOn||!this.data.agreementAtEnd||!this.agreementDeadline||Date.now()<this.agreementDeadline)return;
  const signed={version:agreement.version,digest:agreement.digest,effectiveOn:agreement.effectiveOn};
  this.agreementConsent=sameAgreement(this.data.agreement,signed)?signed:null;
  this.setData({agreementChecked:!!this.agreementConsent});
  this.closeAgreement();
 },
 applicationConsent(){
  if(!this.data.canConfirm||!this.current()||this.data.agreementOpen||this.data.loading)return null;
  if(this.data.agreement?.version==='V2.0.5'){
   if(!sameAgreement(this.data.wallet?.supplement?.agreement,this.agreementConsent))return null;
  }else if(!this.data.confirmingProfit&&this.data.wallet?.applicationOpen===false)return null;
  if(!this.data.agreement?.effectiveOn){wx.showToast({title:this.data.agreement?'合作协议尚未启用':'协议暂时无法加载',icon:'none'});return null;}
  if(!sameAgreement(this.data.agreement,this.agreementConsent)){wx.showToast({title:'请阅读并勾选分享官合作协议',icon:'none'});return null;}
  return this.agreementConsent;
 },
 open(e:WechatMiniprogram.TouchEvent){
  if(this.data.busy||this.data.pending||this.data.agreementOpen)return;
  const sheet=String(e.currentTarget.dataset.sheet);
  if(sheet==='apply'&&this.data.qualificationPurchaseNeeded){this.qualifyPurchase();return;}
  if(sheet==='apply'&&(this.data.confirmingProfit||this.data.agreement?.version==='V2.0.5'||!this.applicationConsent()))return;
  if(!['apply','referrer'].includes(sheet))return;
  this.setData({sheet,preview:null,code:'',note:'',error:''});
 },
 async openLinkedReferrer(){
  const code=this.data.wallet?.linkReferrer?.code;
  if(!this.current()||this.data.loading||this.data.busy||this.data.pending||!code)return;
  this.setData({sheet:'referrer',code,preview:null,error:''});
  await this.previewReferrer();
 },
 close(){
  if(this.data.busy)return;
  this.resumeOrder='';
  this.historyAttempt++;
  this.stopProfitPolling();
  this.purchaseAttempt++;this.cleanupQr();
  this.setData({...noProfitRequest,sheet:'',selected:null,history:[],historyCursor:null,historyMore:false,historyLoading:false,assets:null,preview:null,error:''});
  this.scheduleProfitPolling();
 },
 stop(){},back(){if(this.data.agreementOpen){this.closeAgreement();return;}if(this.data.busy)return;if(this.data.sheet==='purchases'){this.purchaseBack();return;}if(this.data.sheet){this.close();return;}wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},
 async operate(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending||!this.current())return;const action=String(e.currentTarget.dataset.action);let input:Record<string,unknown>;
  const profit=action==='confirm_profit'||action==='confirm_supplement';
  if(action==='apply'||profit){
   const extra=this.data.agreement?.version==='V2.0.5';
   if((action==='confirm_supplement')!==extra||profit!==(this.data.confirmingProfit||extra)||this.data.sheet!==(profit?'':'apply'))return;
   if(profit&&(this.data.tab!=='overview'||this.data.giftMode||this.data.referrerOnly))return;
   const consent=this.applicationConsent();
   if(!consent)return;
   input={...(!profit?{note:this.data.note}:{}),agreement:{...consent,accepted:true}};
  }
  else if(action==='change_referrer'&&this.data.preview?.eligible===true)input={code:this.data.preview.code,confirmed:true,expectedVersion:this.data.wallet?.relation?.version??0,...(this.data.wallet?.pendingReferrer?{expectedPendingId:this.data.wallet.pendingReferrer.id}:{})};else return;
  this.setData({busy:true,error:''});const epoch=this.epoch;
  try{
   const result=await officerCommand(this.data.memberId,action,input);
   if(!this.current(epoch))return;
   if(profit||action==='apply')this.agreementConsent=null;
   this.setData({sheet:'',preview:null,agreementChecked:!!this.agreementConsent,...(action==='confirm_profit'&&this.resumeOrder?{tab:'orders'}:{})});
   wx.showToast({title:profit?'协议已确认':action==='apply'?(result?.state==='active'?'已开通':'申请已提交'):result?.pendingReferrer?'已记录，待首笔有效成交':'推荐人已更新',icon:'success'});
   await this.load();
  }
  catch(error){if(this.current(epoch)){
   const title=officerError(error);
   if(profit||(action==='apply'&&String((error as {code?:string}).code).startsWith('SHARING_AGREEMENT_'))){
    this.agreementConsent=null;this.setData({agreementChecked:false,sheet:''});
    const refresh=this.load(),refreshEpoch=this.epoch;await refresh;
    if(this.current(refreshEpoch))this.setData({error:title,pending:officerPending(this.data.memberId)});
   }else if(action==='change_referrer'&&(error as {code?:string}).code==='VERSION_CONFLICT'){
    this.setData({sheet:'',preview:null});
    const refresh=this.load(),refreshEpoch=this.epoch;await refresh;
    if(this.current(refreshEpoch))this.setData({error:title});
   }else this.setData({error:title,pending:officerPending(this.data.memberId)});
  }}finally{if(this.current(epoch))this.setData({busy:false});}},
 async recover(e:WechatMiniprogram.TouchEvent){
  const p=this.data.pending;if(!p||this.data.busy||!this.current())return;
  const epoch=this.epoch;this.setData({busy:true,error:''});
  try{
   const r=await resolveOfficerPending(p,e.currentTarget.dataset.abandon===true);
   if(!this.current(epoch))return;
   if(r.state==='not_found'){this.setData({error:'尚未执行，可结束这次请求后重新填写。'});return;}
   if(p.action==='request_profit'&&this.data.sheet==='detail')this.resumeOrder=this.data.selected.id;
   this.setData({pending:null,sheet:'',...(p.action==='confirm_profit'&&this.resumeOrder?{tab:'orders'}:{})});
   await this.load();
  }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}
  finally{if(this.current(epoch))this.setData({busy:false});}
 },
 async previewReferrer(){if(this.data.busy)return;const epoch=this.epoch;this.setData({busy:true,error:'',preview:null});try{const p=await officerRead(this,'/v1/me/sharing-officer/referrer-preview?code='+encodeURIComponent(this.data.code.trim().toUpperCase()));if(this.current(epoch))this.setData({preview:p});}catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async promote(e:WechatMiniprogram.TouchEvent){if(!this.data.wallet?.canShare||this.data.busy||this.data.pending)return;const product=this.data.products.find(p=>p.code===e.currentTarget.dataset.code);if(!product)return;
  const epoch=this.epoch;this.setData({busy:true,error:'',share:null,assets:null,sheet:'share',selected:product});
  try{const share=await officerCommand(this.data.memberId,'share',{productCode:product.code});if(!this.current(epoch))return;
   const imageUrl=/(?:\.(?:jpe?g|png)|\/06\/cover\.jpg\?set=2)$/i.test(product.displayImage)?product.displayImage:'/assets/cisme/onboarding-pearl-seal-v1.png';
   this.setData({share:{...share,title:product.name,productCode:product.code,imageUrl}});
   wx.showShareMenu({menus:['shareAppMessage']});
   const assets=await request<any>({path:'/v1/me/sharing-officer/share-assets',method:'POST',data:{shareId:share.shareId}});if(!this.current(epoch))return;
   this.cleanupQr();this.qrPath=`${wx.env.USER_DATA_PATH}/sharing-${share.shareId}.png`;wx.getFileSystemManager().writeFileSync(this.qrPath,assets.qrPngBase64,'base64');this.setData({assets:{...assets,qrPath:this.qrPath}});
  }catch(e){if(this.current(epoch))this.setData({error:officerError(e),pending:officerPending(this.data.memberId)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 openTimeline(){
  const productCode=this.data.share?.productCode;
  if(!this.current()||!this.data.wallet?.canShare||!productCode||this.data.busy)return;
  wx.navigateTo({url:`/pages/product/index?id=${encodeURIComponent(productCode)}&shareTimeline=1`,
   fail:()=>wx.showToast({title:'商品页暂时无法打开，请重试',icon:'none'})});
 },
 previewCode(){if(this.qrPath)wx.previewImage({current:this.qrPath,urls:[this.qrPath]});},
 cleanupQr(){if(this.qrPath){try{wx.getFileSystemManager().unlinkSync(this.qrPath);}catch{}this.qrPath='';}},
 onShareAppMessage(){
  if(this.data.giftMode){const share=this.current()&&this.data.wallet?.canShare&&this.data.giftShare?.activityId===this.data.giftActivityId?this.data.giftShare:null;return {title:'送你一份旅行洗护礼遇',path:share?.path??'/pages/home/index',imageUrl:'/assets/cisme/travel-reward-share-v2.jpg'};}
  const share=this.current()&&this.data.wallet?.canShare?this.data.share:null;
  return share?.path?{title:share.title,path:share.path,imageUrl:share.imageUrl}
    :{title:'CISME',path:'/pages/shop/index',imageUrl:'/assets/cisme/onboarding-pearl-seal-v1.png'};
 },
 openCustomer(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||this.data.tab!=='customers'||this.data.busy||this.data.loading||this.data.sheet)return;
  const selected=this.data.items.find(row=>row.id===e.currentTarget.dataset.id);
  if(selected)this.setData({selected,sheet:'customer',history:[],historyMore:false,historyCursor:null,historyLoading:false,error:''});
 },
 async purchases(){
  const selected=this.data.selected;
  if(!this.current()||!selected||this.data.tab!=='customers'||this.data.historyLoading||!['customer','purchases'].includes(this.data.sheet))return;
  const attempt=++this.purchaseAttempt,epoch=this.epoch,cursor=this.data.historyCursor;
  const current=()=>this.current(epoch)&&this.purchaseAttempt===attempt&&this.data.sheet==='purchases'&&this.data.selected?.id===selected.id;
  this.setData({sheet:'purchases',historyLoading:true,error:''});
  try{
   const result=await officerRead(this,'/v1/me/sharing-officer/customers/'+encodeURIComponent(selected.id)+'/purchases?limit=20'+(cursor?'&cursor='+encodeURIComponent(cursor):''));
   if(!current())return;
   const rows=result.items.map(purchaseRow);
   const merged=[...new Map([...this.data.history,...rows].map(item=>[item.id,item])).values()];
   const history=merged.map((item,index)=>({...item,
    dateHeading:item.day===merged[index-1]?.day?'':orderDay(item.day,true),
    dayEnd:item.day!==merged[index+1]?.day
   }));
   this.setData({history,historyCursor:result.nextCursor,historyMore:result.hasMore});
  }catch(error){
   if(!current())return;
   const status=Number((error as {status?:number})?.status);
   if(status===401||status===403)this.setData({...emptyRecords,sheet:'',error:officerError(error)});
   else this.setData({error:officerError(error)});
  }finally{if(current())this.setData({historyLoading:false});}
 },
 purchaseProduct(e:WechatMiniprogram.TouchEvent){
  const code=e.currentTarget.dataset.code;
  if(!this.current()||this.data.sheet!=='purchases'||!this.data.selected||this.resumePurchases||
    typeof code!=='string'||!/^[a-z0-9][a-z0-9-]{2,63}$/.test(code)||
    !this.data.history.some(order=>order.lines.some((line:{code:string|null})=>line.code===code)))return;
  this.resumePurchases=this.data.selected.id;
  wx.navigateTo({url:'/pages/product/index?id='+encodeURIComponent(code),fail:()=>{
   this.resumePurchases='';
   if(this.current())wx.showToast({title:'商品页暂时无法打开',icon:'none'});
  }});
 },
 purchaseBack(){
  if(this.data.sheet!=='purchases')return;
  this.purchaseAttempt++;
  this.setData({sheet:'customer',history:[],historyMore:false,historyCursor:null,historyLoading:false,error:''});
 },
 toggleRules(){this.setData({rulesOpen:!this.data.rulesOpen});},
 async requestAllProfit(e?:WechatMiniprogram.TouchEvent){
  const {memberId,wallet,tab,sheet,loading,busy,pending,hasDashboard}=this.data;
  if(!this.current()||!memberId||memberId!==wallet?.memberId||!hasDashboard||
    tab!=='overview'||sheet||loading||busy||pending||this.data.giftMode||this.data.referrerOnly||
    this.data.reviewApproved||this.data.agreementOpen)return;
  if(!wallet.claimableCount||Number(e?.currentTarget.dataset.count)===0){
   if(wallet.supplement?.awaitingOrderId)await this.supplement({detail:{state:'next'}});
   return;
  }
  const epoch=this.epoch;
  const current=()=>this.current(epoch)&&this.data.memberId===memberId;
  this.stopProfitPolling();
  this.setData({busy:true,requestingAll:true,error:''});
  let notice='';
  try{
   const result=await officerCommand(memberId,wallet.unified?'request_all_earnings':'request_all_profit',{});
   const count=result?.requestedCount;
   if(result?.requested===true&&current()&&wallet.supplement?.awaitingOrderId){
    this.resumeOrder=wallet.supplement.awaitingOrderId;
    this.setData({tab:'orders'});
   }
   notice=result?.requested===true&&Number.isSafeInteger(count)&&count>0?'已申请 '+count+' 笔':
    result?.requested===false&&count===0?'当前暂无可提订单':'申请结果待核对';
  }catch(error){
   if(!current())return;
   const previous=officerPending(memberId);
   this.setData({pending:previous});
   if(!previous)notice=(error as {code?:string})?.code==='SHARING_PROFIT_REQUEST_UNAVAILABLE'?'当前暂无可提订单':officerError(error);
  }finally{
   if(current()){
    this.setData({busy:false,requestingAll:false,wallet:{...wallet,claimableCount:0}});
    if(notice)wx.showToast({title:notice,icon:'none'});
    await this.load();
   }
  }
 },
 async detail(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||this.data.tab!=='orders'||this.data.busy||this.data.loading||this.data.sheet)return;
  const selected=this.data.items.find(v=>v.id===e.currentTarget.dataset.id);
  if(selected)await this.showDetail(selected);
 },
 async showDetail(selected:any){
  this.stopProfitPolling();
  this.setData({...noProfitRequest,sheet:'detail',selected,error:'',history:[],historyCursor:null,historyMore:false,historyLoading:false});
  await this.readHistory();
 },
 confirmFromOrder(){
  const {selected,sheet,busy,pending,loading,historyLoading,confirmingProfit,agreement}=this.data;
  if(!this.current()||sheet!=='detail'||busy||pending||loading||historyLoading||
    !confirmingProfit||!agreement?.effectiveOn||!selected?.profit?.waiting||selected.profit.transfer||selected.profitSharing.requested===true||
    !(selected.profitSharing.netCents>0)||this.data.requestableOrder||this.data.requestNotice)return;
  this.resumeOrder=selected.id;
  this.stopProfitPolling();
  this.historyAttempt++;
  this.setData({...emptyRecords,sheet:'',tab:'overview',error:''},()=>{
   if(!this.current()||this.resumeOrder!==selected.id)return;
   wx.pageScrollTo?.({scrollTop:0,duration:0});
   if(!this.data.agreementChecked)this.openAgreement();
  });
 },
 async requestProfit(e:WechatMiniprogram.TouchEvent){
  const {selected,requestableOrder,requestNotice,memberId,wallet}=this.data;
  const orderId=selected?.id;
  if(!this.current()||this.data.tab!=='orders'||this.data.sheet!=='detail'||this.data.busy||
    this.data.pending||this.data.historyLoading||this.data.loading||this.data.error||requestNotice||
    !memberId||memberId!==wallet?.memberId||!orderId||orderId!==e.currentTarget.dataset.id||
    requestableOrder!==orderId||!canRequestProfit(selected))return;
  this.stopProfitPolling();
  this.historyAttempt++;
  const epoch=this.epoch;
  const current=()=>this.current(epoch)&&this.data.memberId===memberId&&this.data.sheet==='detail'&&this.data.selected?.id===orderId;
  this.setData({busy:true});
  try{
   const result=await officerCommand(memberId,'request_profit',{orderId});
   if(current())this.setData({requestNotice:result?.orderId===orderId&&result.requested===true?'申请已提交，正在核对状态':'提交结果待核对'});
  }catch(error){
   if(current()){
    const pending=officerPending(memberId);
    this.setData({pending,requestNotice:pending?'提交结果待核对':''});
    if(!pending)wx.showToast({title:officerError(error),icon:'none'});
   }
  }finally{
   if(current()){
    this.setData({busy:false,requestableOrder:''});
    await this.readHistory(false,true);
    if(current())this.scheduleProfitPolling();
   }
  }
 },
 stopProfitPolling(){
  this.profitCycle++;
  this.profitChecks=0;
  if(this.profitTimer!==null)clearTimeout(this.profitTimer);
  this.profitTimer=null;
 },
 scheduleProfitPolling(){
  if(!this.current()||this.profitTimer!==null||
    this.data.giftMode||this.data.referrerOnly||!this.data.hasDashboard||this.data.loading||this.isReviewPending())return;
  const {wallet,tab,sheet,selected,items}=this.data;
  if(sheet&&sheet!=='detail')return;
  const detail=sheet==='detail';
  const summary=tab==='overview'&&(wallet?.supplement||wallet?.policy?.wechatProfitSharing&&
   (wallet.claimableCount>0||wallet.metrics.pendingCents>0||wallet.metrics.availableCents>0||wallet.metrics.paymentHeldCents>0));
  const waiting=tab==='orders'&&!sheet?items.filter(awaitingProfit):[];
  if(detail&&!awaitingProfit(selected)&&!this.data.error)return;
  if(!detail&&!summary&&!waiting.length)return;
  let delay=profitIntervals[this.profitChecks]??180000;
  for(const row of detail?[selected]:waiting){
   for(const at of [row?.eligibleAt,row?.profitSharing?.transferDeadline,row?.profitSharing?.requestDeadline]){
    const left=Date.parse(at)-Date.now();
    if(left>0)delay=Math.min(delay,left+500);
   }
  }
  const epoch=this.epoch,cycle=this.profitCycle;
  const current=()=>this.current(epoch)&&this.profitCycle===cycle&&this.data.tab===tab&&this.data.sheet===sheet;
  this.profitTimer=setTimeout(async()=>{
   this.profitTimer=null;
   if(!current())return;
   this.profitChecks++;
   try{
    if(this.data.busy||this.data.agreementOpen||this.data.historyLoading)return;
    if(detail){
     await this.readHistory(false,true);
    }else if(summary){
     const latest=await officerRead(this,'/v1/me/sharing-officer');
     if(!current()||this.data.busy||this.data.agreementOpen)return;
     if(latest.memberId!==wallet.memberId||!latest.metrics){
      this.setData({wallet:{...this.data.wallet,claimableCount:0,supplement:null}});
      return;
     }
     const supplement=officerSupplement(latest.supplement);
     if(supplement?.agreement?.digest!==wallet.supplement?.agreement?.digest)return this.load();
     this.setData({wallet:{...this.data.wallet,supplement,...claims(latest),metrics:latest.metrics},metrics:walletAmounts(latest.metrics)});
    }else if(waiting.length>1){
     const {monthOptions,monthIndex,fulfillmentIndex}=this.data;
     const query=timelineQuery(50,monthOptions[monthIndex]?.id,fulfillmentIndex);
     const pending=new Set(waiting.map(row=>row.id));
     const updates=new Map<string,any>();
     let cursor='';
     // Bound reads by loaded pages, allowing one shifted page for concurrent orders.
     for(let i=0;i<=Math.ceil(items.length/50)&&pending.size;i++){
      const page=await officerRead(this,'/v1/me/sharing-officer/orders?'+query.join('&')+
       (cursor?'&cursor='+encodeURIComponent(cursor):''));
      if(!current()||this.data.busy)return;
      for(const row of page.items)if(pending.delete(row.id))updates.set(row.id,row);
      if(!page.hasMore||!page.nextCursor||cursor===page.nextCursor)break;
      cursor=page.nextCursor;
     }
     if(!updates.size)return;
     const next=await Promise.all(items.map(async item=>{
      const row=updates.get(item.id);
      if(!row)return item;
      return {...await orderRow(row,this.data.wallet),group:item.group};
     }));
     if(current()&&!this.data.busy)this.setData({items:next});
    }else{
     const row=waiting[0];
     const data=await officerRead(this,'/v1/me/sharing-officer/orders/'+encodeURIComponent(row.id)+'?limit=1');
     if(!current()||data.order?.id!==row.id)return;
     this.setData({items:this.data.items.map(item=>item.id===row.id?updatedOrder(item,data.order,this.data.wallet):item)});
    }
   }catch(error){
    if(current()&&[401,403,404].includes(Number((error as {status?:number})?.status))){
     this.stopProfitPolling();
     if(summary)this.setData({wallet:{...this.data.wallet,claimableCount:0,supplement:null}});
     this.setData({...emptyRecords,sheet:'',error:officerError(error)});
    }
   }finally{if(current())this.scheduleProfitPolling();}
  },delay);
 },
 async readHistory(more=false,quiet=false){
  const selected=this.data.selected;
  if(!this.current()||!selected||this.data.sheet!=='detail'||this.data.historyLoading)return;
  const epoch=this.epoch,attempt=++this.historyAttempt;
  const current=()=>this.current(epoch)&&this.historyAttempt===attempt&&this.data.sheet==='detail'&&this.data.selected?.id===selected.id;
  if(!quiet)this.setData({historyLoading:true,error:''});
  try{
   const data=await officerRead(this,`/v1/me/sharing-officer/orders/${encodeURIComponent(selected.id)}?limit=20${more&&this.data.historyCursor?'&cursor='+encodeURIComponent(this.data.historyCursor):''}`);
   if(!current())return;
   if(!data.order?.id||data.order.id!==selected.id||!Array.isArray(data.items))throw {title:'订单详情暂不可用'};
   const row=updatedOrder(selected,data.order,this.data.wallet);
   if(row.receive&&this.receiptCheck===row.id&&Date.now()<this.checkUntil){row.receive=false;row.profit.label='补发核对中';}
   if(selected.profit?.transfer&&awaitingProfit(selected)&&!awaitingProfit(row)&&this.data.wallet?.supplement){
    const latest=await officerRead(this,'/v1/me/sharing-officer');
    if(!current()||latest.memberId!==this.data.memberId)return;
    this.setData({wallet:{...this.data.wallet,supplement:officerSupplement(latest.supplement),metrics:latest.metrics},metrics:walletAmounts(latest.metrics)});
   }
   const rows=data.items.filter((entry:any)=>entry.kind!=='payment_record').map((entry:any)=>officerHistoryRow(entry,!!row.profit));
   const merged=more?[...this.data.history,...rows]:quiet?[...rows,...this.data.history]:rows;
   const seen=new Set<string>();
   const history=merged.filter((entry:any)=>{
    if(seen.has(entry.id))return false;
    seen.add(entry.id);
    return true;
   });
   const notice=row.profit?.waiting&&row.profitSharing.netCents>0&&!row.profitSharing.requested?this.data.requestNotice:'';
   if(notice)row.profit.label='核对中';
   // Only a fresh, matching detail response can authorize the owner action.
   this.setData({selected:row,items:this.data.items.map(item=>item.id===row.id?row:item),history,error:'',
    requestableOrder:canRequestProfit(row)&&!notice&&!this.data.pending?row.id:'',requestNotice:notice,
    ...(quiet&&this.data.history.length?{}:{historyCursor:data.nextCursor??null,historyMore:!!data.hasMore})});
  }catch(error){
   if(!current())return;
   if(selected.receive)this.setData({selected:{...selected,receive:false}});
   if(selected.profit?.label==='可提取'){
    const stale={...selected,requestDeadline:'',profit:{...selected.profit,label:'状态待核对'}};
    this.setData({selected:stale,items:this.data.items.map(row=>row.id===selected.id?stale:row)});
   }
   this.setData({requestableOrder:''});
   if([401,403,404].includes(Number((error as {status?:number}).status)))this.setData({...emptyRecords,sheet:''});
   if(!quiet||!this.data.history.length)this.setData({error:officerError(error)});
  }finally{
   if(current()&&!quiet){this.setData({historyLoading:false});this.scheduleProfitPolling();}
  }
 },
 toggleHistory(){
  if(this.data.sheet==='detail'&&(this.data.history.length||this.data.historyMore))
   this.setData({historyOpen:!this.data.historyOpen});
 },
 moreHistory(){if(!this.data.busy&&this.data.historyMore)void this.readHistory(true);}
});
