import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { authorityProjection, hasCapability } from "../../services/authority";
import {beijingDateLabel} from "../../services/business-time";
import { currentChromeStyle } from "../../services/layout";
import { request, requireMemberAccess, resumeAuthentication } from "../../services/api";
import { pageRead, cancelPageReads } from "../../services/page-requests";
import { commerceContextRevision } from "../../services/commerce-command-store";
type PrivacyRow={id:string;kind:string;message:string;status:string;waitingOn:"operator"|"member";response:string|null;replyHistory:Array<{actor:'operator'|'member';body:string;createdAt:string;version:number}>;latestMemberReply?:{body:string}|null;profileVersion:number|null;version:number;due_at:string;execution:{type:string;status:string}|null;kindLabel?:string;statusLabel?:string;dueLabel?:string;executionLabel?:string;editable?:boolean;correctionLabel?:string};
type PrivacyPage={items:PrivacyRow[];nextCursor:string|null};
const kinds:Record<string,string>={access:"查询 / 导出",correct:"信息更正",delete:"删除请求",close_account:"注销账号",withdraw:"撤回同意",other:"其他请求"};
const states:Record<string,string>={received:"待受理",verifying:"待核验",reviewing:"处理中",approved:"已批准",executing:"执行中",completed:"已完成",partially_completed:"部分完成",failed:"执行失败",rejected:"已拒绝",canceled:"已取消",responded:"已回复"};
const executionStates:Record<string,string>={planned:"待执行",approved:"待执行",running:"执行中",succeeded:"已完成",partially_succeeded:"部分完成",failed:"执行失败",canceled:"已取消",expired:"副本已过期"};
const editable=new Set(["received","verifying","reviewing","responded"]);
function displayRow(row:PrivacyRow):PrivacyRow{const target=/^(昵称|微信号)：([^\r\n]+)$/.exec((row.latestMemberReply?.body||row.message).trim());return {...row,kindLabel:kinds[row.kind]||"其他请求",statusLabel:row.status==="responded"?(row.waitingOn==="member"?"待用户补充":"已回复待处理"):states[row.status]||"待核验",dueLabel:beijingDateLabel(row.due_at),executionLabel:row.execution?(executionStates[row.execution.status]||"待核对"):"",editable:editable.has(row.status),correctionLabel:target?`${target[1]}：${target[2]!.trim()}`:""};}
function detailState(row:PrivacyRow){
 return {selected:row,response:row.response||"",statusIndex:row.status==="responded"?(row.waitingOn==="member"?2:1):0,actionError:""};
}
Page({
  dismissNativeKeyboardOnTap,
 openedTarget:false,target:{memberId:'',requestId:''},lastToken:"",lastRevision:-1,epoch:0,visible:false,readPending:false,timer:null as ReturnType<typeof setInterval>|null,
 data:{chromeStyle:currentChromeStyle(),items:[] as PrivacyRow[],nextCursor:null as string|null,moreBusy:false,moreError:"",selected:null as PrivacyRow|null,response:"",statusIndex:0,statusOptions:["处理中","回复进度","请用户补充"],loading:true,busy:false,coreReady:false,error:"",actionError:"",notice:""},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onLoad(q:Record<string,string|undefined>={}){this.openedTarget=false;this.target={memberId:q.memberId||'',requestId:q.requestId||''};},
 onShow(){this.visible=true;return this.load();},
 onHide(){this.visible=false;this.epoch++;cancelPageReads(this);this.stopPolling();this.readPending=false;this.setData({items:[],nextCursor:null,moreBusy:false,moreError:"",selected:null,response:"",coreReady:false,busy:false,actionError:"",notice:""});},
 onUnload(){this.onHide();},
 current(epoch:number,token:string){return this.visible&&epoch===this.epoch&&token===this.lastToken&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastRevision===commerceContextRevision();},
 stopPolling(){if(this.timer!==null)clearInterval(this.timer);this.timer=null;},
 startPolling(){this.stopPolling();if(this.visible&&this.data.coreReady&&!this.data.moreBusy)this.timer=setInterval(()=>void this.load(true),6000);},
 invalidate(message:string){this.stopPolling();this.setData({items:[],nextCursor:null,moreBusy:false,moreError:"",selected:null,response:"",coreReady:false,busy:false,error:message});},
 async load(silent=false){
  if(!this.visible||this.readPending||(silent&&(this.data.busy||this.data.moreBusy)))return;
  if(silent&&!this.current(this.epoch,this.lastToken)){this.invalidate("身份已变化，请重新核验权限。");return;}
  if(!silent){cancelPageReads(this);this.stopPolling();this.epoch++;this.lastToken=getApp<IAppOption>().globalData.sessionToken;this.lastRevision=commerceContextRevision();this.setData({items:[],nextCursor:null,moreBusy:false,moreError:"",selected:null,response:"",coreReady:false,loading:true,error:"",actionError:""});}
  const epoch=this.epoch,token=this.lastToken;this.readPending=true;
  try{
   if(!token){requireMemberAccess();throw {status:401};}
   const authority=await authorityProjection(this);
   if(!this.current(epoch,token))return;
   if(authority.version!==1||!authority.managementAvailable||!hasCapability(authority,"privacy.request.manage"))throw {status:403};
   // Expanded pages retain their rows and draft, but never stop checking
   // revocable authority. Re-entry starts at the first page.
   if(silent&&this.data.items.length>30)return;
   const page=await pageRead<PrivacyPage>(this,{path:'/v1/management/privacy-requests?page=1'+(this.target.requestId?'&requestId='+encodeURIComponent(this.target.requestId)+'&memberId='+encodeURIComponent(this.target.memberId):'')});
   if(!this.current(epoch,token))return;
   const items=page.items.map(displayRow);
   const chosen=this.data.selected,latest=chosen?items.find(row=>row.id===chosen.id):null;
   const changed=chosen&&(!latest||latest.version!==chosen.version);
   const targetId=this.target.requestId;
   const openTarget=!!targetId&&!this.openedTarget&&!chosen;
   const target=openTarget?items.find(row=>row.id===targetId):undefined;
   if(target)this.openedTarget=true;
   this.setData({items,nextCursor:page.nextCursor,coreReady:true,error:"",
    ...(target?detailState(target):openTarget?{actionError:"受理记录不存在或不属于该用户"}:{}),
    ...(changed?{selected:null,response:"",actionError:"受理记录已变化，请重新选择后查看最新结果。"}:{})});
  }catch(error){if(this.current(epoch,token))this.invalidate([401,403].includes((error as {status?:number})?.status??0)?"当前身份没有隐私受理权限，请返回管理中心或重试。":"受理记录暂时无法同步，请重试。");}
  finally{if(this.visible&&epoch===this.epoch){this.readPending=false;this.setData({loading:false});if(!this.current(epoch,token))this.invalidate("身份已变化，请重新核验权限。");else if(this.data.coreReady)this.startPolling();}}
 },
 async verifyUncertainResult(message:string){
  // The write may have succeeded. Re-read with fresh authority, never replay it.
  this.setData({busy:false,coreReady:false});
  const token=this.lastToken,read=this.load(),epoch=this.epoch;
  await read;
  if(this.current(epoch,token)&&this.data.coreReady)this.setData({actionError:message});
 },
 async loadMore(){
  const cursor=this.data.nextCursor;if(!cursor||!this.visible||!this.data.coreReady||this.readPending||this.data.moreBusy||this.data.busy)return;
  this.stopPolling();const epoch=this.epoch,token=this.lastToken;this.data.moreBusy=true;this.setData({moreBusy:true,moreError:""});
  try{const page=await pageRead<PrivacyPage>(this,{path:`/v1/management/privacy-requests?page=1&cursor=${encodeURIComponent(cursor)}`});
   if(!this.current(epoch,token))return;
   const seen=new Set(this.data.items.map(row=>row.id));this.setData({items:[...this.data.items,...page.items.filter(row=>!seen.has(row.id)).map(displayRow)],nextCursor:page.nextCursor});
  }catch(error){if(!this.current(epoch,token))return;
   if([401,403].includes((error as {status?:number})?.status??0))this.invalidate("当前身份没有隐私受理权限，请返回管理中心或重试。");
   else this.setData({moreError:"后续请求加载失败，请重试。"});
  }finally{if(this.visible&&epoch===this.epoch){this.data.moreBusy=false;this.setData({moreBusy:false});if(!this.current(epoch,token))this.invalidate("身份已变化，请重新核验权限。");else if(this.data.coreReady)this.startPolling();}}
 },
 canAct(){return this.data.coreReady&&this.current(this.epoch,this.lastToken)&&!this.data.busy;},
 select(event:WechatMiniprogram.TouchEvent){if(!this.canAct())return;const row=this.data.items.find(row=>row.id===String(event.currentTarget.dataset.id||""));if(row)this.setData({...detailState(row),notice:""});},
 closeDetail(){if(this.canAct())this.setData({selected:null,response:"",actionError:""});},
 onResponse(event:WechatMiniprogram.Input){if(this.canAct())this.setData({response:event.detail.value,actionError:"",notice:""});},
 onStatus(event:WechatMiniprogram.PickerChange){if(this.canAct()){const index=Number(event.detail.value);this.setData({statusIndex:index>=0&&index<=2?index:0});}},
 async submit(){
  const row=this.data.selected;if(!this.canAct()||!row?.editable)return;
  const response=this.data.response.trim();if(!response||Array.from(response).length>4000){this.setData({actionError:"请填写不超过 4000 字的具体回复。"});return;}
  cancelPageReads(this);this.stopPolling();this.epoch++;this.readPending=false;const epoch=this.epoch,token=this.lastToken;this.setData({busy:true,actionError:"",notice:""});
  try{await request({path:`/v1/management/privacy-requests/${encodeURIComponent(row.id)}/response`,method:"POST",data:{status:this.data.statusIndex===0?"reviewing":"responded",waitingOn:this.data.statusIndex===2?"member":"operator",response,expectedVersion:row.version}});
   if(!this.current(epoch,token))return;this.setData({busy:false,selected:null,response:"",notice:this.data.statusIndex===2?"已请用户补充；收到回复后回到待办。":"回复已保存，请继续处理请求。"});await this.load();
  }catch(error){if(!this.current(epoch,token))return;const status=(error as {status?:number})?.status;
   if(status===401||status===403)this.invalidate("权限已失效，回复未获确认。请重新核验。");
   else if(status===409){this.setData({busy:false});await this.load();if(this.visible&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastRevision===commerceContextRevision())this.setData({actionError:"记录已变化或回复已被接收，请查看最新内容后再操作。"});}
   else await this.verifyUncertainResult("回复结果待核对，请勿重复提交。");
  }finally{if(this.visible&&epoch===this.epoch){this.setData({busy:false});if(!this.current(epoch,token))this.invalidate("身份已变化，请重新核验权限。");}}
 },
  async executeCorrection(){
    const row=this.data.selected;
    if(!this.canAct()||!row?.editable||row.kind!=="correct"||!row.correctionLabel||row.profileVersion===null)return;
    const promptEpoch=this.epoch,owner=this.lastToken;
    let confirmed:WechatMiniprogram.ShowModalSuccessCallbackResult;
    try{
      confirmed=await wx.showModal({title:"确认更正会员资料？",content:`按用户明确提供的内容更正${row.correctionLabel}。保存后将读回核对，并撤销包含旧资料的副本。`,confirmText:"确认更正"});
    }catch{return;}
    if(!confirmed.confirm||!this.current(promptEpoch,owner)||!this.canAct()||this.data.selected?.id!==row.id||this.data.selected?.version!==row.version||this.data.selected?.profileVersion!==row.profileVersion)return;
    cancelPageReads(this);this.stopPolling();this.epoch++;this.readPending=false;
    const epoch=this.epoch,token=this.lastToken;this.setData({busy:true,actionError:"",notice:""});
    try{
      await request({path:`/v1/management/privacy-requests/${encodeURIComponent(row.id)}/profile-correction`,method:"POST",
        data:{expectedVersion:row.version,expectedProfileVersion:row.profileVersion}});
      if(!this.current(epoch,token))return;
      this.setData({busy:false,coreReady:false,selected:null,response:""});
      const read=this.load(),readEpoch=this.epoch;
      await read;
      if(this.current(readEpoch,token)&&this.data.coreReady)this.setData({notice:"资料已更正，用户可在申请记录中查看结果。"});
    }catch(error){
      if(!this.current(epoch,token))return;
      const status=(error as {status?:number})?.status;
      if(status===401||status===403)this.invalidate("权限已失效，更正结果未获确认。请重新核验。");
      else if(status===409)await this.verifyUncertainResult((error as {title?:string}).title||"请求或资料已变化，请核对最新记录。");
      else if(status===422||status===423)this.setData({actionError:(error as {title?:string}).title||"当前资料不能更正，请核对请求。"});
      else await this.verifyUncertainResult("请核对申请记录和最新资料，勿重复提交更正。");
    }finally{
      if(this.visible&&epoch===this.epoch){
        if(!this.current(epoch,token))this.invalidate("身份已变化，请重新核验权限。");
        else {this.setData({busy:false});if(this.data.coreReady)this.startPolling();}
      }
    }
  },
 retry(){if(this.data.busy)return;if(!getApp<IAppOption>().globalData.sessionToken){resumeAuthentication();return;}void this.load();},
 back(){if(!this.target.requestId&&this.data.selected&&!this.data.busy){this.setData({selected:null,response:"",actionError:""});return;}wx.navigateBack({fail:()=>wx.redirectTo({url:"/pages/management/index"})});}
});
