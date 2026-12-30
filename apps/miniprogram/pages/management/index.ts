import { openPackage, stopOpening } from "../../services/package-navigation";
import { cancelPageScrollRestore, clearPageScroll, pausePageScroll, rememberPageScroll, resumePageScroll } from "../../services/native-scroll-restore";
import { authorityProjection, hasCapability, type Capability, type AuthorityProjection } from "../../services/authority";
import { currentChromeStyle } from "../../services/layout";
import { orderRuntimeStatus } from "../../services/orders";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { cancelRuntimeRead, initialRuntimeView, runtimeActions, runtimeReadOwner, runtimeView, validateRuntime } from "../../services/commerce-runtime";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { financeSections } from "../../services/finance-sections";

Page({
 onPageScroll(event: { scrollTop: number }) {
   if (this.data.visible) rememberPageScroll(this, event);
 },
 cancelScrollRestore() { cancelPageScrollRestore(this); },
 lastSessionToken:"",lastSessionRevision:-1,
 data:{packageOpening:"",...initialRuntimeView(),chromeStyle:currentChromeStyle(),authority:null as AuthorityProjection|null,canSupport:false,canCatalog:false,canAftersale:false,canOrders:false,canFulfillment:false,canSharing:false,canMembers:false,canPrivacy:false,canEditorialComments:false,canCommunityPosts:false,canRewards:false,canPoints:false,hasFinanceCapability:false,canFinance:false,attention:null as null|{support?:{count:number};newAftersales?:{count:number};returnInstructions?:{count:number};oldRouteShipments?:{count:number};returnsToReceive?:{count:number};returnsToInspect?:{count:number};pendingRefunds?:{count:number};privacyRequests?:{count:number};privacyOverdue?:{count:number}},attentionHasItems:false,attentionError:false,coreReady:false,loading:true,navigating:false,error:"",epoch:0,alive:true,visible:true,runtimeEpoch:0},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onShow(){this.data.alive=true;this.data.visible=true;this.setData({navigating:false});void this.load();},
 scrollKey() {
  const {authority,canFinance} = this.data;
  return JSON.stringify([this.lastSessionToken,this.lastSessionRevision,authority?.capabilities,canFinance]);
 },
 onHide(){stopOpening(this);
  if(this.data.coreReady && !this.data.error) pausePageScroll(this,this.scrollKey());
  else clearPageScroll(this);
  this.data.visible=false;this.data.epoch+=1;this.data.runtimeEpoch+=1;cancelPageReads(this);cancelRuntimeRead(this);this.setData({canSupport:false,canCatalog:false,canAftersale:false,canOrders:false,canFulfillment:false,canSharing:false,canMembers:false,canPrivacy:false,canEditorialComments:false,canCommunityPosts:false,canRewards:false,canPoints:false,hasFinanceCapability:false,canFinance:false,attention:null,attentionHasItems:false,attentionError:false,coreReady:false});},
 onUnload(){stopOpening(this);this.onHide();clearPageScroll(this);this.data.alive=false;},
 current(epoch:number,token:string){return this.data.alive&&this.data.visible&&this.data.epoch===epoch&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastSessionRevision===commerceContextRevision();},
 async load(){if(!this.data.visible)return;cancelPageReads(this);cancelRuntimeRead(this);
  const epoch=++this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  this.lastSessionToken=token;this.lastSessionRevision=commerceContextRevision();
  this.setData({authority:null,canSupport:false,canCatalog:false,canAftersale:false,canOrders:false,canFulfillment:false,canSharing:false,canMembers:false,canPrivacy:false,canEditorialComments:false,canCommunityPosts:false,canRewards:false,canPoints:false,hasFinanceCapability:false,canFinance:false,attention:null,attentionHasItems:false,attentionError:false,coreReady:false,loading:true,error:""});
  const runtime = this.loadRuntime(epoch,token);
  try{const authority=await authorityProjection(this);
    if(!this.current(epoch,token))return;
    if(authority.version!==1||!Array.isArray(authority.capabilities)||typeof authority.managementAvailable!=="boolean")throw new Error("Invalid authority projection");
    if(!authority.managementAvailable){clearPageScroll(this);this.setData({loading:false,error:"当前账号没有管理权限。"});wx.showToast({title:"当前账号没有管理权限",icon:"none"});wx.navigateBack({fail:()=>wx.switchTab({url:"/pages/profile/index"})});return;}
    this.setData({authority,coreReady:true,canSupport:hasCapability(authority,"support.read"),canCatalog:["commerce.product.manage","commerce.qualification.manage","commerce.inventory.manage"].some(capability=>hasCapability(authority,capability as Parameters<typeof hasCapability>[1])),canAftersale:["commerce.aftersale.review","commerce.return.receive","commerce.return.inspect"].some(c=>hasCapability(authority,c as Capability)),canOrders:hasCapability(authority,"commerce.order.read"),canFulfillment:hasCapability(authority,"commerce.fulfillment.manage"),canSharing:["member.manage","commission.rate.manage","commission.read","commission.settlement.approve"].some(c=>hasCapability(authority,c as Capability)),canMembers:hasCapability(authority,"member.profile.read"),canPrivacy:hasCapability(authority,"privacy.request.manage"),canRewards:["commerce.product.manage","commerce.inventory.manage","commerce.fulfillment.manage"].some(c=>hasCapability(authority,c as Capability)),canPoints:["commerce.money.reconcile","commerce.product.manage","commerce.fulfillment.manage","community.moderate"].some(c=>hasCapability(authority,c as Capability)),canCommunityPosts:hasCapability(authority,"community.moderate"),canEditorialComments:["editorial.manage","community.moderate"].some(c=>hasCapability(authority,c as Capability)),loading:false});
    this.applyRuntime();
    void Promise.all([runtime,this.loadAttention(epoch,token)]).then(()=>{
      if(!this.current(epoch,token))return;
      const key=this.scrollKey();
      resumePageScroll(this,key,()=>this.current(epoch,token) && this.data.coreReady &&
        !this.data.navigating && !this.data.attentionError && this.data.runtimeState==="ready" && key===this.scrollKey());
    });
  }catch{if(this.current(epoch,token)){clearPageScroll(this);this.setData({authority:null,coreReady:false,loading:false,error:"暂时无法确认管理权限"});}}},
 async loadAttention(epoch:number,token:string){
  try{const result=await pageRead<{version:number;counts:Record<string,{count:number}>}>(this,{path:'/v1/management/attention'});
   if(!this.current(epoch,token))return;
   if(result.version!==1||!result.counts||Object.values(result.counts).some(row=>!Number.isSafeInteger(row.count)||row.count<0))throw Error();
   this.setData({attention:result.counts,attentionHasItems:this.hasActionableAttention(result.counts),attentionError:false});
  }catch{if(this.current(epoch,token))this.setData({attention:null,attentionHasItems:false,attentionError:true});}
 },
 hasActionableAttention(counts:Record<string,{count:number}>|null,canFinance?:boolean){
  const finance=canFinance??this.data.canFinance;
  return !!counts&&Object.entries(counts).some(([kind,row])=>kind!=="privacyOverdue"&&(kind!=="pendingRefunds"||finance)&&row.count>0);
 },
 applyRuntime(){const actions=runtimeActions(this.data.runtimeStatus);
  const hasFinanceCapability=financeSections(this.data.authority,this.data.runtimeStatus).length>0;
  const canFinance=this.canNavigate()&&this.data.runtimeState==="ready"&&(actions.money||actions.recovery)&&hasFinanceCapability;
  this.setData({hasFinanceCapability,canFinance,attentionHasItems:this.hasActionableAttention(this.data.attention,canFinance)});},
 async loadRuntime(epoch:number,token:string){cancelRuntimeRead(this);const attempt=++this.data.runtimeEpoch;
  this.setData({runtimeState:"loading",runtimeMode:"unknown",runtimeStatus:null,runtimeCopy:"正在检查资金状态…",canFinance:false,
    hasFinanceCapability:financeSections(this.data.authority,null).length>0,
    attentionHasItems:this.hasActionableAttention(this.data.attention,false)});
  try{const status=validateRuntime(await orderRuntimeStatus(runtimeReadOwner(this)));
    if(!this.current(epoch,token)||attempt!==this.data.runtimeEpoch)return;
    this.setData(runtimeView(status));this.applyRuntime();
  }catch{if(this.current(epoch,token)&&attempt===this.data.runtimeEpoch)this.setData({runtimeState:"error",runtimeCopy:"资金状态暂不可用，请重试。",canFinance:false,
    attentionHasItems:this.hasActionableAttention(this.data.attention,false)});}},
 retryRuntime(){if(!this.data.visible)return;if(!this.current(this.data.epoch,this.lastSessionToken)){void this.load();return;}void this.loadRuntime(this.data.epoch,this.lastSessionToken);},
 canNavigate(){return this.data.coreReady&&this.current(this.data.epoch,this.lastSessionToken);},
 can(capability:Parameters<typeof hasCapability>[1]){return this.canNavigate()&&hasCapability(this.data.authority,capability);},
 openWorkspace(url:string){
  if(!this.canNavigate()||this.data.navigating)return;
  const epoch=this.data.epoch,token=getApp<IAppOption>().globalData.sessionToken;
  this.setData({navigating:true});openPackage(this,{url,fail:()=>{if(this.current(epoch,token))this.setData({navigating:false});}},()=>this.current(epoch,token)&&this.canNavigate());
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
  if(this.data.canFinance&&(!refund||this.can("commerce.refund.approve")))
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
