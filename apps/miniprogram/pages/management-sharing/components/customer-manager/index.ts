import {request} from '../../../../services/api';
import {commerceContextRevision} from '../../../../services/commerce-command-store';
import {currentChromeStyle} from '../../../../services/layout';
import {dismissNativeKeyboardOnTap} from '../../../../services/native-keyboard';
import {sectionTabValue} from '../../../../services/section-tabs';
import {officerCommand,officerError,officerMoney,officerPending,resolveOfficerPending} from '../../../../services/sharing-officer';
import {prepareMemberCard} from '../../review';

type Section='customers'|'current'|'targets'|'preview';
type Mode=Section|'remove'|'restore';
type Member={id:string;displayName:string;cardNumber?:string;userCode?:string;avatar?:string|null;avatarRevision?:string|null;
 displayIdentity?:string;availablePoints?:number;state?:string;version:number;controlVersion?:number;expired?:boolean;removedAt?:string|null;pending?:boolean;restorable?:boolean};
type Preview={transferCount:number;transferCents:number;paidCount:number;blockedReason:string;token:string};
type Result={memberId:string;scope:{customers:boolean;adjustCustomers:boolean;finance:boolean};officer?:Member;customer?:Member;recipient?:Member;
 customerCount?:number;items?:Member[];nextCursor?:string;hasMore?:boolean;preview?:Preview};
type Runtime={epoch:number;context:string;abort?:()=>void;timer?:ReturnType<typeof setTimeout>};
const states=new WeakMap<object,Runtime>();
function showTop(){wx.pageScrollTo?.({scrollTop:0,duration:0});}
const tabs=[{id:'retained',label:'当前归属'},{id:'removed',label:'已移除'},{id:'pending',label:'待生效'}];
const titles:Record<Mode,string>={customers:'名下客户',current:'当前归属',targets:'选择分享官',preview:'确认更改',remove:'移除归属',restore:'恢复归属'};
function session(){
 const data=getApp<IAppOption>().globalData;
 return JSON.stringify([data.sessionToken,data.apiBaseUrl,commerceContextRevision()]);
}
function hasPending(owner:string){
 // If a local receipt cannot be read, keep financial changes disabled.
 try{return Boolean(officerPending(owner));}catch{return true;}
}
function invalidate(owner:object){
 const r=states.get(owner);
 if(r){r.epoch++;clearTimeout(r.timer);r.abort?.();delete r.abort;}
 return r;
}
async function card(m:Member){
 const title=m.displayName||'CISME 会员',number=m.cardNumber||m.userCode||'';
 return {...await prepareMemberCard(m),displayName:title,number,description:title+(number?' · '+number:'')};
}
type Card=Awaited<ReturnType<typeof card>>;
const blank={actor:'',canEdit:false,officer:null as Card|null,customer:null as Card|null,recipient:null as Card|null,
 items:[] as Card[],count:0,next:'',preview:null as (Preview&{amount:string})|null,reason:'',ready:false,
 error:'',loading:false,busy:false,pending:false,notFound:false,readFailed:false};
