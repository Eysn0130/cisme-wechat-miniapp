import { beijingCivilInstant, beijingDateTimeLabel } from "../../services/business-time";
import { cancelPageScrollRestore, clearPageScroll, pausePageScroll, rememberPageScroll, resumePageScroll } from "../../services/native-scroll-restore";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { authorityProjection, hasCapability } from "../../services/authority";
import { downloadPrivateMedia, request } from "../../services/api";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { clientOperationKey } from "../../services/orders";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { currentChromeStyle } from "../../services/layout";
const states=["awaiting_dispatch","shipped","delivered","exception","all"];
const labels:Record<string,string>={awaiting_dispatch:"待发货",shipped:"已发货",delivered:"快递已签收",exception:"物流异常"};
type Row={id:string;orderNumber:string;items:string;logisticsState:string;carrierName:string|null;receiptConfirmedAt:string|null;stateLabel?:string};
type BatchResult={orderId:string;orderNumber?:string;status:"accepted"|"rejected";code?:string;resultLabel?:string};
const resultCopy:Record<string,string>={ORDER_ALREADY_SHIPPED:"已登记发货，请打开订单核对",SHIPMENT_PAID_ORDER_REQUIRED:"须先确认订单已支付",VERSION_CONFLICT:"订单已更新，请核对后再操作",SHIPMENT_REFUND_REVIEW_REQUIRED:"请先处理该订单的退款",SHIPMENT_AFTERSALE_REVIEW_REQUIRED:"请先处理该订单的售后",SHIPMENT_TIME_INVALID:"请核对实际交寄时间"};
type ShipmentPreview={number:string;code:string;carrier:string;waybill:string;time:string};
// The preview and editor share Beijing wall time. Keep the original ISO rows if untouched.
function shipmentPreview(rows:string):ShipmentPreview[]{
 return rows.split(/\r?\n/).filter(Boolean).map(line=>{
  const [number,code,carrier,waybill,instant]=line.split('\t') as [string,string,string,string,string];
  const local=beijingDateTimeLabel(instant);
  return {number,code,carrier,waybill,time:local?local+instant.slice(16).replace(/(?:\.000)?Z$/,""):instant};
 });
}
function shipmentInstant(value:string){
 const parts=/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?(Z|\+08:00)?$/.exec(value);
 if(!parts)return null;
 const base=beijingCivilInstant(parts[1]!,parts[2]!);
 if(!base)return null;
 const millis=Number((parts[4]||"").padEnd(3,"0"));
 return new Date(Date.parse(base)+(parts[5]==="Z"?28800000:0)+Number(parts[3]||0)*1000+millis).toISOString();
}
// Match importRows / deliveryParcel before starting any 25-row request. The server
// still checks each order, operator authority and the payment / handoff interval.
function prepareBatch(raw:string){
 const lines=raw.split(/\r?\n/);
 if(!raw||raw.length>320000||lines.length>500)return {error:"请上传发货XLSX，或粘贴不含表头的5列物流信息，每批1–500行。"};
 const seen=new Map<string,number>();
 let bytes=0;
 for(const [i,line] of lines.entries()){
  const cells=line.split("\t"),at="第 "+(i+1)+" 行";
  if(cells.length!==5||line.includes("\0"))return {error:at+"请核对五列物流信息。"};
  const number=cells[0]!.trim(),code=cells[1]!.normalize("NFKC").trim().toUpperCase();
  const name=cells[2]!.normalize("NFKC").trim(),tracking=cells[3]!.normalize("NFKC").trim();
  if(!/^[A-Za-z0-9_*-]{1,32}$/.test(number))return {error:at+"订单号格式有误。"};
  const first=seen.get(number);
  if(first!==undefined)return {error:"第 "+first+" 行与"+at+"订单号重复。"};
  seen.set(number,i+1);
  if(!/^[A-Z0-9_]{2,32}$/.test(code))return {error:at+"快递代码有误。"};
  if(!name||Array.from(name).length>80||/[\u0000-\u001f\u007f]/.test(name))return {error:at+"快递名称有误。"};
  if(!/^[A-Za-z0-9-]{6,64}$/.test(tracking))return {error:at+"运单号有误。"};
  const instant=shipmentInstant(cells[4]!.trim());
  if(!instant)return {error:at+"请填写有效的北京时间（年-月-日 时:分:秒）或带 Z 的 UTC 时间。"};
  cells[4]=instant;
  const wire=cells.join("\t");
  bytes=i%25?bytes+1:0;
  for(const char of wire)bytes+=char.length===2?4:char<"\x80"?1:char<"\u0800"?2:3;
  if(bytes>16000)return {error:at+"所在批次过长，请去掉多余空格。"};
  lines[i]=wire;
 }
 return {lines};
}
Page({
 onPageScroll(event: { scrollTop: number }) {
   if (this.visible) rememberPageScroll(this, event);
 },
 cancelScrollRestore() { cancelPageScrollRestore(this); },
  dismissNativeKeyboardOnTap,
 visible:false,epoch:0,lastToken:"",lastRevision:-1,timer:null as ReturnType<typeof setInterval>|null,
 download:null as ReturnType<typeof downloadPrivateMedia>|null,batchKey:"",frozenRows:"",frozenLines:[] as string[],
 data:{chromeStyle:currentChromeStyle(),states:["待发货","已发货","快递已签收","物流异常","全部已支付"],stateIndex:0,orderNumber:"",items:[] as Row[],nextCursor:null as string|null,loadedFilter:"",rows:"",editorText:"",fileName:"",previewRows:[] as ShipmentPreview[],importCount:0,skippedRows:0,completedRows:0,confirmed:false,results:[] as BatchResult[],loading:true,busy:false,coreReady:false,error:"",notice:"",batchLocked:false,batchPending:false,canOrders:false},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 onShow(){this.visible=true;return this.load();},
 scrollKey() {
  return JSON.stringify([this.lastToken,this.lastRevision,this.filter(),this.data.canOrders]);
 },
 onHide(){
  if(this.canAct() && !this.data.error && this.data.loadedFilter===this.filter()) pausePageScroll(this,this.scrollKey());
  else clearPageScroll(this);
  this.visible=false;this.epoch++;cancelPageReads(this);this.stopPolling();this.releaseDownload();this.batchKey="";this.frozenRows="";this.frozenLines=[];this.setData({items:[],rows:"",editorText:"",fileName:"",previewRows:[],importCount:0,skippedRows:0,completedRows:0,orderNumber:"",confirmed:false,results:[],nextCursor:null,coreReady:false,canOrders:false,busy:false,batchLocked:false,notice:""});},
 onUnload(){this.onHide();clearPageScroll(this);},
 current(epoch?:number,token?:string){epoch ??= this.epoch;token ??= this.lastToken;return this.visible&&epoch===this.epoch&&token===this.lastToken&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastRevision===commerceContextRevision();},
 canAct(){return this.current()&&this.data.coreReady&&!this.data.busy&&!this.data.loading;},
 releaseDownload(){this.download?.abort();this.download=null;},
 stopPolling(){if(this.timer!==null)clearInterval(this.timer);this.timer=null;},
 poll(){this.stopPolling();if(this.visible&&this.data.coreReady)this.timer=setInterval(()=>void this.recheck(),6000);},
 invalidate(message="登录状态或权限已变化，请重新确认。"){
  // End this generation before aborting reads. Writes may still settle remotely.
  this.epoch++;
  cancelPageReads(this);clearPageScroll(this);this.stopPolling();this.releaseDownload();
  this.batchKey="";this.frozenRows="";this.frozenLines=[];
  // A pending flag survives without its private rows; only reconciliation is safe.
  this.setData({items:[],rows:"",editorText:"",fileName:"",previewRows:[],importCount:0,skippedRows:0,completedRows:0,results:[],orderNumber:"",loadedFilter:"",nextCursor:null,confirmed:false,batchLocked:false,coreReady:false,canOrders:false,loading:false,busy:false,notice:"",error:message});
 },
 finishOperation(epoch:number,token:string){
  if(!this.visible||this.epoch!==epoch)return;
  if(!this.current(epoch,token)||!this.data.coreReady){this.invalidate();return;}
  this.setData({busy:false});
 },
 async recheck(){if(!this.visible||this.data.busy||this.data.loading)return;if(!this.current()){this.invalidate();return;}if(!this.data.coreReady)return;const epoch=this.epoch,token=this.lastToken;try{const a=await authorityProjection(this);if(!this.current(epoch,token)||a.version!==1||!a.managementAvailable||!hasCapability(a,"commerce.fulfillment.manage")){if(this.visible&&epoch===this.epoch)this.invalidate();}}catch{if(this.visible&&epoch===this.epoch)this.invalidate();}},
 filter(){return `state=${states[this.data.stateIndex]||states[0]}&orderNumber=${encodeURIComponent(this.data.orderNumber.trim())}`;},
 async load(next=false){if(!this.visible||this.data.busy)return;const cursor=next?this.data.nextCursor:null;if(next&&(!this.canAct()||!cursor||this.data.loadedFilter!==this.filter()))return;
  if(this.lastRevision!==-1&&!this.current())this.invalidate();
  cancelPageReads(this);this.stopPolling();const epoch=++this.epoch,token=getApp<IAppOption>().globalData.sessionToken;this.lastToken=token;this.lastRevision=commerceContextRevision();
  const filter=this.filter();this.setData({loading:true,coreReady:false,error:"",items:[],nextCursor:null});
  try{const a=await authorityProjection(this);if(!this.current(epoch,token))return;if(a.version!==1||!a.managementAvailable||!hasCapability(a,"commerce.fulfillment.manage"))throw {status:403};
   const result=await pageRead<{items:Row[];nextCursor:string|null}>(this,{path:`/v1/management/shipments?${filter}&limit=50${cursor?`&before=${encodeURIComponent(cursor)}`:""}`});if(!this.current(epoch,token))return;
   this.setData({items:result.items.map(r=>({...r,stateLabel:labels[r.logisticsState]||"待核验"})),nextCursor:result.nextCursor,loadedFilter:filter,coreReady:true,canOrders:hasCapability(a,"commerce.order.read")});
  }catch(e){if(this.visible&&epoch===this.epoch)this.invalidate([401,403].includes((e as {status?:number})?.status??0)?"当前账号没有履约权限，请返回管理中心。":"暂时无法核验订单，请稍后重试。");}finally{if(this.visible&&epoch===this.epoch){this.setData({loading:false});if(!this.current(epoch,token))this.invalidate();else this.poll();}}
  if(!next && this.current(epoch,token) && this.canAct()){
   const key=this.scrollKey();
   resumePageScroll(this,key,()=>this.current(epoch,token) && this.canAct() && key===this.scrollKey());
  }
 },
 onState(e:WechatMiniprogram.PickerChange){if(this.canAct()){this.setData({stateIndex:Number(e.detail.value),nextCursor:null});void this.load();}},
 onNumber(e:WechatMiniprogram.Input){if(this.canAct())this.setData({orderNumber:e.detail.value,nextCursor:null});},
 canEditBatch(){return this.canAct()&&!this.batchKey&&!this.data.batchLocked&&!this.data.batchPending;},
 canSubmitBatch(){
  if(!this.data.batchPending)return this.canEditBatch();
  return this.canAct()&&this.data.batchLocked&&!!this.batchKey;
 },
 onRows(e:WechatMiniprogram.Input){if(this.canEditBatch())this.setData({rows:e.detail.value,editorText:"",notice:"",fileName:"",previewRows:[],importCount:0,skippedRows:0,confirmed:false});},
 editImportedRows(){
  if(!this.canEditBatch()||!this.data.fileName)return;
  const editorText=this.data.previewRows.map(row=>[row.number,row.code,row.carrier,row.waybill,row.time].join("\t")).join("\n");
  this.setData({editorText,fileName:"",previewRows:[],importCount:0,skippedRows:0,confirmed:false,notice:""});
 },
 async chooseXlsx(){
  if(!this.canEditBatch())return;const epoch=this.epoch,token=this.lastToken;this.setData({busy:true,notice:""});
  try{
   const choice=await new Promise<WechatMiniprogram.ChooseMessageFileSuccessCallbackResult>((resolve,reject)=>wx.chooseMessageFile({count:1,type:"file",extension:["xlsx"],success:resolve,fail:reject}));
   if(!this.current(epoch,token))return;const file=choice.tempFiles[0];
   if(!file||file.size>2*1024*1024||!file.name.toLowerCase().endsWith('.xlsx')){this.setData({notice:"请选择2MB以内的XLSX文件。"});return;}
   const encoded=await new Promise<string>((resolve,reject)=>wx.getFileSystemManager().readFile({filePath:file.path,encoding:"base64",success:r=>typeof r.data==='string'?resolve(r.data):reject(new Error('FILE_READ_FAILED')),fail:reject}));
   if(!this.current(epoch,token))return;
   const preview=await request<{rows:string;rowCount:number;skippedRows:number;sha256:string}>({path:"/v1/management/shipments/import-xlsx/preview",method:"POST",data:{filename:file.name,contentBase64:encoded}});
   if(!this.current(epoch,token))return;
   this.setData({rows:preview.rows,editorText:"",fileName:file.name,previewRows:shipmentPreview(preview.rows),importCount:preview.rowCount,skippedRows:preview.skippedRows,completedRows:0,confirmed:false,results:[],notice:""});
  }catch(e){if(this.current(epoch,token)&&!String((e as {errMsg?:string})?.errMsg??'').includes('cancel'))this.setData({notice:(e as {title?:string}).title??"文件未读取，请使用导出的XLSX发货表并重试。"});}
  finally{this.finishOperation(epoch,token);}
 },
 onConfirm(e:WechatMiniprogram.CheckboxGroupChange){if(this.canSubmitBatch())this.setData({confirmed:e.detail.value.includes("confirmed")});},
 async exportExcel(){
  if(!this.canAct())return;
  const epoch=this.epoch,token=this.lastToken,filter=this.filter();
  this.setData({busy:true,notice:""});this.releaseDownload();
  let download:ReturnType<typeof downloadPrivateMedia>|null=null;
  const ownsDownload=()=>this.current(epoch,token)&&this.data.coreReady&&this.download===download;
  let failed=false;
  try{const approved=await new Promise<boolean>(resolve=>wx.showModal({title:"导出履约信息",content:"文件包含收件人、手机号和地址，仅用于本次履约。导出人、筛选和数量将被审计；另存的文件请按保留规则妥善清理。最多导出当前筛选的 500 单。",confirmText:"确认导出",success:r=>resolve(r.confirm),fail:()=>resolve(false)}));if(!approved||!ownsDownload())return;
   download=downloadPrivateMedia(`/v1/management/shipments/export?${filter}&limit=500`);
   this.download=download;
   const filePath=await download.promise;
   if(!ownsDownload())return;
   const a=await authorityProjection(this);
   if(!ownsDownload())return;
   if(a.version!==1||!a.managementAvailable||!hasCapability(a,"commerce.fulfillment.manage")){this.invalidate();return;}
   await new Promise<void>((resolve,reject)=>wx.openDocument({filePath,fileType:"xlsx",showMenu:true,success:()=>resolve(),fail:reject}));
   if(ownsDownload())this.setData({notice:"履约表已生成，导出操作已记录。导出不会改变发货状态。"});
  }catch{
   failed=true;
   if(ownsDownload())this.setData({notice:"导出未完成，请核验权限及网络后重试。"});
  }finally{
   if(this.visible&&this.epoch===epoch&&this.download===download){
    if(failed)this.releaseDownload();
    this.finishOperation(epoch,token);
   }
  }
 },
 async submit(){
  if(!this.canAct())return;
  if(this.data.batchPending&&!this.batchKey){this.setData({notice:"上批在离开页面时中断，请先查询订单核对结果，再结束上批。"});return;}
  if(!this.canSubmitBatch()||!this.data.confirmed)return;
  const raw=this.data.rows.replace(/^[\r\n]+|[\r\n]+$/g,"");
  if(this.batchKey&&raw!==this.frozenRows){this.setData({notice:"重试必须保持原批次内容，请先核对订单结果。"});return;}
  // A retry sends the exact prepared payload. Never reinterpret a locked batch.
  let lines:string[]=this.frozenLines;
  if(!this.batchKey){
   const prepared=prepareBatch(raw);
   if(!prepared.lines){this.setData({notice:prepared.error,confirmed:false});return;}
   lines=prepared.lines;
  }
  if(!lines?.length){this.setData({notice:"上批记录不完整，请先查询订单核对结果。"});return;}
  const epoch=this.epoch,token=this.lastToken,batchKey=this.batchKey||clientOperationKey("shipment");
  this.batchKey=batchKey;this.frozenRows=raw;this.frozenLines=lines;
  this.setData({busy:true,batchLocked:true,batchPending:true,completedRows:0,notice:"正在登记物流，离开页面不会取消已提交的操作。",results:[]});
  const active=()=>this.current(epoch,token)&&this.data.coreReady&&this.data.busy&&this.data.batchPending&&
   this.data.batchLocked&&this.data.confirmed&&!!batchKey&&this.batchKey===batchKey&&this.frozenRows===raw;
  try{
   const results:BatchResult[]=[];
   for(let offset=0;offset<lines.length;offset+=25){
    if(!active())return;
    const chunk=lines.slice(offset,offset+25),key=lines.length<=25?batchKey:`${batchKey}-${offset/25}`;
    const r=await request<{results:BatchResult[]}>({path:"/v1/management/shipments/import",method:"POST",idempotencyKey:key,data:{rows:chunk.join('\n')}});
    if(!active())return;
    if(!Array.isArray(r.results)||r.results.length!==chunk.length||
       r.results.some(row=>!row?.orderId||!["accepted","rejected"].includes(row.status))||
       new Set(r.results.map(row=>row.orderId)).size!==chunk.length){
     this.setData({notice:"回执不完整，请用原批次重试或查询订单核对。"});
     return;
    }
    results.push(...r.results.map((row,index)=>({...row,orderNumber:chunk[index]?.split('\t')[0]??row.orderId,resultLabel:row.status==='accepted'?'已登记物流':resultCopy[row.code??'']??'请打开订单核对后重试'})));
    this.setData({results:results.slice(),completedRows:Math.min(offset+25,lines.length),notice:`已处理${Math.min(offset+25,lines.length)}/${lines.length}单，请保留本页直到结果确认。`});
   }
   const accepted=results.filter(row=>row.status==='accepted').length;
   this.setData({results,confirmed:false,batchPending:false,notice:accepted===results.length?"":`已登记 ${accepted} 单，${results.length-accepted} 单未登记`});
  }catch(e){if(active()){if([401,403].includes((e as {status?:number})?.status??0))this.invalidate();else this.setData({notice:"结果尚未确认。可用原内容、原批次重试；也可先查询订单核对。"});}}
  finally{this.finishOperation(epoch,token);}
 },
 async reconcileBatch(){
  if(!this.canAct()||!this.data.batchPending)return;
  if(this.data.loadedFilter!==this.filter()){
   this.setData({notice:"筛选条件已更改，请先查询订单，再核对上批结果。"});
   return;
  }
  const epoch=this.epoch,token=this.lastToken;this.setData({busy:true});try{const approved=await new Promise<boolean>(resolve=>wx.showModal({title:"结束未确认批次",content:"请先逐单核对发货记录。结束本批只会清除本页的重试记录，不会撤销已保存的发货信息，也不代表微信同步成功。核对完成后再开始下一批。",confirmText:"已核对",success:r=>resolve(r.confirm),fail:()=>resolve(false)}));if(approved&&this.current(epoch,token)){this.batchKey="";this.frozenRows="";this.frozenLines=[];this.setData({rows:"",editorText:"",fileName:"",previewRows:[],importCount:0,skippedRows:0,completedRows:0,confirmed:false,results:[],batchPending:false,batchLocked:false,notice:"上批重试记录已清除，已保存的订单信息不变。"});}}finally{this.finishOperation(epoch,token);}},
 newBatch(){if(!this.canAct())return;if(this.data.batchPending){this.setData({notice:"上批结果未确认，请先核对订单。"});return;}if(!this.data.batchLocked||!this.batchKey)return;this.batchKey="";this.frozenRows="";this.frozenLines=[];this.setData({rows:"",editorText:"",fileName:"",previewRows:[],importCount:0,skippedRows:0,completedRows:0,confirmed:false,results:[],notice:"",batchLocked:false,batchPending:false});},
 openOrder(e:WechatMiniprogram.TouchEvent){
  if(!this.canAct()||!this.data.canOrders||this.data.busy)return;
  const id=String(e.currentTarget.dataset.id??'');
  if(!this.data.items.some(row=>row.id===id)&&!this.data.results.some(row=>row.orderId===id))return;
  wx.navigateTo({url:`/pages/management-order-detail/index?id=${encodeURIComponent(id)}`});
 },
 retry(){void this.load();},next(){void this.load(true);},back(){wx.navigateBack({fail:()=>wx.redirectTo({url:"/pages/management/index"})});}
});
