import {watchVisibleParcel,retryVisibleRead,stopWatchingParcel} from '../../services/parcel-refresh';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {confirmCreditOwner} from '../../services/points-feedback';
import{sectionTabValue}from'../../services/section-tabs';
import {requireMemberAccess,retainMemberSnapshot,request} from '../../services/api';
import {currentChromeStyle} from '../../services/layout';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {cancelPageReads,pageRead} from '../../services/page-requests';
import {clientOperationKey,memberAddresses,type CheckoutAddress} from '../../services/orders';
import {referralPurchaseRule,readMyPoints,readPointsClub,readPointsGifts,readMyRedemptions,redemptionLabels,type PointsTask,type PointRules,type PointsSnapshot,type PointsClub,type PointsGift,type PointsRedemption} from '../../services/points';
import {pendingPointsGift,preparePointsGift,dispatchPointsGift,inspectPointsGift} from '../../services/points-gift-recovery';
import {nativeCatalogImage} from '../../services/catalog';
import {beijingDateParts} from '../../services/business-time';
type GuideTaskRow=PointsTask&{complete:boolean;statusLabel:string;actionLabel:string};
type GiftTrackEvent={time:string;label:string;message:string};
type GiftTrackReply={status:'available'|'empty'|'unavailable';events:GiftTrackEvent[]};
type GiftTrackView={id:string;version:number;loading:boolean;message:string;events:Array<GiftTrackEvent&{key:string;date:string}>};
const rewardCheckIntervalMs=5_000;
const readRetryDelaysMs=[2_000,5_000,15_000];
function guideTaskRow(task:PointsTask):GuideTaskRow{
 const {state,bucket,count,limit,id}=task;
 if(state==='completed'||state==='limit'){
  const period=state==='completed'?'':bucket.length===7?'本月':'今日';
  return {...task,complete:true,statusLabel:period+'任务完成',actionLabel:'查看明细'};
 }
 if(state==='login')return {...task,complete:false,statusLabel:'登录后查看进度',actionLabel:'去登录'};
 if(state==='pending')return {...task,complete:false,statusLabel:id==='suggestion'?'审核中':'积分入账中',actionLabel:id==='suggestion'?'查看进度':''};
 if(count&&limit===0)return {...task,complete:true,statusLabel:`已完成 ${count} 次`,actionLabel:'继续邀请'};
 if(limit>1)return {...task,complete:false,statusLabel:`${count?'已完成 ':''}${count??0} / ${limit}`,actionLabel:count?'继续完成':'前往完成'};
 return {...task,complete:false,statusLabel:'未完成',actionLabel:'前往完成'};
}
function pointRuleRows(r:PointRules){if(r.taskVersion===2)return [
 {title:'每天记录，认真分享',copy:`每日护理${r.daily}分，满10个有效字的感受再得${r.note}分。连续7天${r.streak7}分、30天${r.streak30}分，可循环，中断重计。评论需至少${r.commentMinHan}个汉字，每日最多${r.commentDailyLimit}条。点赞和浏览不计分。`},
 {title:'真实体验同样值得',copy:`首次发帖${r.firstPost}分；原创护理心得每月${r.originalMonthlyLimit}篇，每篇${r.originalPost}分；产品体验需关联商品、使用天数和真实过程/感受，每月${r.experienceMonthlyLimit}篇，每篇${r.experiencePost}分。同篇心得与体验不叠加，首次奖励可叠加。正面、负面反馈一视同仁，重复内容不计分；下架或删除撤回对应奖励。`},
 {title:'购物与分享',copy:`实付商品每满1元计1基础分，不含运费；日常2倍，已配置预售期3倍，两者不叠加。有效支付后到账，退款按原快照冲回。普通首购${r.firstOrder}分。${referralPurchaseRule(r)}积分与分享官佣金分开计算。`},
 {title:'兑换与抵扣',copy:`100积分抵1元。每月${r.memberDay}日可多次抵扣，每笔最多抵可参与商品现金金额的20%，运费不抵。商品范围以结算与后台配置为准。积分兑换单独计价和校验库存，失败不扣分。`},
 {title:'有效期与退款',copy:`获得后${r.expiryMonths}个自然月有效，提前${r.reminderDays}天提醒。取消释放原批次预占；退款按实际商品现金退款比例返还抵扣积分，已到期的退回积分延长${r.refundGraceDays}天。奖励撤回不足时形成欠分，后续所得先冲抵。已发放和已下单事实保留原规则。不可提现、转让。`}
 ];return [{title:'护理与连续记录',copy:`每日首次有效护理记录 ${r.daily} 分；满10个有效字的感受额外 ${r.note} 分。同日多个产品只计一次。每连续满7天加 ${r.streak7} 分，每满30天加 ${r.streak30} 分，可叠加并循环；中断重新计数。不要求每天使用洗发水。`},
   {title:'建档与社区',copy:`首次完成基础护理建档 ${r.questionnaire} 分，跳过个人情况或拒绝可选授权不影响。安全检查通过的体验笔记 ${r.post} 分，每周最多 ${r.postWeeklyLimit} 篇；官方精选额外 ${r.featured} 分。同日最多 ${r.commentDailyLimit} 条有效评论，每条 ${r.comment} 分。重复或无意义内容不计分，删除或下架计分内容会撤回奖励。`},
   {title:'购物与邀请',copy:`现金实付商品每满1元基础1分；商品公示3倍时按订单倍率计分，运费不计；首笔有效订单额外 ${r.firstOrder} 分，确认收货后处理。生日当月首单购物积分在商品倍率基础上再乘 ${r.birthdayMultiplier}（3倍商品合计6倍），生日须在下单前填写，每年可设置一次。经邀请分享注册并完成首购收货，邀请人 ${r.inviteSponsor} 分、好友 ${r.inviteFriend} 分。退款会撤回奖励，不重复重置首购资格。`},
   {title:'使用与有效期',copy:`${r.pointsPerYuan} 积分可抵扣商品价1元，单笔最高 ${(r.discountBps/100).toFixed(0)}%，运费不抵扣；全部正常上架商品均可纯积分兑换。获得后 ${r.expiryMonths} 个自然月内有效，提前 ${r.reminderDays} 天在此提示。取消订单释放预占，已过期部分按原规则失效；实际退款退回原批次，已到期的退回积分延长 ${r.refundGraceDays} 天。不可提现或转让。`},
   {title:'异常和权益',copy:'新规则仅处理生效后的新事实，每笔奖励有唯一来源。已使用奖励被撤回后形成欠分，后续所得优先冲抵，欠分未清不能使用积分。规则变更提前公示，已到账积分按原权益保留，积分到账后可查看明细，异常可联系客服。'}];}
