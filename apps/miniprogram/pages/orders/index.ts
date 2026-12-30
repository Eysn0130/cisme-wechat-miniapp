import { orderThumbnail } from "../../services/catalog";
import { clearAuthenticationRedirectSuppression, historicalCommerceClosed, historicalCommerceToken, requireHistoricalCommerceAccess, retainMemberSnapshot } from "../../services/api";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { cancelPageReads } from "../../services/page-requests";
import {retryVisibleRead, stopWatchingParcel, watchVisibleParcel} from "../../services/parcel-refresh";
import { centsToYuan } from "../../services/commerce";
import { orderFulfillmentLabel, orderLineSummary, orderSkuLabel, orderPaymentReviewLabel, myOrders, type CommerceOrderSummary } from "../../services/orders";
import {beijingDateTimeLabel} from '../../services/business-time';
import { currentChromeStyle } from "../../services/layout";
import { aftersaleLabels } from '../../services/order-aftersale';
const labels:Record<string,string>={pending_payment:"待支付",cancelled:"已取消",expired:"已超时",paid:"已付款"};
function orderStatusLabel(item:CommerceOrderSummary){
  if(item.status==='paid'){
    if(item.aftersale)return aftersaleLabels[item.aftersale.phase];
    if(item.refundedCents)return item.refundedCents>=item.totalCents?'已退款':'部分退款';
    if(item.fulfillmentState==='exception')return '物流异常';
  }
  const fulfillment=item.status==='paid'?orderFulfillmentLabel(item.fulfillmentState):null;
  return orderPaymentReviewLabel(item)??fulfillment??labels[item.status]??'状态更新中';
}
Page({
  lastToken:"",lastRevision:-1,loadedPages:0,
  data:{hasSnapshot:false,chromeStyle:currentChromeStyle(),closedRights:false,items:[] as any[],nextCursor:null as string|null,loading:true,refreshing:false,loadingMore:false,navigating:false,error:"",pageAlive:true,visible:true,coreReady:false,loadAttempt:0},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  syncSession(){const token=historicalCommerceToken(),revision=commerceContextRevision();
    if(token!==this.lastToken||revision!==this.lastRevision){cancelPageReads(this);this.data.loadAttempt+=1;this.lastToken=token;this.lastRevision=revision;
      this.setData({hasSnapshot:false,items:[],nextCursor:null,coreReady:false,loadingMore:false,error:""});}},
  onShow(){this.data.pageAlive=true;this.data.visible=true;this.setData({closedRights:historicalCommerceClosed()});
    if(!retainMemberSnapshot(this))this.setData({hasSnapshot:false,items:[],nextCursor:null,coreReady:false});
    this.setData({navigating:false});return this.load();},
  onHide(){stopWatchingParcel(this);this.data.visible=false;this.data.coreReady=false;this.data.loadAttempt+=1;cancelPageReads(this);},
  onUnload(){this.onHide();this.data.pageAlive=false;},
  current(attempt:number,token:string){return this.data.pageAlive&&this.data.visible&&this.data.loadAttempt===attempt&&this.lastToken===token&&token===historicalCommerceToken()&&this.lastRevision===commerceContextRevision();},
  canOpen(){return this.data.coreReady&&this.current(this.data.loadAttempt,this.lastToken)&&!this.data.navigating;},
  normalize(items:CommerceOrderSummary[]){
    return items.map(item=>{
      const verified=item.status==='paid'&&item.actualPaidCents!=null;
      const amountLabel=verified?'实付':item.status==='pending_payment'&&!item.paymentReview?'待付':'订单金额';
      const amount=verified?item.actualPaidCents!:amountLabel==='待付'?item.cashPayableCents??item.totalCents:item.totalCents;
      const {wechatReceipt,...order}=item;
      const receiptHint=[wechatReceipt?.inComplaint?'交易争议处理中':'',
        wechatReceipt?.status==='refunded'&&!item.refundedCents&&!item.payerRefundCents?'微信支付已退款':''].filter(Boolean).join(' · ');
      return {...order,receiptHint,statusLabel:orderStatusLabel(item),totalYuan:centsToYuan(item.totalCents),amountLabel,amountYuan:centsToYuan(amount),
        createdLabel:beijingDateTimeLabel(item.createdAt),refundYuan:item.payerRefundCents?centsToYuan(item.payerRefundCents):'',
        summary:item.lines.map(orderLineSummary).join("；"),products:item.lines.map(line=>({key:line.lineNumber,name:line.productName,spec:orderSkuLabel(line),quantity:line.quantity,
          image:orderThumbnail(line.productCode,line.image,'/pages/orders/assets')}))};
    });
  },
  readCurrent(attempt:number,token:string){
    if(this.current(attempt,token))return true;
    // The transport can invalidate the session before rejecting this exact read.
    if(this.data.pageAlive&&this.data.visible&&attempt===this.data.loadAttempt&&token===this.lastToken){
      stopWatchingParcel(this);
      this.syncSession();
      this.setData({loading:false,refreshing:false,error:"身份已变化，请重新登录后查看订单。"});
    }
    return false;
  },
  async refreshVisibleOrders(){
    const attempt=this.data.loadAttempt,token=this.lastToken;
    if(!this.readCurrent(attempt,token)||this.data.closedRights||this.data.navigating||this.data.loadingMore||this.data.loading||this.data.refreshing)return;
    if(!this.data.coreReady){if(this.data.hasSnapshot)await this.load();return;}
    if(!this.data.items.some(item=>item.status==='pending_payment'||item.paymentReview||item.aftersale||
      item.status==='paid'&&item.fulfillmentState!=='completed'&&(item.refundedCents??0)<item.totalCents))return;
    // Keep the currently displayed pages interactive. Commit the fresh chain
    // together, and discard it if the buyer navigates or loads another page.
    const count=this.loadedPages,seen=new Set<string>(),items:CommerceOrderSummary[]=[];
    let cursor:string|null=null;
    try{
      for(let index=0;index<count;index++){
        const page=await myOrders(cursor??undefined,this);
        if(!this.readCurrent(attempt,token)||this.data.navigating||this.data.loadingMore||count!==this.loadedPages)return;
        for(const item of page.items){
          if(!seen.has(item.id)){seen.add(item.id);items.push(item);}
        }
        if(!page.nextCursor||page.nextCursor===cursor){cursor=null;break;}
        cursor=page.nextCursor;
      }
      this.setData({items:this.normalize(items),nextCursor:cursor,error:""});
    }catch(error){
      if(!this.readCurrent(attempt,token)||this.data.navigating)return;
      if([401,403,404].includes((error as {status?:number})?.status??0)){
        stopWatchingParcel(this);cancelPageReads(this);this.data.loadAttempt++;
        this.setData({items:[],nextCursor:null,hasSnapshot:false,coreReady:false,loadingMore:false,error:"暂时无法查看订单，请重新确认身份后重试。"});
      }else{
        this.setData({error:"订单暂未更新。"});retryVisibleRead(this,error);
      }
    }
  },
  async load(event?:WechatMiniprogram.TouchEvent){
    if(!this.data.visible||!this.data.pageAlive)return;
    if(event?.type && event.type!=="recover")clearAuthenticationRedirectSuppression();this.syncSession();
    if(!requireHistoricalCommerceAccess()){stopWatchingParcel(this);this.setData({loading:false,refreshing:false,coreReady:false,items:[],nextCursor:null,error:"请先确认身份后查看订单。"});return;}
    cancelPageReads(this);const attempt=++this.data.loadAttempt,token=this.lastToken;
    this.setData({loading:!this.data.hasSnapshot,refreshing:this.data.hasSnapshot,coreReady:false,loadingMore:false,error:""});
    try{
      const page=await myOrders(undefined,this);if(!this.readCurrent(attempt,token))return;
      this.loadedPages=1;
      this.setData({items:this.normalize(page.items),nextCursor:page.nextCursor,hasSnapshot:true,loading:false,refreshing:false,coreReady:true});
      if(!this.data.closedRights)watchVisibleParcel(this,()=>this.refreshVisibleOrders());
    }catch(error){if(this.readCurrent(attempt,token)){
      const denied=[401,403,404].includes((error as {status?:number})?.status??0);
      if(denied)stopWatchingParcel(this);
      else if(this.data.hasSnapshot&&!this.data.closedRights){
        watchVisibleParcel(this,()=>this.refreshVisibleOrders());retryVisibleRead(this,error);
      }
      this.setData({loading:false,refreshing:false,coreReady:false,hasSnapshot:!denied&&this.data.hasSnapshot,items:denied?[]:this.data.items,nextCursor:denied?null:this.data.nextCursor,error:(error as {title?:string})?.title??"订单暂时无法更新，请重新加载后再操作。"});}}
  },
  async loadMore(){const cursor=this.data.nextCursor;if(!this.canOpen()||this.data.loadingMore||!cursor)return;
    const attempt=this.data.loadAttempt,token=this.lastToken;this.setData({loadingMore:true});
    try{const page=await myOrders(cursor,this);if(!this.readCurrent(attempt,token)||this.data.nextCursor!==cursor)return;
      const seen=new Set(this.data.items.map(item=>item.id));this.loadedPages+=1;
      this.setData({items:[...this.data.items,...this.normalize(page.items).filter((item: { id: string })=>!seen.has(item.id))],nextCursor:page.nextCursor});
    }catch(error){if(this.readCurrent(attempt,token)){
      if([401,403,404].includes((error as {status?:number})?.status??0)){
        stopWatchingParcel(this);cancelPageReads(this);this.data.loadAttempt++;
        this.setData({hasSnapshot:false,items:[],nextCursor:null,loadingMore:false,coreReady:false,error:"暂时无法查看订单，请重新确认身份后重试。"});
      }
      else wx.showToast({title:"更多订单暂时无法加载",icon:"none"});}}
    finally{if(this.readCurrent(attempt,token))this.setData({loadingMore:false});}
  },
  open(event:WechatMiniprogram.TouchEvent){if(!this.canOpen())return;const id=String(event.currentTarget.dataset.id??"");if(!this.data.items.some(item=>item.id===id))return;
    const attempt=this.data.loadAttempt,token=this.lastToken;
    this.setData({navigating:true});wx.navigateTo({url:`/pages/order-detail/index?id=${encodeURIComponent(id)}`,fail:()=>{
      if(!this.current(attempt,token))return;
      this.setData({navigating:false});wx.showToast({title:"订单详情暂时无法打开",icon:"none"});
    }});},
  openShop(){if(this.data.closedRights||!this.data.visible||this.data.navigating)return;this.setData({navigating:true});wx.switchTab({url:"/pages/shop/index",fail:()=>this.setData({navigating:false})});},
  back(){if(!this.data.visible||this.data.navigating)return;this.setData({navigating:true});wx.navigateBack({fail:()=>this.data.closedRights?wx.redirectTo({url:"/pages/privacy-rights/index"}):wx.switchTab({url:"/pages/profile/index"})});}
});
