import { sectionTabValue } from "../../services/section-tabs";
import { catalogSkuLabel, nativeCatalogImage } from "../../services/catalog";
import { cancelPageScrollRestore, clearPageScroll, pausePageScroll, rememberPageScroll, resumePageScroll } from "../../services/native-scroll-restore";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {request,requireMemberAccess,retainMemberSnapshot} from '../../services/api';
import {authorityProjection,hasCapability,type AuthorityProjection} from '../../services/authority';
import {currentChromeStyle} from '../../services/layout';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {clientOperationKey,matchShipmentCarrier,scanShipmentNumber,type ShipmentCarrier} from '../../services/orders';
import {redemptionLabels,type PointsRedemption} from '../../services/points';
import {beijingCivilInstant} from '../../services/business-time';
type Row=PointsRedemption&{address:Record<string,string>};
type PendingCommand={key:string;path:string;data:Record<string,unknown>;method:'POST'|'PUT';token:string;context:number};
function beijingTime(value:unknown){const t=Date.parse(String(value));return Number.isFinite(t)?new Date(t+8*3600000).toISOString().slice(0,16).replace('T',' ')+'（北京时间）':'待核对';}
const publicationLabels:Record<string,string>={draft:'未上架',published:'已上架',withdrawn:'已下架'};
const labels:Record<string,string>={daily:'每日护理',note:'有效感受',streak7:'每连续7天',streak30:'每连续30天',post:'体验笔记',featured:'精选加分',comment:'有效评论',questionnaire:'首次基础建档',firstOrder:'首次购物',inviteSponsor:'邀请人奖励',inviteFriend:'好友首购奖励',postWeeklyLimit:'每周计分笔记数',commentDailyLimit:'每日计分评论数',expiryMonths:'有效自然月数',reminderDays:'到期提醒天数',discountBps:'现金订单抵扣比例（万分比）',pointsPerYuan:'抵扣1元所需积分',refundGraceDays:'过期积分退回宽限天数',birthdayMultiplier:'生日购物倍数',taskVersion:'任务规则版本',firstPost:'首次发帖',originalPost:'原创护理心得',originalMonthlyLimit:'原创心得每月上限',experiencePost:'产品体验',experienceMonthlyLimit:'产品体验每月上限',share:'有效内容分享',shareDailyLimit:'内容分享每日上限',suggestion:'有效建议',suggestionMonthlyLimit:'建议每月上限',profile:'首次完善资料',commentMinHan:'评论最少汉字数',postMinHan:'心得最少汉字数',experienceMinHan:'体验最少汉字数',memberDay:'会员日日期',dailyShoppingMultiplier:'日常购物倍率',shoppingPointsPerYuan:'每元实付商品基础积分',awardOnPayment:'有效支付后发放',inviteExclusive:'受邀与首购互斥',shareOrder:'分享下单奖励',shareOrderWindowDays:'分享下单归因天数'};
type Policy = {
 version:string; state:string; rules:Record<string,number>; starts_at:string;
 ends_at?:string|null; retired_at?:string|null; monthly_budget?:number|null;
 monthly_issuance?:Array<{month:string;issued:string;overReminder:boolean}>;
};
function policyRecord(policy:Policy,now:number){
 // A new approval retires its predecessor immediately, but only the retirement instant ends its validity.
 const starts=Date.parse(policy.starts_at);
 const end=Math.min(...[policy.ends_at,policy.retired_at].filter((t):t is string=>!!t).map(t=>Date.parse(t)));
 const approved=policy.state==='active'||policy.state==='retired';
 const historical=approved&&(end<=now||(policy.state==='retired'&&end===Infinity));
 const stateLabel=policy.state==='draft'?'待复核':historical?'历史版本':
  !approved||!Number.isFinite(starts)||Number.isNaN(end)?'待核对':starts>now?'待生效':'生效版本';
 return {...policy,historical,stateLabel,startsLabel:beijingTime(policy.starts_at),
  endsLabel:end===Infinity?'':Number.isFinite(end)?beijingTime(new Date(end).toISOString()):'待核对'};
}
type PolicyRow=ReturnType<typeof policyRecord>;
function policyDetails(policy:PolicyRow,current?:PolicyRow){
 const reference=current?.version!==policy.version?current?.rules:undefined;
 const keys=new Set([...Object.keys(labels),...Object.keys(policy.rules),...Object.keys(reference??{})]);
 return [...keys].filter(id=>policy.rules[id]!=null||reference?.[id]!=null).map(id=>({
  id,label:labels[id]??id,value:policy.rules[id]??'—',current:reference?.[id]??'—',
  changed:!!reference&&policy.rules[id]!==reference[id]
 })).sort((a,b)=>Number(b.changed)-Number(a.changed));
}
const closedPolicies={historyOpen:false,expandedPolicy:'',details:[] as ReturnType<typeof policyDetails>,comparePolicy:false};
function policyView(records:Policy[],historyOpen:boolean,expanded:string){
 const now=Date.now(), rows=records.map(p=>policyRecord(p,now));
 const policies=rows.filter(p=>!p.historical),historyPolicies=rows.filter(p=>p.historical);
 const current=policies.find(p=>p.stateLabel==='生效版本');
 const selected=rows.find(p=>p.version===expanded&&(!p.historical||historyOpen));
 return {policies,historyPolicies,historyOpen:historyOpen&&!!historyPolicies.length,
  expandedPolicy:selected?.version??'',details:selected?policyDetails(selected,current):[],
  comparePolicy:!!selected&&!!current&&selected!==current};
}
Page({
 onPageScroll(event: { scrollTop: number }) {
   if (this.visible) rememberPageScroll(this, event);
 },
 cancelScrollRestore() { cancelPageScrollRestore(this); },
  dismissNativeKeyboardOnTap,
 token:'',context:0,visible:false,epoch:0,target:{memberId:'',redemptionId:''},openedTarget:false,pendingCommand:null as PendingCommand|null,
 data:{suggestionRows:[] as Array<{id:string;memberId:string;name:string;userCode:string;body:string;version:number}>,suggestionError:'',offerSelected:null as any,offerMode:'redeem',offerPoints:'',offerEnabled:true,offerLimit:'0',discountEnabled:true,promoChoice:'daily',promoStarts:'',promoEnds:'',targetMemberId:'',chromeStyle:currentChromeStyle(),authority:null as AuthorityProjection|null,loading:true,busy:false,commandPending:false,error:'',notice:'',canFulfill:false,canPolicy:false,canFeature:false,canProduct:false,
  offers:[] as Array<{skuId:string;skuVersion:number;points:number;redeemable:boolean;memberLimit:number;discountEnabled:boolean;promotionStartsAt:string|null;promotionEndsAt:string|null;productId:string;productVersion:number;name:string;label:string;displayImage:string;displayLabel:string;shoppingPointsMultiplier:number;publicationStatus:string;publicationLabel:string}>,firstPurchaseReview:[] as Array<{awardedOrder:string;earlierOrder:string|null;reason:string}>,reconciliation:[] as Array<{member_id:string;checked_at:string}>,policies:[] as PolicyRow[],historyPolicies:[] as PolicyRow[],items:[] as Row[],nextCursor:null as string|null,state:'placed',states:[{id:'placed',label:'待发货'},{id:'return_requested',label:'退货待核对'},{id:'all',label:'全部兑换'}],
  selected:null as Row|null,carrier:'',carrierCode:'',carrierChoices:[] as ShipmentCarrier[],tracking:'',reason:'',postId:'',featureReason:'',policyVersion:'',startsAt:'',ruleFields:[] as Array<{id:string;label:string;value:string}>,policyOpen:false,...closedPolicies},
 onLoad(q:Record<string,string|undefined>={}){this.target={memberId:q.memberId||'',redemptionId:q.redemptionId||''};this.setData({targetMemberId:this.target.memberId});if(q.redemptionId)this.setData({state:'all'});},
 onShow(){
  const token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();
  const changed=token!==this.token||context!==this.context;
  if(this.visible&&!changed&&this.data.busy)return;
  this.visible=true;this.epoch++;
  if(!retainMemberSnapshot(this)||changed){
   this.pendingCommand=null;
   this.clearOperatorView('');
  }
  this.token=token;this.context=context;
  this.setData({busy:false,policyOpen:false,commandPending:!!this.pendingCommand});
  if(requireMemberAccess())void this.load();
 },
 scrollKey() {
  return JSON.stringify([this.token,this.context,this.target.memberId,this.target.redemptionId,this.data.state,this.data.authority?.capabilities]);
 },
 onHide(){
  if(this.data.authority && !this.data.loading && !this.data.busy && !this.data.error) pausePageScroll(this,this.scrollKey());
  else clearPageScroll(this);
  this.visible=false;this.epoch++;cancelPageReads(this);this.setData({suggestionRows:[],offerSelected:null,suggestionError:'',authority:null,selected:null,reason:'',carrier:'',tracking:'',items:[],canFulfill:false,canPolicy:false,canFeature:false,canProduct:false});},onUnload(){this.onHide();clearPageScroll(this);this.pendingCommand=null;},onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 current(epoch:number){
  // An older callback must never clear a newer operator's view. The API can
  // clear the current token before it rejects a read or write with 401.
  if(!this.visible||epoch!==this.epoch)return false;
  if(this.token&&this.token===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision())return true;
  this.pendingCommand=null;
  this.clearOperatorView('登录状态已变化，请重新登录。');
  return false;
 },
 clearOperatorView(error:string){
  this.epoch++;cancelPageReads(this);clearPageScroll(this);
  this.setData({loading:false,busy:false,authority:null,canFulfill:false,canFeature:false,canProduct:false,canPolicy:false,
   selected:null,offerSelected:null,policyOpen:false,items:[],nextCursor:null,suggestionRows:[],suggestionError:'',
   firstPurchaseReview:[],reconciliation:[],offers:[],policies:[],historyPolicies:[],...closedPolicies,ruleFields:[],carrierChoices:[],carrier:'',carrierCode:'',
   offerPoints:'',offerLimit:'0',offerEnabled:true,discountEnabled:true,promoChoice:'daily',promoStarts:'',promoEnds:'',
   tracking:'',reason:'',postId:'',featureReason:'',policyVersion:'',startsAt:'',notice:'',commandPending:!!this.pendingCommand,error});
 },
 revokeAccess(e:unknown){
  const failure=e as {status?:number;code?:string;title?:string};
  if(failure?.status!==401&&failure?.status!==403&&failure?.code!=='AUTH_REVOKED')return false;
  if(failure.status===401||failure.code==='AUTH_REVOKED')this.pendingCommand=null;
  this.clearOperatorView(failure.title||'积分管理权限已变化，请返回管理中心。');
  return true;
 },
 async load(){if(!this.current(this.epoch)||this.data.busy)return;cancelPageReads(this);const epoch=++this.epoch;this.setData({loading:true,error:'',authority:null,canPolicy:false,canFulfill:false,canFeature:false,canProduct:false});try{const authority=await authorityProjection(this);if(!this.current(epoch))return;const canPolicy=hasCapability(authority,'commerce.money.reconcile'),canFulfill=hasCapability(authority,'commerce.fulfillment.manage'),canFeature=hasCapability(authority,'community.moderate'),canProduct=hasCapability(authority,'commerce.product.manage');
  if(authority.version!==1||!authority.managementAvailable||!canPolicy&&!canFulfill&&!canFeature&&!canProduct)throw {title:'当前账号没有积分管理权限。'};
  const data=await pageRead<any>(this,{path:'/v1/management/points'});if(!this.current(epoch))return;
  this.setData({authority,canPolicy,canFulfill,canFeature,canProduct,offers:data.offers.map((r:any)=>({...r,displayImage:nativeCatalogImage(r.image),displayLabel:catalogSkuLabel(r.name,r.label),publicationLabel:publicationLabels[r.publicationStatus]??'待核对'})),firstPurchaseReview:data.firstPurchaseReview??[],reconciliation:data.reconciliation,...policyView(data.policies,canPolicy&&this.data.historyOpen,canPolicy?this.data.expandedPolicy:''),ruleFields:Object.entries(data.defaultRules).map(([id,value])=>({id,label:labels[id]??id,value:String(value)})),loading:false});
  await Promise.all([canFeature&&this.loadSuggestionReview(epoch),canFulfill&&this.readRedemptions(false,epoch)]);
  if(!this.current(epoch))return;
  const key=this.scrollKey();
  resumePageScroll(this,key,()=>this.current(epoch) && !!this.data.authority && !this.data.selected &&
    !this.data.error && !this.data.suggestionError && !this.data.loading && key===this.scrollKey());
 }catch(e){if(this.current(epoch)&&!this.revokeAccess(e)){clearPageScroll(this);this.setData({loading:false,authority:null,error:(e as {title?:string}).title||'暂时无法读取积分管理数据。'});}}},
 async readRedemptions(more=false,epoch=0){epoch=epoch||this.epoch;if(!this.current(epoch)||!this.data.canFulfill||more&&!this.data.nextCursor)return;this.setData({loading:true,error:''});try{const next=await pageRead<{items:Row[];nextCursor:string|null}>(this,{path:`/v1/management/points/redemptions?state=${this.data.state}${more?'&cursor='+encodeURIComponent(this.data.nextCursor!):''}${this.target.memberId?'&memberId='+encodeURIComponent(this.target.memberId):''}${this.target.redemptionId?'&redemptionId='+encodeURIComponent(this.target.redemptionId):''}`});if(!this.current(epoch))return;
  const previous=more?this.data.items:[],ids=new Set(previous.map(r=>r.id));this.setData({items:previous.concat(next.items.filter(r=>!ids.has(r.id)).map(r=>({...r,stateLabel:r.warehouseManaged&&r.state==='placed'?'云仓待发货':redemptionLabels[r.state]??'待核对'}))),nextCursor:next.nextCursor});if(!this.openedTarget&&this.target.redemptionId){this.openedTarget=true;const row=this.data.items.find(r=>r.id===this.target.redemptionId);if(row)this.setData({selected:row,carrier:'',carrierCode:'',carrierChoices:[],tracking:''});else this.setData({error:'兑换记录不存在或不属于该用户'});}
 }catch(e){if(this.current(epoch)&&!this.revokeAccess(e))this.setData({error:'暂时无法读取兑换记录。'});}finally{if(this.current(epoch))this.setData({loading:false});}},
 selectState(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.loading||this.data.commandPending)return;const state=sectionTabValue(e);if(this.data.state===state||!this.data.states.some(s=>s.id===state))return;this.setData({state,items:[],nextCursor:null});void this.readRedemptions();},more(){void this.readRedemptions(true);},
 choose(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.commandPending)return;const selected=this.data.items.find(r=>r.id===e.currentTarget.dataset.id);if(selected)this.setData({selected,carrier:'',carrierCode:'',carrierChoices:[],tracking:'',reason:'',error:''});},
 input(e:WechatMiniprogram.Input){const key=String(e.currentTarget.dataset.field);if(this.data.busy||this.data.commandPending||!['carrier','tracking','reason','postId','featureReason','policyVersion','startsAt'].includes(key))return;this.setData({[key]:e.detail.value,...(key==='carrier'?{carrierCode:''}:key==='tracking'?{carrierChoices:[],...(this.data.carrierCode?{carrier:'',carrierCode:''}:{})}:{})});},
 async detectCarrier(){
  const selected=this.data.selected,epoch=this.epoch,tracking=this.data.tracking.normalize('NFKC').trim();
  if(selected?.state!=='placed'||selected.warehouseManaged||!this.data.canFulfill||this.data.busy||this.data.commandPending||!/^[A-Za-z0-9-]{6,64}$/.test(tracking))return;
  try{
   const {candidates}=await matchShipmentCarrier(tracking);
   if(this.current(epoch)&&this.data.selected?.id===selected.id&&this.data.tracking.normalize('NFKC').trim()===tracking&&!this.data.busy&&!this.data.commandPending)
    this.setData({carrierChoices:candidates});
  }catch(error){if(this.current(epoch))this.revokeAccess(error);}
 },
 selectCarrier(e:WechatMiniprogram.TouchEvent){
  if(this.data.busy||this.data.commandPending)return;
  const carrier=this.data.carrierChoices.find(c=>c.id===e.currentTarget.dataset.id);
  if(carrier)this.setData({carrier:carrier.name,carrierCode:carrier.id,carrierChoices:[]});
 },
 async scanTracking(){
  const selected=this.data.selected,epoch=this.epoch;
  if(selected?.state!=='placed'||selected.warehouseManaged||!this.data.canFulfill||this.data.busy||this.data.commandPending)return;
  try{
   const tracking=await scanShipmentNumber(80);
   if(tracking&&this.current(epoch)&&this.data.selected?.id===selected.id){
    this.setData({tracking,carrierChoices:[],...(this.data.carrierCode?{carrier:'',carrierCode:''}:{})});
    void this.detectCarrier();
   }
  }catch(error){if(this.current(epoch)&&this.data.selected?.id===selected.id)this.setData({error:(error as {title?:string}).title??'扫码未完成，请输入运单号。'});}
 },
 close(){if(!this.data.busy)this.setData({selected:null,policyOpen:false,offerSelected:null});},
 async fulfill(){const selected=this.data.selected;if(!selected||selected.state==='placed'&&selected.warehouseManaged||this.data.busy||this.data.commandPending||!this.data.canFulfill||!['placed','return_requested'].includes(selected.state))return;
  if(this.data.reason.trim().length<4||this.data.reason.trim().length>500){this.setData({error:'请填写4–500字的处理依据。'});return;}
  const carrierName=this.data.carrier.normalize('NFKC').trim(),trackingNumber=this.data.tracking.normalize('NFKC').trim(),carrierCode=this.data.carrierCode;
  if(selected.state==='placed'&&(!carrierName||carrierName.length>50||!/^[A-Za-z0-9-]{6,80}$/.test(trackingNumber))){this.setData({error:'请填写承运商和6–80位真实运单号。'});return;}
  const action=selected.state==='placed'?'ship':'return_received',epoch=this.epoch;
  const answer=await wx.showModal({title:action==='ship'?'确认已交付承运商？':'确认已收到并核对退货？',content:action==='ship'?'按填写的真实运单保存发货事实。':'退回该笔原积分；退回商品不会自动恢复为可售库存。',confirmText:'确认保存'});if(!this.current(epoch)||!answer.confirm)return;
  await this.command(`/v1/management/points/redemptions/${selected.id}/${action}`,{expectedVersion:selected.version,reason:this.data.reason,...(action==='ship'?{carrierName,trackingNumber,...(carrierCode?{carrierCode}:{})}:{})});},
 openOffer(e:WechatMiniprogram.TouchEvent){if(!this.current(this.epoch)||!this.data.canProduct||this.data.busy||this.data.commandPending)return;const offer=this.data.offers.find(r=>r.skuId===e.currentTarget.dataset.id);if(!offer)return;const local=(date:string|null)=>date?new Date(Date.parse(date)+8*3600000).toISOString().slice(0,16).replace('T',' '):'';
  this.setData({offerSelected:offer,offerMode:e.currentTarget.dataset.mode==='shopping'?'shopping':'redeem',offerPoints:String(offer.points),offerEnabled:offer.redeemable,offerLimit:String(offer.memberLimit),discountEnabled:offer.discountEnabled,promoChoice:offer.shoppingPointsMultiplier===3?'presale':'daily',promoStarts:local(offer.promotionStartsAt),promoEnds:local(offer.promotionEndsAt),error:''});},
 offerInput(e:WechatMiniprogram.Input){const field=String(e.currentTarget.dataset.field);if(this.data.busy||this.data.commandPending||!['offerPoints','offerLimit','promoStarts','promoEnds'].includes(field))return;this.setData({[field]:e.detail.value});},
 offerSwitch(e:WechatMiniprogram.SwitchChange){const field=String(e.currentTarget.dataset.field);if(!this.data.busy&&!this.data.commandPending&&['offerEnabled','discountEnabled'].includes(field))this.setData({[field]:e.detail.value});},
 choosePromotion(e:WechatMiniprogram.TouchEvent){const value=e.currentTarget.dataset.value;if(!this.data.busy&&!this.data.commandPending&&['daily','presale'].includes(String(value)))this.setData({promoChoice:value});},
 async saveOffer(){const offer=this.data.offerSelected;if(!this.current(this.epoch)||!offer||this.data.busy||this.data.commandPending||!this.data.canProduct)return;
  if(this.data.offerMode==='redeem'){const points=this.data.offerPoints.trim(),limit=this.data.offerLimit.trim();if(points&&!/^\d+$/.test(points)||!/^\d+$/.test(limit)){this.setData({error:'请填写整数积分和限兑数量'});return;}await this.command(`/v1/management/points/skus/${offer.skuId}/offer`,{expectedVersion:offer.skuVersion,points:points?Number(points):null,enabled:this.data.offerEnabled,memberLimit:Number(limit)},'PUT');return;}
  const parse=(value:string)=>/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)?beijingCivilInstant(value.slice(0,10),value.slice(11)):null;
  const startsAt=parse(this.data.promoStarts.trim()),endsAt=parse(this.data.promoEnds.trim());if(this.data.promoChoice==='presale'&&(!startsAt||!endsAt||endsAt<=startsAt)){this.setData({error:'请填写有效的北京时间起止日期和时间'});return;}
  await this.command(`/v1/management/points/products/${offer.productId}/multiplier`,{expectedVersion:offer.productVersion,multiplier:this.data.promoChoice==='presale'?3:1,startsAt,endsAt,discountEnabled:this.data.discountEnabled,reason:'管理员配置商品积分活动与抵扣范围'},'PUT');
 },
 async loadSuggestionReview(epoch=0){epoch=epoch||this.epoch;if(!this.current(epoch))return;try{const result=await pageRead<{items:any[]}>(this,{path:'/v1/management/points/suggestions'});if(this.current(epoch))this.setData({suggestionRows:result.items,suggestionError:''});}catch(e){if(this.current(epoch)&&!this.revokeAccess(e))this.setData({suggestionRows:[],suggestionError:'建议队列暂未加载'});}},
 async reviewSuggestion(e:WechatMiniprogram.TouchEvent){const item=this.data.suggestionRows.find(r=>r.id===e.currentTarget.dataset.id),state=String(e.currentTarget.dataset.state),epoch=this.epoch;if(!item||!this.data.canFeature||this.data.busy||this.data.commandPending||!['approved','rejected'].includes(state))return;
  const answer=await wx.showModal({title:state==='approved'?'采纳这条有效建议？':'暂不采纳这条建议？',editable:true,placeholderText:'至少4字审核依据',confirmText:'确认审核'});if(this.current(epoch)&&answer.confirm)await this.command(`/v1/management/points/suggestions/${item.id}/review`,{expectedVersion:item.version,state,reason:answer.content??''});
 },
 async feature(){if(!this.data.canFeature||this.data.busy||this.data.commandPending)return;const postId=this.data.postId.trim(),reason=this.data.featureReason.trim();
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(postId)||reason.length<4||reason.length>500){this.setData({error:'请填写有效笔记编号和4–500字的精选依据。'});return;}
  await this.command(`/v1/management/points/featured/${postId}`,{reason});},
 openPolicy(){if(this.data.canPolicy&&!this.data.busy&&!this.data.commandPending)this.setData({policyOpen:true,error:''});},
 toggleHistory(){
  if(!this.data.authority||!this.data.canPolicy||this.data.targetMemberId||!this.data.historyPolicies.length)return;
  if(this.data.historyOpen&&this.data.historyPolicies.some(p=>p.version===this.data.expandedPolicy))this.setData(closedPolicies);
  else this.setData({historyOpen:!this.data.historyOpen});
 },
 togglePolicy(e:WechatMiniprogram.TouchEvent){
  if(!this.data.authority||!this.data.canPolicy||this.data.targetMemberId)return;
  const version=String(e.currentTarget.dataset.id);
  const selected=this.data.policies.find(p=>p.version===version)??(this.data.historyOpen&&this.data.historyPolicies.find(p=>p.version===version));
  if(!selected)return;
  const current=this.data.policies.find(p=>p.stateLabel==='生效版本'),open=this.data.expandedPolicy!==version;
  this.setData({expandedPolicy:open?version:'',details:open?policyDetails(selected,current):[],comparePolicy:open&&!!current&&current!==selected});
 },
 ruleInput(e:WechatMiniprogram.Input){if(this.data.busy||this.data.commandPending)return;const id=String(e.currentTarget.dataset.id);this.setData({ruleFields:this.data.ruleFields.map(f=>f.id===id?{...f,value:e.detail.value}:f)});},
 async propose(){if(!this.data.canPolicy||this.data.busy||this.data.commandPending)return;const time=this.data.startsAt.trim();if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time)){this.setData({error:'请按北京时间 YYYY-MM-DD HH:mm 填写生效时间。'});return;}
  const rules:Record<string,number>={};for(const f of this.data.ruleFields){if(!/^\d+$/.test(f.value)||!Number.isSafeInteger(Number(f.value))){this.setData({error:'每项规则请填写非负整数。'});return;}rules[f.id]=Number(f.value);}
  const startsAt=beijingCivilInstant(time.slice(0,10),time.slice(11));if(!startsAt){this.setData({error:'请填写有效生效时间。'});return;}
  const version=this.data.policyVersion.trim();if(!/^[A-Za-z0-9._-]{8,80}$/.test(version)){this.setData({error:'规则版本须为8–80位英文、数字或 . _ -。'});return;}
  await this.command('/v1/management/points/policies',{version,rules,startsAt,endsAt:null});},
 async approve(e:WechatMiniprogram.TouchEvent){if(!this.data.canPolicy||this.data.busy||this.data.commandPending)return;const version=String(e.currentTarget.dataset.id),epoch=this.epoch;const answer=await wx.showModal({title:'复核积分规则？',editable:true,placeholderText:'至少8字，填写已核对的规则及权益依据',content:'需要另一位有权限的人员复核。生效前会展示新规则，历史积分保留原批次权益。',confirmText:'确认复核'});if(this.current(epoch)&&answer.confirm)await this.command(`/v1/management/points/policies/${encodeURIComponent(version)}/approve`,{evidence:answer.content??''});},
 retryCommand(){const command=this.pendingCommand;if(this.current(this.epoch)&&command&&this.data.authority&&!this.data.loading)void this.command(command.path,command.data,command.method);},
 async command(path:string,data:Record<string,unknown>,method:'POST'|'PUT'='POST'){
  if(!this.current(this.epoch)||this.data.busy)return;
  const previous=this.pendingCommand;
  if(previous&&(previous.token!==this.token||previous.context!==this.context))return;
  if(previous&&(previous.path!==path||previous.method!==method||JSON.stringify(previous.data)!==JSON.stringify(data))){this.setData({error:'请先核对上次操作的结果。'});return;}
  const command=previous??{key:clientOperationKey('points-management'),path,data:{...data},method,token:this.token,context:this.context};
  this.pendingCommand=command;const epoch=this.epoch;this.setData({busy:true,error:'',notice:'',commandPending:true});
  try{await request({path:command.path,method:command.method,idempotencyKey:command.key,data:command.data,cacheTags:['points','orders','catalog']});
   if(this.current(epoch)&&this.pendingCommand===command){this.pendingCommand=null;this.setData({busy:false,commandPending:false,selected:null,policyOpen:false,offerSelected:null,notice:'已保存'});await this.load();}
  }catch(e){if(this.current(epoch)&&this.pendingCommand===command){
   const status=(e as {status?:number})?.status,definitive=[400,401,403,404,409,422].includes(status??0);
   if(definitive)this.pendingCommand=null;
   if(!this.revokeAccess(e))this.setData({commandPending:!definitive,error:(e as {title?:string}).title||'结果待核对，请重试原操作。'});
  }}finally{if(this.current(epoch))this.setData({busy:false});}
 },
 back(){wx.navigateBack({fail:()=>wx.redirectTo({url:'/pages/management/index'})});}
});
