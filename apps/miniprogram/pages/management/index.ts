import { openPackage, stopOpening } from "../../services/package-navigation";
import { cancelPageScrollRestore, clearPageScroll, pausePageScroll, rememberPageScroll, resumePageScroll } from "../../services/native-scroll-restore";
import { authorityProjection, hasCapability, type Capability, type AuthorityProjection } from "../../services/authority";
import { currentChromeStyle } from "../../services/layout";
import { orderRuntimeStatus } from "../../services/orders";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { cancelRuntimeRead, initialRuntimeView, runtimeActions, runtimeReadOwner, runtimeView, validateRuntime } from "../../services/commerce-runtime";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { financeSections } from "../../services/finance-sections";

type Attention={support?:{count:number};newAftersales?:{count:number};returnInstructions?:{count:number};oldRouteShipments?:{count:number};returnsToReceive?:{count:number};returnsToInspect?:{count:number};pendingRefunds?:{count:number};privacyRequests?:{count:number};privacyOverdue?:{count:number}};
function menuFlags(authority:AuthorityProjection){
 return {canSupport:hasCapability(authority,"support.read"),
   canCatalog:["commerce.product.manage","commerce.qualification.manage","commerce.inventory.manage"].some(capability=>hasCapability(authority,capability as Parameters<typeof hasCapability>[1])),
   canAftersale:["commerce.aftersale.review","commerce.return.receive","commerce.return.inspect"].some(c=>hasCapability(authority,c as Capability)),
   canOrders:hasCapability(authority,"commerce.order.read"),
   canFulfillment:hasCapability(authority,"commerce.fulfillment.manage"),
   canSharing:["member.manage","commission.rate.manage","commission.read","commission.settlement.approve"].some(c=>hasCapability(authority,c as Capability)),
   canMembers:hasCapability(authority,"member.profile.read"),
   canPrivacy:hasCapability(authority,"privacy.request.manage"),
   canRewards:["commerce.product.manage","commerce.inventory.manage","commerce.fulfillment.manage"].some(c=>hasCapability(authority,c as Capability)),
   canPoints:["commerce.money.reconcile","commerce.product.manage","commerce.fulfillment.manage","community.moderate"].some(c=>hasCapability(authority,c as Capability)),
   canCommunityPosts:hasCapability(authority,"community.moderate"),
   canEditorialComments:["editorial.manage","community.moderate"].some(c=>hasCapability(authority,c as Capability))};
}

// Page-local display values only. A returning page always reads fresh grants.
type ReturnFrame={
 grants:string;
 menu:ReturnType<typeof menuFlags>&{
  attention:Attention|null;attentionHasItems:boolean;attentionError:boolean;
  hasFinanceCapability:boolean;canFinance:boolean;
 };
};
const grantKey=(authority:AuthorityProjection)=>JSON.stringify([...authority.capabilities].sort());
const inactiveMenu={
 returning:false,financeChecking:false,
 authority:null,coreReady:false,canSupport:false,canCatalog:false,canAftersale:false,canOrders:false,
 canFulfillment:false,canSharing:false,canMembers:false,canPrivacy:false,canEditorialComments:false,
 canCommunityPosts:false,canRewards:false,canPoints:false,hasFinanceCapability:false,canFinance:false,
 attention:null,attentionHasItems:false,attentionError:false
};

