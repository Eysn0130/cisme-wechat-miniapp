import {shipmentCarriers,matchShipmentCarrier,scanShipmentNumber,type ShipmentCarrier} from '../../services/orders';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import{sectionTabValue}from'../../services/section-tabs';
import {requireMemberAccess} from '../../services/api';
import {currentChromeStyle,shouldReduceMotion} from '../../services/layout';
import {cancelPageReads} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {catalogList,type CatalogProduct} from '../../services/commerce';
import {rewardManagement,rewardManagementCommand,rewardClaim,rewardReceipt,abandonReward,exportRewards,prepareRewardShare,rewardCopy,rewardDate,rewardExpiry,rewardState,
 previewRewardShipments,type RewardShipmentEntry,
 type RewardManagement,type RewardActivity,type RewardClaim,type RewardTerms,type RewardShare} from '../../services/rewards';
import {pendingReward,prepareReward,forgetReward,type RewardPending} from '../../services/reward-command-store';
const exportsList=[{code:'awarded',name:'领券会员'},{code:'issued',name:'已发券'},{code:'claimed',name:'已领取'},{code:'pending_dispatch',name:'待发货'},{code:'unclaimed',name:'未领取'}];
const exportState={exportKind:'',exportAfter:'',exportCount:0,exportDone:false};
const carrierFields={carrierCode:"",carrierOptions:[] as ShipmentCarrier[],carrierNames:[] as string[],carrierMatch:[] as ShipmentCarrier[],carrierHint:"",correcting:false,manualCarrier:false,autoCarrier:false};
const empty={...exportState,...carrierFields,manager:null as RewardManagement|null,detail:null as RewardClaim|null,products:[] as Array<CatalogProduct&{selected:boolean}>,productCursor:null as string|null,selectedProducts:[] as string[],pending:null as RewardPending|null,
 importEntries:[] as RewardShipmentEntry[],importName:'',importReady:0,importErrors:0,importRegistered:0,sheet:'',titleInput:'',codeInput:'',reasonInput:'',issueInput:'',batchInput:'',stockInput:'',stockCode:'',stockDirection:1,stockVersion:0,stockVersions:{} as Record<string,number>,share:null as RewardShare|null,trackingInput:'',carrierInput:'',memberId:'',error:''};
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,detailAttempt:0,token:'',context:0,target:{memberId:'',voucherId:'',claimId:'',tab:''},openedTarget:false,exportFiles:[] as string[],
 data:{motionActive:true,reducedMotion:shouldReduceMotion(),...empty,from:'',through:'',fulfillTabs:[{id:'all',label:'全部'},{id:'placed',label:'待发货'},{id:'shipped',label:'已发货'},{id:'received',label:'已收货'},{id:'aftersale_requested',label:'售后中'},{id:'cancelled',label:'已取消'},{id:'closed',label:'已完成'}],exportKind:'',chromeStyle:currentChromeStyle(),loading:true,busy:false,activityId:'',activityIndex:0,activity:null as RewardActivity|null,tab:'activity',filter:'all',filterIndex:0,
  filters:[{code:'all',name:'全部'},{code:'unused',name:'待领取'},{code:'used',name:'已领取'},{code:'expired',name:'已过期'},{code:'revoked',name:'已撤销'}],exports:exportsList,exportIndex:0,exportAfter:'',nextCursor:null as string|null,hasMore:false,editingId:'',editingVersion:0,detailState:'',detailShippedDate:'',detailReceivedDate:'',detailDispatchDue:'',stockLabel:'',targetMemberId:''},
 onLoad(q:Record<string,string|undefined>={}){this.alive=true;this.target={memberId:q.memberId||'',voucherId:q.voucherId||'',claimId:q.claimId||'',tab:q.tab||''};this.setData({targetMemberId:this.target.memberId,tab:q.claimId||q.tab==='fulfill'?'fulfill':q.memberId?'issue':'activity',filter:'all'});},
 onShow(){this.visible=true;this.epoch++;this.cleanupExports();const token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();if(token!==this.token||context!==this.context)this.setData({...empty,activityId:'',activity:null});this.token=token;this.context=context;this.setData({busy:false,motionActive:true,reducedMotion:shouldReduceMotion()});if(requireMemberAccess())void this.load();},
 onHide(){this.visible=false;this.setData({motionActive:false});this.epoch++;cancelPageReads(this);this.setData({sheet:'',detail:null,importEntries:[],importName:'',importReady:0,importErrors:0,importRegistered:0,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''});},
 onUnload(){this.alive=false;this.visible=false;this.epoch++;cancelPageReads(this);this.cleanupExports();this.setData({...empty});},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 current(epoch?:number){return this.alive&&this.visible&&(epoch===undefined||epoch===this.epoch)&&this.token===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 async load(more=false){if(!this.current()||this.data.busy)return;cancelPageReads(this);const epoch=++this.epoch;this.setData({loading:true,error:''});
  try{const query=`?state=${encodeURIComponent(this.data.filter)}${this.data.from?'&from='+this.data.from:''}${this.data.through?'&through='+this.data.through:''}${this.data.activityId?`&activityId=${this.data.activityId}`:''}${this.data.tab==='fulfill'?`&claimCursor=${more&&this.data.nextCursor?encodeURIComponent(this.data.nextCursor):'start'}`:more&&this.data.nextCursor?`&after=${this.data.nextCursor}`:''}`;
   const target=Object.entries(this.target).filter(([key,value])=>key!=='tab'&&value).map(([key,value])=>'&'+key+'='+encodeURIComponent(String(value))).join('');const manager=await rewardManagement(this,query+target);if(!this.current(epoch))return;
   const index=Math.max(0,manager.activities.findIndex(a=>a.id===(manager.selectedActivityId||this.data.activityId))),activity=manager.activities[index]??null;
   const previous=this.data.manager;
   const mapped:RewardManagement={...manager,vouchers:manager.vouchers.map(r=>({...r,label:rewardState[r.state],date:rewardDate(r.expires_at)})),claims:manager.claims.map(c=>({...c,label:rewardState[c.state],date:rewardDate(c.createdAt),dispatchDueLabel:c.dispatchDueAt?rewardExpiry(c.dispatchDueAt):'',overdue:Boolean(c.dispatchDueAt&&Date.parse(c.dispatchDueAt)<=Date.now())}))};
   if(more&&previous){if(this.data.tab==='fulfill')mapped.claims=[...previous.claims,...mapped.claims];else mapped.vouchers=[...previous.vouchers,...mapped.vouchers];}
   const cursor=this.data.tab==='fulfill'?manager.claimNext:manager.voucherNext,pending=pendingReward(manager.memberId);
   this.setData({manager:mapped,memberId:manager.memberId,activityId:activity?.id??'',activityIndex:index,activity,nextCursor:cursor,hasMore:Boolean(cursor),pending});
   if(!this.openedTarget){this.openedTarget=true;if(this.target.claimId&&mapped.claims.some(c=>c.id===this.target.claimId))void this.openDetail({currentTarget:{dataset:{id:this.target.claimId}}} as any);else if(this.target.tab==='issue')this.openIssue();}
   if(pending){const r=await rewardReceipt(this,pending.key);if(!this.current(epoch))return;if(r.status!=='not_found'){forgetReward(pending);this.setData({pending:null});}}
  }catch(error){if(this.current(epoch)){const status=(error as {status?:number}).status;this.setData({...([401,403].includes(status??0)?{manager:null,detail:null,products:[],sheet:'',activity:null,share:null,stockVersions:{},issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''}:{}),error:rewardCopy(error)});}}finally{if(this.current(epoch))this.setData({loading:false});}},
 back(){if(!this.data.busy)wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},stop(){},
 closeSheet(){if(this.data.busy)return;this.detailAttempt++;this.setData({sheet:'',detail:null,importEntries:[],importName:'',importReady:0,importErrors:0,importRegistered:0,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''});},
 activityChange(event:{detail:{value:string}}){if(this.data.busy)return;const activity=this.data.manager?.activities[Number(event.detail.value)];if(activity){this.setData({share:null,sheet:'',activityId:activity.id,activityIndex:Number(event.detail.value),activity,...exportState,filter:'all',filterIndex:0,nextCursor:null,manager:this.data.manager?{...this.data.manager,claims:[],vouchers:[]}:null});void this.load();}},
 changeTab(event:WechatMiniprogram.TouchEvent){if(this.data.busy)return;const tab=sectionTabValue(event,'tab'),filters=tab==='fulfill'?[{code:'all',name:'全部'},{code:'placed',name:'待发货'},{code:'shipped',name:'待收货'},{code:'received',name:'已收货'},{code:'aftersale_requested',name:'售后中'},{code:'cancelled',name:'已取消'},{code:'closed',name:'已完成'}]:[{code:'all',name:'全部'},{code:'unused',name:'待领取'},{code:'used',name:'已领取'},{code:'expired',name:'已过期'},{code:'revoked',name:'已撤销'}];this.setData({tab,filters,filter:'all',filterIndex:0,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[],vouchers:[]}:null});void this.load();},
 selectFulfillState(event:WechatMiniprogram.TouchEvent){const filter=sectionTabValue(event,'filter');if(this.data.busy||!this.data.fulfillTabs.some(x=>x.id===filter)||this.data.filter===filter)return;this.setData({filter,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 selectDate(event:WechatMiniprogram.CustomEvent<{value:string}>){const field=String(event.currentTarget.dataset.field);if(this.data.busy||!['from','through'].includes(field))return;const from=field==='from'?event.detail.value:this.data.from,through=field==='through'?event.detail.value:this.data.through;if(from&&through&&from>through){wx.showToast({title:'结束日期不能早于开始日期',icon:'none'});return;}this.setData({from,through,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 clearDates(){if(this.data.busy)return;this.setData({from:'',through:'',nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 filterChange(event:{detail:{value:string}}){const index=Number(event.detail.value);this.setData({filterIndex:index,filter:this.data.filters[index]?.code??'all',nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,vouchers:[]}:null});void this.load();},
 loadMore(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 retryLoad(){void this.load(false);},
 editField(event:WechatMiniprogram.Input){if(this.data.busy||this.data.pending)return;const field=String(event.currentTarget.dataset.field);if(field==='trackingInput'){this.setTracking(event.detail.value);return;}if(['titleInput','codeInput','reasonInput','issueInput','batchInput','stockInput','carrierInput'].includes(field))
  this.setData({[field]:event.detail.value,...(field==='carrierInput'?{carrierCode:'',autoCarrier:false}:{})});},
 async openConfig(event?:WechatMiniprogram.TouchEvent){if(this.target.memberId)return;if(this.data.pending||this.data.busy||!this.data.manager?.permissions.configure)return;
  const create=event?.currentTarget.dataset.new===true||event?.currentTarget.dataset.new==='true',a=create?null:this.data.activity;
  this.setData({sheet:'config',editingId:a?.id??'',editingVersion:a?.version??0,titleInput:a?.title??'旅行洗护礼遇',codeInput:a?.code??`travel-gift-${Date.now().toString(36)}`,selectedProducts:a?.terms?.eligibleProductIds??[],reasonInput:'',products:[],productCursor:null});await this.loadProducts();},
 async loadProducts(){const epoch=this.epoch;try{const result=await catalogList(this.data.productCursor??undefined,this);if(this.current(epoch))this.setData({products:[...this.data.products,...result.items.map(p=>({...p,selected:this.data.selectedProducts.includes(p.productId)}))],productCursor:result.nextCursor});}catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}},
 changeProducts(event:{detail:{value:string[]}}){if(this.data.busy||this.data.pending)return;const displayed=new Set(this.data.products.map(p=>p.productId)),selectedProducts=[...this.data.selectedProducts.filter(id=>!displayed.has(id)),...event.detail.value];this.setData({selectedProducts,products:this.data.products.map(p=>({...p,selected:selectedProducts.includes(p.productId)}))});},
 async saveConfig(event:WechatMiniprogram.TouchEvent){const action=String(event.currentTarget.dataset.action??'save');
  if(!this.data.selectedProducts.length){this.setData({error:'请选择收货赠券的适用商品'});return;}
  const terms:RewardTerms={maxAwardsPerMember:1,voucherValidityDays:30,shippingCents:0,dispatchHours:72,restoreGraceDays:0,stockoutPolicy:'retain_until_expiry',eligibleProductIds:this.data.selectedProducts};
  await this.run('activities',{...(this.data.editingId?{id:this.data.editingId}:{}),code:this.data.codeInput.trim(),title:this.data.titleInput.trim(),expectedVersion:this.data.editingVersion,terms,action},this.data.editingId||'new-activity');},
 openStock(event:WechatMiniprogram.TouchEvent){if(this.target.memberId)return;if(this.data.busy||this.data.pending||!this.data.manager?.permissions.stock)return;const code=String(event.currentTarget.dataset.code),r=this.data.manager.bundles?.find(r=>r.code===code);if(r)this.setData({sheet:'stock',stockCode:code,stockLabel:r.name,stockVersions:r.expectedVersions,stockInput:'',stockDirection:1});},
 stockDirection(event:WechatMiniprogram.TouchEvent){if(!this.data.busy&&!this.data.pending)this.setData({stockDirection:Number(event.currentTarget.dataset.direction)});},
 async saveStock(){const amount=Number(this.data.stockInput);if(!/^\d{1,9}$/.test(this.data.stockInput)||!Number.isSafeInteger(amount)){this.setData({error:'请填写实际套数'});return;}await this.run('bundle-inventory',{bundleCode:this.data.stockCode,expectedVersions:this.data.stockVersions,delta:amount*this.data.stockDirection},this.data.stockCode);},
 async openIssue(){if(this.data.busy||this.data.pending||!this.data.manager?.permissions.issue||!this.data.activityId||this.data.activity?.state!=='published')return;const epoch=this.epoch;this.setData({busy:true,error:'',share:null});
  try{const pending=prepareReward(this.data.memberId,'management',this.data.activityId);this.setData({pending});const share=await prepareRewardShare(this.data.activityId,pending.key);if(!this.current(epoch))return;forgetReward(pending);this.setData({pending:null,share,sheet:'share'});wx.showShareMenu?.({menus:['shareAppMessage']});}
  catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 onShareAppMessage(){const share=this.current()&&this.data.manager?.permissions.issue&&this.data.share?.activityId===this.data.activityId?this.data.share:null;return {title:'领取你的旅行洗护礼遇',path:share?.path??'/pages/home/index',imageUrl:'/assets/cisme/travel-reward-share-v2.jpg'};},
 async run(path:string,data:WechatMiniprogram.IAnyObject,objectId:string){if(this.data.busy||this.data.pending||!this.data.memberId)return;const epoch=this.epoch;let pending:RewardPending|null=null;this.setData({busy:true,error:''});
  try{pending=prepareReward(this.data.memberId,'management',objectId);this.setData({pending});const result=await rewardManagementCommand(path,data,pending.key);if(!this.current(epoch))return;
   forgetReward(pending);this.setData({pending:null,busy:false,sheet:'',detail:null,importEntries:[],importName:'',importReady:0,importErrors:0,importRegistered:0,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:'',...(path==='activities'&&result.id?{activityId:result.id}:{})});
   wx.showToast({title:typeof result.issued==='number'?`发出${result.issued}张，已有${result.existing??0}张`:typeof result.count==='number'?`已登记${result.count}笔发货`:'已更新',icon:'none'});await this.load();
  }catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async reconcile(){const p=this.data.pending;if(!p||this.data.busy)return;const epoch=this.epoch;this.setData({busy:true,error:''});try{await abandonReward(p.key);if(!this.current(epoch))return;forgetReward(p);this.setData({pending:null,busy:false,sheet:''});await this.load();}catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async openDetail(event:WechatMiniprogram.TouchEvent){
  if(this.data.busy||!this.data.manager?.permissions.fulfill)return;
  const epoch=this.epoch,attempt=++this.detailAttempt;
  const current=()=>this.current(epoch)&&attempt===this.detailAttempt&&this.data.sheet==='detail';
  this.setData({sheet:'detail',detail:null,detailState:'',detailShippedDate:'',detailReceivedDate:'',detailDispatchDue:'',...carrierFields,error:'',reasonInput:'',trackingInput:'',carrierInput:''});
  try{
   const detail=await rewardClaim(this,String(event.currentTarget.dataset.id),true);
   if(current()){
    this.setData({detail,detailState:rewardState[detail.state]??'状态待更新',
     detailShippedDate:rewardDate(detail.shippedAt),detailReceivedDate:rewardDate(detail.receivedAt),detailDispatchDue:detail.dispatchDueAt?rewardExpiry(detail.dispatchDueAt):''});
    if(detail.state==='placed')void this.readCarriers();
   }
  }catch(error){if(current())this.setData({error:rewardCopy(error)});}
 },
 async readCarriers(){
  const epoch=this.epoch,claim=this.data.detail?.id;
  if(!claim||!this.data.manager?.permissions.fulfill)return;
  try{
   const {carriers}=await shipmentCarriers(this);
   if(this.current(epoch)&&this.data.detail?.id===claim)this.setData({carrierOptions:carriers,carrierNames:carriers.map(c=>c.name)});
  }catch{/* Keep the authorized manual form usable when the directory is unavailable. */}
 },
 setTracking(trackingInput:string){
  const clear=this.data.autoCarrier&&this.data.trackingInput!==trackingInput;
  this.setData({trackingInput,carrierHint:'',carrierMatch:[],...(clear?{carrierCode:'',carrierInput:'',autoCarrier:false}:{})});
 },
 toggleManualCarrier(){
  if(!this.current()||this.data.busy||this.data.pending)return;
  this.setData({manualCarrier:!this.data.manualCarrier,carrierInput:'',carrierCode:'',autoCarrier:false});
 },
 pickCarrier(event:WechatMiniprogram.PickerChange){
  const carrier=this.data.carrierOptions[Number(event.detail.value)];
  if(carrier&&this.current()&&!this.data.busy&&!this.data.pending)this.setData({carrierInput:carrier.name,carrierCode:carrier.id,carrierMatch:[],carrierHint:'',autoCarrier:false});
 },
 chooseCarrierMatch(event:WechatMiniprogram.TouchEvent){
  const carrier=this.data.carrierMatch.find(c=>c.id===event.currentTarget.dataset.id);
  if(carrier&&this.current()&&!this.data.busy&&!this.data.pending)this.setData({carrierInput:carrier.name,carrierCode:carrier.id,carrierMatch:[],carrierHint:'',autoCarrier:false});
 },
 async detectCarrier(){
  const epoch=this.epoch,claim=this.data.detail?.id,number=this.data.trackingInput.normalize('NFKC').trim();
  if(!claim||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||!/^[A-Za-z0-9-]{6,64}$/.test(number))return;
  const current=()=>this.current(epoch)&&this.data.detail?.id===claim&&this.data.trackingInput.normalize('NFKC').trim()===number&&!this.data.pending&&!this.data.busy;
  try{
   const {available,ambiguous,candidates}=await matchShipmentCarrier(number);
   if(!current())return;
   const only=!ambiguous&&candidates.length===1&&!this.data.carrierInput&&!this.data.manualCarrier?candidates[0]:undefined;
   this.setData({carrierMatch:only?[]:candidates,carrierHint:available?(only?'已预选承运商，请核对':candidates.length?'请选择实际承运商':'未识别到承运商'):'请手动选择承运商',
    ...(only?{carrierInput:only.name,carrierCode:only.id,autoCarrier:true}:{})});
  }catch{if(current())this.setData({carrierHint:'请手动选择承运商'});}
 },
 async scanTracking(){
  const epoch=this.epoch,claim=this.data.detail?.id;
  if(!claim||this.data.busy||this.data.pending)return;
  try{
   const trackingInput=await scanShipmentNumber(80);
   if(!trackingInput||!this.current(epoch)||this.data.detail?.id!==claim)return;
   this.setTracking(trackingInput);void this.detectCarrier();
  }catch(error){if(this.current(epoch)&&this.data.detail?.id===claim)this.setData({error:(error as {title?:string}).title??'扫码未完成，请输入运单号。'});}
 },
 changeCorrection(){
  if(!this.current()||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||this.data.detail?.state!=='shipped')return;
  const correcting=!this.data.correcting;
  this.setData({...carrierFields,correcting,carrierInput:'',trackingInput:'',reasonInput:'',error:''});
  if(correcting)void this.readCarriers();
 },
 async operate(event:WechatMiniprogram.TouchEvent){
  const c=this.data.detail,action=String(event.currentTarget.dataset.action),shipping=action==='ship'||action==='correct_shipment';
  if(!c)return;
  const carrierName=this.data.carrierInput.normalize('NFKC').trim(),trackingNumber=this.data.trackingInput.normalize('NFKC').trim(),carrierCode=this.data.carrierCode;
  const reason=this.data.reasonInput.trim();
  if(shipping&&(!carrierName||!/^[A-Za-z0-9-]{6,80}$/.test(trackingNumber))){this.setData({error:'请填写真实承运商与物流单号'});return;}
  if(action!=='ship'&&reason.length<3){this.setData({error:'请填写处理依据'});return;}
  await this.run(`claims/${c.id}/${action}`,{expectedVersion:c.version,...(shipping?{carrierName,trackingNumber,...(carrierCode?{carrierCode}:{})}:{}),
    ...(action==='ship'?{}:{reason})},c.id);
 },
 openRevoke(event:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending)return;const id=String(event.currentTarget.dataset.id),r=this.data.manager?.vouchers.find(v=>v.id===id);if(r)this.setData({sheet:'revoke',editingId:r.id,editingVersion:r.version,reasonInput:''});},
 async revoke(){if(this.data.reasonInput.trim().length<4){this.setData({error:'请填写至少4字的撤销依据'});return;}await this.run(`vouchers/${this.data.editingId}/revoke`,{expectedVersion:this.data.editingVersion,reason:this.data.reasonInput.trim()},this.data.editingId);},
 openBulk(){if(!this.current()||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||!this.data.activityId)return;this.setData({sheet:'batch',importEntries:[],importName:'',importReady:0,importErrors:0,importRegistered:0,error:''});},
 async chooseBulkFile(){if(!this.current()||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill)return;const epoch=this.epoch,activity=this.data.activityId;this.setData({busy:true,error:''});
  try{const choice=await new Promise<WechatMiniprogram.ChooseMessageFileSuccessCallbackResult>((resolve,reject)=>wx.chooseMessageFile({count:1,type:'file',extension:['xlsx'],success:resolve,fail:reject}));if(!this.current(epoch))return;const file=choice.tempFiles[0];if(!file||file.size>2*1024*1024||!file.name.toLowerCase().endsWith('.xlsx'))throw {title:'请选择2MB以内的XLSX文件'};
   const encoded=await new Promise<string>((resolve,reject)=>wx.getFileSystemManager().readFile({filePath:file.path,encoding:'base64',success:r=>typeof r.data==='string'?resolve(r.data):reject({title:'文件未读取，请重新选择'}),fail:reject}));if(!this.current(epoch))return;
   const result=await previewRewardShipments(activity,file.name,encoded);if(!this.current(epoch)||activity!==this.data.activityId)return;this.setData({importName:file.name,importEntries:result.entries,importReady:result.readyCount,importErrors:result.errorCount,importRegistered:result.registeredCount});
  }catch(error){if(this.current(epoch)&&!String((error as {errMsg?:string})?.errMsg??'').includes('cancel'))this.setData({error:rewardCopy(error),importEntries:[],importName:'',importReady:0,importErrors:0,importRegistered:0});}finally{if(this.current(epoch))this.setData({busy:false});}
 },
 async confirmBulk(){if(this.data.importErrors||!this.data.importReady||this.data.busy||this.data.pending||!this.current()||!this.data.manager?.permissions.fulfill)return;const entries=this.data.importEntries.filter(x=>x.state==='ready').map(x=>({id:x.id,expectedVersion:x.expectedVersion,carrierName:x.carrierName,trackingNumber:x.trackingNumber}));await this.run(`activities/${this.data.activityId}/shipments/import`,{entries},this.data.activityId);},
 async openExportMenu(){if(this.data.busy||!this.current()||!this.data.manager?.permissions.fulfill)return;const epoch=this.epoch;try{const items=['待发货表（从第一批导出）','当前筛选结果（从第一批导出）'];if(this.data.exportAfter)items.push('继续导出下一批');const answer=await wx.showActionSheet({itemList:items});if(this.current(epoch)){if(answer.tapIndex===2)await this.exportNext();else await this.export({currentTarget:{dataset:{kind:answer.tapIndex===0?'pending_dispatch':'claimed'}}} as any);}}catch{}},
 async exportNext(){if(this.current()&&this.data.exportAfter&&this.data.exportKind)await this.export({currentTarget:{dataset:{kind:this.data.exportKind,next:true}}} as any);},
 copyDelivery(){if(!this.current()||!this.data.manager?.permissions.fulfill||!this.data.detail?.address)return;const a=this.data.detail.address;wx.setClipboardData({data:`${a.recipientName} ${a.phone}\n${a.province}${a.city}${a.district} ${a.detail}`});},
 copyTracking(){if(this.current()&&this.data.manager?.permissions.fulfill&&this.data.detail?.trackingNumber)wx.setClipboardData({data:this.data.detail.trackingNumber});},
 exportChange(event:{detail:{value:string}}){this.setData({exportIndex:Number(event.detail.value),...exportState});},
 async export(event?:WechatMiniprogram.TouchEvent){if(this.target.memberId||!this.current())return;const next=event?.currentTarget?.dataset?.next===true||event?.currentTarget?.dataset?.next==='true';const kind=String(event?.currentTarget?.dataset?.kind??this.data.exports[this.data.exportIndex]!.code),shipping=['claimed','pending_dispatch'].includes(kind);if(this.data.busy||!this.data.activityId||!(shipping?this.data.manager?.permissions.fulfill:this.data.manager?.permissions.issue))return;if(next&&(!this.data.exportAfter||this.data.exportKind!==kind))return;const epoch=this.epoch;this.setData({busy:true,error:''});try{
  const result=await exportRewards(this.data.activityId,kind,next?this.data.exportAfter:undefined,{from:this.data.from,through:this.data.through,state:kind==='pending_dispatch'?'placed':this.data.tab==='fulfill'?this.data.filter:'all'});if(!this.current(epoch))return;
  if(!result.count){this.setData({exportAfter:'',exportKind:kind,exportDone:true,...(!next?{exportCount:0}:{})});wx.showToast({title:next?'已到末批':'暂无对应记录',icon:'none'});return;}
  const path=`${wx.env.USER_DATA_PATH}/cisme-reward-export-${Date.now()}.xlsx`;this.exportFiles.push(path);
  await new Promise<void>((resolve,reject)=>wx.getFileSystemManager().writeFile({filePath:path,data:wx.base64ToArrayBuffer(result.fileBase64),success:()=>resolve(),fail:reject}));if(!this.current(epoch)){this.cleanupExports();return;}
  this.setData({exportKind:kind,exportAfter:result.nextCursor??'',exportCount:(next?this.data.exportCount:0)+result.count,exportDone:!result.nextCursor});await new Promise<void>((resolve,reject)=>wx.openDocument({filePath:path,fileType:'xlsx',showMenu:true,success:()=>resolve(),fail:reject}));
 }catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 cleanupExports(){for(const path of this.exportFiles)wx.getFileSystemManager().unlink({filePath:path,fail:()=>undefined});this.exportFiles=[];}
});
