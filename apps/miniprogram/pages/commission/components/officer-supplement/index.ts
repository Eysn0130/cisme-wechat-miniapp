import {commerceContextRevision,commerceUuid} from '../../../../services/commerce-command-store';
import {cancelPageReads} from '../../../../services/page-requests';
import {officerCommand,officerError,officerPending,officerRead,officerSupplement} from '../../../../services/sharing-officer';

type DocumentIdentity={version:string;digest:string;effectiveOn:string};
type Ticket={mchId:string;appId:string;package:string};
type Attempt={timer?:ReturnType<typeof setTimeout>};
const attempts=new WeakMap<object,Attempt>();

function release(view:object){
 const attempt=attempts.get(view);
 if(attempt?.timer)clearTimeout(attempt.timer);
 attempts.delete(view);
 cancelPageReads(view);
}

function receivable(order:any){
 const payment=order?.profitSharing;
 return order?.receive===true&&commerceUuid.test(order.id)&&order.orderStatus==='paid'&&!order.disputed&&
  !order.attributionReviewPending&&!order.legacyWechatPending&&order.profit?.awaiting===true&&
  payment?.channel==='merchant_transfer'&&payment.state==='awaiting_confirmation'&&payment.canConfirm===true&&
  !payment.paidAt&&payment.netCents>0&&Date.parse(payment.transferDeadline)>Date.now();
}

Component({
 options:{styleIsolation:'apply-shared'},
 properties:{
  owner:String,summary:Object,order:Object,disabled:Boolean
 },
 data:{notice:'',consent:null as DocumentIdentity|null},
 observers:{
  'summary.agreement.digest, summary.agreement.effectiveOn'(digest:string,date:string){
   const consent=this.data.consent;
   if(consent&&(consent.digest!==digest||consent.effectiveOn!==date))this.setData({consent:null});
  }
 },
 lifetimes:{detached(){release(this);}},
 pageLifetimes:{hide(){release(this);}},
 methods:{
  // The owning page validates the active session and the currently open sheet
  // before dispatching an action. No order or recipient comes from the tap.
  action(e:WechatMiniprogram.TouchEvent){
   const state=e.currentTarget.dataset.state;
   if(this.data.disabled||attempts.has(this)||!['start','read','sign','next'].includes(state))return;
   this.triggerEvent('progress',{state});
  },
  toggle(){
   if(this.data.disabled||attempts.has(this))return;
   if(this.data.consent)this.setData({consent:null});
   else this.triggerEvent('progress',{state:'read'});
  },
  begin(){
   const {owner,disabled}=this.data;
   const token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();
   if(!token||disabled||!commerceUuid.test(owner)||attempts.has(this)||officerPending(owner))return;
   const attempt:Attempt={};
   attempts.set(this,attempt);
   const current=()=>attempts.get(this)===attempt&&this.data.owner===owner&&
    token===getApp<IAppOption>().globalData.sessionToken&&context===commerceContextRevision();
   const finish=(message:string,state='done')=>{
    if(!current())return;
    release(this);
    if(message)wx.showToast({title:message,icon:'none'});
    this.triggerEvent('progress',{state});
   };
   this.setData({notice:''});
   this.triggerEvent('progress',{state:'busy'});
   return {attempt,current,finish};
  },
  accept(doc:DocumentIdentity){
   const summary=officerSupplement(this.data.summary);
   const current=summary?.agreement;
   if(this.data.order||!summary?.consentRequired||!current||doc?.version!=='V2.0.5'||
    !doc.effectiveOn||!doc.digest||current.digest!==doc.digest||current.effectiveOn!==doc.effectiveOn)return;
   this.setData({consent:{version:doc.version,effectiveOn:doc.effectiveOn,digest:doc.digest}});
  },
  async confirm(){
   const {consent,order,summary}=this.data,current=officerSupplement(summary)?.agreement;
   if(order||!current||!consent||current.digest!==consent.digest||current.effectiveOn!==consent.effectiveOn)return;
   const task=this.begin();
   if(!task)return;
   this.setData({consent:null});
   try{
    await officerCommand(this.data.owner,'confirm_supplement',{agreement:{...consent,accepted:true}});
    task.finish('补发协议已确认');
   }catch(error){task.finish(officerError(error));}
  },
  async request(){
   if(this.data.order||!officerSupplement(this.data.summary)?.claimableCount)return;
   const task=this.begin();
   if(!task)return;
   try{
    const result=await officerCommand(this.data.owner,'request_supplement',{});
    const count=result?.requestedCount;
    task.finish(Number.isSafeInteger(count)&&count>0?'已申请补发 '+count+' 笔':count===0?'暂无可申请的补发':'申请结果待核对');
   }catch(error){task.finish(officerError(error));}
  },
  async receive(){
   const {order,summary,disabled}=this.data;
   if(disabled||attempts.has(this)||officerSupplement(summary)?.consentRequired!==false)return;
   if(!receivable(order)){this.triggerEvent('progress',{state:'done'});return;}
   if(!wx.canIUse?.('requestMerchantTransfer')||typeof wx.requestMerchantTransfer!=='function'){
    this.setData({notice:'当前版本不支持确认收款，请更新微信后重试。'});return;
   }
   const task=this.begin();
   if(!task)return;
   const id=order.id;
   try{
    // This one-use ticket stays on the call stack. Neither wx storage nor
    // the native view bridge receives the merchant's transfer parameters.
    const ticket=await officerRead<Ticket>(this,'/v1/me/sharing-officer/orders/'+id+'/transfer-confirmation');
    if(!task.current())return;
    if(this.data.order?.id!==id||!receivable(this.data.order)||officerSupplement(this.data.summary)?.consentRequired!==false||
       !ticket?.appId||ticket.appId!==wx.getAccountInfoSync().miniProgram.appId||
       typeof ticket.mchId!=='string'||!/^\d{1,32}$/.test(ticket.mchId)||
       typeof ticket.package!=='string'||!ticket.package.trim()||ticket.package.length>1024){
     task.finish('收款信息已变化，正在核对');return;
    }
    const check=()=>task.finish('正在核对收款结果');
    task.attempt.timer=setTimeout(check,60_000);
    wx.requestMerchantTransfer({mchId:ticket.mchId,appId:ticket.appId,package:ticket.package,
     success:()=>task.finish('正在核对收款结果','check'),fail:()=>task.finish('收款未完成或已取消'),complete:check});
   }catch{task.finish('收款暂不可用，正在核对');}
  }
 }
});
