import {shipmentCarriers,matchShipmentCarrier,scanShipmentNumber,type ShipmentCarrier} from '../../services/orders';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import{sectionTabValue}from'../../services/section-tabs';
import {transientReadFailure} from '../../services/read-recovery';
import {requireMemberAccess} from '../../services/api';
import {currentChromeStyle,shouldReduceMotion} from '../../services/layout';
import {cancelPageReads} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {catalogList,type CatalogProduct} from '../../services/commerce';
import {rewardClaim,rewardReceipt,abandonReward,rewardCopy,rewardDate,rewardExpiry,rewardState,
 type RewardClaim,type RewardTerms,type RewardShare} from '../../services/rewards';
import {pendingReward,prepareReward,forgetReward,type RewardPending} from '../../services/reward-command-store';
import {rewardManagement,rewardManagementCommand,exportRewards,prepareRewardShare,previewRewardShipments,
 type RewardManagement,type RewardActivity,type RewardShipmentEntry,type RewardShipmentMissing} from './management-api';
import {pendingRewardShipment,prepareRewardShipment,forgetRewardShipment,type RewardShipmentPending} from './shipment-command';
const exportsList=[{code:'awarded',name:'领券会员'},{code:'issued',name:'已发券'},{code:'claimed',name:'已领取'},{code:'pending_dispatch',name:'待发货'},{code:'unclaimed',name:'未领取'}];
const exportState={exportKind:'',exportAfter:'',exportCount:0,exportDone:false};
const carrierFields={scanError:"",carrierCode:"",carrierOptions:[] as ShipmentCarrier[],carrierNames:["请选择快递公司"],carrierIndex:0,carrierLoading:false,carrierRecovery:false,carrierMatch:[] as ShipmentCarrier[],carrierHint:"",correcting:false,manualCarrier:false,autoCarrier:false};
type GiftScan={
 id:string;version:number;token:string;context:number;attempt:number;correcting:boolean;hidden:boolean;
 draft:{trackingInput:string;carrierInput:string;carrierCode:string;reasonInput:string;manualCarrier:boolean;autoCarrier:boolean};
 result?:{number:string;error?:string};
};
const emptyImport={
 importEntries:[] as RewardShipmentEntry[],importIssues:[] as {row:number;problem:string}[],
 importMissing:[] as RewardShipmentMissing[],importName:'',importRegistered:0,importSkipped:0,importBlank:0,importResult:0,
 importReadyOpen:false,importSkippedOpen:true,importError:'',importReading:false,importRegistering:false,importToast:'',importToastSuccess:false
};
const empty={...exportState,...carrierFields,manager:null as RewardManagement|null,detail:null as RewardClaim|null,products:[] as Array<CatalogProduct&{selected:boolean}>,productCursor:null as string|null,selectedProducts:[] as string[],pending:null as RewardPending|RewardShipmentPending|null,
 ...emptyImport,sheet:'',titleInput:'',codeInput:'',reasonInput:'',issueInput:'',batchInput:'',stockInput:'',stockCode:'',stockDirection:1,stockVersion:0,stockVersions:{} as Record<string,number>,share:null as RewardShare|null,trackingInput:'',carrierInput:'',memberId:'',error:''};
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,detailAttempt:0,token:'',context:0,target:{memberId:'',voucherId:'',claimId:'',tab:''},openedTarget:false,exportFiles:[] as string[],
 importToastTimer:null as ReturnType<typeof setTimeout>|null,
 activeScan:null as GiftScan|null,scanReady:true,confirmingShipment:false,
 data:{motionActive:true,reducedMotion:shouldReduceMotion(),...empty,from:'',through:'',fulfillTabs:[{id:'all',label:'全部'},{id:'placed',label:'待发货'},{id:'shipped',label:'已发货'},{id:'received',label:'已收货'},{id:'aftersale_requested',label:'售后中'},{id:'cancelled',label:'已取消'},{id:'closed',label:'已完成'}],exportKind:'',chromeStyle:currentChromeStyle(),loading:true,busy:false,activityId:'',activityIndex:0,activity:null as RewardActivity|null,tab:'activity',filter:'all',filterIndex:0,
  filters:[{code:'all',name:'全部'},{code:'unused',name:'待领取'},{code:'used',name:'已领取'},{code:'expired',name:'已过期'},{code:'revoked',name:'已撤销'}],exports:exportsList,exportIndex:0,exportAfter:'',nextCursor:null as string|null,hasMore:false,editingId:'',editingVersion:0,detailState:'',detailShippedDate:'',detailReceivedDate:'',detailDispatchDue:'',stockLabel:'',targetMemberId:''},
 onLoad(q:Record<string,string|undefined>={}){this.alive=true;this.target={memberId:q.memberId||'',voucherId:q.voucherId||'',claimId:q.claimId||'',tab:q.tab||''};this.setData({targetMemberId:this.target.memberId,tab:q.claimId||q.tab==='fulfill'?'fulfill':q.memberId?'issue':'activity',filter:'all'});},
 async onShow(){
  this.visible=true;this.epoch++;this.cleanupExports();
  const token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();
  if(token!==this.token||context!==this.context){this.activeScan=null;this.setData({...empty,activityId:'',activity:null});}
  this.token=token;this.context=context;
  this.setData({busy:false,motionActive:true,reducedMotion:shouldReduceMotion()});
  if(!requireMemberAccess()){this.activeScan=null;return;}
  const scan=this.activeScan;
  const load=this.load(),epoch=this.epoch;
  await load;
  if(!this.current(epoch))return;
  if(scan?.hidden&&this.activeScan===scan&&this.data.manager?.permissions.fulfill)await this.loadDetail(scan.id);
  if(!this.current(epoch))return;
  this.scanReady=true;
  this.applyScan();
 },
 onHide(){
  this.visible=false;this.epoch++;this.scanReady=false;
  if(this.activeScan)this.activeScan.hidden=true;
  cancelPageReads(this);this.clearImportToast();
  this.setData({...emptyImport,motionActive:false,sheet:'',detail:null,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''});
 },
 onUnload(){
  this.activeScan=null;this.alive=false;this.visible=false;this.epoch++;
  cancelPageReads(this);this.clearImportToast();this.cleanupExports();this.setData({...empty});
 },
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 current(epoch?:number){return this.alive&&this.visible&&(epoch===undefined||epoch===this.epoch)&&this.token===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 async load(more=false){if(!this.current()||this.data.busy)return;cancelPageReads(this);const epoch=++this.epoch;this.setData({loading:true,error:''});
  try{const query=`?state=${encodeURIComponent(this.data.filter)}${this.data.from?'&from='+this.data.from:''}${this.data.through?'&through='+this.data.through:''}${this.data.activityId?`&activityId=${this.data.activityId}`:''}${this.data.tab==='fulfill'?`&claimCursor=${more&&this.data.nextCursor?encodeURIComponent(this.data.nextCursor):'start'}`:more&&this.data.nextCursor?`&after=${this.data.nextCursor}`:''}`;
   const target=Object.entries(this.target).filter(([key,value])=>key!=='tab'&&value).map(([key,value])=>'&'+key+'='+encodeURIComponent(String(value))).join('');const manager=await rewardManagement(this,query+target);if(!this.current(epoch))return;
   const index=Math.max(0,manager.activities.findIndex(a=>a.id===(manager.selectedActivityId||this.data.activityId))),activity=manager.activities[index]??null;
   const previous=this.data.manager;
   const mapped:RewardManagement={...manager,vouchers:manager.vouchers.map(r=>({...r,label:rewardState[r.state],date:rewardDate(r.expires_at)})),claims:manager.claims.map(c=>({...c,cardNumber:c.cardNumber?.replace(/^No\.\s+/, 'No.')??null,label:rewardState[c.state],date:rewardDate(c.createdAt),dispatchDueLabel:c.dispatchDueAt?rewardExpiry(c.dispatchDueAt):'',overdue:Boolean(c.dispatchDueAt&&Date.parse(c.dispatchDueAt)<=Date.now())}))};
   if(more&&previous){if(this.data.tab==='fulfill')mapped.claims=[...previous.claims,...mapped.claims];else mapped.vouchers=[...previous.vouchers,...mapped.vouchers];}
   const cursor=this.data.tab==='fulfill'?manager.claimNext:manager.voucherNext,pending=pendingRewardShipment(manager.memberId)??pendingReward(manager.memberId);
   this.setData({manager:mapped,memberId:manager.memberId,activityId:activity?.id??'',activityIndex:index,activity,nextCursor:cursor,hasMore:Boolean(cursor),pending});
   if(!this.openedTarget){this.openedTarget=true;if(this.target.claimId&&mapped.claims.some(c=>c.id===this.target.claimId))void this.openDetail({currentTarget:{dataset:{id:this.target.claimId}}} as any);else if(this.target.tab==='issue')this.openIssue();}
   if(pending&&pending.kind!=='shipment_import'){const r=await rewardReceipt(this,pending.key);if(!this.current(epoch))return;if(r.status!=='not_found'){forgetReward(pending);this.setData({pending:null});}}
  }catch(error){if(this.current(epoch)){const status=(error as {status?:number}).status;this.setData({...([401,403].includes(status??0)?{manager:null,detail:null,products:[],sheet:'',activity:null,share:null,stockVersions:{},issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''}:{}),error:rewardCopy(error)});}}finally{if(this.current(epoch))this.setData({loading:false});}},
 back(){if(!this.data.busy)wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},stop(){},
 closeSheet(){
  if(this.data.busy)return;
  const refresh=Boolean(this.data.importResult);
  this.activeScan=null;this.detailAttempt++;this.clearImportToast();
  this.setData({...emptyImport,sheet:'',detail:null,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:''});
  if(refresh)void this.load();
 },
 activityChange(event:{detail:{value:string}}){if(this.data.busy)return;const activity=this.data.manager?.activities[Number(event.detail.value)];if(activity){this.setData({share:null,sheet:'',activityId:activity.id,activityIndex:Number(event.detail.value),activity,...exportState,filter:'all',filterIndex:0,nextCursor:null,manager:this.data.manager?{...this.data.manager,claims:[],vouchers:[]}:null});void this.load();}},
 changeTab(event:WechatMiniprogram.TouchEvent){if(this.data.busy)return;const tab=sectionTabValue(event,'tab'),filters=tab==='fulfill'?[{code:'all',name:'全部'},{code:'placed',name:'待发货'},{code:'shipped',name:'待收货'},{code:'received',name:'已收货'},{code:'aftersale_requested',name:'售后中'},{code:'cancelled',name:'已取消'},{code:'closed',name:'已完成'}]:[{code:'all',name:'全部'},{code:'unused',name:'待领取'},{code:'used',name:'已领取'},{code:'expired',name:'已过期'},{code:'revoked',name:'已撤销'}];this.setData({tab,filters,filter:'all',filterIndex:0,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[],vouchers:[]}:null});void this.load();},
 selectFulfillState(event:WechatMiniprogram.TouchEvent){const filter=sectionTabValue(event,'filter');if(this.data.busy||!this.data.fulfillTabs.some(x=>x.id===filter)||this.data.filter===filter)return;this.setData({filter,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 selectDate(event:WechatMiniprogram.CustomEvent<{value:string}>){const field=String(event.currentTarget.dataset.field);if(this.data.busy||!['from','through'].includes(field))return;const from=field==='from'?event.detail.value:this.data.from,through=field==='through'?event.detail.value:this.data.through;if(from&&through&&from>through){wx.showToast({title:'结束日期不能早于开始日期',icon:'none'});return;}this.setData({from,through,nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 clearDates(){if(this.data.busy)return;this.setData({from:'',through:'',nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,claims:[]}:null});void this.load();},
 filterChange(event:{detail:{value:string}}){const index=Number(event.detail.value);this.setData({filterIndex:index,filter:this.data.filters[index]?.code??'all',nextCursor:null,...exportState,manager:this.data.manager?{...this.data.manager,vouchers:[]}:null});void this.load();},
 loadMore(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 retryLoad(){void this.load(false);},
 editField(event:WechatMiniprogram.Input){
  if(this.data.busy||this.data.pending)return;
  const field=String(event.currentTarget.dataset.field);
  if(['titleInput','codeInput','reasonInput','issueInput','batchInput','stockInput'].includes(field))this.setData({[field]:event.detail.value});
 },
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
   forgetReward(pending);this.setData({...emptyImport,pending:null,busy:false,sheet:'',detail:null,issueInput:'',trackingInput:'',carrierInput:'',reasonInput:'',...(path==='activities'&&result.id?{activityId:result.id}:{})});
   wx.showToast({title:typeof result.issued==='number'?`发出${result.issued}张，已有${result.existing??0}张`:typeof result.count==='number'?`已登记${result.count}笔发货`:'已更新',icon:'none'});await this.load();
  }catch(error){if(this.current(epoch))this.setData({error:rewardCopy(error)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async reconcile(){
  const pending=this.data.pending;
  if(!pending||this.data.busy||!this.current())return;
  const epoch=this.epoch,shipment=pending.kind==='shipment_import';
  this.setData({busy:true,error:'',importError:''});
  try{
   const receipt=await abandonReward(pending.key);
   if(!this.current(epoch))return;
   if(shipment){
    if(receipt.status==='found'&&receipt.action==='reward.shipment.import'){
     this.finishBulk(pending,receipt.record?.id,receipt.record?.count);
    }else if(receipt.status==='abandoned'){
     forgetRewardShipment(pending);
     this.setData({...emptyImport,pending:null,sheet:'batch',importError:'本次未登记，请重选文件'});
    }else{
     throw {title:'暂未核对到登记结果'};
    }
    return;
   }
   forgetReward(pending);this.setData({pending:null,busy:false,sheet:''});await this.load();
  }catch(error){
   if(this.current(epoch))this.setData(shipment&&this.data.sheet==='batch'?{importError:rewardCopy(error)}:{error:rewardCopy(error)});
  }finally{if(this.current(epoch))this.setData({busy:false});}
 },
 openDetail(event:WechatMiniprogram.TouchEvent){
  this.activeScan=null;
  return this.loadDetail(String(event.currentTarget.dataset.id));
 },
 async loadDetail(id:string){
  if(this.data.busy||!this.data.manager?.permissions.fulfill)return;
  const epoch=this.epoch,attempt=++this.detailAttempt;
  const current=()=>this.current(epoch)&&attempt===this.detailAttempt&&this.data.sheet==='detail';
  this.setData({sheet:'detail',detail:null,detailState:'',detailShippedDate:'',detailReceivedDate:'',detailDispatchDue:'',...carrierFields,error:'',reasonInput:'',trackingInput:'',carrierInput:''});
  try{
   const detail=await rewardClaim(this,id,true);
   if(current()&&detail.id===id){
    this.setData({detail,detailState:rewardState[detail.state]??'状态待更新',
     detailShippedDate:rewardDate(detail.shippedAt),detailReceivedDate:rewardDate(detail.receivedAt),detailDispatchDue:detail.dispatchDueAt?rewardExpiry(detail.dispatchDueAt):''});
    if(detail.state==='placed')void this.readCarriers();
   }
  }catch(error){if(current())this.setData({error:rewardCopy(error)});}
 },
 recoverCarriers(){
  const d=this.data;
  if(!this.current()||!d.carrierRecovery||!d.carrierHint||d.manualCarrier||d.carrierInput||d.carrierCode||d.carrierOptions.length||
    d.busy||d.pending||d.sheet!=='detail'||!d.detail||(!d.correcting&&d.detail.state!=='placed')||getCurrentPages()?.slice(-1)[0]!==this)return;
  return this.readCarriers(true);
 },
 async readCarriers(recovering=false){
  const epoch=this.epoch,claim=this.data.detail?.id,attempt=this.detailAttempt;
  if(!claim||!this.data.manager?.permissions.fulfill||this.data.carrierLoading)return;
  const current=()=>this.current(epoch)&&this.detailAttempt===attempt&&this.data.detail?.id===claim;
  this.setData({carrierLoading:true,carrierRecovery:false,...(recovering?{}:{carrierHint:''})});
  try{
   const {carriers}=await shipmentCarriers(this);
   if(!Array.isArray(carriers)||!carriers.length||carriers.some(c=>!c?.id||!c.name))throw Error('CARRIER_LIST_INVALID');
   if(current())this.setData({carrierHint:'',carrierOptions:carriers,carrierNames:['请选择快递公司',...carriers.map(c=>c.name)],
    carrierIndex:carriers.findIndex(c=>c.id===this.data.carrierCode)+1});
  }catch(error){if(current())this.setData({carrierHint:'快递列表暂未读取，可手动填写',carrierRecovery:transientReadFailure(error)});}
  finally{if(current())this.setData({carrierLoading:false});}
 },
 shipmentFormInput(event:WechatMiniprogram.CustomEvent<{field:string;value:string}>){
  if(!this.current()||!this.data.manager?.permissions.fulfill||this.data.busy||this.data.pending)return;
  const {field,value}=event.detail;
  if(field==='trackingNumber')this.setTracking(value.normalize('NFKC').trim());
  if(field==='carrierName')this.setData({carrierInput:value,carrierCode:'',carrierIndex:0,autoCarrier:false,
   ...(!this.data.carrierOptions.length?{manualCarrier:true,carrierRecovery:false,carrierHint:''}:{})});
 },
 setTracking(trackingInput:string){
  const clear=this.data.autoCarrier&&this.data.trackingInput!==trackingInput;
  this.setData({trackingInput,scanError:'',carrierHint:'',carrierMatch:[],...(clear?{carrierCode:'',carrierInput:'',carrierIndex:0,autoCarrier:false}:{})});
 },
 toggleManualCarrier(){
  if(!this.current()||this.data.busy||this.data.pending)return;
  this.setData({manualCarrier:!this.data.manualCarrier,carrierInput:'',carrierCode:'',carrierIndex:0,carrierMatch:[],carrierHint:'',autoCarrier:false});
 },
 pickCarrier(event:{detail:{value:string|number}}){
  const carrier=this.data.carrierOptions[Number(event.detail.value)-1];
  if(carrier&&this.current()&&!this.data.busy&&!this.data.pending)this.setData({carrierInput:carrier.name,carrierCode:carrier.id,carrierIndex:this.data.carrierOptions.findIndex(c=>c.id===carrier.id)+1,carrierMatch:[],carrierHint:'',autoCarrier:false});
 },
 chooseCarrierMatch(event:WechatMiniprogram.CustomEvent<{id:string}>){
  const carrier=this.data.carrierMatch.find(c=>c.id===event.detail.id);
  if(carrier&&this.current()&&!this.data.busy&&!this.data.pending)this.setData({carrierInput:carrier.name,carrierCode:carrier.id,carrierIndex:this.data.carrierOptions.findIndex(c=>c.id===carrier.id)+1,carrierMatch:[],carrierHint:'',autoCarrier:false});
 },
 async detectCarrier(){
  const epoch=this.epoch,claim=this.data.detail?.id,attempt=this.detailAttempt,number=this.data.trackingInput.normalize('NFKC').trim();
  if(!claim||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||this.data.manualCarrier||this.data.carrierInput||!/^[A-Za-z0-9-]{6,64}$/.test(number))return;
  const current=()=>this.current(epoch)&&this.detailAttempt===attempt&&this.data.detail?.id===claim&&!this.data.manualCarrier&&!this.data.carrierInput&&this.data.trackingInput.normalize('NFKC').trim()===number&&!this.data.pending&&!this.data.busy;
  try{
   const {available,ambiguous,candidates}=await matchShipmentCarrier(number);
   if(!current())return;
   const only=!ambiguous&&candidates.length===1&&!this.data.carrierInput&&!this.data.manualCarrier?candidates[0]:undefined;
   this.setData({carrierMatch:only?[]:candidates,carrierHint:'',
    ...(only?{carrierInput:only.name,carrierCode:only.id,carrierIndex:this.data.carrierOptions.findIndex(c=>c.id===only.id)+1,autoCarrier:true}:{})});
  }catch{if(current())this.setData({carrierHint:'请手动选择承运商'});}
 },
 async scanTracking(){
  const {detail,manager,busy,pending,correcting,trackingInput,carrierInput,carrierCode,reasonInput,manualCarrier,autoCarrier}=this.data;
  if(!detail||!manager?.permissions.fulfill||!this.current()||this.activeScan||busy||pending)return;
  const scan:GiftScan={id:detail.id,version:detail.version,token:this.token,context:this.context,attempt:this.detailAttempt,correcting,hidden:false,
   draft:{trackingInput,carrierInput,carrierCode,reasonInput,manualCarrier,autoCarrier}};
  this.activeScan=scan;
  this.setData({scanError:""});
  try{scan.result={number:await scanShipmentNumber(80)};}
  catch(error){scan.result={number:'',error:(error as {title?:string}).title??'扫码未完成，请输入运单号。'};}
  if(this.activeScan===scan)this.applyScan();
 },
 applyScan(){
  const scan=this.activeScan;
  if(!scan?.result||!this.scanReady||!this.visible)return;
  this.activeScan=null;
  const {detail,manager,busy,pending,correcting}=this.data;
  if(!this.current()||scan.token!==this.token||scan.context!==this.context||!manager?.permissions.fulfill
   ||busy||pending||this.data.sheet!=='detail'||!detail||detail.id!==scan.id||detail.version!==scan.version
   ||detail.state!==(scan.correcting?'shipped':'placed')
   ||(!scan.hidden&&(this.detailAttempt!==scan.attempt||correcting!==scan.correcting)))return;
  if(scan.hidden){
   this.setData({...scan.draft,correcting:scan.correcting,carrierIndex:this.data.carrierOptions.findIndex(c=>c.id===scan.draft.carrierCode)+1});
   if(scan.correcting)void this.readCarriers();
  }
  if(scan.result.error)this.setData({scanError:scan.result.error});
  if(scan.result.number){this.setData({error:''});this.setTracking(scan.result.number);void this.detectCarrier();}
 },
 changeCorrection(){
  if(!this.current()||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||this.data.detail?.state!=='shipped')return;
  const correcting=!this.data.correcting;
  this.setData({...carrierFields,correcting,carrierInput:'',trackingInput:'',reasonInput:'',error:''});
  if(correcting)void this.readCarriers();
 },
 registerShipment(){return this.submitClaimAction(this.data.correcting?'correct_shipment':'ship');},
 operate(event:WechatMiniprogram.TouchEvent){return this.submitClaimAction(String(event.currentTarget.dataset.action));},
 async submitClaimAction(action:string){
  const c=this.data.detail,shipping=action==='ship'||action==='correct_shipment';
  if(!c||!this.current()||!this.data.manager?.permissions.fulfill||this.data.pending||this.data.busy||this.confirmingShipment)return;
  const carrierName=this.data.carrierInput.normalize('NFKC').trim(),trackingNumber=this.data.trackingInput.normalize('NFKC').trim(),carrierCode=this.data.carrierCode;
  const reason=this.data.reasonInput.trim();
  if(shipping&&(!carrierName||!/^[A-Za-z0-9-]{6,80}$/.test(trackingNumber))){this.setData({error:'请填写真实承运商与物流单号'});return;}
  if(action!=='ship'&&reason.length<3){this.setData({error:'请填写处理依据'});return;}
  if(action==='ship'){
   const epoch=this.epoch,attempt=this.detailAttempt;
   this.confirmingShipment=true;
   try{
    const confirmed=await new Promise<boolean>(resolve=>wx.showModal({title:'确认发货',content:`${carrierName} · ${trackingNumber}`,confirmColor:'#5e3374',
     success:result=>resolve(result.confirm),fail:()=>resolve(false)}));
    if(!confirmed||!this.current(epoch)||this.detailAttempt!==attempt||this.data.detail?.id!==c.id||this.data.detail.version!==c.version)return;
   }finally{this.confirmingShipment=false;}
  }
  await this.run(`claims/${c.id}/${action}`,{expectedVersion:c.version,...(shipping?{carrierName,trackingNumber,...(carrierCode?{carrierCode}:{})}:{}),
    ...(action==='ship'?{}:{reason})},c.id);
 },
 openRevoke(event:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending)return;const id=String(event.currentTarget.dataset.id),r=this.data.manager?.vouchers.find(v=>v.id===id);if(r)this.setData({sheet:'revoke',editingId:r.id,editingVersion:r.version,reasonInput:''});},
 async revoke(){if(this.data.reasonInput.trim().length<4){this.setData({error:'请填写至少4字的撤销依据'});return;}await this.run(`vouchers/${this.data.editingId}/revoke`,{expectedVersion:this.data.editingVersion,reason:this.data.reasonInput.trim()},this.data.editingId);},
 openBulk(){
  if(!this.current()||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||!this.data.activityId)return;
  this.setData({...emptyImport,sheet:'batch',error:''});
 },
 clearImportToast(){
  if(this.importToastTimer!==null)clearTimeout(this.importToastTimer);
  this.importToastTimer=null;
  if(this.alive&&this.data.importToast)this.setData({importToast:''});
 },
 showImportToast(message:string,success=false){
  this.clearImportToast();
  this.setData({importToast:message,importToastSuccess:success});
  this.importToastTimer=setTimeout(()=>this.clearImportToast(),2000);
 },
 toggleImportReady(){this.setData({importReadyOpen:!this.data.importReadyOpen});},
 toggleImportSkipped(){this.setData({importSkippedOpen:!this.data.importSkippedOpen});},
 async chooseBulkFile(){
  if(!this.current()||this.data.sheet!=='batch'||this.data.busy||this.data.pending||!this.data.manager?.permissions.fulfill||!this.data.activityId)return;
  const epoch=this.epoch,activity=this.data.activityId;
  const current=()=>this.current(epoch)&&activity===this.data.activityId&&this.data.sheet==='batch';
  this.clearImportToast();
  this.setData({busy:true,error:''});
  try{
   const choice=await new Promise<WechatMiniprogram.ChooseMessageFileSuccessCallbackResult>((resolve,reject)=>wx.chooseMessageFile({count:1,type:'file',extension:['xlsx'],success:resolve,fail:reject}));
   if(!current())return;
   const file=choice.tempFiles[0];
   if(!file||file.size>2*1024*1024||!file.name.toLowerCase().endsWith('.xlsx'))throw {title:'请选择2MB以内的XLSX文件'};
   this.setData({...emptyImport,importName:file.name,importReading:true});
   const encoded=await new Promise<string>((resolve,reject)=>wx.getFileSystemManager().readFile({filePath:file.path,encoding:'base64',success:r=>typeof r.data==='string'?resolve(r.data):reject({title:'文件未读取，请重选'}),fail:reject}));
   if(!current())return;
   const result=await previewRewardShipments(activity,file.name,encoded);
   if(!current())return;
   if(!Array.isArray(result.incompleteRows))throw {title:'请重选文件后核对'};
   const importMissing=result.incompleteRows.filter(row=>!row.problem);
   const importIssues=[...result.entries,...result.incompleteRows].flatMap(row=>row.problem?[{row:row.row,problem:row.problem}]:[]).sort((a,b)=>a.row-b.row);
   this.setData({
    importEntries:result.entries.filter(row=>row.state==='ready'),importIssues,importMissing,
    importRegistered:result.registeredCount,importBlank:result.skippedRows,importSkipped:result.skippedRows+importMissing.length,
    importSkippedOpen:importMissing.length>0
   });
   if(importMissing.length&&!result.errorCount)this.showImportToast(`${importMissing.length} 笔待补`);
  }catch(error){
   if(current()&&!String((error as {errMsg?:string})?.errMsg??'').includes('cancel')){
    this.setData({...emptyImport,importName:this.data.importReading?this.data.importName:'',importError:rewardCopy(error).replace(/^表格无法导入：/,'')});
   }
  }finally{if(current())this.setData({busy:false,importReading:false});}
 },
 finishBulk(pending:RewardShipmentPending,activity:string|undefined,count:number|undefined){
  if(activity!==pending.objectId||typeof count!=='number'||!Number.isInteger(count)||count<1||count>500)throw {title:'登记结果待核对'};
  const retained=this.data.sheet==='batch'&&this.data.activityId===pending.objectId&&Boolean(this.data.importName);
  forgetRewardShipment(pending);
  this.setData({...(!retained?emptyImport:{}),pending:null,sheet:'batch',importEntries:[],
   importResult:count,importSkipped:pending.skippedCount??0,importError:'',importReadyOpen:false});
  this.showImportToast(`已登记 ${count} 笔`,true);
 },
 async confirmBulk(){
  const {activityId,importEntries,importIssues,importError,importResult,importSkipped}=this.data;
  if(this.data.sheet!=='batch'||importIssues.length||importError||importResult||!activityId||!importEntries.length||
    this.data.busy||this.data.pending||!this.current()||!this.data.manager?.permissions.fulfill)return;
  const entries=importEntries.map(({id,expectedVersion,carrierName,trackingNumber})=>({id,expectedVersion,carrierName,trackingNumber}));
  if(entries.some(row=>!row.id)){this.setData({importError:'请重选文件后核对'});return;}
  const epoch=this.epoch;
  let pending:RewardShipmentPending|null=null;
  this.clearImportToast();this.setData({busy:true,importError:'',importRegistering:true});
  try{
   pending=prepareRewardShipment(this.data.memberId,activityId,importSkipped);
   this.setData({pending});
   const result=await rewardManagementCommand(`activities/${activityId}/shipments/import`,{entries},pending.key);
   if(this.current(epoch))this.finishBulk(pending,result.id,result.count);
  }catch(error){
   if(!this.current(epoch))return;
   const code=(error as {code?:string}|null)?.code;
   if(!pending){this.setData({importError:rewardCopy(error)});return;}
   if(code==='REWARD_IMPORT_CHANGED'||code==='REWARD_IMPORT_INVALID'){
    try{
     forgetRewardShipment(pending);
     this.setData({...emptyImport,importName:this.data.importName,pending:null,importError:rewardCopy(error)});
    }catch(storageError){this.setData({importError:rewardCopy(storageError)});}
   }
  }finally{if(this.current(epoch))this.setData({busy:false,importRegistering:false});}
 },
 async openExportMenu(){if(this.data.busy||!this.current()||!this.data.manager?.permissions.fulfill)return;const epoch=this.epoch;try{const items=['待发货表（从第一批导出）','当前筛选结果（从第一批导出）'];if(this.data.exportAfter)items.push('继续导出下一批');const answer=await wx.showActionSheet({itemList:items});if(this.current(epoch)){if(answer.tapIndex===2)await this.exportNext();else await this.export({currentTarget:{dataset:{kind:answer.tapIndex===0?'pending_dispatch':'claimed'}}} as any);}}catch{}},
 async exportNext(){if(this.current()&&this.data.exportAfter&&this.data.exportKind)await this.export({currentTarget:{dataset:{kind:this.data.exportKind,next:true}}} as any);},
 copyDelivery(){if(!this.current()||!this.data.manager?.permissions.fulfill||!this.data.detail?.address)return;const a=this.data.detail.address;wx.setClipboardData({data:`${a.recipientName} ${a.phone}\n${a.province}${a.city===a.province?'':a.city}${a.district} ${a.detail}`});},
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
