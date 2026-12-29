import { cancelPageReads, pageRead } from '../../services/page-requests';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { downloadPrivateMedia, request, resumeAuthentication, setSessionToken } from '../../services/api';
import { commerceContextRevision } from '../../services/commerce-command-store';
import { currentChromeStyle } from '../../services/layout';
import { clientOperationKey } from '../../services/orders';
const kinds=['access','correct','delete','close_account','withdraw','other'];
const labels=['查阅或复制个人信息','更正个人信息','删除个人信息','申请注销账号','撤回个人信息处理同意','其他隐私咨询'];
const closedKinds=kinds.filter(kind=>kind!=='close_account');
const closedLabels=labels.filter((_,index)=>kinds[index]!=='close_account');
const deleteScopes=['清除账户资料','申请处理其他数据'];
const statuses:Record<string,string>={received:'已提交',verifying:'正在核实身份',reviewing:'处理中',approved:'处理中',executing:'处理中',completed:'已完成',partially_completed:'部分完成',failed:'处理未完成',rejected:'暂无法办理',canceled:'已取消',responded:'已回复'};
const executionStatuses:Record<string,string>={succeeded:'已处理',partially_succeeded:'部分资料已处理',failed:'处理遇到问题',expired:'副本已过期',canceled:'已取消'};
const deliveryStatuses:Record<string,string>={available:'数据副本可获取',revoked:'资料副本已撤销',expired:'资料副本已过期',removed:'资料副本已清理'};
const activeExportFiles=new Set<string>();
function uncertain(error:unknown){const status=(error as {status?:number})?.status;return !status||status>=500||status===408;}
function shareWasCanceled(error: unknown): boolean {
 return /^shareFileMessage:fail\s+cancel(?:led|ed)?\b/i.test(String((error as {errMsg?:string})?.errMsg??''));
}
function exportFilePath(name='cisme-private-data-copy'){
 const directory=wx.env?.USER_DATA_PATH;
 if(!directory)throw new Error('PRIVATE_COPY_DIRECTORY_UNAVAILABLE');
 return `${directory}/${name}.json`;
}
function clearExportFile(path?:string){
 if(path)activeExportFiles.delete(path);
 if(!wx.env?.USER_DATA_PATH||!wx.getFileSystemManager)return;
 wx.getFileSystemManager().unlink({filePath:path??exportFilePath(),fail:()=>{/* Retry abandoned copies on the next page open. */}});
}
function clearAbandonedExportFiles(){
 if(!wx.env?.USER_DATA_PATH||!wx.getFileSystemManager)return;
 const fs=wx.getFileSystemManager();
 if(typeof fs?.readdir!=='function')return;
 fs.readdir({dirPath:wx.env.USER_DATA_PATH,success:result=>{
  for(const name of result.files){
   if(!/^cisme-private-data-copy-[a-z0-9-]+\.json$/.test(name))continue;
   const path=`${wx.env.USER_DATA_PATH}/${name}`;
   // A second page instance must not unlink a file still used by WeChat.
   if(!activeExportFiles.has(path))clearExportFile(path);
  }
 },fail:()=>{/* Retain other app files; never clear the entire directory. */}});
}
type PrivacyPage={items:any[];nextCursor:string|null};
type ExportSelection={requestId:string;partCount:number;partNumber:number;manifestPageNumber:number;manifestPageCount:number;exportId:string};
type PendingExportSelection={token:string;revision:number;selection:ExportSelection};
function privacyToken():string {const data=getApp<IAppOption>().globalData;return data.sessionToken||data.privacyRightsToken||'';}
function displayRecord(r:any,closedRights=false){
 const delivery=closedRights&&r.execution?.scope==='member_profile_only'&&r.execution?.deliveryState==='available'
  ? '可在本页申请历史资料副本'
  : r.execution?.scope==='member_profile_only'&&r.execution?.deliveryState==='available'
   ? '会员资料副本可查看'
   : deliveryStatuses[r.execution?.deliveryState]||'';
 const executionStatus=executionStatuses[r.execution?.status]||'';
 const scopeDetail=['member_profile_only','member_portable_copy_v1'].includes(r.execution?.scope)&&delivery?`；${delivery}`:
  r.execution?.scopeCode==='member_profile_handle_v1'&&r.execution.status==='partially_succeeded'?'；已清除自报微信号，其他资料仍保留':'';
 const response=typeof r.response==='string'?r.response.trim():'';
 return {...r,execution:closedRights&&r.execution?.scope==='member_profile_only'?{...r.execution,downloadAvailable:false}:r.execution,
  shortId:typeof r.id==='string'?r.id.slice(-6).toUpperCase():'',
  label:labels[kinds.indexOf(r.kind)]||'隐私申请',
  statusLabel:r.status==='responded'&&r.waitingOn==='member'?'请补充信息':statuses[r.status]||'状态待核对',
  executionSummary:executionStatus?`${executionStatus}${scopeDetail}`:'',
  responseSummary:response&&!r.replyHistory?.some((entry:{body?:string})=>entry.body?.trim()===response)?response:''};
}
Page({
  dismissNativeKeyboardOnTap,
 recordScroll:0,
 onPageScroll({scrollTop}:WechatMiniprogram.Page.IPageScrollOption){
  if(this.data.alive&&this.data.recordsLoaded)this.recordScroll=Math.max(0,scrollTop);
 },
 identityToken:'',
 identityRevision:commerceContextRevision(),
 supplementaryDownload:null as ReturnType<typeof downloadPrivateMedia>|null,
 hiddenRecords:[] as any[],hiddenRecordToken:'',hiddenNextCursor:null as string|null,
 hiddenParts:null as PendingExportSelection|null,
 actionBusy(){return this.data.busy||this.data.replyBusy||this.data.exportBusy;},
 rememberParts(){
  const selection=this.data.visibleParts;
  const row=selection&&this.data.records.find((item:any)=>item.id===selection.requestId);
  if(selection&&row&&this.data.recordToken===privacyToken()&&this.identityRevision===commerceContextRevision())
   this.hiddenParts={token:this.data.recordToken,revision:this.identityRevision,selection:{...selection}};
 },
 clearParts(requestId?:string){
  if(!requestId||this.hiddenParts?.selection.requestId===requestId)this.hiddenParts=null;
  if(!requestId||this.data.visibleParts?.requestId===requestId)this.setData({visibleParts:null});
 },
 onLoad(){clearExportFile();clearAbandonedExportFiles();},
 data:{chromeStyle:currentChromeStyle(),authenticated:false,closedRights:false,labels,formCollapsed:false,selected:0,deleteScopes,deleteScopeIndex:0,consentGrants:[] as Array<{id:string;label:string}>,consentGrantIndex:0,consentAttempt:0,consentsLoading:false,consentsReady:false,consentsError:'',submitError:'',message:'',records:[] as any[],recordToken:'',nextCursor:null as string|null,recordsLoaded:false,loadingMore:false,moreError:'',busy:false,exportBusy:false,exportRequestId:'',loading:false,error:'',notice:'',alive:true,loadAttempt:0,operationAttempt:0,visibleExport:null as null|{requestId:string;displayName:string;wechatHandle:string},visibleParts:null as ExportSelection|null,replyFor:'',replyDraft:'',replyKey:'',replyBusy:false,supportOpening:false,historicalBalance:null as null|{available:string;pending:string;held:string}},
 onShow(){this.data.alive=true;const token=privacyToken(),revision=commerceContextRevision(),changed=token!==this.identityToken||revision!==this.identityRevision;
  if(changed){clearExportFile();this.hiddenParts=null;this.hiddenRecords=[];this.hiddenRecordToken='';this.hiddenNextCursor=null;}
  this.identityToken=token;this.identityRevision=revision;const closedRights=Boolean(getApp<IAppOption>().globalData.privacyRightsToken && !getApp<IAppOption>().globalData.sessionToken);
  const restore=this.hiddenRecordToken===token&&Boolean(token)&&!this.hiddenParts;
  const restoreY=restore?this.recordScroll:0;
  this.recordScroll=0;
  this.setData({authenticated:Boolean(token),closedRights,labels:closedRights?closedLabels:labels,
    ...(restore?{records:this.hiddenRecords,recordToken:token,nextCursor:this.hiddenNextCursor}:{records:[],recordToken:token,nextCursor:null}),
    ...(changed?{formCollapsed:false,selected:0,deleteScopeIndex:0,consentGrantIndex:0,message:'',replyFor:'',replyDraft:'',replyKey:'',notice:'',error:'',submitError:'',consentsReady:false,consentsError:''}:{}),
    ...(this.hiddenParts?{notice:'正在核对上次的数据副本位置…'}:{}),
    visibleExport:null,visibleParts:null,recordsLoaded:false,busy:false,replyBusy:false,exportBusy:false,exportRequestId:'',supportOpening:false,historicalBalance:null});void this.load(restoreY);if((closedRights?closedKinds:kinds)[this.data.selected]==='withdraw')void this.loadConsents();if(closedRights&&token)void this.loadHistoricalBalance(token);},
 onHide(){this.data.alive=false;this.stopTracking();cancelPageReads(this);this.data.loadAttempt+=1;this.data.consentAttempt+=1;this.data.operationAttempt+=1;this.supplementaryDownload?.abort();this.supplementaryDownload=null;
  this.rememberParts();
  this.hiddenRecordToken=this.data.recordToken;this.hiddenRecords=this.data.records;this.hiddenNextCursor=this.data.nextCursor;
  this.setData({visibleExport:null,visibleParts:null,records:[],recordToken:'',nextCursor:null,recordsLoaded:false,consentGrants:[],consentGrantIndex:0,consentsLoading:false,consentsReady:false,consentsError:'',loading:false,loadingMore:false,moreError:'',busy:false,replyBusy:false,exportBusy:false,exportRequestId:'',supportOpening:false,historicalBalance:null});},
 onUnload(){this.data.alive=false;this.stopTracking();cancelPageReads(this);this.data.loadAttempt+=1;this.data.consentAttempt+=1;this.data.operationAttempt+=1;this.supplementaryDownload?.abort();this.supplementaryDownload=null;
  this.hiddenRecordToken='';this.hiddenRecords=[];this.hiddenNextCursor=null;this.hiddenParts=null;},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 toggleRequestForm(){
  if(!this.data.authenticated||this.actionBusy())return;
  this.setData({formCollapsed:!this.data.formCollapsed});
 },
 choose(e:WechatMiniprogram.PickerChange){if(this.actionBusy())return;const selected=Number(e.detail.value);if(!Number.isInteger(selected)||!this.data.labels[selected])return;this.setData({selected,error:'',submitError:'',notice:''});if((this.data.closedRights?closedKinds:kinds)[selected]==='withdraw')void this.loadConsents();},
 chooseDeleteScope(e:WechatMiniprogram.PickerChange){if(this.actionBusy())return;this.setData({deleteScopeIndex:Number(e.detail.value),error:'',submitError:''});},
 chooseConsentGrant(e:WechatMiniprogram.PickerChange){if(this.actionBusy())return;this.setData({consentGrantIndex:Number(e.detail.value),error:'',submitError:''});},
 input(e:WechatMiniprogram.TextareaInput){if(this.actionBusy())return;this.setData({message:e.detail.value,submitError:''});},
 login(){resumeAuthentication('/pages/privacy-rights/index');},
 openSupport(){
  if(this.data.supportOpening)return;
  if(Boolean(getApp<IAppOption>().globalData.privacyRightsToken && !getApp<IAppOption>().globalData.sessionToken)){this.setData({notice:'可在本页提交历史申请，工作人员会在申请进度中回复。'});return;}
  if(!getApp<IAppOption>().globalData.sessionToken){resumeAuthentication('/pages/support/index');return;}
  this.setData({supportOpening:true,error:''});
  wx.navigateTo({url:'/pages/support/index',fail:()=>this.setData({supportOpening:false,error:'客服暂时无法打开，请重试。'})});
 },
 openHistoricalOrders(){
  if(!this.data.closedRights||!privacyToken())return;
  wx.navigateTo({url:'/pages/orders/index',fail:()=>this.setData({error:'历史订单暂时无法打开，请重试。'})});
 },
 async loadHistoricalBalance(token:string){
  try{
   const status=await request<{commission:{availableCents:number;pendingCents:number;paymentHeldCents:number;currency:string}}>({path:'/v1/me/commercial-membership'});
   if(!this.data.alive||!this.data.closedRights||token!==privacyToken())return;
   const amounts=status.commission;
   if(amounts?.currency!=='CNY'||![amounts.availableCents,amounts.pendingCents,amounts.paymentHeldCents].every(value=>Number.isSafeInteger(value)&&value>=0))return;
   if(amounts.availableCents+amounts.pendingCents+amounts.paymentHeldCents===0)return;
   this.setData({historicalBalance:{available:(amounts.availableCents/100).toFixed(2),pending:(amounts.pendingCents/100).toFixed(2),held:(amounts.paymentHeldCents/100).toFixed(2)}});
  }catch{/* The rights request and historical orders remain available. */}
 },
 async loadConsents(){
  const attempt=++this.data.consentAttempt,token=privacyToken(),revision=commerceContextRevision();
  this.setData({consentGrants:[],consentGrantIndex:0,consentsLoading:Boolean(token&&!this.data.closedRights),consentsReady:false,consentsError:'',submitError:''});
  if(!token||this.data.closedRights)return;
  try{
   const grants=await request<Array<{id:string;submission_id:string;purpose:string;active:boolean;revoked_at:string|null}>>({path:'/v1/me/consents'});
   if(!this.data.alive||attempt!==this.data.consentAttempt||token!==privacyToken()||revision!==commerceContextRevision())return;
   this.setData({consentsReady:true,consentGrants:grants.filter(item=>item.active&&!item.revoked_at&&['feed_readonly','publication'].includes(item.purpose))
    .map(item=>({id:item.id,label:`${item.purpose==='feed_readonly'?'社区只读展示':'提交内容发布'} · ${item.submission_id.slice(-6).toUpperCase()}`}))});
  }catch{if(this.data.alive&&attempt===this.data.consentAttempt&&token===privacyToken()&&revision===commerceContextRevision())this.setData({consentsError:'授权暂未读取，请重试。也可填写说明提交申请。'});}
  finally{if(this.data.alive&&attempt===this.data.consentAttempt)this.setData({consentsLoading:false});}
 },
 progressTimer:null as ReturnType<typeof setTimeout>|null,
 stopTracking(){if(this.progressTimer)clearTimeout(this.progressTimer);this.progressTimer=null;},
 trackProgress(attempt:number,token:string,revision:number,checks=3){
  this.stopTracking();
  const current=()=>this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()&&!this.actionBusy()&&!this.data.visibleParts&&!this.data.visibleExport&&!this.data.replyFor;
  if(!checks||!this.data.records.some(row=>['received','verifying','reviewing','approved','executing'].includes(row.status)))return;
  const records=this.data.records;
  this.progressTimer=setTimeout(async()=>{
   this.progressTimer=null;
   if(!current()||records!==this.data.records)return;
   try{
    const page=await this.readRecords();
    if(!current()||records!==this.data.records)return;
    this.setData({records:page.items.map(row=>displayRecord(row,this.data.closedRights)),nextCursor:page.nextCursor});
    this.trackProgress(attempt,token,revision,checks-1);
   }catch(error){if(current()&&[401,403,404].includes((error as {status?:number})?.status??0))this.setData({records:[],nextCursor:null,recordToken:'',recordsLoaded:false,error:'申请记录暂不可用。'});}
  },10000);
 },
 readRecords(){return pageRead<PrivacyPage>(this,{path:'/v1/me/privacy-requests?page=1'});},
 async load(restoreY=0){
  this.stopTracking();
  if(!this.data.alive)return;
  if(!this.data.authenticated){this.clearParts();this.setData({records:[],recordToken:'',nextCursor:null,recordsLoaded:false});return;}
  this.rememberParts();
  if(this.hiddenParts)this.setData({visibleParts:null});
  const attempt=++this.data.loadAttempt;
  const token=privacyToken(),revision=commerceContextRevision();
  this.setData({loading:true,error:'',recordsLoaded:false,...(this.data.recordToken!==token?{records:[],nextCursor:null}:{}),recordToken:token,loadingMore:false,moreError:''});
  try{const page=await this.readRecords();
   if(this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()){
    const rows=page.items.map(r=>displayRecord(r,this.data.closedRights));
    this.setData({records:rows,nextCursor:page.nextCursor,recordsLoaded:true});
    await this.restoreParts(rows,token,attempt);
    if(this.data.alive&&attempt===this.data.loadAttempt&&!this.hiddenParts&&!this.data.visibleParts)this.trackProgress(attempt,token,revision);
   }}
  catch(e){if(this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()){
   if([401,403,404].includes((e as {status?:number})?.status??0)){
    this.clearParts();this.hiddenRecords=[];this.hiddenRecordToken='';this.hiddenNextCursor=null;
    this.setData({records:[],recordToken:'',nextCursor:null,visibleExport:null});
   }
   this.setData({error:(e as {title?:string}).title||'申请进度加载失败，请重试。',notice:''});
  }}
  finally{if(this.data.alive&&attempt===this.data.loadAttempt){if(token!==privacyToken()||revision!==commerceContextRevision()){
   this.clearParts();this.hiddenRecords=[];this.hiddenRecordToken='';this.hiddenNextCursor=null;
   this.setData({records:[],recordToken:'',nextCursor:null,visibleExport:null,loading:false,error:'账号已切换，请重新加载记录。'});
  }else this.setData({loading:false},()=>{
   // Hiding the private rows collapses the page. Restore only the position,
   // once the current account has reloaded its records without any warning.
   if(restoreY>0&&this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()
     &&this.data.recordsLoaded&&this.data.records.length&&!this.data.error&&!this.data.notice&&!this.data.submitError
     &&!this.data.consentsError&&!this.data.visibleParts&&!this.actionBusy()&&!this.recordScroll)
    wx.pageScrollTo({scrollTop:restoreY,duration:0});
  });}}
 },
 async restoreParts(rows:any[],token:string,attempt:number){
  const pending=this.hiddenParts;
  if(!pending||pending.token!==token||pending.revision!==commerceContextRevision())return;
  const selected=rows.find(row=>row.id===pending.selection.requestId);
  if(selected&&(!selected.execution?.downloadAvailable||selected.execution?.partCount!==pending.selection.partCount)){
   this.clearParts();this.setData({notice:'副本已不可获取，请查看最新申请进度。'});return;
  }
  try{
   const manifest=await request<any>({path:`/v1/me/privacy-requests/${encodeURIComponent(pending.selection.requestId)}/export/manifest-pages/1`});
   if(!this.data.alive||attempt!==this.data.loadAttempt||token!==privacyToken()||pending.revision!==commerceContextRevision()||this.hiddenParts!==pending)return;
   const value=pending.selection;
   if(manifest?.schema!=='cisme.member.portable.part-manifest.v1'||manifest.requestId!==value.requestId||
      manifest.exportId!==value.exportId||manifest.partCount!==value.partCount||
      manifest.pageNumber!==1||manifest.pageCount!==value.manifestPageCount){
    this.clearParts();this.setData({notice:'副本已更新，请重新打开并发送最新清单。'});return;
   }
   if(!selected&&!this.data.nextCursor){
    this.clearParts();this.setData({notice:'最新记录中未找到这份副本，请稍后核对。'});return;
   }
   const row=selected||{
    id:value.requestId,shortId:value.requestId.slice(-6).toUpperCase(),label:'数据副本',
    statusLabel:'记录详情待加载',message:'副本仍可获取。请加载更多记录，核对最新处理状态与往来。',
    replyHistory:[],execution:{scope:'member_portable_copy_v1',downloadAvailable:true,partCount:value.partCount},
    resumePlaceholder:true
   };
   if(!row?.execution?.downloadAvailable||row.execution.partCount!==value.partCount){
    this.clearParts();return;
   }
   this.hiddenParts=null;
   this.setData({records:selected?rows:[...rows,row],visibleParts:value,notice:'可从上次的位置继续获取副本。'});
  }catch(e){
   if(!this.data.alive||attempt!==this.data.loadAttempt||token!==privacyToken()||pending.revision!==commerceContextRevision()||this.hiddenParts!==pending)return;
   if([401,403,404,410].includes((e as {status?:number})?.status??0)){
    this.clearParts();this.setData({notice:'副本访问已失效，请查看最新申请进度。'});
   }else this.setData({error:'副本暂时无法核对，请稍后核对记录。',notice:''});
  }
 },
 async loadMore(){
  const cursor=this.data.nextCursor;if(!cursor||this.data.loading||this.data.loadingMore||!this.data.authenticated)return;
  this.stopTracking();
  const attempt=++this.data.loadAttempt,token=privacyToken(),revision=commerceContextRevision();
  if(token!==this.data.recordToken||revision!==this.identityRevision){this.clearParts();this.setData({records:[],recordToken:'',nextCursor:null,visibleExport:null,error:'身份已变化，请重新进入查看自己的记录。'});return;}
  this.setData({loadingMore:true,moreError:''});
  try{const page=await request<PrivacyPage>({path:`/v1/me/privacy-requests?page=1&cursor=${encodeURIComponent(cursor)}`});
   if(this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()){
    const fresh=page.items.map(r=>displayRecord(r,this.data.closedRights));
    const byId=new Map(fresh.map(row=>[row.id,row]));
    const existing=this.data.records.filter((row:any)=>!row.resumePlaceholder);
    const seen=new Set(existing.map((row:any)=>row.id));
    const placeholder=this.data.records.find((row:any)=>row.resumePlaceholder&&!byId.has(row.id));
    const rows=[...existing.map((row:any)=>byId.get(row.id)||row),...fresh.filter(row=>!seen.has(row.id)),
     ...(placeholder?[placeholder]:[])];
    const missing=Boolean(placeholder&&!page.nextCursor);
    if(missing)this.clearParts(placeholder.id);
    this.setData({records:missing?rows.filter(row=>row!==placeholder):rows,nextCursor:page.nextCursor,
     ...(missing?{notice:'最新记录中未找到这份副本，请稍后核对。'}:{})});
    const selected=this.data.visibleParts;
    const refreshed=selected&&byId.get(selected.requestId);
    if(refreshed&&(!refreshed.execution?.downloadAvailable||refreshed.execution.partCount!==selected.partCount)){
     this.clearParts();this.setData({notice:'副本已不可获取，请查看最新申请进度。'});
    }
    await this.restoreParts(rows,token,attempt);
    if(this.data.alive&&attempt===this.data.loadAttempt&&!this.hiddenParts&&!this.data.visibleParts)this.trackProgress(attempt,token,revision);
   }}
  catch(e){if(this.data.alive&&attempt===this.data.loadAttempt&&token===privacyToken()&&revision===commerceContextRevision()){
   if([401,403].includes((e as {status?:number})?.status??0)){
    this.clearParts();this.hiddenRecords=[];this.hiddenRecordToken='';this.hiddenNextCursor=null;
    this.setData({records:[],recordToken:'',nextCursor:null,visibleExport:null});
   }
   this.setData({moreError:(e as {title?:string}).title||'后续记录加载失败，请重试。'});
  }}
  finally{if(this.data.alive&&attempt===this.data.loadAttempt){if(token!==privacyToken()||revision!==commerceContextRevision()){
   this.clearParts();this.setData({records:[],recordToken:'',nextCursor:null,visibleExport:null,loadingMore:false,error:'身份已变化，请重新进入查看自己的记录。'});
  }else this.setData({loadingMore:false});}}
 },
 async submit(){
  if(this.actionBusy()||this.data.consentsLoading)return;
  const kind=(this.data.closedRights?closedKinds:kinds)[this.data.selected];
  const optionalProfileDelete=kind==='delete'&&!this.data.closedRights&&this.data.deleteScopeIndex===0;
  const scopedWithdrawal=kind==='withdraw'&&!this.data.closedRights&&this.data.consentGrants.length>0;
  const chosenGrant=scopedWithdrawal?this.data.consentGrants[this.data.consentGrantIndex]:null;
  if(scopedWithdrawal&&!chosenGrant){this.setData({submitError:'请选择要撤回的授权。'});return;}
  if(kind!=='close_account'&&!optionalProfileDelete&&!scopedWithdrawal&&!this.data.message.trim()){this.setData({submitError:'请填写申请说明。'});return;}
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  if(kind==='close_account'||optionalProfileDelete||scopedWithdrawal){
   this.setData({busy:true,error:'',submitError:''});
   const confirmed=await new Promise<boolean>(resolve=>wx.showModal({
    title:scopedWithdrawal?'撤回授权':optionalProfileDelete?'删除账户资料':'注销账号',
    content:scopedWithdrawal?`确认撤回「${chosenGrant!.label}」？撤回后不再新增使用，已发布或发送的内容需另行处理。`:optionalProfileDelete?'昵称、手机号、头像和地址将清除；交易及售后记录按必要期限保留。账号仍可使用。':'注销后将退出当前账号。交易及售后记录会按必要期限保留；你仍可验证微信身份，处理历史隐私申请。',
    confirmText:scopedWithdrawal?'确认撤回':optionalProfileDelete?'确认删除':'确认注销',confirmColor:'#9a3d55',
    success:result=>resolve(result.confirm),fail:()=>resolve(false)}));
   if(!confirmed||!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken()){if(this.data.alive&&attempt===this.data.operationAttempt)this.setData({busy:false});return;}
  }
  this.setData({busy:true,error:'',submitError:'',notice:''});
  try{const result=await request<{accountClosed?:boolean;status?:string}>({path:'/v1/me/privacy-requests',method:'POST',
   data:{kind,message:kind==='close_account'?'本人申请注销 CISME 账号':optionalProfileDelete?'删除可清除的账户资料':this.data.message,
    ...(optionalProfileDelete?{scopeCode:'member_optional_profile_v1'}:{}),...(chosenGrant?{consentGrantId:chosenGrant.id}:{})}});
   if(this.data.alive && attempt===this.data.operationAttempt && token===privacyToken()){
    if(result.accountClosed){setSessionToken('');this.identityToken='';this.setData({authenticated:false,closedRights:false,records:[],message:'',busy:false,notice:'账号已注销。交易和售后记录会按必要期限保留；验证微信身份后，仍可申请处理历史资料。'});return;}
    this.setData({message:'',notice:result.status==='completed'?'授权或账号资料已处理，可在下方查看结果。':result.status==='partially_completed'?'授权已撤回，已发布或发送的内容还需核对处理。':result.status==='approved'?'申请已受理，可在下方查看进度。':'申请已提交，可在下方查看进度。'});await this.load();if(scopedWithdrawal)void this.loadConsents();}}
  catch(e){if(this.data.alive && attempt===this.data.operationAttempt && token===privacyToken()){this.setData({submitError:(e as {title?:string}).title||'尚未确认提交结果，请先核对申请进度。'});if(uncertain(e))await this.load();}}
  finally{if(this.data.alive && attempt===this.data.operationAttempt && token===privacyToken())this.setData({busy:false});}
 },
 startReply(e:WechatMiniprogram.BaseEvent){
  if(this.actionBusy())return;
  const id=String(e.currentTarget.dataset.id||''),row=this.data.records.find((item:any)=>item.id===id);
  if(row?.status==='responded'&&row.waitingOn==='member')this.setData({replyFor:id,replyDraft:'',replyKey:'',error:'',notice:''});
 },
 editReply(e:WechatMiniprogram.TextareaInput){if(!this.data.replyBusy)this.setData({replyDraft:e.detail.value,replyKey:'',error:''});},
 cancelReply(){if(!this.data.replyBusy)this.setData({replyFor:'',replyDraft:'',replyKey:''});},
 async sendReply(){
  if(this.actionBusy()||!this.data.replyFor)return;
  const row=this.data.records.find((item:any)=>item.id===this.data.replyFor);
  if(!row||row.status!=='responded'||row.waitingOn!=='member')return;
  const message=this.data.replyDraft.trim();
  if(!message||Array.from(message).length>2000){this.setData({error:'请填写不超过 2000 字的补充说明。'});return;}
  const token=privacyToken(),attempt=++this.data.operationAttempt,id=row.id as string,
    key=this.data.replyKey||clientOperationKey('privacy-reply');
  this.setData({replyBusy:true,replyKey:key,error:'',notice:''});
  try{await request({path:`/v1/me/privacy-requests/${encodeURIComponent(id)}/reply`,method:'POST',
    idempotencyKey:key,data:{message,expectedVersion:row.version}});
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    this.setData({replyFor:'',replyDraft:'',replyKey:'',notice:'补充信息已收到，工作人员会继续处理。'});await this.load();}}
  catch(e){if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    this.setData({notice:(e as {title?:string}).title||'结果暂未确认，请核对申请记录。若仍待补充，可重试原内容。'});
    if(uncertain(e))await this.load();
  }}
  finally{if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({replyBusy:false});}
 },
 async viewExport(e:WechatMiniprogram.BaseEvent){
  if(this.actionBusy())return;
  const requestId=String(e.currentTarget.dataset.id||'');
  const row=this.data.records.find((item:any)=>item.id===requestId);
  if(!row?.execution?.downloadAvailable)return;
  this.clearParts();
  const token=privacyToken();
  const attempt=++this.data.operationAttempt;
  this.setData({visibleExport:null,error:'',notice:'',exportBusy:true,exportRequestId:requestId});
  let filePath:string|undefined;
  try{
   const archive=await request<any>({path:`/v1/me/privacy-requests/${requestId}/export`});
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   if(row.execution.scope==='member_portable_copy_v1'&&
      (archive?.schema==='cisme.member.portable.v1'||
       (archive?.schema==='cisme.member.portable.v2'&&Number.isSafeInteger(archive.partCount)&&archive.partCount>0&&
        archive.partCount===row.execution.partCount&&Number.isSafeInteger(archive.partManifestPageCount)&&
        archive.partManifestPageCount===Math.ceil(archive.partCount/100)&&typeof archive.exportId==='string'&&
        archive.exportId.length>0&&archive.requestId===requestId))){
    const multipart=archive.schema==='cisme.member.portable.v2';
    this.setData({visibleParts:multipart?{requestId,partCount:archive.partCount,partNumber:1,
      manifestPageNumber:1,manifestPageCount:archive.partManifestPageCount,exportId:archive.exportId}:null});
    const fs=wx.getFileSystemManager();
    const currentPath=exportFilePath(clientOperationKey('cisme-private-data-copy'));
    filePath=currentPath;activeExportFiles.add(currentPath);
    await new Promise<void>((resolve,reject)=>fs.writeFile({filePath:currentPath,data:JSON.stringify(archive),
      encoding:'utf8',success:()=>resolve(),fail:reject}));
    if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken()){
      clearExportFile(filePath);return;
    }
    await new Promise<void>((resolve,reject)=>wx.shareFileMessage({filePath:currentPath,
      fileName:`CISME-个人信息副本-${requestId.slice(-6)}${multipart?'-清单':''}.json`,success:()=>resolve(),fail:reject,
      complete:()=>clearExportFile(filePath)}));
    if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
      this.setData({notice:multipart?'清单已发送。请依次发送下方各卷，全部收齐才是完整副本。':'数据副本已交给微信，请在接收会话查看。'});
   }else if(archive?.scope==='member_profile_only'){
    this.setData({visibleExport:{requestId,displayName:archive.member.displayName,wechatHandle:archive.profile?.wechatHandle||'未填写'}});
   }else throw new Error('EXPORT_SCOPE_UNEXPECTED');
  }catch(e){if(filePath)clearExportFile(filePath);if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData(shareWasCanceled(e)?{notice:'已取消发送，副本仍可在有效期内获取。'}:{error:(e as {title?:string}).title||'暂时无法读取资料副本，请稍后重试。'});}
  finally{if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({exportBusy:false,exportRequestId:''});}
 },
 changePart(e:WechatMiniprogram.BaseEvent){
  const value=this.data.visibleParts,step=Number(e.currentTarget.dataset.step);
  if(this.actionBusy()||!value||![-1,1].includes(step))return;
  this.setData({visibleParts:{...value,partNumber:Math.max(1,Math.min(value.partCount,value.partNumber+step))}});
 },
 changeManifestPage(e:WechatMiniprogram.BaseEvent){
  const value=this.data.visibleParts,step=Number(e.currentTarget.dataset.step);
  if(this.actionBusy()||!value||![-1,1].includes(step))return;
  this.setData({visibleParts:{...value,manifestPageNumber:Math.max(1,
    Math.min(value.manifestPageCount,value.manifestPageNumber+step))}});
 },
 async sendManifestPage(){
  const selected=this.data.visibleParts;
  if(this.actionBusy()||!selected||!this.data.records.some((row:any)=>row.id===selected.requestId&&
    row.execution?.downloadAvailable&&row.execution?.partCount===selected.partCount))return;
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  this.setData({exportBusy:true,exportRequestId:selected.requestId,error:'',notice:''});
  let filePath:string|undefined;
  try{
   const page=await request<any>({path:`/v1/me/privacy-requests/${encodeURIComponent(selected.requestId)}/export/manifest-pages/${selected.manifestPageNumber}`});
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   if(page?.schema!=='cisme.member.portable.part-manifest.v1'||page.requestId!==selected.requestId||
      page.exportId!==selected.exportId||page.partCount!==selected.partCount||
      page.pageNumber!==selected.manifestPageNumber||page.pageCount!==selected.manifestPageCount||
      !Array.isArray(page.parts)||page.parts.length<1||page.parts.length>100)
    throw new Error('PART_MANIFEST_INVALID');
   filePath=exportFilePath(clientOperationKey('cisme-private-data-copy'));
   activeExportFiles.add(filePath);
   await new Promise<void>((resolve,reject)=>wx.getFileSystemManager().writeFile({filePath:filePath!,
    data:JSON.stringify(page),encoding:'utf8',success:()=>resolve(),fail:reject}));
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken()){
    clearExportFile(filePath);return;
   }
   await new Promise<void>((resolve,reject)=>wx.shareFileMessage({filePath:filePath!,
    fileName:`CISME-分卷校验清单-${selected.requestId.slice(-6)}-第${selected.manifestPageNumber}页.json`,
    complete:()=>clearExportFile(filePath),success:()=>resolve(),fail:reject}));
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
    this.setData({notice:`第 ${selected.manifestPageNumber} 页校验清单已发送。`});
  }catch(error){if(filePath)clearExportFile(filePath);
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    if([401,403,404,410].includes((error as {status?:number})?.status??0))this.clearParts(selected.requestId);
    this.setData(shareWasCanceled(error)?{notice:'已取消发送，可继续获取校验清单。'}:
      {error:(error as {title?:string}).title||'校验清单暂不可读取，请稍后重试。'});
   }}
  finally{if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
    this.setData({exportBusy:false,exportRequestId:''});}
 },
 async sendPart(){
  const selected=this.data.visibleParts;
  if(this.actionBusy()||!selected||!this.data.records.some((row:any)=>row.id===selected.requestId&&
    row.execution?.downloadAvailable&&row.execution?.partCount===selected.partCount))return;
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  this.setData({exportBusy:true,exportRequestId:selected.requestId,error:'',notice:''});
  const download=downloadPrivateMedia(`/v1/me/privacy-requests/${encodeURIComponent(selected.requestId)}/export/parts/${selected.partNumber}`,true);
  this.supplementaryDownload=download;
  try{
   const filePath=await download.promise;
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   if(this.supplementaryDownload===download)this.supplementaryDownload=null;
   await new Promise<void>((resolve,reject)=>wx.shareFileMessage({filePath,
    fileName:`CISME-个人信息副本-${selected.requestId.slice(-6)}-第${selected.partNumber}卷.ndjson`,
    complete:()=>download.abort(),success:()=>resolve(),fail:reject}));
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
    this.setData({notice:`第 ${selected.partNumber} 卷已发送。共 ${selected.partCount} 卷，请逐卷保存。`});
  }catch(error){if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    if([401,403,404,410].includes((error as {status?:number})?.status??0))this.clearParts(selected.requestId);
    this.setData(shareWasCanceled(error)?{notice:'已取消发送，可继续获取本卷。'}:{error:(error as {title?:string}).title||'分卷暂不可读取，请稍后重试。'});
   }}
  finally{download.abort();if(this.supplementaryDownload===download)this.supplementaryDownload=null;
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({exportBusy:false,exportRequestId:''});}
 },
 async viewSupplementary(e:WechatMiniprogram.BaseEvent){
  if(this.actionBusy())return;
  const requestId=String(e.currentTarget.dataset.requestId||''),mediaId=String(e.currentTarget.dataset.mediaId||'');
  const row=this.data.records.find((entry:any)=>entry.id===requestId);
  const media=row?.execution?.unavailableMedia?.find((entry:{id:string;reason:string;mimeType:string})=>
    entry.id===mediaId&&['inline_copy_size_limit','video_requires_separate_copy'].includes(entry.reason));
  if(!row?.execution?.downloadAvailable||!media)return;
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  this.setData({exportBusy:true,exportRequestId:requestId,error:'',notice:''});
  const download=downloadPrivateMedia(`/v1/me/privacy-requests/${encodeURIComponent(requestId)}/media/${encodeURIComponent(mediaId)}`,true);
  this.supplementaryDownload=download;
  try{
   const filePath=await download.promise;
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   const extension=media.mimeType==='video/mp4'?'mp4':media.mimeType==='image/png'?'png':media.mimeType==='image/webp'?'webp':
    media.mimeType==='image/jpeg'?'jpg':'bin';
   const label=media.mimeType==='video/mp4'?'视频':'图片';
   // Native sharing may hide the page before consuming the downloaded file.
   // Once handed over, its callback owns cleanup rather than onHide.
   if(this.supplementaryDownload===download)this.supplementaryDownload=null;
   await new Promise<void>((resolve,reject)=>wx.shareFileMessage({filePath,
    complete:()=>download.abort(),fileName:`CISME-补充${label}-${mediaId.slice(-6)}.${extension}`,success:()=>resolve(),fail:reject}));
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
    this.setData({notice:`补充${label}已交给微信，请在接收会话查看。`});
  }catch(error){if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())
    this.setData(shareWasCanceled(error)?{notice:'已取消发送，素材仍可在有效期内获取。'}:{error:(error as {title?:string}).title||'补充素材暂不可读取，请稍后重试。'});}
  finally{download.abort();if(this.supplementaryDownload===download)this.supplementaryDownload=null;
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({exportBusy:false,exportRequestId:''});}
 },
 async revokeExport(e:WechatMiniprogram.BaseEvent){
  if(this.actionBusy())return;
  const requestId=String(e.currentTarget.dataset.id||'');
  if(!this.data.records.some((row:any)=>row.id===requestId&&row.execution?.downloadAvailable))return;
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  this.setData({exportBusy:true,exportRequestId:requestId,error:''});
  try{
   const confirmation=await new Promise<boolean>(resolve=>wx.showModal({title:'撤销副本访问？',
    content:'撤销后不能再从小程序获取这份副本。已发送的文件不会被收回，原始资料不会删除。',
    confirmText:'撤销访问',success:result=>resolve(result.confirm),fail:()=>resolve(false)}));
   if(!confirmation||!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   await request({path:`/v1/me/privacy-requests/${requestId}/export-revoke`,method:'POST'});
   if(!this.data.alive||attempt!==this.data.operationAttempt||token!==privacyToken())return;
   this.clearParts(requestId);
   this.setData({visibleExport:null,notice:'副本访问已撤销，已发送的文件和原始资料不受影响。'});
   await this.load();
  }catch(e){if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
   this.clearParts(requestId);
   this.setData({visibleExport:null,notice:(e as {title?:string}).title||'撤销结果尚未确认，请核对申请记录。'});
   if(uncertain(e))await this.load();
  }}
  finally{if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({exportBusy:false,exportRequestId:''});}
 },
 async retryExport(e:WechatMiniprogram.BaseEvent){
  if(this.actionBusy())return;
  const requestId=String(e.currentTarget.dataset.id||'');
  const row=this.data.records.find((item:any)=>item.id===requestId);
  if(!row||row.status!=='failed'||row.execution?.scope!=='member_portable_copy_v1'||row.execution?.lastErrorCode==='PRIVACY_EXPORT_TOO_LARGE')return;
  const token=privacyToken(),attempt=++this.data.operationAttempt;
  this.setData({error:'',notice:'',exportBusy:true,exportRequestId:requestId});
  try{
   await request({path:`/v1/me/privacy-requests/${requestId}/export-retry`,method:'POST'});
   if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    this.setData({notice:'已重新开始生成副本，请稍后查看进度。'});await this.load();
   }
  }catch(e){if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken()){
    this.setData({notice:(e as {title?:string}).title||'重试结果暂未确认，请核对申请记录。'});
    if(uncertain(e))await this.load();
  }}
  finally{if(this.data.alive&&attempt===this.data.operationAttempt&&token===privacyToken())this.setData({exportBusy:false,exportRequestId:''});}
 },
 copyRequestId(e:WechatMiniprogram.BaseEvent){
  const id=String(e.currentTarget.dataset.id||'');
  if(!this.data.records.some((row:any)=>row.id===id))return;
  wx.setClipboardData({data:id,success:()=>this.setData({notice:'申请编号已复制。'}),fail:()=>this.setData({error:'复制失败，请稍后重试。'})});
 },
 back(){wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/community/index'})});}
});
