import {catalogSkuLabel,orderThumbnail} from '../../services/catalog';
import {legacyGross,officerLabels,officerOrderFacts,officerProfit,managedOfficerProfit} from '../../services/sharing-officer';
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {requireMemberAccess} from '../../services/api';
import {authorityProjection} from '../../services/authority';
import {currentChromeStyle} from '../../services/layout';
import {cancelPageReads} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {sectionTabValue} from '../../services/section-tabs';
import {officerRead,officerCommand,officerPending,resolveOfficerPending,officerMoney,officerDate,officerError,officerHistoryRow,officerOrderStatus,type OfficerPending} from '../../services/sharing-officer';
import {groupOfficerRows,officerFilters,officerReviewView,prepareOfficerRow,type OfficerDay} from './review';
const reviewEmpty={customerPanel:false,customerOfficerId:'',customerBuyerId:'',review:null as ReturnType<typeof officerReviewView>|null,reviewLoading:false,reviewError:'',reviewStale:false,reviewOpen:'',qualificationActions:false};
const qualificationConfirmation:Record<string,string>={
 suspended:'暂停期间新订单不计佣，保留现有推荐归属和已有订单。',
 active:'仍保留归属的会员，从恢复后的新订单起计佣。暂停期间的订单不补计。',
 terminated:'终止后需重新申请。已有订单按原归属处理。'
};
const empty={...reviewEmpty,officerGroups:[] as OfficerDay[],memberId:'',scope:null as any,policy:null as any,items:[] as any[],tabs:[] as Array<{id:string;label:string}>,nextCursor:null as string|null,hasMore:false,pending:null as OfficerPending|null,selected:null as any,sheet:'',error:'',reason:'',approving:false,rate:'',days:'',attributionDays:'',durationIndex:0,priorityIndex:0,enabled:false,reference:'',recoveryAmount:'',receivedAmount:'',taxAdjustment:'',orderDetail:null as any,history:[] as any[],historyCursor:null as string|null,historyMore:false,historyLoading:false,historyError:''};
function moneyInput(value:string){const m=/^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());return m?Number(m[1])*100+Number((m[2]??'').padEnd(2,'0')):NaN;}
function viewRow(r:any){
 const profit=managedOfficerProfit(r),legacy=legacyGross(r),facts=officerOrderFacts(r);
 const status=r.orderStatus?officerOrderStatus(r):'';
 const label=status==='补发待申请'&&profit?profit.label:status;
 const {outstandingRecoveryCents:due,recoveryCashCents:cash,recoveryTaxCents:tax}=r;
 const cashDue=officerMoney(cash),taxDue=officerMoney(tax),recovery=officerMoney(due);
 if(due>0){
  if(cash+tax!==due)facts.balances.push({label:'待核对冲回',value:recovery});
  else{
   if(cash)facts.balances.push({label:'待抵扣',value:cashDue});
   if(tax)facts.balances.push({label:'待核税',value:taxDue});
  }
 }
 const separate=status!==facts.stage&&!(due&&!r.disputed)&&!(legacy&&status==='待核对');
 const payment=profit?.label||(legacy?'原单不支持分账':separate?status:'');
 return {...r,...facts,profit,legacyGross:legacy,label,payment,
  extra:separate&&label!==payment?label:'',
  variant:catalogSkuLabel(r.productName,r.skuLabel),
  image:orderThumbnail(r.productCode,r.productImage,'/pages/management-sharing/assets'),
  date:officerDate((r.state==='pending'?r.updatedAt:null)||r.paidAt||r.appliedAt||r.createdAt),
  cashDue,taxDue,recovery,cash:officerMoney(facts.retained),refund:officerMoney(r.refundedMerchandiseCents)};
}
function fixedCommission(policy:any){
 return policy?.bankPayoutRetired===true||policy?.wechatProfitSharing===true;
}
function retryable(row:any){
 const profit=row?.profitSharing;
 return profit?.state==='review'&&profit.canRetry===true&&!!officerProfit(profit)?.net&&
  (profit.channel===undefined||profit.channel==='profit_sharing');
}
function revoked(error:unknown){
 const failure=error as {code?:string;status?:number};
 return failure?.code==='CAPABILITY_REQUIRED'||[401,403,404].includes(Number(failure?.status));
}
function reducedScope(before:Record<string,boolean>|null,next?:Record<string,boolean>){
 return !!(before&&next&&Object.keys(next).some(key=>before[key]===true&&next[key]===false));
}
Page({
  dismissNativeKeyboardOnTap,
 alive:false,visible:false,epoch:0,reviewAttempt:0,historyAttempt:0,session:'',context:0,target:{buyerId:'',memberId:'',orderId:'',tab:''},openedTarget:false,syncTimer:undefined as ReturnType<typeof setTimeout>|undefined,syncCount:0,
 data:{...empty,targetMemberId:'',chromeStyle:currentChromeStyle(),loading:true,busy:false,tab:'officers',filter:'all',filterIndex:0,filters:officerFilters.map(filter=>filter.label),decisionState:'',decisionLabel:'',durations:['永久','按天'],priorities:['首次推荐','最近一次推荐']},
 onLoad(q:Record<string,string|undefined>={}){this.alive=true;this.target={buyerId:q.buyerId||'',memberId:q.memberId||'',orderId:q.orderId||'',tab:q.tab||''};
  const filterIndex=this.target.memberId?0:Math.max(0,officerFilters.findIndex(filter=>filter.id===q.filter));
  this.setData({targetMemberId:this.target.memberId,filter:officerFilters[filterIndex]!.id,filterIndex});},
 onShow(){this.visible=true;this.epoch++;this.stopSync();const s=getApp<IAppOption>().globalData.sessionToken,c=commerceContextRevision();if(s!==this.session||c!==this.context)this.setData({...empty,tab:'officers'});this.session=s;this.context=c;
  if(this.target.tab==='customers'||this.target.tab==='current'){
   if(requireMemberAccess())this.setData({loading:false,customerPanel:true,customerOfficerId:this.target.tab==='customers'?this.target.memberId:'',customerBuyerId:this.target.tab==='current'?this.target.buyerId:''});
   return;
  }
  if(!this.openedTarget&&this.target.memberId)this.setData({tab:this.target.tab||'officers'});if(requireMemberAccess())void this.load();},
 onHide(){this.visible=false;this.stopSync();this.epoch++;cancelPageReads(this);this.setData({...empty,busy:false});},
 onUnload(){this.onHide();this.stopSync();this.alive=false;this.setData({...empty});},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},
 current(epoch?:number){return this.alive&&this.visible&&(epoch===undefined||epoch===this.epoch)&&this.session===getApp<IAppOption>().globalData.sessionToken&&this.context===commerceContextRevision();},
 checkOwner(epoch:number){
  if(this.current(epoch))return true;
  if(this.alive&&this.visible&&epoch===this.epoch)this.clearAccess('登录状态已变化，请重新登录');
  return false;
 },
 async load(more=false):Promise<void>{if(!this.current())return;const epoch=++this.epoch;this.setData({loading:true,error:''});try{
  const authority=await authorityProjection(this);if(!this.checkOwner(epoch))return;const has=(c:string)=>authority.capabilities.includes(c as any),tabs=[];
  // A role can still open this tab after losing access to private fields.
  // Discard the old cursor and cards before the next read, even if that read fails.
  if(reducedScope(this.data.scope,{profile:has('member.profile.read'),points:has('commerce.money.reconcile'),
     manage:has('member.manage'),configure:has('commission.rate.manage'),read:has('commission.read'),finance:has('commission.settlement.approve')})){
   this.closeAll();this.setData({...empty});more=false;
  }
  if(has('member.manage')||has('commission.read'))tabs.push({id:'officers',label:'分享官'});if(has('commission.rate.manage'))tabs.push({id:'policy',label:'规则'});if(has('commission.read')||has('commission.settlement.approve'))tabs.push({id:'orders',label:'推广订单'});
  if(this.target.memberId){const allowed=new Set(['officers','orders']);for(let i=tabs.length-1;i>=0;i--)if(!allowed.has(tabs[i]!.id))tabs.splice(i,1);}
  if(!tabs.length)throw {code:'CAPABILITY_REQUIRED',title:'当前账号没有分享官管理权限'};const tab=tabs.some(t=>t.id===this.data.tab)?this.data.tab:tabs[0]!.id;
  if(tab!==this.data.tab)this.setData({...empty});
  this.setData({tabs,tab});
  const section=tab;
  const orderId=section==='orders'?this.target.orderId:'';
  const result=await officerRead(this,`/v1/management/sharing-officer?section=${section}&limit=20${tab==='officers'?'&filter='+this.data.filter:''}${more&&this.data.nextCursor?'&cursor='+encodeURIComponent(this.data.nextCursor):''}${this.target.memberId?'&memberId='+encodeURIComponent(this.target.memberId):''}${orderId?'&orderId='+encodeURIComponent(orderId):''}`);if(!this.checkOwner(epoch))return;
  if(this.data.memberId&&this.data.memberId!==result.memberId){this.clearAccess('登录状态已变化，请重新登录');return;}
  if(more&&reducedScope(this.data.scope,result.scope)){this.clearAccess('');return this.load();}
  const page:any[]=result.items??[];
  const rows=tab==='officers'?await Promise.all(page.map(prepareOfficerRow)):page.map(viewRow);
  if(!this.checkOwner(epoch))return;
  const items=more?(tab==='officers'?[...new Map([...this.data.items,...rows].map(row=>[row.memberId,row])).values()]:[...this.data.items,...rows]):rows;
  const policy=result.policy?{...result.policy,fixedRate:fixedCommission(result.policy)}:null;
  this.setData({loading:false,memberId:result.memberId,scope:result.scope,policy,items,officerGroups:tab==='officers'?groupOfficerRows(items):[],nextCursor:result.nextCursor??null,hasMore:Boolean(result.hasMore),pending:officerPending(result.memberId)});
  if(!this.openedTarget&&this.target.memberId){
   this.openedTarget=true;
   if(this.target.orderId){
    if(items.some(r=>r.id===orderId))void this.order({currentTarget:{dataset:{id:orderId}}} as any);
    else this.setData({error:'此用户的推广订单暂不可查看'});
   }else if(tab==='officers'&&items.some(r=>r.memberId===this.target.memberId)){
    this.selectOfficer({currentTarget:{dataset:{id:this.target.memberId}}} as any);
   }
  }
 }catch(e){if(this.checkOwner(epoch)){
   if(revoked(e))this.clearAccess(officerError(e));
   else this.setData({error:officerError(e)});
  }}finally{if(this.checkOwner(epoch))this.setData({loading:false,busy:false});wx.stopPullDownRefresh();}},
 retry(){
  if(!this.alive||!this.visible||this.data.busy)return;
  if(!this.current())this.onShow();
  else void this.load();
 },
 onPullDownRefresh(){if(this.data.customerPanel){this.selectComponent('#customerManager')?.refresh();return;}if(!this.data.busy&&!this.data.sheet)void this.load();else wx.stopPullDownRefresh();},
 more(){if(!this.data.loading&&!this.data.busy&&this.data.hasMore)void this.load(true);},
 changeTab(e:unknown){const tab=sectionTabValue(e);if(this.data.busy||this.data.pending||this.data.sheet||!this.data.tabs.some(t=>t.id===tab)||tab===this.data.tab)return;cancelPageReads(this);this.epoch++;this.setData({tab,items:[],officerGroups:[],nextCursor:null,hasMore:false});void this.load();},
 filterChange(e:WechatMiniprogram.CustomEvent){
  const index=Number(e.detail.value),filter=officerFilters[index];
  if(!filter||filter.id===this.data.filter||this.data.busy||this.data.pending||this.data.sheet)return;
  cancelPageReads(this);
  this.setData({filterIndex:index,filter:filter.id,items:[],officerGroups:[],nextCursor:null,hasMore:false});
  void this.load();
 },
 edit(e:WechatMiniprogram.CustomEvent){const field=String(e.currentTarget.dataset.field);
  if(!this.current()||this.data.busy||this.data.pending||!this.data.sheet)return;
  if(field==='rate'&&fixedCommission(this.data.policy))return;
  if(['reason','rate','days','attributionDays','reference','recoveryAmount','receivedAmount','taxAdjustment'].includes(field))this.setData({[field]:String(e.detail.value)});},
 pick(e:WechatMiniprogram.CustomEvent){
  if(!this.current()||this.data.busy||this.data.pending||this.data.sheet!=='policy')return;
  const field=String(e.currentTarget.dataset.field),index=Number(e.detail.value);
  if(['durationIndex','priorityIndex'].includes(field)&&[0,1].includes(index))this.setData({[field]:index});},
 toggle(e:WechatMiniprogram.CustomEvent){
  if(this.current()&&!this.data.busy&&!this.data.pending&&this.data.sheet==='policy')this.setData({enabled:Boolean(e.detail.value)});},
 openPolicy(){
  const p=this.data.policy;
  if(!p||this.target.memberId||!this.data.scope?.configure||this.data.busy||this.data.pending||this.data.loading)return;
  this.setData({sheet:'policy',rate:fixedCommission(p)?'30':String((p?.basisPoints??0)/100),days:String(p?.releaseDays??0),durationIndex:p?.attributionDays===null?0:1,attributionDays:p?.attributionDays===null?'':String(p?.attributionDays??''),priorityIndex:p?.priority==='last'?1:0,enabled:p?.enabled===true,reason:'',error:''});},
 selectOfficer(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||this.data.loading||!this.data.scope?.manage||this.data.busy||this.data.pending)return;
  const row=this.data.items.find(v=>v.memberId===e.currentTarget.dataset.id);
  if(!row)return;
  this.setData({...reviewEmpty,selected:row,sheet:'officer',reason:'',error:''});
  void this.readOfficerReview();
 },
 async readOfficerReview(){
  const selected=this.data.selected;
  if(!this.current()||this.data.sheet!=='officer'||!selected||this.data.reviewLoading)return;
  const epoch=this.epoch,attempt=++this.reviewAttempt;
  const current=()=>this.reviewAttempt===attempt&&this.checkOwner(epoch)&&this.data.sheet==='officer'&&this.data.selected?.memberId===selected.memberId;
  this.setData({reviewLoading:true,reviewError:'',reviewStale:false});
  try{
   const result=await officerRead(this,`/v1/management/sharing-officer?section=officer-detail&memberId=${encodeURIComponent(selected.memberId)}&version=${selected.version}`);
   if(!current())return;
   if(reducedScope(this.data.scope,result.scope)){this.clearAccess('');await this.load();return;}
   if(result.memberId!==this.data.memberId||result.detail?.officer?.memberId!==selected.memberId||result.detail.officer.version!==selected.version){
    this.setData({reviewError:'申请已更新，请重新加载',reviewStale:true});
    return;
   }
   this.setData({review:officerReviewView(result.detail)});
  }catch(error){if(current()){
   if(revoked(error)){this.clearAccess(officerError(error));return;}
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
 async order(e:WechatMiniprogram.TouchEvent){
  if(!this.current()||this.data.loading||this.data.busy||this.data.pending||this.data.historyLoading)return;
  if(this.data.tab!=='orders')return;
  const rows=this.data.items;
  const selected=rows.find(v=>v.id===e.currentTarget.dataset.id);
  if(!selected)return;
  this.stopSync();this.syncCount=0;
  this.setData({sheet:'order',selected,error:'',orderDetail:null,history:[],historyCursor:null,historyMore:false,
   recoveryAmount:'',receivedAmount:'',taxAdjustment:'',reference:'',reason:''});
  await this.readHistory();
 },
 async readHistory(more=false,quiet=false){
  const selected=this.data.selected;
  if(!this.current()||!selected||this.data.sheet!=='order'||this.data.historyLoading||this.data.busy)return;
  const epoch=this.epoch,attempt=++this.historyAttempt;
  const current=()=>attempt===this.historyAttempt&&this.checkOwner(epoch)&&this.data.sheet==='order'&&this.data.selected?.id===selected.id&&(!quiet||!this.data.busy);
  this.stopSync();
  if(!quiet)this.setData({historyLoading:true,historyError:'',error:''});
  try{
   const data=await officerRead(this,`/v1/management/sharing-officer/orders/${selected.id}?limit=20${more&&this.data.historyCursor?'&cursor='+encodeURIComponent(this.data.historyCursor):''}`);
   if(!current())return;
   if(reducedScope(this.data.scope,data.scope)){this.clearAccess('');await this.load();return;}
   if(data.order?.id!==selected.id||!Array.isArray(data.items))throw {title:'订单详情暂不可用'};
   // Detail reads are order-scoped. Reapply the member filter if the beneficiary changed.
   if(data.order.officerCode!==selected.officerCode){
    this.closeAll();
    this.setData({items:[],nextCursor:null,hasMore:false});
    await this.load();
    return;
   }
   const row=viewRow(data.order),prior=this.data.history;
   const entries=data.items.map((entry:any)=>{
    const movement=officerHistoryRow(entry,!!row.profit);
    if(entry.kind!=='payment_record')return movement;
    return {...movement,stateLabel:officerLabels[entry.state]||'',orderGross:officerMoney(entry.orderGrossCents),offset:officerMoney(entry.offsetCents),
     gross:officerMoney(entry.settlementGrossCents),tax:officerMoney(entry.settlementTaxCents),net:officerMoney(entry.settlementNetCents)};
   });
   // A new first page can overlap several movements already on screen.
   const merged=more?[...prior,...entries]:quiet?[...entries,...prior]:entries;
   const seen=new Set<string>();
   const history=merged.filter((entry:{id:string})=>{
    if(seen.has(entry.id))return false;
    seen.add(entry.id);
    return true;
   });
   this.setData({selected:row,items:this.data.items.map(item=>item.id===row.id?row:item),orderDetail:data.attributionReview??null,history,
    ...(quiet&&prior.length?{}:{historyCursor:data.nextCursor??null,historyMore:!!data.hasMore})});
  }catch(e){
   if(!current())return;
   if(revoked(e))this.clearAccess(officerError(e));
   else{
    const issue=e as {status?:number;code?:string};
    const transient=issue?.code==='NETWORK_ERROR'||issue?.code==='NETWORK_TIMEOUT'||[502,503,504].includes(issue?.status??0);
    if(!quiet||!transient||this.syncCount>=5)this.setData({historyError:officerError(e)});
   }
  }finally{if(current()){
   if(!quiet)this.setData({historyLoading:false});
   if(!this.data.historyError)this.scheduleSync();
  }}
 },
 stopSync(){if(this.syncTimer!==undefined)clearTimeout(this.syncTimer);this.syncTimer=undefined;},
 scheduleSync(){
  const order=this.data.selected;
  if(!this.current()||!order?.profit||order.profit.review||!['waiting','processing','awaiting_confirmation'].includes(order.profitSharing?.state)||this.syncCount>=5||order.outstandingRecoveryCents||this.data.orderDetail)return;
  this.syncTimer=setTimeout(()=>{
   this.syncTimer=undefined;
   if(this.current()&&this.data.sheet==='order'&&this.data.selected?.id===order.id&&!this.data.pending&&!this.data.busy){
    this.syncCount++;void this.readHistory(false,true);
   }
  },[5000,10000,20000,30000,60000][this.syncCount]);
 },
 moreHistory(){void this.readHistory(this.data.historyMore);},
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
  this.stopSync();
  this.reviewAttempt++;
  this.historyAttempt++;
  this.setData({...reviewEmpty,sheet:'',selected:null,orderDetail:null,history:[],historyCursor:null,historyMore:false,historyLoading:false,historyError:'',
   reason:'',approving:false,reference:'',recoveryAmount:'',receivedAmount:'',taxAdjustment:'',error:''});
 },
 stop(){},
 back(){if(this.data.busy)return;if(this.data.sheet){this.close();return;}wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/profile/index'})});},
 async operate(e:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.pending||!this.current())return;const action=String(e.currentTarget.dataset.action);if(this.target.memberId&&action==='policy')return;const selected=this.data.selected;let input:Record<string,unknown>;
  if(['retry_profit','record_recovery','approve_order_attribution'].includes(action)&&
    (this.data.sheet!=='order'||!this.data.scope?.finance||!selected||this.data.loading||this.data.historyLoading||this.data.historyError))return;
  if(action==='record_recovery'&&(!(selected.outstandingRecoveryCents>0)||selected.profitSharing&&!selected.profit?.paidAt&&!selected.profit?.closed))return;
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
   if(!this.data.approving&&reason.length<2){this.setData({error:'请填写处理依据，至少 2 个字'});return;}
   input={memberId:selected.memberId,state:this.data.decisionState,expectedVersion:selected.version,...(reason?{reason}:{})};
  }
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
  else if(action==='record_recovery'&&selected){
   let title='',content='',confirmText='';
    const amountCents=moneyInput(this.data.recoveryAmount),receivedCents=moneyInput(this.data.receivedAmount),taxAdjustmentCents=moneyInput(this.data.taxAdjustment);
    const combine=receivedCents>selected.recoveryCashCents;
    if(!(amountCents>0)||amountCents!==receivedCents+taxAdjustmentCents){this.setData({error:'核销金额须等于实收与税务调整之和'});return;}
    if(combine&&taxAdjustmentCents){this.setData({error:'合并回款仅登记实收，税额按原单核对'});return;}
    if(taxAdjustmentCents>selected.recoveryTaxCents){this.setData({error:'税务调整超过本单待核税额'});return;}
    title=combine?'确认合并回款':'核销退款佣金';content=(combine?'超出部分将按打款顺序抵同一分享官的其他欠款。':'')+'实收 ¥'+this.data.receivedAmount+'，税务调整 ¥'+this.data.taxAdjustment+'。请核对凭证。';confirmText='确认核销';
    input={combine,orderId:selected.id,amountCents,receivedCents,taxAdjustmentCents,reference:this.data.reference,note:this.data.reason,receivedConfirmed:true};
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
     content:'仅重新核验原单，不会替分享官申请提取。'});
    if(!decision.confirm||!this.current(epoch)||this.data.sheet!=='order'||this.data.pending||!this.data.scope?.finance||
       this.data.selected?.id!==selected.id||!retryable(this.data.selected)||this.data.historyLoading||this.data.historyError)return;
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
   const title=action==='retry_profit'?'已提交核验':action==='officer_state'&&result.state==='active'?(selected.state==='suspended'?'资格已恢复':'分享官已开通'):'已保存';
   wx.showToast({title,icon:'none'});await this.load();
  }catch(error){this.commandFailed(epoch,error);}
  finally{if(this.current(epoch))this.setData({busy:false});}
 },
 clearAccess(message:string){
  this.stopSync();
  this.epoch++;this.reviewAttempt++;this.historyAttempt++;
  cancelPageReads(this);
  this.setData({...empty,loading:false,busy:false,decisionLabel:'',decisionState:'',error:message});
 },
 commandFailed(epoch:number,error:unknown){
  // A 401 can clear the token before the request rejects. Never discard a newer page's data.
  if(!this.alive||!this.visible||epoch!==this.epoch)return;
  const {status,code}=(error??{}) as {status?:number;code?:string};
  if(!this.current(epoch)||status===401||code==='AUTH_REVOKED'){
   this.clearAccess('登录状态已变化，请重新登录');
   return;
  }
  // Self-review and beneficiary conflicts also return 403 without revoking the operator's grant.
  if(code==='CAPABILITY_REQUIRED'||(status===403&&!code)){
   this.clearAccess('分享官管理权限已变化，请重新核对');
   return;
  }
  this.setData({error:officerError(error),pending:officerPending(this.data.memberId)});
 },
 async recover(e:WechatMiniprogram.TouchEvent){
  const p=this.data.pending;
  if(!p||this.data.busy||this.data.loading||!this.current())return;
  const epoch=this.epoch;
  this.setData({busy:true,error:''});
  try{
   const r=await resolveOfficerPending(p,e.currentTarget.dataset.abandon===true);
   if(!this.current(epoch))return;
   if(r.redacted){this.clearAccess('操作已完成，当前账号无权查看结果');return;}
   if(r.state==='not_found')this.setData({error:'尚未执行，可结束这次请求后重新填写。'});
   else{this.closeAll();this.setData({pending:null});await this.load();}
  }catch(error){this.commandFailed(epoch,error);}
  finally{if(this.current(epoch))this.setData({busy:false});}
 },

});
