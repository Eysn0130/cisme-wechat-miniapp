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
const empty={...reviewEmpty,bankActions:false,offsetOpen:false,lineEdit:'',wireAmount:'',skipped:[] as Array<{code:string;reason:string;amount:string}>,officerGroups:[] as OfficerDay[],memberId:'',scope:null as any,policy:null as any,items:[] as any[],tabs:[] as Array<{id:string;label:string}>,nextCursor:null as string|null,hasMore:false,pending:null as OfficerPending|null,selected:null as any,sheet:'',payee:null as any,error:'',reason:'',approving:false,rate:'',days:'',attributionDays:'',durationIndex:0,priorityIndex:0,enabled:false,tax:'',taxNote:'',reference:'',paymentNote:'',paidAt:'',recoveryAmount:'',receivedAmount:'',taxAdjustment:'',orderDetail:null as any,history:[] as any[],historyCursor:null as string|null,historyMore:false,historyLoading:false,sourceOrders:[] as any[],sourceCursor:null as string|null,sourceMore:false};
function moneyInput(value:string){const m=/^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());return m?Number(m[1])*100+Number((m[2]??'').padEnd(2,'0')):NaN;}
function viewRow(r:any){return {...r,...officerSettlement(r),profit:officerProfit(r.profitSharing),legacyGross:legacyGross(r),...(r.orderStatus?{label:officerOrderStatus(r)}:{}),date:officerDate((r.state==='pending'?r.updatedAt:null)||r.paidAt||r.appliedAt||r.createdAt),gross:officerMoney(r.grossCents),tax:officerMoney(r.taxCents),net:officerMoney(r.netCents),cash:officerMoney(r.cashMerchandiseCents),recovery:officerMoney(r.outstandingRecoveryCents)};}
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,reviewAttempt:0,session:'',context:0,target:{buyerId:'',memberId:'',batchId:'',lineId:'',orderId:'',tab:''},openedTarget:false,files:[] as Array<()=>void>,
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
  if(!tabs.length)throw {title:'当前账号没有分享官管理权限'};const tab=tabs.some(t=>t.id===this.data.tab)?this.data.tab:tabs[0]!.id;this.setData({tabs,tab});
  const section=tab==='batches'&&this.data.batchId?'lines':tab;
  const lineId=section==='lines'&&this.data.batchId===this.target.batchId?this.target.lineId:'';
  const orderId=section==='orders'?this.target.orderId:'';
  const result=await officerRead(this,`/v1/management/sharing-officer?section=${section}&limit=20${section==='lines'?'&batchId='+encodeURIComponent(this.data.batchId):''}${tab==='officers'?'&filter='+this.data.filter:''}${more&&this.data.nextCursor?'&cursor='+encodeURIComponent(this.data.nextCursor):''}${this.target.memberId?'&memberId='+encodeURIComponent(this.target.memberId):''}${lineId?'&lineId='+encodeURIComponent(lineId):''}${orderId?'&orderId='+encodeURIComponent(orderId):''}`);if(!this.current(epoch))return;
  const page:any[]=result.items??[];
  const rows=tab==='officers'?await Promise.all(page.map(prepareOfficerRow)):page.map(viewRow);
  if(!this.current(epoch))return;
  const items=more?(tab==='officers'?[...new Map([...this.data.items,...rows].map(row=>[row.memberId,row])).values()]:[...this.data.items,...rows]):rows;
  const bankActions=result.scope?.finance===true&&result.policy?.bankPayoutRetired===false&&!result.policy.wechatProfitSharing;
  this.setData({memberId:result.memberId,scope:result.scope,policy:result.policy,bankActions,items,officerGroups:tab==='officers'?groupOfficerRows(items):[],nextCursor:result.nextCursor??null,hasMore:Boolean(result.hasMore),pending:officerPending(result.memberId),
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
   if((e as {code?:string}).code==='CAPABILITY_REQUIRED')this.setData({...empty,error:officerError(e)});
   else this.setData({error:officerError(e)});
  }}finally{if(this.current(epoch))this.setData({loading:false,busy:false});wx.stopPullDownRefresh();}},
 retry(){if(!this.data.busy)void this.load();},
 onPullDownRefresh(){if(this.data.customerPanel){this.selectComponent('#customerManager')?.refresh();return;}if(!this.data.busy)void this.load();else wx.stopPullDownRefresh();},
 more(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 changeTab(e:unknown){const tab=sectionTabValue(e);if(this.data.busy||this.data.pending||!this.data.tabs.some(t=>t.id===tab)||tab===this.data.tab)return;cancelPageReads(this);this.epoch++;this.setData({tab,batchId:'',batchPeriod:'',items:[],officerGroups:[],nextCursor:null,hasMore:false});void this.load();},
 filterChange(e:WechatMiniprogram.CustomEvent){
  const index=Number(e.detail.value),filter=officerFilters[index];
  if(!filter||filter.id===this.data.filter||this.data.busy||this.data.pending||this.data.sheet)return;
  cancelPageReads(this);
  this.setData({filterIndex:index,filter:filter.id,items:[],officerGroups:[],nextCursor:null,hasMore:false});
  void this.load();
 },
 edit(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);if(['wireAmount','reason','rate','days','attributionDays','tax','taxNote','reference','paymentNote','paidAt','period','recoveryAmount','receivedAmount','taxAdjustment'].includes(field)&&!this.data.busy)this.setData({[field]:String(e.detail.value)});},
 pick(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);if(['durationIndex','priorityIndex'].includes(field))this.setData({[field]:Number(e.detail.value)});},
 toggle(e:WechatMiniprogram.CustomEvent){this.setData({enabled:Boolean(e.detail.value)});},
 openPolicy(){if(this.target.memberId)return;if(!this.data.scope?.configure||this.data.busy||this.data.pending)return;const p=this.data.policy;this.setData({sheet:'policy',rate:p?.wechatProfitSharing?'30':String((p?.basisPoints??0)/100),days:String(p?.releaseDays??0),durationIndex:p?.attributionDays===null?0:1,attributionDays:p?.attributionDays===null?'':String(p?.attributionDays??''),priorityIndex:p?.priority==='last'?1:0,enabled:p?.enabled===true,reason:'',error:''});},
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
  if(!this.current()||this.data.busy||this.data.sheet!=='line'||!this.data.scope?.finance||!line||line.profit||!line.netCents||line.state!=='paid')return;
  const epoch=this.epoch;
  this.setData({busy:true,error:'',payee:null});
  try{
   const payee=await request<any>({path:'/v1/management/sharing-officer/payee/'+line.memberId,method:'POST',
    data:{lineId:line.id,expectedVersion:line.version}});
   if(this.current(epoch)&&this.data.sheet==='line'&&this.data.selected?.id===line.id)this.setData({payee});
  }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}
  finally{if(this.current(epoch))this.setData({busy:false});}
 },
 async order(e:WechatMiniprogram.TouchEvent){if(this.data.busy)return;const selected=[...this.data.items,...this.data.sourceOrders].find(v=>v.id===e.currentTarget.dataset.id);if(!selected)return;this.setData({sheet:'order',selected,error:'',orderDetail:null,history:[],historyCursor:null,historyMore:false,recoveryAmount:'',receivedAmount:'',taxAdjustment:'',reference:'',reason:''});await this.readHistory();},
 async readHistory(more=false){const selected=this.data.selected;if(!selected||this.data.sheet!=='order'||this.data.historyLoading)return;const epoch=this.epoch;this.setData({historyLoading:true});try{const data=await officerRead(this,`/v1/management/sharing-officer/orders/${selected.id}?limit=20${more&&this.data.historyCursor?'&cursor='+encodeURIComponent(this.data.historyCursor):''}`);
  if(!this.current(epoch)||this.data.sheet!=='order'||this.data.selected?.id!==selected.id)return;
  const row=data.order?.id===selected.id?viewRow(data.order):selected;
  this.setData({selected:row,items:this.data.items.map(item=>item.id===row.id?row:item),orderDetail:data.attributionReview??null,
   history:[...(more?this.data.history:[]),...data.items.map((entry:any)=>officerHistoryRow(entry,!!row.profit))],
   historyCursor:data.nextCursor,historyMore:data.hasMore});
 }catch(e){
  if(!this.current(epoch)||this.data.sheet!=='order'||this.data.selected?.id!==selected.id)return;
  if([401,403,404].includes(Number((e as {status?:number}).status)))this.setData({...empty});
  this.setData({error:officerError(e)});
 }finally{if(this.current(epoch)&&this.data.selected?.id===selected.id)this.setData({historyLoading:false});}},
 moreHistory(){void this.readHistory(true);},
 async lineOrders(more=false){const selected=this.data.selected;if(!selected||this.data.busy||this.data.loading)return;const epoch=this.epoch;this.setData({historyLoading:true,error:''});try{const result=await officerRead(this,`/v1/management/sharing-officer?section=orders&lineId=${selected.id}&limit=20${more&&this.data.sourceCursor?'&cursor='+encodeURIComponent(this.data.sourceCursor):''}`);if(this.current(epoch)&&this.data.sheet==='line'&&this.data.selected?.id===selected.id)this.setData({sourceOrders:[...(more?this.data.sourceOrders:[]),...result.items.map(viewRow)],sourceCursor:result.nextCursor,sourceMore:result.hasMore});}catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({historyLoading:false});}},
 loadLineOrders(){
  if(this.data.sourceOrders.length){this.setData({sourceOrders:[],sourceCursor:null,sourceMore:false});return;}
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
  this.setData({...reviewEmpty,sheet:'',selected:null,payee:null,orderDetail:null,history:[],historyCursor:null,historyMore:false,historyLoading:false,reason:'',approving:false,taxNote:'',reference:'',paymentNote:'',error:''});
 },
 stop(){},
 back(){if(this.data.busy)return;if(this.data.sheet){this.close();return;}if(this.data.batchId){this.closeBatch();return;}wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},
 async operate(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending||!this.current())return;const action=String(e.currentTarget.dataset.action);if(this.target.memberId&&['prepare_month','policy'].includes(action))return;const selected=this.data.selected;let input:Record<string,unknown>;
  if(['prepare_month','review_line','begin_payment'].includes(action)&&(!this.data.bankActions||this.data.loading||this.data.policy?.bankPayoutRetired!==false))return;
  if(['void_line','mark_unknown','confirm_failure','record_payment'].includes(action)){
   if(this.data.sheet!=='line'||!this.data.scope?.finance||!selected)return;
   const states=action==='void_line'?['prepared','reviewed']:['paying','unknown'];
   if(!states.includes(selected.state))return;
  }
  if(selected?.profit&&['review_line','void_line','begin_payment','mark_unknown','confirm_failure','record_payment'].includes(action))return;
  if(action==='policy')input={enabled:this.data.enabled,attributionDays:this.data.durationIndex===0?null:Number(this.data.attributionDays),priority:this.data.priorityIndex===0?'first':'last',selfPurchase:false,basisPoints:this.data.policy?.wechatProfitSharing?3000:moneyInput(this.data.rate),releaseDays:Number(this.data.days),reason:this.data.reason,expectedVersion:this.data.policy?.version??0};
  else if(action==='officer_state'&&selected&&this.data.scope?.manage&&this.data.sheet==='decision'&&selected.memberId!==this.data.memberId){
   const reason=this.data.reason.trim();
   if(!this.data.approving&&!reason)return;
   input={memberId:selected.memberId,state:this.data.decisionState,expectedVersion:selected.version,...(reason?{reason}:{})};
  }
  else if(action==='prepare_month')input={period:this.data.continuePrepare?this.data.batchPeriod:this.data.period,...(this.data.continuePrepare?{afterMemberId:this.data.afterMemberId}:{})};
  else if(action==='retry_profit'){
   if(this.data.sheet!=='order'||!this.data.scope?.finance||selected?.profit?.transfer||selected?.profitSharing?.canRetry!==true||
      this.data.historyLoading||this.data.loading||this.data.error)return;
   input={orderId:selected.id,confirmed:true};
  }
  else if(action==='approve_order_attribution'&&selected&&this.data.scope?.finance&&this.data.sheet==='order'&&this.data.orderDetail){
   const epoch=this.epoch,reason=this.data.reason.trim();
   if(reason.length<2)return;
   const confirmed=await wx.showModal({title:'确认推广归属',content:'请确认已核对该笔旧单的付款和归属依据。审核通过后按原订单规则计佣。',confirmText:'确认归属'});
   if(!confirmed.confirm||!this.current(epoch)||this.data.sheet!=='order'||this.data.selected?.id!==selected.id)return;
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
    title='确认未付款';content='请核实银行未扣款。确认后释放本期金额。';confirmText='确认未付';
    input={...base,unpaidConfirmed:true,reason:this.data.reason};
   }else if(action==='record_payment'){
    if(!this.data.wireAmount||moneyInput(this.data.wireAmount)!==selected.netCents){this.setData({error:'请核对银行实付金额'});return;}
    title='登记已完成的付款';content='确认已向'+selected.displayName+'付款 ¥'+selected.net+'？';confirmText='已实际付款';
    input={...base,netCents:moneyInput(this.data.wireAmount),paidConfirmed:true,paymentReference:this.data.reference,paymentNote:this.data.paymentNote,paidAt:this.data.paidAt.replace(' ','T')+(this.data.paidAt.length===16?':00':'')+'+08:00'};
   }else{
    const combine=moneyInput(this.data.receivedAmount)>selected.recoveryCashCents;
    title=combine?'确认合并回款':'核销退款佣金';content=(combine?'超出部分将按打款顺序抵同一分享官的其他欠款。':'')+'实收 ¥'+this.data.receivedAmount+'，税务调整 ¥'+this.data.taxAdjustment+'。请核对凭证。';confirmText='确认核销';
    input={combine,orderId:selected.id,amountCents:moneyInput(this.data.recoveryAmount),receivedCents:moneyInput(this.data.receivedAmount),taxAdjustmentCents:moneyInput(this.data.taxAdjustment),reference:this.data.reference,note:this.data.reason,receivedConfirmed:true};
   }
   const decision=await wx.showModal({title,content,confirmText});
   if(!decision.confirm||!this.current()||this.data.busy||this.data.pending||this.data.selected?.id!==selected.id||this.data.selected?.version!==selected.version)return;
  }else return;
  const epoch=this.epoch;this.setData({busy:true,error:''});try{
   if(action==='retry_profit'){
    const decision=await wx.showModal({title:'重新核验分账',confirmText:'确认核验',
     content:'已核对收款资格和商户配置？确认后系统会重新检查本单，并在符合条件时自动分账。'});
    if(!decision.confirm||!this.current(epoch)||this.data.sheet!=='order'||this.data.pending||!this.data.scope?.finance||
       this.data.selected?.id!==selected.id||this.data.selected?.profitSharing?.canRetry!==true)return;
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
   this.setData({sheet:'',selected:null,payee:null,reason:'',approving:false,reference:'',paymentNote:'',taxNote:'',...(action==='prepare_month'?{batchId:result.batchId,batchPeriod:result.period,skipped:[...(this.data.continuePrepare?this.data.skipped:[]),...(result.skipped??[]).map((v:any)=>({...v,amount:officerMoney(v.amountCents)}))],continuePrepare:result.hasMore,afterMemberId:result.afterMemberId??''}:{})});
   const title=action==='retry_profit'?'已提交核验':action==='prepare_month'?`已生成 ${result.created} 条${result.skipped?.length?'，暂缓 '+result.skipped.length+' 条':''}`:action==='officer_state'&&result.state==='active'?(selected.state==='suspended'?'资格已恢复':'分享官已开通'):'已保存';
   wx.showToast({title,icon:'none'});await this.load();
  }catch(error){if(this.current(epoch))this.setData({error:officerError(error),pending:officerPending(this.data.memberId)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async recover(e:WechatMiniprogram.TouchEvent){const p=this.data.pending;if(!p||this.data.busy)return;const epoch=this.epoch;this.setData({busy:true,error:''});try{const r=await resolveOfficerPending(p,e.currentTarget.dataset.abandon===true);if(!this.current(epoch))return;if(r.state==='not_found')this.setData({error:'尚未执行，可结束这次请求后重新填写。'});else{this.setData({pending:null,sheet:'',payee:null});await this.load();}}catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 async exportBatch(){if(this.target.memberId)return;if(this.data.busy||!this.data.batchId||!this.data.scope?.finance)return;const epoch=this.epoch,path=`${wx.env.USER_DATA_PATH}/sharing-settlement-${Date.now()}.csv`;this.files.push(registerPrivateExport(path));this.setData({busy:true,error:''});try{let cursor='',first=true;do{const r=await officerRead(this,`/v1/management/sharing-officer/batches/${this.data.batchId}/export?limit=50${cursor?'&cursor='+encodeURIComponent(cursor):''}`);if(!this.current(epoch))return;const data=first?r.csv:r.csv.replace(/^\uFEFF[^\r]*\r\n/,'');if(first)wx.getFileSystemManager().writeFileSync(path,data,'utf8');else wx.getFileSystemManager().appendFileSync(path,'\r\n'+data,'utf8');first=false;cursor=r.nextCursor??'';}while(cursor);
   if(this.current(epoch))wx.shareFileMessage({filePath:path,fileName:`分享官月结-${this.data.batchPeriod}.csv`,fail:()=>{if(this.current())this.setData({error:'文件已生成，可重试导出。'});}});
  }catch(e){if(this.current(epoch))this.setData({error:officerError(e)});}finally{if(this.current(epoch))this.setData({busy:false});}},
 cleanup(){for(const release of this.files)release();this.files=[];}
});