Page({
  dismissNativeKeyboardOnTap,
 token:'',context:0,visible:false,syncing:false,readFailures:0,connected:true,trackingAttempt:0,giftRecheckPending:false,
 syncTimer:null as ReturnType<typeof setTimeout>|null,
 networkListener:null as ((result: {isConnected?:boolean;errMsg?:string})=>void)|null,
 data:{guideMode:false,taskRows:[] as GuideTaskRow[],suggestionOpen:false,suggestionBody:'',suggestionKey:'',suggestionPendingBody:'',suggestions:[] as Array<{id:string;body:string;state:string;reason:string|null}>,suggestionBusy:false,suggestionError:'',chromeStyle:currentChromeStyle(),points:null as PointsSnapshot|null,club:null as PointsClub|null,balanceClass:'',loading:true,loadingMore:false,
  navigating:false,loadAttempt:0,pageAlive:true,receiptVersion:0,error:'',clubError:'',giftError:'',moreError:'',actionError:'',actionStatus:'',busy:false,
  section:'earn',sections:[{id:'earn',label:'赚积分'},{id:'ledger',label:'积分明细'},{id:'gifts',label:'积分兑换'}],
  source:'all',sources:[{id:'all',label:'全部'},{id:'earn',label:'获得'},{id:'spend',label:'使用'},{id:'expiry',label:'失效'},{id:'adjustment',label:'其他变动'}],
  gifts:[] as PointsGift[],redemptions:[] as PointsRedemption[],addresses:[] as CheckoutAddress[],giftSelected:null as PointsGift|null,selectedAddressId:'',
  rulesOpen:false,giftTracking:null as GiftTrackView|null,
  redemptionsCursor:null as string|null,redemptionsLoading:false,redemptionsError:'',giftQuantity:1,giftTotal:0,addressesState:'loading',addressError:'',recoveryPending:false,recoveryRetryable:false,recoveryKey:'',expiryDate:'',upcomingRules:[] as Array<{version:string;startsLabel:string;rows:Array<{title:string;copy:string}>}>,rulesRows:[] as Array<{title:string;copy:string}>},
 onLoad(query:Record<string,string|undefined>={}){this.data.pageAlive=true;this.setData({guideMode:query.guide==='1'});},onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onShow(){this.visible=true;this.data.pageAlive=true;const token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();
  // 首次进入也要登记快照归属，避免第一次返回时清空同一会员的内容。
  const retained=retainMemberSnapshot(this);
  if(this.token!==token||this.context!==context||!retained){
   this.setData({suggestionBusy:false,suggestionOpen:false,suggestionBody:'',suggestionKey:'',suggestionPendingBody:'',suggestions:[],suggestionError:'',taskRows:[],points:null,club:null,gifts:[],redemptions:[],redemptionsCursor:null,redemptionsError:"",redemptionsLoading:false,giftTracking:null,addresses:[],giftSelected:null,balanceClass:'',selectedAddressId:'',addressesState:'loading',addressError:'',recoveryPending:false,recoveryRetryable:false,recoveryKey:'',error:'',clubError:'',giftError:'',actionError:'',actionStatus:'',rulesOpen:false,rulesRows:[],upcomingRules:[]});
  }
  this.token=token;this.context=context;this.readFailures=0;this.connected=true;
  if(!this.networkListener&&typeof wx.onNetworkStatusChange==='function'&&typeof wx.offNetworkStatusChange==='function'){
   this.networkListener=({isConnected})=>{
    if(typeof isConnected!=='boolean')return;
    this.connected=isConnected;
    if(isConnected)this.readFailures=0;
    this.scheduleSync();
   };
   wx.onNetworkStatusChange(this.networkListener);
  }
  if(!token&&this.data.guideMode){void this.loadPublicGuide();return;}if(!requireMemberAccess()){this.setData({loading:false,error:'登录后即可查看积分。'});return;}
  this.setData({navigating:false,busy:false,suggestionBusy:false,loadingMore:false,redemptionsLoading:false,giftTracking:null});void this.load();
 },
 onHide(){
  stopWatchingParcel(this);
  this.visible=false;this.data.loadAttempt++;this.trackingAttempt++;this.syncing=false;
  this.stopSync();cancelPageReads(this);
  if(this.networkListener){wx.offNetworkStatusChange(this.networkListener);this.networkListener=null;}
  this.setData({busy:false,suggestionBusy:false,giftTracking:null});
 },
 onUnload(){this.data.pageAlive=false;this.onHide();},
 current(attempt?:number){return this.data.pageAlive&&this.visible&&(attempt??this.data.loadAttempt)===this.data.loadAttempt&&this.token===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 stopSync(){if(this.syncTimer!==null)clearTimeout(this.syncTimer);this.syncTimer=null;},
 hasReadError(){return Boolean(this.data.error||this.data.clubError||this.data.giftError||this.data.addressError);},
 scheduleSync(){
  this.stopSync();
  if(!this.current()||!this.connected||this.syncing||!this.token&&!this.data.guideMode)return;
  const pending=this.data.section==='earn'&&Boolean(this.data.club?.pendingRewardSources);
  const retrying=this.hasReadError();
  const delay=retrying
   ?readRetryDelaysMs[this.readFailures]??(pending?readRetryDelaysMs[readRetryDelaysMs.length-1]:undefined)
   :pending?rewardCheckIntervalMs:undefined;
  if(delay===undefined)return;
  this.syncTimer=setTimeout(()=>{
   this.syncTimer=null;
   if(!this.current())return;
   if(this.data.busy||this.data.suggestionBusy||this.data.loadingMore||this.data.redemptionsLoading){this.scheduleSync();return;}
   if(retrying)this.readFailures=Math.min(this.readFailures+1,readRetryDelaysMs.length);
   if(this.token)void this.load(true);else void this.loadPublicGuide(true);
  },delay);
 },
 async load(quiet=false){
  if(!this.current()||!this.token||quiet&&this.syncing)return;
  this.stopSync();
  if(!quiet){this.giftRecheckPending=false;cancelPageReads(this);this.data.loadAttempt++;}
  const attempt=this.data.loadAttempt;
  this.syncing=true;
  const pendingBefore=this.data.club?.pendingRewardSources??0;
  if(!quiet)this.setData({loading:true,loadingMore:false,redemptionsLoading:false,error:'',clubError:'',giftError:'',moreError:'',addressError:'',addressesState:'loading'});
  const readBalance=async()=>{
   try{
    const points=await readMyPoints(this.data.source,null,this);
    if(!this.current(attempt))return;
    // An automatic check should not replace the ledger while the member is paging through it.
    const previous=this.data.points;
    const keepEntries=quiet&&this.data.section==='ledger'&&previous&&
     (this.data.loadingMore||previous.entries.length>points.entries.length);
    this.setData({points:keepEntries?{...points,entries:previous.entries,nextCursor:previous.nextCursor}:points,
     balanceClass:String(points.projection.available).length>=8?'points-hero__balance--compact':'',
     expiryDate:points.expiring.earliestAt?new Date(Date.parse(points.expiring.earliestAt)+8*3600000).toISOString().slice(0,10):'',error:''});
   }catch{if(this.current(attempt))this.setData({error:'积分暂时无法更新。'});}
  };
  const loadClub=readPointsClub(this).then(c=>{
   if(!this.current(attempt))return;
   confirmCreditOwner(c.memberId);this.setData({club:c,taskRows:(c.tasks??[]).map(guideTaskRow),clubError:''});this.projectRules();
   if(this.data.guideMode)return;
   try{const pending=pendingPointsGift(c.memberId);this.setData({recoveryPending:Boolean(pending),recoveryRetryable:Boolean(pending?.payload),recoveryKey:pending?.key??''});}
   catch{this.setData({recoveryPending:true,recoveryRetryable:false,recoveryKey:'',actionError:'上次兑换待确认，可联系客服。'});}
  }).catch(()=>{if(this.current(attempt))this.setData({clubError:'积分任务暂时无法更新。'});});
  const reads=[loadClub];
  if(quiet||pendingBefore>0){
   // Read the balance after progress so a just-settled reward can be reflected in both.
   reads.push(loadClub.then(()=>this.current(attempt)?readBalance():undefined));
  }else reads.push(readBalance());
  if(!this.data.guideMode&&(!quiet||this.data.giftError)){
   reads.push(Promise.allSettled([readPointsGifts(this),readMyRedemptions(null,this)]).then(([gifts,redemptions])=>{
    if(!this.current(attempt))return;
    const offers=gifts.status==='fulfilled'&&gifts.value.enabled?gifts.value.items.map(g=>({...g,image:g.image?nativeCatalogImage(g.image):null,stockLabel:g.availableQuantity<1?'暂时兑完':'剩余 '+g.availableQuantity+' 份'})):[];
    const chosen=this.data.giftSelected;
    const offer=chosen&&offers.find(g=>g.skuId===chosen.skuId&&g.version===chosen.version&&g.policyVersion===chosen.policyVersion&&g.points===chosen.points);
    this.setData({gifts:offers,...(chosen?(offer&&offer.availableQuantity>=this.data.giftQuantity
     ?{giftSelected:offer}
     :{giftSelected:null,actionError:gifts.status==='rejected'?'兑换信息暂时无法核对。':'礼品或库存已变化，请重新选择。'}):{})});
    if(redemptions.status==='fulfilled')this.setData({redemptionsCursor:redemptions.value.nextCursor,redemptionsError:'',redemptions:redemptions.value.items.map(r=>({...r,stateLabel:r.state==='shipped'&&r.signedAt?'已签收':redemptionLabels[r.state]??'状态待核对'}))});
    this.setData({giftError:gifts.status==='rejected'||redemptions.status==='rejected'?'兑换商品或记录暂时无法更新。':''});
   }));
  }
  if(!this.data.guideMode&&(!quiet||this.data.addressError)){
   reads.push(memberAddresses(this).then(result=>{if(!this.current(attempt))return;
    const {addresses}=result;
    const selected=this.data.selectedAddressId;
    const previous=this.data.addresses.find(item=>item.id===selected);
    const changed=!!selected&&!addresses.some(item=>item.id===selected&&item.version===previous?.version);
    this.setData({addresses,addressesState:'ready',addressError:'',...(changed?{selectedAddressId:''}:{})});})
    .catch(()=>{if(this.current(attempt))this.setData({addressesState:'error',addressError:'收货地址暂时无法更新。'});}));
  }
  await Promise.allSettled(reads);
  if(!this.current(attempt))return;
  this.syncing=false;
  if(!this.data.clubError&&pendingBefore>(this.data.club?.pendingRewardSources??0))this.setData({receiptVersion:this.data.receiptVersion+1});
  if(!quiet)this.setData({loading:false});
  if(this.data.giftSelected&&(this.data.recoveryPending||!this.data.club?.enabled||this.data.clubError)){
   this.setData({giftSelected:null,actionError:this.data.recoveryPending?'请先核对上次兑换。':'当前暂不可兑换。'});
  }
  if(!this.hasReadError())this.readFailures=0;
  this.scheduleSync();
 },
 selectSection(e:WechatMiniprogram.TouchEvent){
  const section=sectionTabValue(e,'id');
  if(this.data.busy||section===this.data.section||!this.data.sections.some(s=>s.id===section))return;
  this.setData({section,actionError:'',actionStatus:''});
  if(section==='ledger'&&!this.data.loadingMore)void this.load();
  else this.scheduleSync();
 },
 selectSource(e:WechatMiniprogram.TouchEvent){const source=String(e.currentTarget.dataset.id);if(this.data.loading||this.data.loadingMore||source===this.data.source||!this.data.sources.some(s=>s.id===source))return;this.setData({source,points:null});void this.load();},
 async loadMore(){const p=this.data.points;if(!p?.nextCursor||this.data.loadingMore||this.data.loading)return;const attempt=this.data.loadAttempt,source=this.data.source;this.setData({loadingMore:true,moreError:''});
  try{const next=await readMyPoints(source,p.nextCursor,this);if(!this.current(attempt)||source!==this.data.source)return;const ids=new Set(p.entries.map(e=>e.id));this.setData({points:{...next,entries:p.entries.concat(next.entries.filter(e=>!ids.has(e.id)))}});
  }catch{if(this.current(attempt))this.setData({moreError:'更多记录加载失败，请重试。'});}finally{if(this.current(attempt))this.setData({loadingMore:false});}
 },
 async loadPublicGuide(quiet=false){
  this.stopSync();cancelPageReads(this);
  const attempt=++this.data.loadAttempt;this.syncing=true;
  if(!quiet)this.setData({loading:true});
  try{
   const guide=await pageRead<{policy:{rules:PointRules}|null;tasks:PointsTask[]}>(this,{path:'/v1/points/guide',authMode:'public'});
   if(!this.current(attempt))return;
   this.setData({taskRows:guide.tasks.map(guideTaskRow),rulesRows:guide.policy?pointRuleRows(guide.policy.rules):[],error:''});this.readFailures=0;
  }catch{if(this.current(attempt))this.setData({error:'积分攻略暂时无法加载。'});}
  finally{if(this.current(attempt)){this.syncing=false;this.setData({loading:false});this.scheduleSync();}}
 },
 openLedger(){this.setData({guideMode:false,section:'ledger'});void this.load();},
 refreshAfterCredit(event:WechatMiniprogram.CustomEvent<{owner:string;amount:number}>){
  if(this.current()&&!this.syncing&&!this.data.busy&&!this.data.suggestionBusy&&!this.data.loading&&this.data.section==='earn'&&event.detail.owner===this.data.club?.memberId&&event.detail.amount>0)void this.load(true);
 },
 async openTask(event:WechatMiniprogram.TouchEvent){const task=this.data.taskRows.find(x=>x.id===event.currentTarget.dataset.id);if(!task?.actionLabel||this.data.navigating||this.data.busy)return;if(!requireMemberAccess('/pages/points/index?guide=1'))return;
  if(task.state==='completed'||task.state==='limit'){this.openLedger();return;}
  const destination=task.destination;if(destination==='suggestion'){this.setData({suggestionOpen:true,suggestionError:''});void this.loadSuggestions();return;}
  const urls:Record<string,string>={care:'/pages/home/index',questionnaire:'/pages/home/index',profile:'/pages/settings/index?section=profile',post:'/pages/community-compose/index?new=1&entry=text',experience:'/pages/community-compose/index?new=1&entry=text&task=experience',community:'/pages/community/index',shop:'/pages/shop/index',invite:'/pages/invite/index'};
  const url=urls[destination];if(!url)return;this.setData({navigating:true});const fail=()=>{if(this.visible)this.setData({navigating:false});wx.showToast({title:'页面暂时无法打开，请重试',icon:'none'});};if(['care','questionnaire','community','shop'].includes(destination))wx.switchTab({url,fail});else wx.navigateTo({url,fail});
 },
 closeSuggestion(){if(!this.data.suggestionBusy)this.setData({suggestionOpen:false});},
 editSuggestion(event:WechatMiniprogram.Input){if(!this.data.suggestionBusy&&!this.data.suggestionKey)this.setData({suggestionBody:event.detail.value,suggestionError:''});},
 async loadSuggestions(){const attempt=this.data.loadAttempt;try{const result=await pageRead<{items:Array<{id:string;body:string;state:string;reason:string|null}>}>(this,{path:'/v1/me/points/suggestions'});if(this.current(attempt))this.setData({suggestions:result.items});}catch{if(this.current(attempt))this.setData({suggestionError:'建议记录暂未加载。'});}},
 async submitSuggestion(){if(this.data.suggestionBusy||!this.data.club?.memberId)return;const body=this.data.suggestionPendingBody||this.data.suggestionBody.trim();if((body.match(/\p{Script=Han}/gu)??[]).length<15){this.setData({suggestionError:'请填写至少15个汉字的具体建议'});return;}
  const key=this.data.suggestionKey||clientOperationKey('points-suggestion'),attempt=this.data.loadAttempt;this.setData({suggestionBusy:true,suggestionKey:key,suggestionPendingBody:body,suggestionError:''});
  try{await request({path:'/v1/me/points/suggestions',method:'POST',idempotencyKey:key,data:{body},cacheTags:['points']});if(!this.current(attempt))return;this.setData({suggestionKey:'',suggestionPendingBody:'',suggestionBody:'',suggestionBusy:false,actionStatus:'建议已提交，审核通过后积分到账'});await this.loadSuggestions();if(this.current(attempt))await this.load();}
  catch(error){if(this.current(attempt)){const status=(error as {status?:number}).status,definite=!!status&&status<500;this.setData({suggestionBusy:false,suggestionError:(error as {title?:string}).title||'结果待确认，请重试原提交',...(definite?{suggestionKey:'',suggestionPendingBody:''}:{})});await this.recheckGiftsWhenIdle();}}
 },
 openRules(){this.setData({rulesOpen:true});},closeRules(){this.setData({rulesOpen:false});},
 projectRules(){const c=this.data.club;this.setData({rulesRows:c?.policy?pointRuleRows(c.policy.rules):[],upcomingRules:(c?.upcomingPolicies??[]).map(p=>({version:p.version,startsLabel:new Date(Date.parse(p.starts_at)+8*3600000).toISOString().slice(0,16).replace('T',' '),rows:pointRuleRows(p.rules)}))});},
 chooseGift(e:WechatMiniprogram.TouchEvent){if(!this.current()||this.data.loading||this.data.busy||this.data.recoveryPending||this.data.clubError||!this.data.club?.enabled)return;const gift=this.data.gifts.find(g=>g.skuId===e.currentTarget.dataset.id);if(!gift||gift.availableQuantity<1)return;const preferred=this.data.addresses.find(a=>a.isDefault)??this.data.addresses[0];this.setData({giftSelected:gift,giftQuantity:1,giftTotal:gift.points,selectedAddressId:preferred?.id??'',actionError:''});},
 changeGiftQuantity(e:WechatMiniprogram.TouchEvent){const g=this.data.giftSelected;if(!g||this.data.busy)return;const quantity=this.data.giftQuantity+Number(e.currentTarget.dataset.delta);if(!Number.isSafeInteger(quantity)||quantity<1||quantity>Math.min(99,g.availableQuantity))return;this.setData({giftQuantity:quantity,giftTotal:quantity*g.points});},
 async moreRedemptions(){const cursor=this.data.redemptionsCursor;if(!cursor||!this.current()||this.data.redemptionsLoading||this.data.loading||this.data.busy||this.data.giftError)return;const attempt=this.data.loadAttempt;this.setData({redemptionsLoading:true,redemptionsError:''});try{const next=await readMyRedemptions(cursor,this);if(!this.current(attempt)||cursor!==this.data.redemptionsCursor)return;
   if(next.nextCursor===cursor)throw Error('REDEMPTION_CURSOR_STALLED');
   const ids=new Set(this.data.redemptions.map(r=>r.id));
   this.setData({redemptions:this.data.redemptions.concat(next.items.filter(r=>{if(ids.has(r.id))return false;ids.add(r.id);return true;}).map(r=>({...r,stateLabel:r.state==='shipped'&&r.signedAt?'已签收':redemptionLabels[r.state]??'状态待核对'}))),redemptionsCursor:next.nextCursor});}catch{if(this.current(attempt))this.setData({redemptionsError:'更多兑换记录暂时无法加载。'});}finally{if(this.current(attempt))this.setData({redemptionsLoading:false});}},
 closeGift(){if(!this.data.busy)this.setData({giftSelected:null});},chooseAddress(e:WechatMiniprogram.TouchEvent){if(!this.data.busy)this.setData({selectedAddressId:String(e.currentTarget.dataset.id)});},
 async redeemGift(){if(!this.current()||this.data.loading||this.data.busy||this.data.recoveryPending||!this.data.giftSelected||this.data.clubError||!this.data.club?.enabled||!this.data.points||this.data.error||this.data.giftTotal>this.data.points.projection.available)return;if(this.data.addressesState!=='ready')return;const gift=this.data.giftSelected,address=this.data.addresses.find(a=>a.id===this.data.selectedAddressId);if(!address){this.setData({actionError:'请先添加并选择收货地址。'});return;}const attempt=this.data.loadAttempt;this.setData({busy:true,actionError:''});
  try{const command=preparePointsGift(this.data.club.memberId,{skuId:gift.skuId,offerVersion:gift.version,policyVersion:gift.policyVersion,expectedPoints:gift.points,quantity:this.data.giftQuantity,addressId:address.id,addressVersion:address.version});await dispatchPointsGift(command);if(this.current(attempt)){this.setData({busy:false,giftSelected:null,actionStatus:'兑换已完成，可在兑换记录中查看发货进度。'});await this.load();}}
  catch(e){if(this.current(attempt)){this.setData({busy:false,giftSelected:null,actionError:(e as {title?:string}).title||'兑换结果尚未确认，请核对原操作。'});await this.load();}}finally{if(this.current(attempt))this.setData({busy:false});}
 },
 async recoverGift(e:WechatMiniprogram.TouchEvent){if(!this.current()||this.data.busy||!this.data.club)return;const command=pendingPointsGift(this.data.club.memberId);if(!command)return;const action=String(e.currentTarget.dataset.action),attempt=this.data.loadAttempt;this.setData({busy:true,actionError:''});
  try{if(action==='retry')await dispatchPointsGift(command);else if(action==='abandon'){const answer=await wx.showModal({title:'取消尚未受理的原操作？',content:'原兑换已经完成时会显示原记录；尚未受理时会阻止这笔原请求以后再执行。',confirmText:'核对并取消'});if(!answer.confirm||!this.current(attempt))return;await inspectPointsGift(command,true);}else{const r=await inspectPointsGift(command);if(r.status==='not_found'&&this.current(attempt))this.setData({actionError:'尚未查到原兑换，可重试原操作，或取消尚未受理的原操作。'});}if(this.current(attempt)){this.setData({busy:false});await this.load();}}
  catch(e){if(this.current(attempt))this.setData({actionError:(e as {title?:string}).title||'原兑换暂时无法核对，请稍后重试。'});}finally{if(this.current(attempt)){this.setData({busy:false});await this.recheckGiftsWhenIdle();}}
 },
 copyGiftTracking(e:WechatMiniprogram.TouchEvent){
  if(!this.current())return;
  const number=this.data.redemptions.find(row=>row.id===e.currentTarget.dataset.id)?.trackingNumber;
  if(number)wx.setClipboardData({data:number});
 },
 async loadGiftTracking(e:WechatMiniprogram.TouchEvent){
  const id=String(e.currentTarget.dataset.id);
  watchVisibleParcel(this,async()=>{
    const active=this.data.giftTracking;
    if(active&&this.current()&&!this.data.busy&&!this.data.navigating)await this.refreshGiftTracking(active.id);
  });
  await this.refreshGiftTracking(id);
 },
 async refreshGiftTracking(giftId:string){
  const row=this.data.redemptions.find(item=>item.id===giftId);
  const active=this.data.giftTracking;
  if(!this.current()||this.data.busy||!row?.trackingNumber||active?.loading&&active.id===row.id&&active.version===row.version)return;
  const {id,version}=row,attempt=++this.trackingAttempt;
  const current=()=>this.current()&&attempt===this.trackingAttempt&&this.data.redemptions.some(item=>item.id===id&&item.version===version);
  const base={id,version,loading:false,message:'',events:active?.id===id&&active.version===version?active.events:[]};
  this.setData({giftTracking:{...base,loading:true}});
  try{
   const result=await pageRead<GiftTrackReply>(this,{path:`/v1/me/points/redemptions/${encodeURIComponent(id)}/tracking?version=${version}`,cacheTags:['points']});
   if(!current())return;
   if(result.status==='unavailable'){this.setData({giftTracking:{...base,message:'暂无物流更新'}});return;}
   this.setData({giftTracking:{...base,message:'',
    events:result.events.map((event,index)=>{
     const {date,time}=beijingDateParts(event.time);
     return {...event,key:`${event.time}:${index}`,date:`${date.replace(/-/g,'.')} ${time}`};
    })}});
  }catch(error){
   if(!current())return;
   if((error as {code?:string})?.code==='POINTS_GIFT_CHANGED'){
    // Retire the stale version before a prompt can accept it. A full read
    // would otherwise invalidate the owner of an in-flight write's busy flag.
    this.setData({giftTracking:null,redemptions:this.data.redemptions.filter(item=>item.id!==id)});
    this.giftRecheckPending=true;
    await this.recheckGiftsWhenIdle();return;
   }
   this.setData({giftTracking:{...base,message:'物流暂未更新',...([401,403,404].includes((error as {status?:number})?.status??0)?{events:[]}:{} )}});
   retryVisibleRead(this,error);
  }
 },
 async recheckGiftsWhenIdle(){
  if(this.giftRecheckPending&&this.current()&&!this.data.busy&&!this.data.suggestionBusy)await this.load();
 },
 async giftAction(e:WechatMiniprogram.TouchEvent){if(!this.current()||this.data.busy||this.data.loading)return;
  const id=String(e.currentTarget.dataset.id),action=String(e.currentTarget.dataset.action),r=this.data.redemptions.find(x=>x.id===id);
  if(!r||!(action==='cancel'&&r.state==='placed'||action==='receive'&&r.state==='shipped'||action==='request_return'&&['shipped','received'].includes(r.state)))return;
  const attempt=this.data.loadAttempt;this.setData({busy:true});
  const answer=await wx.showModal({title:action==='cancel'?'取消这笔礼品兑换？':action==='receive'?'已收到这份礼品？':'申请退回礼品？',content:action==='cancel'?'发货前取消会退回这笔兑换的原积分。':action==='receive'?'请在本人实际收到礼品后确认。':'请联系客服确认退货地址；工作人员收到并核对后退回原积分。',confirmText:'确认'}).catch(()=>({confirm:false}));
  if(!this.current(attempt))return;
  if(!answer.confirm||this.giftRecheckPending||!this.data.redemptions.some(row=>row.id===id&&row.version===r.version&&row.state===r.state)){
   this.setData({busy:false,...(answer.confirm&&this.giftRecheckPending?{actionError:'兑换状态已变化，请核对最新记录。'}:{})});
   await this.recheckGiftsWhenIdle();return;
  }
  this.setData({actionError:''});
  try{await request({path:`/v1/me/points/redemptions/${id}/${action}`,method:'POST',idempotencyKey:clientOperationKey('gift-'+action),data:{expectedVersion:r.version,reason:action==='cancel'?'会员主动取消发货前兑换':action==='receive'?'会员明确确认收到兑换礼品':'会员申请退回兑换礼品'},cacheTags:['points','orders','catalog']});if(this.current(attempt)){this.setData({busy:false});await this.load();}}catch(error){if(this.current(attempt)){this.setData({busy:false,actionError:(error as {title?:string}).title||'操作结果暂未确认。'});await this.load();}}finally{if(this.current(attempt))this.setData({busy:false});}
 },
 stopPropagation(){},openAddresses(){wx.navigateTo({url:'/pages/settings/index?section=addresses'});},openCommunity(){wx.switchTab({url:'/pages/community/index'});},openInvite(){wx.navigateTo({url:'/pages/invite/index'});},openSupport(){wx.navigateTo({url:'/pages/support/index'});},
 openShop(){if(this.data.navigating)return;this.setData({navigating:true});wx.switchTab({url:'/pages/shop/index',fail:()=>{if(this.data.pageAlive)this.setData({navigating:false});wx.showToast({title:'商品目录暂时无法打开',icon:'none'});}});},back(){wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});}
});