Page({
 onPageScroll(event: { scrollTop: number }) {
   if (this.data.visible) rememberPageScroll(this, event);
 },
 cancelScrollRestore() { cancelPageScrollRestore(this); },
 lastSessionToken:"",lastSessionRevision:-1,openingWorkspace:false,
 returnFrame:null as ReturnFrame|null,
 appHideListener:null as null|(()=>void),
 data:{returning:false,financeChecking:false,packageOpening:"",...initialRuntimeView(),chromeStyle:currentChromeStyle(),authority:null as AuthorityProjection|null,canSupport:false,canCatalog:false,canAftersale:false,canOrders:false,canFulfillment:false,canSharing:false,canMembers:false,canPrivacy:false,canEditorialComments:false,canCommunityPosts:false,canRewards:false,canPoints:false,hasFinanceCapability:false,canFinance:false,attention:null as Attention|null,attentionHasItems:false,attentionError:false,coreReady:false,loading:true,navigating:false,error:"",epoch:0,alive:true,visible:true,runtimeEpoch:0},
 onLoad(){
  this.appHideListener=()=>{
   this.openingWorkspace=false;
   if(this.returnFrame){
    this.returnFrame=null;
    this.setData(inactiveMenu);
   }
  };
  wx.onAppHide?.(this.appHideListener);
 },
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onShow(){
  this.data.alive=true;this.data.visible=true;
  const frame=this.returnFrame;
  this.returnFrame=null;
  void this.load(frame&&this.current(this.data.epoch,this.lastSessionToken)?frame:null);
 },
 scrollKey() {
  const {authority,canFinance} = this.data;
  return JSON.stringify([this.lastSessionToken,this.lastSessionRevision,authority?.capabilities,canFinance]);
 },
 onHide(){
  const {authority,attention,attentionHasItems,attentionError,hasFinanceCapability,canFinance}=this.data;
  const retain=this.openingWorkspace&&this.data.navigating&&this.canNavigate();
  this.openingWorkspace=false;
  this.returnFrame=retain&&authority?{
   grants:grantKey(authority),
   menu:{...menuFlags(authority),attention,attentionHasItems,attentionError,hasFinanceCapability,canFinance}
  }:null;
  stopOpening(this);
  // A retained page keeps its native scroll position. Only a collapsed cold
  // view needs an explicit restore after its layout has been rebuilt.
  if(!this.returnFrame&&this.data.coreReady&&!this.data.error)pausePageScroll(this,this.scrollKey());
  else clearPageScroll(this);
  this.data.visible=false;this.data.epoch+=1;this.data.runtimeEpoch+=1;
  cancelPageReads(this);cancelRuntimeRead(this);
  if(this.returnFrame)Object.assign(this.data,inactiveMenu);
  else this.setData(inactiveMenu);
 },
 onUnload(){
  if(this.appHideListener)wx.offAppHide?.(this.appHideListener);
  this.appHideListener=null;this.openingWorkspace=false;
  this.onHide();clearPageScroll(this);this.data.alive=false;
 },
 current(epoch:number,token:string){return this.data.alive&&this.data.visible&&this.data.epoch===epoch&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastSessionRevision===commerceContextRevision();},
 acceptRead(epoch:number,token:string){
  if(this.current(epoch,token))return true;
  // The account may change while either refresh is still in flight. Do not
  // let the previous read clear a newer onShow or leave the old menu behind.
  if(this.data.visible&&this.data.alive&&this.data.epoch===epoch){
   this.data.epoch+=1;
   clearPageScroll(this);
   this.setData({...inactiveMenu,loading:false,error:"暂时无法确认管理权限"});
  }
  return false;
 },
 async load(frame:ReturnFrame|null=null){if(!this.data.visible)return;cancelPageReads(this);cancelRuntimeRead(this);
  const epoch=++this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  this.lastSessionToken=token;this.lastSessionRevision=commerceContextRevision();
  if(frame)this.setData({...frame.menu,authority:null,coreReady:false,returning:true,financeChecking:true,navigating:false,loading:false,error:""});
  else this.setData({...inactiveMenu,navigating:false,loading:true,error:""});
  const runtime = this.loadRuntime(epoch,token,!!frame);
  try{const authority=await authorityProjection(this);
    if(!this.acceptRead(epoch,token))return;
    if(authority.version!==1||!Array.isArray(authority.capabilities)||typeof authority.managementAvailable!=="boolean")throw new Error("Invalid authority projection");
    if(!authority.managementAvailable){clearPageScroll(this);this.setData({...inactiveMenu,loading:false,error:"当前账号没有管理权限。"});wx.showToast({title:"当前账号没有管理权限",icon:"none"});wx.navigateBack({fail:()=>wx.switchTab({url:"/pages/profile/index"})});return;}
    const changed=frame&&frame.grants!==grantKey(authority);
    this.setData({...(changed?{attention:null,attentionHasItems:false,attentionError:false,hasFinanceCapability:financeSections(authority,null).length>0,canFinance:false}:{}),
      ...menuFlags(authority),authority,coreReady:true,returning:false,loading:false});
    this.applyRuntime();
    void Promise.all([runtime,this.loadAttention(epoch,token)]).then(()=>{
      if(frame||!this.current(epoch,token))return;
      const key=this.scrollKey();
      resumePageScroll(this,key,()=>this.current(epoch,token) && this.data.coreReady &&
        !this.data.navigating && !this.data.attentionError && this.data.runtimeState==="ready" && key===this.scrollKey());
    });
  }catch{if(this.acceptRead(epoch,token)){clearPageScroll(this);this.setData({...inactiveMenu,loading:false,error:"暂时无法确认管理权限"});}}},
 async loadAttention(epoch:number,token:string){
  try{const result=await pageRead<{version:number;counts:Record<string,{count:number}>}>(this,{path:'/v1/management/attention'});
   if(!this.acceptRead(epoch,token))return;
   if(result.version!==1||!result.counts||Object.values(result.counts).some(row=>!Number.isSafeInteger(row.count)||row.count<0))throw Error();
   this.setData({attention:result.counts,attentionHasItems:this.hasActionableAttention(result.counts),attentionError:false});
  }catch{if(this.acceptRead(epoch,token))this.setData({attention:null,attentionHasItems:false,attentionError:true});}
 },
 hasActionableAttention(counts:Record<string,{count:number}>|null,canFinance?:boolean){
  const finance=canFinance??this.data.canFinance;
  return !!counts&&Object.entries(counts).some(([kind,row])=>kind!=="privacyOverdue"&&(kind!=="pendingRefunds"||finance)&&row.count>0);
 },
 applyRuntime(){if(this.data.returning||this.data.financeChecking)return;const actions=runtimeActions(this.data.runtimeStatus);
  const hasFinanceCapability=financeSections(this.data.authority,this.data.runtimeStatus).length>0;
  const canFinance=this.canNavigate()&&this.data.runtimeState==="ready"&&(actions.money||actions.recovery)&&hasFinanceCapability;
  this.setData({hasFinanceCapability,canFinance,attentionHasItems:this.hasActionableAttention(this.data.attention,canFinance)});},
 async loadRuntime(epoch:number,token:string,retain=false){cancelRuntimeRead(this);const attempt=++this.data.runtimeEpoch;
  if(!retain)this.setData({financeChecking:false,runtimeState:"loading",runtimeMode:"unknown",runtimeStatus:null,runtimeCopy:"正在检查资金状态…",canFinance:false,
    hasFinanceCapability:financeSections(this.data.authority,null).length>0,
    attentionHasItems:this.hasActionableAttention(this.data.attention,false)});
  try{const status=validateRuntime(await orderRuntimeStatus(runtimeReadOwner(this)));
    if(!this.acceptRead(epoch,token)||attempt!==this.data.runtimeEpoch)return;
    this.setData({...runtimeView(status),financeChecking:false});this.applyRuntime();
  }catch{if(this.acceptRead(epoch,token)&&attempt===this.data.runtimeEpoch)this.setData({financeChecking:false,runtimeState:"error",runtimeMode:"unknown",runtimeStatus:null,runtimeCopy:"资金状态暂不可用，请重试。",canFinance:false,
    attentionHasItems:this.hasActionableAttention(this.data.attention,false)});}},
 retryRuntime(){if(!this.data.visible)return;if(!this.current(this.data.epoch,this.lastSessionToken)){void this.load();return;}void this.loadRuntime(this.data.epoch,this.lastSessionToken);},
 canNavigate(){return this.data.coreReady&&this.current(this.data.epoch,this.lastSessionToken);},
 can(capability:Parameters<typeof hasCapability>[1]){return this.canNavigate()&&hasCapability(this.data.authority,capability);},
 openWorkspace(url:string){
  if(!this.canNavigate()||this.data.navigating)return;
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  this.openingWorkspace=true;
  this.setData({navigating:true});openPackage(this,{url,fail:()=>{if(this.current(epoch,token)){this.openingWorkspace=false;this.setData({navigating:false});}}},()=>this.current(epoch,token)&&this.canNavigate());
 },
 openEditorialComments(){
  if(this.can("editorial.manage")||this.can("community.moderate"))this.openWorkspace("/pages/community-review/index?source=editorial");
 },
 openCommunityPosts(){if(this.can("community.moderate"))this.openWorkspace("/pages/management-community/index");else this.openEditorialComments();},
 openSharing(){if(this.data.canSharing)this.openWorkspace("/pages/management-sharing/index");},
 openSupport(){if(this.can("support.read"))this.openWorkspace("/pages/management-support/index");},
 openCatalog(){if(this.data.canCatalog)this.openWorkspace("/pages/management-catalog/index");},
 openAftersale(event?:WechatMiniprogram.TouchEvent){if(!this.data.canAftersale)return;
  const filter=String(event?.currentTarget?.dataset?.attention??'');
  if(filter&&!['requested','instruction','old_route','receiving','inspection'].includes(filter))return;
  const required=filter==='receiving'?'commerce.return.receive':filter==='inspection'?'commerce.return.inspect':'commerce.aftersale.review';
  if(filter&&!this.can(required as Capability))return;
  this.openWorkspace(`/pages/aftersale/index?mode=management${filter?`&attention=${filter}`:''}`);},
 openOrders(){if(this.data.canOrders)this.openWorkspace("/pages/management-orders/index");else this.openFulfillment();},
 openFulfillment(){if(this.can("commerce.fulfillment.manage"))this.openWorkspace("/pages/management-fulfillment/index");},
 openMembers(){if(this.data.canMembers)this.openWorkspace("/pages/management-members/index");},
 openPrivacy(){if(this.can("privacy.request.manage"))this.openWorkspace("/pages/management-privacy/index");},
 openRewards(){if(this.data.canRewards)this.openWorkspace("/pages/management-rewards/index");},
 openPoints(){if(this.data.canPoints)this.openWorkspace("/pages/management-points/index");},
 openFinance(event?:WechatMiniprogram.TouchEvent){
  const refund=event?.currentTarget?.dataset?.attention==="refund";
  if(!this.data.financeChecking&&this.data.canFinance&&(!refund||this.can("commerce.refund.approve")))
    this.openWorkspace(refund?"/pages/management-finance/index?section=refund":"/pages/management-finance/index");
 },
 retry(){void this.load();},
 back(){
  if(!this.data.visible||this.data.navigating)return;
  const epoch=this.data.epoch,token=this.lastSessionToken;
  this.setData({navigating:true});
  wx.navigateBack({fail:()=>{
    if(!this.current(epoch,token))return;
    wx.switchTab({url:"/pages/profile/index",fail:()=>{
      if(!this.current(epoch,token))return;
      this.setData({navigating:false});
      wx.showToast({title:"暂时无法返回，请重试",icon:"none"});
    }});
  }});
 }
});
