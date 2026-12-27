import {legacyGross,officerProfit,officerSettlement} from '../../services/sharing-officer';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {requireMemberAccess,request,registerPrivateExport} from '../../services/api';
import {authorityProjection} from '../../services/authority';
import {currentChromeStyle} from '../../services/layout';
import {cancelPageReads} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {sectionTabValue} from '../../services/section-tabs';
import {officerRead,officerCommand,officerPending,resolveOfficerPending,officerMoney,officerDate,officerError,officerLabels,officerHistoryRow,officerOrderStatus,type OfficerPending} from '../../services/sharing-officer';
import {groupOfficerRows,officerFilters,officerReviewView,prepareOfficerRow,type OfficerDay} from './review';
const reviewEmpty={customerPanel:false,customerOfficerId:'',customerBuyerId:'',review:null as ReturnType<typeof officerReviewView>|null,reviewLoading:false,reviewError:'',reviewStale:false,reviewOpen:'',qualificationActions:false};
const qualificationConfirmation:Record<string,string>={
 suspended:'暂停期间新订单不计佣，保留现有推荐归属和历史订单。',
 active:'仍保留归属的会员，从恢复后的新订单起计佣。暂停期间的订单不补计。',
 terminated:'终止后需重新申请。已有订单按原归属处理。'
};
const empty={...reviewEmpty,bankActions:false,offsetOpen:false,lineEdit:'',wireAmount:'',skipped:[] as Array<{code:string;reason:string;amount:string}>,officerGroups:[] as OfficerDay[],memberId:'',scope:null as any,policy:null as any,items:[] as any[],tabs:[] as Array<{id:string;label:string}>,nextCursor:null as string|null,hasMore:false,pending:null as OfficerPending|null,selected:null as any,sheet:'',payee:null as any,error:'',reason:'',approving:false,rate:'',days:'',attributionDays:'',durationIndex:0,priorityIndex:0,enabled:false,tax:'',taxNote:'',reference:'',paymentNote:'',paidAt:'',recoveryAmount:'',receivedAmount:'',taxAdjustment:'',orderDetail:null as any,history:[] as any[],historyCursor:null as string|null,historyMore:false,historyLoading:false,historyError:'',sourceOrders:[] as any[],sourceCursor:null as string|null,sourceMore:false};
function moneyInput(value:string){const m=/^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());return m?Number(m[1])*100+Number((m[2]??'').padEnd(2,'0')):NaN;}
function viewRow(r:any){
 const profit=officerProfit(r.profitSharing),legacy=legacyGross(r);
 const status=r.orderStatus?officerOrderStatus(r):'';
 const payment=profit?.label||(legacy?'历史待核对':status);
 return {...r,...officerSettlement(r),profit,legacyGross:legacy,...(status?{label:status}:{}),
  payment,orderNote:status!==payment?status:'',
  channel:profit?(profit.transfer?'历史转账':'新单分账'):'',
  deadline:profit?.awaiting?officerDate(r.profitSharing.transferDeadline):'',
  date:officerDate((r.state==='pending'?r.updatedAt:null)||r.paidAt||r.appliedAt||r.createdAt),
  gross:officerMoney(r.grossCents),tax:officerMoney(r.taxCents),net:officerMoney(r.netCents),
  cash:officerMoney(r.cashMerchandiseCents),refund:officerMoney(r.refundedMerchandiseCents),recovery:officerMoney(r.outstandingRecoveryCents)};
}
function fixedCommission(policy:any){
 return policy?.bankPayoutRetired===true||policy?.wechatProfitSharing===true||policy?.wechatOfficerTransfer===true;
}
function retryable(row:any){
 const profit=row?.profitSharing;
 return profit?.state==='review'&&profit.canRetry===true&&!row.profit?.transfer&&
  (profit.channel===undefined||profit.channel==='profit_sharing');
}
function revoked(error:unknown){
 const failure=error as {code?:string;status?:number};
 return failure?.code==='CAPABILITY_REQUIRED'||[401,403,404].includes(Number(failure?.status));
}
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,reviewAttempt:0,historyAttempt:0,session:'',context:0,target:{buyerId:'',memberId:'',batchId:'',lineId:'',orderId:'',tab:''},openedTarget:false,files:[] as Array<()=>void>,
 data:{...empty,targetMemberId:'',chromeStyle:currentChromeStyle(),loading:true,busy:false,tab:'officers',batchId:'',batchPeriod:'',filter:'all',filterIndex:0,filters:officerFilters.map(filter=>filter.label),period:'',afterMemberId:'',continuePrepare:false,decisionState:'',decisionLabel:'',durations:['永久','按天'],priorities:['首次推荐','最近一次推荐']},
 onLoad(q:Record<string,string|undefined>={}){this.alive=true;this.target={buyerId:q.buyerId||'',memberId:q.memberId||'',batchId:q.batchId||'',lineId:q.lineId||'',orderId:q.orderId||'',tab:q.tab||''};
  const filterIndex=this.target.memberId?0:Math.max(0,officerFilters.findIndex(filter=>filter.id===q.filter));
  const now=new Date(Date.now()+8*3600_000);now.setUTCDate(0);
  this.setData({targetMemberId:this.target.memberId,period:now.toISOString().slice(0,7),filter:officerFilters[filterIndex]!.id,filterIndex});},
 onShow(){this.visible=true;this.epoch++;this.cleanup();const s=getApp<IAppOption>().globalData.sessionToken,c=commerceContextRevision();if(s!==this.session||c!==this.context)this.setData({...empty,batchId:'',batchPeriod:'',tab:'officers'});this.session=s;this.context=c;
  if(this.target.tab==='customers'||this.target.tab==='current'){
   if(requireMemberAccess())this.setData({loading:false,customerPanel:true,customerOfficerId:this.target.tab==='customers'?this.target.memberId:'',customerBuyerId:this.target.tab==='current'?this.target.buyerId:''});
   return;
  }
  if(!this.openedTarget&&this.target.memberId)this.setData({tab:this.target.tab||'officers',batchId:this.target.batchId});if(requireMemberAccess())void this.load();},
 onHide(){this.visible=false;this.epoch++;cancelPageReads(this);this.setData({...empty,busy:false});},
 onUnload(){this.onHide();this.cleanup();this.alive=false;this.setData({...empty});},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 current(epoch?:number){return this.alive&&this.visible&&(epoch===undefined||epoch===this.epoch)&&this.session===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 async load(more=false){if(!this.current())return;const epoch=++this.epoch;this.setData({loading:true,error:''});try{
  const authority=await authorityProjection(this);if(!this.current(epoch))return;const has=(c:string)=>authority.capabilities.includes(c as any),tabs=[];
  if(has('member.manage')||has('commission.read'))tabs.push({id:'officers',label:'分享官'});if(has('commission.rate.manage'))tabs.push({id:'policy',label:'规则'});if(has('commission.read')||has('commission.settlement.approve'))tabs.push({id:'orders',label:'推广订单'});if(has('commission.settlement.approve'))tabs.push({id:'batches',label:'历史月结'});
  if(this.target.memberId){const allowed=new Set(['officers','orders','batches']);for(let i=tabs.length-1;i>=0;i--)if(!allowed.has(tabs[i]!.id))tabs.splice(i,1);}
  if(!tabs.length)throw {code:'CAPABILITY_REQUIRED',title:'当前账号没有分享官管理权限'};const tab=tabs.some(t=>t.id===this.data.tab)?this.data.tab:tabs[0]!.id;
  if(tab!==this.data.tab)this.setData({...empty,batchId:'',batchPeriod:''});
  this.setData({tabs,tab});
  const section=tab==='batches'&&this.data.batchId?'lines':tab;
  const lineId=section==='lines'&&this.data.batchId===this.target.batchId?this.target.lineId:'';
  const orderId=section==='orders'?this.target.orderId:'';
  const result=await officerRead(this,`/v1/management/sharing-officer?section=${section}&limit=20${section==='lines'?'&batchId='+encodeURIComponent(this.data.batchId):''}${tab==='officers'?'&filter='+this.data.filter:''}${more&&this.data.nextCursor?'&cursor='+encodeURIComponent(this.data.nextCursor):''}${this.target.memberId?'&memberId='+encodeURIComponent(this.target.memberId):''}${lineId?'&lineId='+encodeURIComponent(lineId):''}${orderId?'&orderId='+encodeURIComponent(orderId):''}`);if(!this.current(epoch))return;
  const page:any[]=result.items??[];
  const rows=tab==='officers'?await Promise.all(page.map(prepareOfficerRow)):page.map(viewRow);
  if(!this.current(epoch))return;
  const items=more?(tab==='officers'?[...new Map([...this.data.items,...rows].map(row=>[row.memberId,row])).values()]:[...this.data.items,...rows]):rows;
  const policy=result.policy?{...result.policy,fixedRate:fixedCommission(result.policy)}:null;
  const bankActions=result.scope?.finance===true&&policy?.bankPayoutRetired===false&&!policy.fixedRate;
  this.setData({memberId:result.memberId,scope:result.scope,policy,bankActions,items,officerGroups:tab==='officers'?groupOfficerRows(items):[],nextCursor:result.nextCursor??null,hasMore:Boolean(result.hasMore),pending:officerPending(result.memberId),
   ...(section==='lines'&&rows[0]?.period?{batchPeriod:rows[0].period}:{})});
  if(!this.openedTarget&&this.target.memberId){
   this.openedTarget=true;
   if(this.target.orderId){
    if(items.some(r=>r.id===orderId))void this.order({currentTarget:{dataset:{id:orderId}}} as any);
    else this.setData({error:'此用户的推广订单暂不可查看'});
   }else if(this.target.lineId){
    if(items.some(r=>r.id===lineId))this.selectLine({currentTarget:{dataset:{id:lineId}}} as any);
    else this.setData({error:'此用户的月结记录暂不可查看'});
   }else if(tab==='officers'&&items.some(r=>r.memberId===this.target.memberId)){
    this.selectOfficer({currentTarget:{dataset:{id:this.target.memberId}}} as any);
   }
  }
 }catch(e){if(this.current(epoch)){
   if(revoked(e))this.setData({...empty,error:officerError(e)});
   else this.setData({error:officerError(e)});
  }}finally{if(this.current(epoch))this.setData({loading:false,busy:false});wx.stopPullDownRefresh();}},
 retry(){if(!this.data.busy)void this.load();},
 onPullDownRefresh(){if(this.data.customerPanel){this.selectComponent('#customerManager')?.refresh();return;}if(!this.data.busy&&!this.data.sheet)void this.load();else wx.stopPullDownRefresh();},
 more(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 changeTab(e:unknown){const tab=sectionTabValue(e);if(this.data.busy||this.data.pending||this.data.sheet||!this.data.tabs.some(t=>t.id===tab)||tab===this.data.tab)return;cancelPageReads(this);this.epoch++;this.setData({tab,batchId:'',batchPeriod:'',items:[],bankActions:false,officerGroups:[],nextCursor:null,hasMore:false});void this.load();},
 filterChange(e:WechatMiniprogram.CustomEvent){
  const index=Number(e.detail.value),filter=officerFilters[index];
  if(!filter||filter.id===this.data.filter||this.data.busy||this.data.pending||this.data.sheet)return;
  cancelPageReads(this);
  this.setData({filterIndex:index,filter:filter.id,items:[],officerGroups:[],nextCursor:null,hasMore:false});
  void this.load();
 },
 edit(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);
  if(field==='rate'&&fixedCommission(this.data.policy))return;
  if(['wireAmount','reason','rate','days','attributionDays','tax','taxNote','reference','paymentNote','paidAt','period','recoveryAmount','receivedAmount','taxAdjustment'].includes(field)&&!this.data.busy)this.setData({[field]:String(e.detail.value)});},
 pick(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);if(['durationIndex','priorityIndex'].includes(field))this.setData({[field]:Number(e.detail.value)});},
 toggle(e:WechatMiniprogram.CustomEvent){this.setData({enabled:Boolean(e.detail.value)});},
 openPolicy(){
  const p=this.data.policy;
  if(!p||this.target.memberId||!this.data.scope?.configure||this.data.busy||this.data.pending||this.data.loading)return;
  this.setData({sheet:'policy',rate:fixedCommission(p)?'30':String((p?.basisPoints??0)/100),days:String(p?.releaseDays??0),durationIndex:p?.attributionDays===null?0:1,attributionDays:p?.attributionDays===null?'':String(p?.attributionDays??''),priorityIndex:p?.priority==='last'?1:0,enabled:p?.enabled===true,reason:'',error:''});},
 selectOfficer(e:WechatMiniprogram.TouchEvent){
  if(!this.data.scope?.manage||this.data.busy||this.data.pending)return;
  const row=this.data.items.find(v=>v.memberId===e.currentTarget.dataset.id);
  if(!row)return;
  this.setData({...reviewEmpty,selected:row,sheet:'officer',reason:'',error:''});
  void this.readOfficerReview();
 },
 async readOfficerReview(){
  const selected=this.data.selected;
  if(!this.current()||this.data.sheet!=='officer'||!selected||this.data.reviewLoading)return;
  const epoch=this.epoch,attempt=++this.reviewAttempt;
  const current=()=>this.current(epoch)&&this.reviewAttempt===attempt&&this.data.sheet==='officer'&&this.data.selected?.memberId===selected.memberId;
  this.setData({reviewLoading:true,reviewError:'',reviewStale:false});
  try{
   const result=await officerRead(this,`/v1/management/sharing-officer?section=officer-detail&memberId=${encodeURIComponent(selected.memberId)}&version=${selected.version}`);
   if(!current())return;
   if(result.memberId!==this.data.memberId||result.detail?.officer?.memberId!==selected.memberId||result.detail.officer.version!==selected.version){
    this.setData({reviewError:'申请已更新，请重新加载',reviewStale:true});
    return;
   }
   this.setData({review:officerReviewView(result.detail)});
  }catch(error){if(current()){
   if((error as {code?:string}).code==='CAPABILITY_REQUIRED'){this.close();void this.load();return;}
   this.setData({reviewError:officerError(error),reviewStale:(error as {code?:string}).code==='VERSION_CONFLICT'});
  }}finally{if(current())this.setData({reviewLoading:false});}
 },
 refreshOfficerReview(){if(this.data.reviewStale){this.close();void this.load();}else void this.readOfficerReview();},
 toggleOfficerRecord(e:WechatMiniprogram.TouchEvent){
  const section=String(e.currentTarget.dataset.section);
  this.setData({reviewOpen:this.data.reviewOpen===section?'':section});
 },
 toggleQualificationActions(){this.setData({qualificationActions:!this.data.qualificationActions});},
 openCustomers(){
  const selected=this.data.selected;
  if(!this.current()||this.data.sheet!=='officer'||!this.data.scope?.customers||this.data.busy||this.data.pending
    ||!this.data.review?.accountActive||!selected||selected.memberId===this.data.memberId||!['active','suspended'].includes(selected.state))return;
  this.setData({customerPanel:true,customerOfficerId:selected.memberId,customerBuyerId:'',sheet:'',error:''});
 },
 exitCustomers(){
  if(!this.current())return;
  if(!this.data.selected){this.back();return;}
  this.setData({...reviewEmpty,sheet:'officer',reason:'',error:'',pending:officerPending(this.data.memberId)});
  void this.readOfficerReview();
 },
 chooseDecision(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||!this.data.scope?.manage||this.data.busy||this.data.pending||this.data.sheet!=='officer'||!this.data.selected||this.data.selected.memberId===this.data.memberId)return;
  const state=String(e.currentTarget.dataset.state),selected=this.data.selected;
  const approving=selected.state==='pending'&&state==='active';
  if(!this.data.review?.accountActive||this.data.reviewStale||approving&&!this.data.review.canApprove)return;
  this.setData({decisionState:state,decisionLabel:String(e.currentTarget.dataset.label),sheet:'decision',approving,reason:'',error:''});},
 selectBatch(e:WechatMiniprogram.TouchEvent){if(this.data.busy)return;const row=this.data.items.find(v=>v.id===e.currentTarget.dataset.id);if(!row)return;this.setData({skipped:[],continuePrepare:false,afterMemberId:'',batchId:row.id,batchPeriod:row.period,items:[],nextCursor:null,hasMore:false});void this.load();},
 closeBatch(){if(this.data.busy)return;this.setData({skipped:[],continuePrepare:false,afterMemberId:'',batchId:'',batchPeriod:'',items:[]});void this.load();},
 toggleOffsets(){this.setData({offsetOpen:!this.data.offsetOpen});},
 editLine(e:WechatMiniprogram.TouchEvent){
  if(this.data.busy||this.data.pending||this.data.sheet!=='line')return;
  const action=e.currentTarget.dataset.edit;
  if(action==='tax'&&!this.data.bankActions)return;
  this.setData({lineEdit:this.data.lineEdit===action?'':action,reason:'',error:''});
 },
 selectLine(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending)return;const row=this.data.items.find(v=>v.id===e.currentTarget.dataset.id);if(row&&!row.profit)this.setData({sheet:'line',offsetOpen:false,lineEdit:'',selected:row,payee:null,sourceOrders:[],sourceCursor:null,sourceMore:false,error:'',tax:row.taxCents===null?'':row.tax,taxNote:row.taxNote??'',reference:'',paymentNote:'',paidAt:'',wireAmount:'',reason:''});},
 async readPayee(){
  const line=this.data.selected;
  if(!this.current()||this.data.busy||this.data.historyLoading||this.data.sheet!=='line'||!this.data.scope?.finance||!line||line.profit||!line.netCents||line.state!=='paid')return;
  if(this.data.payee){this.setData({payee:null});return;}
  const epoch=this.epoch;
  this.setData({busy:true,error:'',payee:null});
  try{
   const payee=await request<any>({path:'/v1/management/sharing-officer/payee/'+line.memberId,method:'POST',
    data:{lineId:line.id,expectedVersion:line.version}});
   if(this.current(epoch)&&this.data.sheet==='line'&&this.data.selected?.id===line.id)this.setData({payee:{legalName:payee.legalName,channel:payee.channel,account:payee.account}});
  }catch(e){if(this.current(epoch))this.setData({...(revoked(e)?empty:{}),error:officerError(e)});}
  finally{if(this.current(epoch))this.setData({busy:false});}
 },
 async order(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||this.data.busy||this.data.pending||this.data.historyLoading)return;
  const rows=this.data.sheet==='line'?this.data.sourceOrders:this.data.items;
  const selected=rows.find(v=>v.id===e.currentTarget.dataset.id);
  if(!selected)return;
  this.setData({sheet:'order',selected,payee:null,error:'',orderDetail:null,history:[],historyCursor:null,historyMore:false,
   recoveryAmount:'',receivedAmount:'',taxAdjustment:'',reference:'',reason:''});
  await this.readHistory();
 },
 async readHistory(more=false){
  const selected=this.data.selected;
  if(!this.current()||!selected||this.data.sheet!=='order'||this.data.historyLoading||this.data.busy)return;
  const epoch=this.epoch,attempt=++this.historyAttempt;
  const current=()=>this.current(epoch)&&attempt===this.historyAttempt&&this.data.sheet==='order'&&this.data.selected?.id===selected.id;
  this.setData({historyLoading:true,historyError:'',error:''});
  try{
   const data=await officerRead(this,`/v1/management/sharing-officer/orders/${selected.id}?limit=20${more&&this.data.historyCursor?'&cursor='+encodeURIComponent(this.data.historyCursor):''}`);
   if(!current())return;
   if(data.order?.id!==selected.id||!Array.isArray(data.items))throw {title:'订单详情暂不可用'};
   const row=viewRow(data.order);
   this.setData({selected:row,items:this.data.items.map(item=>item.id===row.id?row:item),orderDetail:data.attributionReview??null,
    history:[...(more?this.data.history:[]),...data.items.map((entry:any)=>officerHistoryRow(entry,!!row.profit))],
    historyCursor:data.nextCursor??null,historyMore:!!data.hasMore});
  }catch(e){
   if(!current())return;
   if(revoked(e))this.setData({...empty,error:officerError(e)});
   else this.setData({historyError:officerError(e)});
  }finally{if(current())this.setData({historyLoading:false});}
 },
 moreHistory(){void this.readHistory(this.data.historyMore);},
 async lineOrders(more=false){
  const selected=this.data.selected;
  if(!this.current()||!selected||this.data.sheet!=='line'||this.data.busy||this.data.loading||this.data.historyLoading)return;
  const epoch=this.epoch,attempt=++this.historyAttempt;
  const current=()=>this.current(epoch)&&attempt===this.historyAttempt&&this.data.sheet==='line'&&this.data.selected?.id===selected.id;
  this.setData({historyLoading:true,error:'',payee:null});
  try{
   const result=await officerRead(this,`/v1/management/sharing-officer?section=orders&lineId=${selected.id}&limit=20${more&&this.data.sourceCursor?'&cursor='+encodeURIComponent(this.data.sourceCursor):''}`);
   if(!current())return;
   const sourceOrders=[...(more?this.data.sourceOrders:[]),...result.items.map(viewRow)];
   this.setData({sourceOrders,sourceCursor:result.nextCursor??null,sourceMore:!!result.hasMore,error:sourceOrders.length?'':'暂无可查看的推广订单'});
  }catch(e){if(current())this.setData({...(revoked(e)?empty:{}),error:officerError(e)});}
  finally{if(current())this.setData({historyLoading:false});}
 },
 loadLineOrders(){
  if(this.data.historyLoading)return;
  if(this.data.sourceOrders.length){this.setData({sourceOrders:[],sourceCursor:null,sourceMore:false,error:''});return;}
  void this.lineOrders();
 },moreLineOrders(){void this.lineOrders(true);},
 close(){
  if(this.data.busy)return;
  const sheet=this.data.sheet;
  if(sheet==='decision'){
   this.setData({sheet:'officer',reason:'',approving:false,error:''});
   void this.readOfficerReview();
   return;
  }
  this.closeAll();
 },
 closeAll(){
  this.reviewAttempt++;
  this.historyAttempt++;
  this.setData({...reviewEmpty,sheet:'',selected:null,payee:null,orderDetail:null,history:[],historyCursor:null,historyMore:false,historyLoading:false,historyError:'',
   sourceOrders:[],sourceCursor:null,sourceMore:false,wireAmount:'',paidAt:'',reason:'',approving:false,taxNote:'',reference:'',paymentNote:'',error:''});
 },
 stop(){},
 back(){if(this.data.busy)return;if(this.data.sheet){this.close();return;}if(this.data.batchId){this.closeBatch();return;}wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},
 async operate(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending||!this.current())return;const action=String(e.currentTarget.dataset.action);if(this.target.memberId&&['prepare_month','policy'].includes(action))return;const selected=this.data.selected;let input:Record<string,unknown>;
  if(['prepare_month','review_line','begin_payment'].includes(action)&&(!this.data.bankActions||this.data.loading||this.data.policy?.bankPayoutRetired!==false||
     fixedCommission(this.data.policy)))return;
  if(['void_line','mark_unknown','confirm_failure','record_payment'].includes(action)){
   if(this.data.sheet!=='line'||!this.data.scope?.finance||!selected||selected.memberId===this.data.memberId)return;
   if(action==='mark_unknown'&&selected.state!=='paying')return;
   if(action==='confirm_failure'&&(selected.state!=='unknown'||selected.operator!==false))return;
   const states=action==='void_line'?['prepared','reviewed']:['paying','unknown'];
   if(!states.includes(selected.state))return;
  }
  if(['retry_profit','record_recovery','approve_order_attribution'].includes(action)&&
    (this.data.sheet!=='order'||!this.data.scope?.finance||!selected||this.data.loading||this.data.historyLoading||this.data.historyError))return;
  if(action==='record_recovery'&&(!(selected.outstandingRecoveryCents>0)||selected.profitSharing&&!selected.profit?.paidAt&&!selected.profit?.closed))return;
  if(selected?.profit&&['review_line','void_line','begin_payment','mark_unknown','confirm_failure','record_payment'].includes(action))return;
  if(action==='policy'){
   const policy=this.data.policy;
   if(!policy||!this.data.scope?.configure||this.data.sheet!=='policy'||this.data.loading)return;
   const basisPoints=fixedCommission(policy)?3000:moneyInput(this.data.rate);
   const attributionDays=this.data.durationIndex===0?null:Number(this.data.attributionDays);
   if(!Number.isSafeInteger(basisPoints)||basisPoints>10000){this.setData({error:'请填写 0 到 100 之间的佣金比例'});return;}
   if(!/^\d+$/.test(this.data.days)||Number(this.data.days)>3650){this.setData({error:'等待天数须为 0 到 3650 的整数'});return;}
   if(attributionDays!==null&&(!Number.isInteger(attributionDays)||attributionDays<1||attributionDays>36500)){
    this.setData({error:'归属天数须为 1 到 36500 的整数'});return;
   }
   if(this.data.reason.trim().length<2){this.setData({error:'请填写修改依据，至少 2 个字'});return;}
   input={enabled:this.data.enabled,attributionDays,priority:this.data.priorityIndex===0?'first':'last',selfPurchase:false,
    basisPoints,releaseDays:Number(this.data.days),reason:this.data.reason.trim(),expectedVersion:policy.version??0};
  }
  else if(action==='officer_state'&&selected&&this.data.scope?.manage&&this.data.sheet==='decision'&&selected.memberId!==this.data.memberId){
   const reason=this.data.reason.trim();
   if(!this.data.approving&&!reason)return;
   input={memberId:selected.memberId,state:this.data.decisionState,expectedVersion:selected.version,...(reason?{reason}:{})};
  }
  else if(action==='prepare_month')input={period:this.data.continuePrepare?this.data.batchPeriod:this.data.period,...(this.data.continuePrepare?{afterMemberId:this.data.afterMemberId}:{})};
  else if(action==='retry_profit'){
   if(!retryable(selected)||this.data.error)return;
   input={orderId:selected.id,confirmed:true};
  }
  else if(action==='approve_order_attribution'&&selected&&this.data.scope?.finance&&this.data.sheet==='order'&&this.data.orderDetail){
   const epoch=this.epoch,reason=this.data.reason.trim();
   if(reason.length<2){this.setData({error:'请填写审核依据，至少 2 个字'});return;}
   this.setData({busy:true,error:''});
   try{
    const confirmed=await wx.showModal({title:'确认推广归属',content:'请核对付款和归属依据。确认后按原订单规则计佣。',confirmText:'确认归属'});
    if(!confirmed.confirm||!this.current(epoch)||!this.data.scope?.finance||this.data.pending||!this.data.orderDetail||
       this.data.sheet!=='order'||this.data.selected?.id!==selected.id)return;
   }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});return;}
   finally{if(this.current(epoch))this.setData({busy:false});}
   input={orderId:selected.id,reason,confirmed:true};
  }
  else if(action==='review_line'&&selected)input={lineId:selected.id,expectedVersion:selected.version,taxCents:moneyInput(this.data.tax),taxNote:this.data.taxNote};
  else if(action==='void_line'&&selected)input={lineId:selected.id,expectedVersion:selected.version,reason:this.data.reason};
  else if(['begin_payment','mark_unknown','confirm_failure','record_payment','record_recovery'].includes(action)&&selected){
   const base={lineId:selected.id,expectedVersion:selected.version};
   let title='',content='',confirmText='';
   if(action==='begin_payment'){
    title=selected.netCents?'锁定本次付款':'确认结清';
    content=(selected.offsetCents?'抵扣 ¥'+selected.offset+'，':'')+(selected.netCents?'实付 ¥'+selected.net+'。锁定后仅经办人可查看收款资料。':'本期无需转账。');
    confirmText=selected.netCents?'锁定付款':'确认结清';
    input={...base,netCents:selected.netCents,confirmed:true};
   }else if(action==='mark_unknown'){
    title='标记结果待查';content='暂停付款，待核对银行流水。';confirmText='确认待查';
    input={...base,confirmed:true};
   }else if(action==='confirm_failure'){
    if(this.data.reason.trim().length<6){this.setData({error:'请填写至少 6 个字的未付款凭证'});return;}
    title='确认未付款';content='请核实银行未扣款。确认后释放本期金额。';confirmText='确认未付';
    input={...base,unpaidConfirmed:true,reason:this.data.reason};
   }else if(action==='record_payment'){
    if(!(selected.netCents>0)||moneyInput(this.data.wireAmount)!==selected.netCents){this.setData({error:'请核对银行实付金额'});return;}
    if(this.data.reference.trim().length<4||!this.data.paymentNote.trim()){this.setData({error:'请核对付款流水号和付款记录'});return;}
    const time=this.data.paidAt.trim().replace('T',' '),paidAt=time.replace(' ','T')+(time.length===16?':00':'')+'+08:00';
    if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:[0-5]\d)?$/.test(time)||officerDate(paidAt)!==time.slice(0,16)){
     this.setData({error:'请核对实际付款时间'});return;
    }
    title='登记已完成的付款';content='确认已向'+selected.displayName+'付款 ¥'+selected.net+'？';confirmText='已实际付款';
    input={...base,netCents:moneyInput(this.data.wireAmount),paidConfirmed:true,paymentReference:this.data.reference,paymentNote:this.data.paymentNote,paidAt};
   }else{
    const amountCents=moneyInput(this.data.recoveryAmount),receivedCents=moneyInput(this.data.receivedAmount),taxAdjustmentCents=moneyInput(this.data.taxAdjustment);
    const combine=receivedCents>selected.recoveryCashCents;
    if(!(amountCents>0)||amountCents!==receivedCents+taxAdjustmentCents){this.setData({error:'核销金额须等于实收与税务调整之和'});return;}
    if(combine&&taxAdjustmentCents){this.setData({error:'合并回款仅登记实收，税额按原单核对'});return;}
    if(taxAdjustmentCents>selected.recoveryTaxCents){this.setData({error:'税务调整超过本单待核税额'});return;}
    title=combine?'确认合并回款':'核销退款佣金';content=(combine?'超出部分将按打款顺序抵同一分享官的其他欠款。':'')+'实收 ¥'+this.data.receivedAmount+'，税务调整 ¥'+this.data.taxAdjustment+'。请核对凭证。';confirmText='确认核销';
    input={combine,orderId:selected.id,amountCents,receivedCents,taxAdjustmentCents,reference:this.data.reference,note:this.data.reason,receivedConfirmed:true};
   }
   const epoch=this.epoch,sheet=this.data.sheet,attempt=this.historyAttempt;
   this.setData({busy:true,error:''});
   try{
    const decision=await wx.showModal({title,content,confirmText});
    if(!decision.confirm||!this.current(epoch)||this.data.pending||!this.data.scope?.finance||sheet!==this.data.sheet||
       attempt!==this.historyAttempt||this.data.selected?.id!==selected.id||this.data.selected?.version!==selected.version)return;
   }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});return;}
   finally{if(this.current(epoch))this.setData({busy:false});}
  }else return;
  const epoch=this.epoch;this.setData({busy:true,error:''});try{
   if(action==='retry_profit'){
    const decision=await wx.showModal({title:'重新核验分账',confirmText:'确认核验',
     content:'请核对收款资格和商户配置。本单符合条件时自动分账。'});
    if(!decision.confirm||!this.current(epoch)||this.data.sheet!=='order'||this.data.pending||!this.data.scope?.finance||
       this.data.selected?.id!==selected.id||!retryable(this.data.selected)||this.data.historyLoading||this.data.historyError)return;
   }
   if(action==='void_line'){
    const ok=await wx.showModal({title:'撤销结算明细',content:'请核对银行流水，确认尚未出款。撤销后释放本笔预占。',confirmText:'确认撤销'});
    if(!ok.confirm||!this.current(epoch))return;
   }
   if(action==='officer_state'&&selected.state!=='pending'){
    const label=this.data.decisionLabel,content=this.data.decisionState==='terminated'&&selected.agreementVersion
     ?'终止后将解除推荐归属。再次开通需重新申请。已有订单按原归属处理。'
     :qualificationConfirmation[this.data.decisionState];
    if(!content)return;
    const confirmed=await wx.showModal({title:'确认'+label,content,confirmText:'确认'});
    if(!confirmed.confirm||!this.current(epoch))return;
   }
   const result=await officerCommand(this.data.memberId,action,input,true);if(!this.current(epoch))return;
   this.closeAll();
   if(action==='prepare_month')this.setData({batchId:result.batchId,batchPeriod:result.period,skipped:[...(this.data.continuePrepare?this.data.skipped:[]),...(result.skipped??[]).map((v:any)=>({...v,amount:officerMoney(v.amountCents)}))],continuePrepare:result.hasMore,afterMemberId:result.afterMemberId??''});
   const title=action==='retry_profit'?'已提交核验':action==='prepare_month'?`已生成 ${result.created} 条${result.skipped?.length?'，暂缓 '+result.skipped.length+' 条':''}`:action==='officer_state'&&result.state==='active'?(selected.state==='suspended'?'资格已恢复':'分享官已开通'):'已保存';
   wx.showToast({title,icon:'none'});await this.load();
  }catch(error){if(this.current(epoch))this.setData({error:officerError(error),pending:officerPending(this.data.memberId)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async recover(e:WechatMiniprogram.TouchEvent){const p=this.data.pending;if(!p||this.data.busy)return;const epoch=this.epoch;this.setData({busy:true,error:''});try{const r=await resolveOfficerPending(p,e.currentTarget.dataset.abandon===true);if(!this.current(epoch))return;if(r.state==='not_found')this.setData({error:'尚未执行，可结束这次请求后重新填写。'});else{this.closeAll();this.setData({pending:null});await this.load();}}catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async exportBatch(){if(this.target.memberId)return;if(this.data.busy||!this.data.batchId||!this.data.scope?.finance)return;const epoch=this.epoch,path=`${wx.env.USER_DATA_PATH}/sharing-settlement-${Date.now()}.csv`;this.files.push(registerPrivateExport(path));this.setData({busy:true,error:''});try{let cursor='',first=true;do{const r=await officerRead(this,`/v1/management/sharing-officer/batches/${this.data.batchId}/export?limit=50${cursor?'&cursor='+encodeURIComponent(cursor):''}`);if(!this.current(epoch))return;const data=first?r.csv:r.csv.replace(/^\uFEFF[^\r]*\r\n/,'');if(first)wx.getFileSystemManager().writeFileSync(path,data,'utf8');else wx.getFileSystemManager().appendFileSync(path,'\r\n'+data,'utf8');first=false;cursor=r.nextCursor??'';}while(cursor);
   if(this.current(epoch))wx.shareFileMessage({filePath:path,fileName:`分享官月结-${this.data.batchPeriod}.csv`,fail:()=>{if(this.current())this.setData({error:'文件已生成，可重试导出。'});}});
  }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 cleanup(){for(const release of this.files)release();this.files=[];}
});