Component({
 options:{styleIsolation:'apply-shared'},
 properties:{officerId:{type:String,value:''},buyerId:{type:String,value:''}},
 data:{...blank,chromeStyle:currentChromeStyle(),mode:'customers' as Mode,titles,tabs,filter:'retained',search:'',customerSearch:''},
 lifetimes:{
  attached(){states.set(this,{epoch:0,context:session()});this.start();},
  detached(){invalidate(this);states.delete(this);}
 },
 pageLifetimes:{
  resize(){this.setData({chromeStyle:currentChromeStyle()});}
 },
 methods:{
  dismissNativeKeyboardOnTap,
  current(epoch?:number){
   const r=states.get(this);
   return !!r&&r.context===session()&&(epoch===undefined||epoch===r.epoch);
  },
  start(){
   showTop();
   const direct=!!this.properties.buyerId;
   this.setData({...blank,mode:direct?'current':'customers',search:direct?'':this.data.customerSearch});
   void this.load();
  },
  refresh(){
   if(!this.data.busy&&!this.data.loading&&['customers','current','targets','preview'].includes(this.data.mode))void this.load();
   else wx.stopPullDownRefresh();
  },
  async load(more=false){
   if(!this.current()||this.data.busy)return;
   const {mode,officer,customer,recipient,actor,search,filter,next,items}=this.data;
   if(mode==='remove'||mode==='restore'||(more&&!next))return;
   const r=invalidate(this)!,epoch=r.epoch;
   const query:Record<string,unknown>={section:mode};
   if(mode==='current')query.buyerId=this.properties.buyerId;
   else query.memberId=this.properties.officerId||officer?.id;
   if(mode==='customers')query.customerFilter=filter;
   if(mode==='targets'||mode==='preview')query.buyerId=customer?.id;
   if(mode==='preview')query.recipientId=recipient?.id;
   if(mode==='customers'||mode==='targets'){
    query.limit=20;
    if(search.trim())query.search=search.trim();
    if(more)query.cursor=next;
   }
   this.setData({loading:true,error:'',readFailed:false,preview:null,...(more?{}:{items:[],next:''})});
   try{
    const result=await request<Result>({path:'/v1/management/sharing-officer/customer-options',method:'POST',data:query,registerAbort:abort=>{r.abort=abort;}});
    if(!this.current(epoch))return;
    const {scope,memberId}=result;
    if(!memberId||actor&&memberId!==actor||!scope?.customers||mode!=='customers'&&!scope.adjustCustomers)
     throw {status:403,title:'当前账号没有调整归属的权限'};
    const unassigned=mode==='current'&&!result.officer&&!result.customer;
    if(!unassigned&&(!result.officer||mode!=='current'&&result.officer.id!==query.memberId||
       mode!=='customers'&&result.customer?.id!==query.buyerId||
       mode==='preview'&&(!result.preview||result.recipient?.id!==query.recipientId)))
     throw {status:409,title:'归属已变化，请返回重新选择'};
    const [owner,buyer,target,rows]=await Promise.all([
     result.officer?card(result.officer):null,result.customer?card(result.customer):null,result.recipient?card(result.recipient):null,
     Promise.all((result.items??[]).map(card))
    ]);
    if(!this.current(epoch))return;
    const preview=result.preview;
    // The owner card and all returned cards share the same point-read grant.
    const previous=more&&!owner?.points?items.map(row=>({...row,points:''})):items;
    this.setData({actor:memberId,canEdit:scope.adjustCustomers&&owner?.id!==memberId&&buyer?.id!==memberId,
     pending:hasPending(memberId),officer:owner,customer:buyer,recipient:target,count:result.customerCount??0,
     items:more?[...new Map([...previous,...rows].map(row=>[row.id,row])).values()]:rows,next:result.hasMore?result.nextCursor||'':'',
     preview:preview?{...preview,amount:officerMoney(preview.transferCents)}:null});
   }catch(error){
    if(this.current(epoch))this.failed(error,true);
   }finally{
    if(this.current(epoch)){delete r.abort;this.setData({loading:false});wx.stopPullDownRefresh();}
   }
  },
  failed(error:unknown,read=false){
   const status=Number((error as {status?:number})?.status);
   if([401,403,404,409].includes(status)){
    showTop();
    this.setData({...blank,mode:this.properties.buyerId?'current':'customers',search:'',customerSearch:'',readFailed:true,error:officerError(error)});
    return;
   }
   this.setData({readFailed:read,error:officerError(error),pending:!!this.data.actor&&hasPending(this.data.actor)});
  },
  changeFilter(e:WechatMiniprogram.CustomEvent){
   const filter=sectionTabValue(e);
   if(this.data.busy||this.data.mode!=='customers'||!tabs.some(v=>v.id===filter)||this.data.filter===filter)return;
   this.setData({filter});
   void this.load();
  },
  searchInput(e:WechatMiniprogram.CustomEvent){
   if(!this.current()||this.data.busy||!['targets','customers'].includes(this.data.mode))return;
   const search=String(e.detail.value);
   this.setData({search,...(this.data.mode==='customers'?{customerSearch:search}:{}),items:[],next:'',loading:true,error:''});
   const r=invalidate(this)!;
   r.timer=setTimeout(()=>void this.load(),280);
  },
  retry(){void this.load();},
  more(){if(!this.data.loading&&this.data.next)void this.load(true);},
  back(){
   if(this.data.busy)return;
   const {mode}=this.data;
   if(mode==='customers'||mode==='current'){this.triggerEvent('exit');return;}
   invalidate(this);
   if(mode==='preview'){
    showTop();
    this.setData({mode:'targets',recipient:null,preview:null,reason:'',ready:false});
    void this.load();
   }else this.start();
  },
  choose(e:WechatMiniprogram.TouchEvent){
   const {actor,mode,officer,customer,items,pending,busy,loading,canEdit,readFailed}=this.data;
   if(!this.current()||busy||pending||loading||readFailed||!canEdit||!officer||!['customers','current','targets'].includes(mode))return;
   const {id,action}=e.currentTarget.dataset;
   const item=mode==='current'?customer:items.find(v=>v.id===id);
   if(!item||item.id===actor||item.id===officer.id||item.pending||item.expired)return;
   if(mode==='targets'){
    if(!customer||item.id===customer.id)return;
    showTop();
    this.setData({mode:'preview',items:[],recipient:item});
    void this.load();
    return;
   }
   if(item.removedAt?!item.restorable||action!=='restore':!['remove','targets'].includes(action))return;
   showTop();
   this.setData({mode:action,customer:item,items:[],next:'',reason:'',ready:false,search:'',error:''});
   if(action==='targets')void this.load();
  },
  reasonInput(e:WechatMiniprogram.CustomEvent){
   const reason=String(e.detail.value);
   this.setData({reason,ready:reason.trim().length>=2});
  },
  async submit(){
   const {actor,officer,customer,recipient,preview,mode,reason,canEdit,loading,busy,pending,readFailed}=this.data;
   if(!this.current()||!canEdit||!customer||!officer||busy||pending||loading||readFailed||reason.trim().length<2)return;
   const change=mode==='preview',remove=mode==='remove';
   if(change?(!recipient||!preview?.token||!!preview.blockedReason):!remove&&mode!=='restore')return;
   const epoch=states.get(this)!.epoch;
   const input={memberId:officer.id,buyerId:customer.id,expectedVersion:customer.version,expectedControlVersion:customer.controlVersion,
    expectedOfficerVersion:officer.version,reason:reason.trim(),confirmed:true,
    ...(change?{recipientId:recipient!.id,expectedRecipientVersion:recipient!.version,previewToken:preview!.token}:{remove})};
   const impact=change?'由 '+officer.description+' 转至 '+recipient!.description+'。'+(preview!.transferCount?'未发放 '+preview!.transferCount+' 笔共 ¥'+preview!.amount+' 一并转入。':'')+'已发放佣金保留原账。':
    (remove?'从 '+officer.description+' 名下移除，保留会员账号。':'恢复至 '+officer.description+' 名下。'+(officer.state==='suspended'?'资格恢复后的新订单才计佣。':''))+'历史订单按原归属处理。';
   this.setData({busy:true,error:''});
   try{
    const confirm=await wx.showModal({title:titles[mode],content:customer.description+'\n'+impact,confirmText:change?'确认更改':remove?'确认移除':'确认恢复'}).catch(()=>null);
    if(!confirm?.confirm||!this.current(epoch))return;
    await officerCommand(actor,change?'transfer_customer':'customer_relation',input,true);
    if(!this.current(epoch))return;
    wx.showToast({title:change?'已更改归属':remove?'已移除归属':'已恢复归属',icon:'none'});
    if(this.properties.buyerId)this.triggerEvent('exit');
    else this.start();
   }catch(error){if(this.current(epoch))this.failed(error);}
   finally{if(this.current(epoch))this.setData({busy:false});}
  },
  async recover(e:WechatMiniprogram.TouchEvent){
   if(!this.current()||this.data.busy||!this.data.pending)return;
   const epoch=states.get(this)!.epoch;
   this.setData({busy:true});
   try{
    const p=officerPending(this.data.actor);
    const result=p?await resolveOfficerPending(p,this.data.notFound&&e.currentTarget.dataset.abandon===true):null;
    if(!this.current(epoch))return;
    if(result?.state==='not_found')this.setData({notFound:true,error:'尚未执行，可结束这次请求后重新填写。'});
    else if(result&&result.state!=='completed'&&result.state!=='abandoned')this.setData({error:'上次操作处理中，请稍后核对'});
    else this.start();
   }catch(error){if(this.current(epoch))this.failed(error);}
   finally{if(this.current(epoch))this.setData({busy:false});}
  }
 }
});
