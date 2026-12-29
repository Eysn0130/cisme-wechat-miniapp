import {sectionTabValue} from '../../services/section-tabs';
import { authorityProjection } from "../../services/authority";
import { clearAuthenticationRedirectSuppression, requireMemberAccess, retainMemberSnapshot } from "../../services/api";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { cancelPageReads } from "../../services/page-requests";
import { centsToYuan } from "../../services/commerce";
import { orderThumbnail } from "../../services/catalog";
import { managementOrders, orderPaymentReviewLabel, orderSkuLabel, type CommerceOrderSummary } from "../../services/orders";
import { currentChromeStyle } from "../../services/layout";
import { aftersaleLabels } from '../../services/order-aftersale';
const noOrders={hasSnapshot:false,items:[],nextCursor:null,totalCount:null,coreReady:false,canRewards:false,canAftersale:false,loadingMore:false};
const labels:Record<string,string>={pending_payment:"待支付",cancelled:"已取消",expired:"已超时",paid:"已付款"};
Page({
  lastToken:"",lastRevision:-1,
  data:{stage:'all',from:'',through:'',totalCount:null as number|null,canRewards:false,canAftersale:false,stages:[{id:'all',label:'全部'},{id:'pending_payment',label:'待付款'},{id:'payment_review',label:'付款待核对'},{id:'unshipped',label:'待发货'},{id:'shipped',label:'已发货'},{id:'completed',label:'已完成'},{id:'refunded',label:'已退款'},{id:'closed',label:'已关闭'}],hasSnapshot:false,chromeStyle:currentChromeStyle(),items:[] as any[],nextCursor:null as string|null,loading:true,refreshing:false,loadingMore:false,navigating:false,error:"",pageAlive:true,visible:true,coreReady:false,loadAttempt:0},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  syncSession(){const token=getApp<IAppOption>().globalData.sessionToken,revision=commerceContextRevision();
    if(token!==this.lastToken||revision!==this.lastRevision){cancelPageReads(this);this.data.loadAttempt+=1;this.lastToken=token;this.lastRevision=revision;
      this.setData({...noOrders,error:""});}},
  onShow(){this.data.pageAlive=true;this.data.visible=true;
    if(!retainMemberSnapshot(this))this.setData(noOrders);
    this.setData({navigating:false});return this.load();},
  onHide(){this.data.visible=false;this.data.coreReady=false;this.data.loadAttempt+=1;cancelPageReads(this);},
  onUnload(){this.onHide();this.data.pageAlive=false;},
  current(attempt:number,token:string){return this.data.pageAlive&&this.data.visible&&this.data.loadAttempt===attempt&&this.lastToken===token&&token===getApp<IAppOption>().globalData.sessionToken&&this.lastRevision===commerceContextRevision();},
  canOpen(){return this.data.coreReady&&this.current(this.data.loadAttempt,this.lastToken)&&!this.data.navigating;},
  normalize(items:CommerceOrderSummary[]){
    return items.map(item=>{
      const [first,...otherLines]=item.lines;
      const spec=first?[orderSkuLabel(first),`${first.quantity}件`,
        otherLines.length?`另 ${otherLines.reduce((count,line)=>count+line.quantity,0)} 件`:''].filter(Boolean).join(' · '):'';
      const statusLabel=item.aftersale?aftersaleLabels[item.aftersale.phase]
        :item.status==="paid"&&(item.refundedCents??0)>0?(item.refundedCents!>=item.totalCents?"已退款":"部分退款")
        :item.status==='paid'?({unshipped:'待发货',shipped:'已发货',delivered:'已签收',completed:'已完成'}[item.fulfillmentState??'unshipped']??'已付款')
        :(orderPaymentReviewLabel(item)??labels[item.status]??"状态待核对");
      return {...item,statusLabel,totalYuan:centsToYuan(item.totalCents),
        cardTitle:first?.productName??'商品订单',cardImage:orderThumbnail(first?.productCode,first?.image,'/pages/management-orders/assets'),cardSpec:spec,
        buyerCode:item.buyerNumber?`No.${item.buyerNumber.padStart(5,'0')}`:''};
    });
  },
  readCurrent(attempt:number,token:string){
    if(this.current(attempt,token))return true;
    // The transport can invalidate the session before rejecting this exact read.
    if(this.data.pageAlive&&this.data.visible&&attempt===this.data.loadAttempt&&token===this.lastToken){
      this.syncSession();
      this.setData({loading:false,refreshing:false,error:"身份已变化，请重新登录后查看订单。"});
    }
    return false;
  },
  async load(event?:WechatMiniprogram.TouchEvent){
    if(!this.data.visible||!this.data.pageAlive)return;
    if(event?.type && event.type!=="recover")clearAuthenticationRedirectSuppression();this.syncSession();
    if(!requireMemberAccess()){this.setData({...noOrders,loading:false,refreshing:false,error:"请先登录，再查看订单。"});return;}
    cancelPageReads(this);const attempt=++this.data.loadAttempt,token=this.lastToken;
    this.setData({loading:!this.data.hasSnapshot,refreshing:this.data.hasSnapshot,coreReady:false,loadingMore:false,error:""});
    try{
      const authority=await authorityProjection(this);
      if(!this.readCurrent(attempt,token))return;
      if(authority.version!==1||authority.managementAvailable!==true||!Array.isArray(authority.capabilities)||!authority.capabilities.includes("commerce.order.read"))throw {status:403,title:"当前账号没有订单查看权限。"};
      this.setData({canRewards:authority.capabilities.includes('commerce.fulfillment.manage'),
        canAftersale:authority.capabilities.some(capability=>['commerce.aftersale.review','commerce.return.receive','commerce.return.inspect'].includes(capability))});const page=await managementOrders(undefined,this,{stage:this.data.stage,from:this.data.from,through:this.data.through});if(!this.readCurrent(attempt,token))return;
      this.setData({totalCount:page.totalCount??null,items:this.normalize(page.items),nextCursor:page.nextCursor,hasSnapshot:true,loading:false,refreshing:false,coreReady:true});
    }catch(error){if(this.readCurrent(attempt,token)){
      const denied=[401,403,404].includes((error as {status?:number})?.status??0);
      this.setData({loading:false,refreshing:false,coreReady:false,...(denied?noOrders:{}),error:(error as {title?:string})?.title??"暂时无法更新订单，请重试后核对最新状态。"});}}
  },
  async loadMore(){const cursor=this.data.nextCursor;if(!this.canOpen()||this.data.loadingMore||!cursor)return;
    const attempt=this.data.loadAttempt,token=this.lastToken;this.setData({loadingMore:true});
    try{const page=await managementOrders(cursor,this,{stage:this.data.stage,from:this.data.from,through:this.data.through});if(!this.readCurrent(attempt,token)||this.data.nextCursor!==cursor)return;
      const seen=new Set(this.data.items.map(item=>item.id));this.setData({items:[...this.data.items,...this.normalize(page.items).filter((item: { id: string })=>{if(seen.has(item.id))return false;seen.add(item.id);return true;})],nextCursor:page.nextCursor});
    }catch(error){if(this.readCurrent(attempt,token)){
      if([401,403,404].includes((error as {status?:number})?.status??0))this.setData({...noOrders,error:"暂时无法确认订单访问权限，请重试。"});
      else wx.showToast({title:"更多订单暂时无法加载",icon:"none"});}}
    finally{if(this.readCurrent(attempt,token))this.setData({loadingMore:false});}
  },
  selectStage(event:WechatMiniprogram.TouchEvent){const stage=sectionTabValue(event,'stage');if(this.data.navigating||!this.data.stages.some(x=>x.id===stage)||stage===this.data.stage)return;this.setData({stage,hasSnapshot:false,items:[],nextCursor:null,totalCount:null});void this.load();},
  selectDate(event:WechatMiniprogram.CustomEvent<{value:string}>){const field=String(event.currentTarget.dataset.field);if(this.data.navigating||!['from','through'].includes(field))return;const from=field==='from'?event.detail.value:this.data.from,through=field==='through'?event.detail.value:this.data.through;if(from&&through&&from>through){wx.showToast({title:'结束日期不能早于开始日期',icon:'none'});return;}this.setData({from,through,hasSnapshot:false,items:[],nextCursor:null,totalCount:null});void this.load();},
  clearDates(){if(this.data.navigating||!this.data.from&&!this.data.through)return;this.setData({from:'',through:'',hasSnapshot:false,items:[],nextCursor:null,totalCount:null});void this.load();},
  openAftersale(){
    if(!this.data.canAftersale||!this.canOpen())return;
    this.setData({navigating:true});
    wx.navigateTo({url:"/pages/aftersale/index?mode=management",fail:()=>this.setData({navigating:false})});
  },
  openFulfillment(){if(!this.data.canRewards||!this.canOpen())return;this.setData({navigating:true});wx.navigateTo({url:"/pages/management-fulfillment/index",fail:()=>this.setData({navigating:false})});},
  openRewards(){if(!this.data.canRewards||!this.canOpen())return;this.setData({navigating:true});wx.navigateTo({url:'/pages/management-rewards/index?tab=fulfill',fail:()=>this.setData({navigating:false})});},
  open(event:WechatMiniprogram.TouchEvent){if(!this.canOpen())return;const id=String(event.currentTarget.dataset.id??"");if(!this.data.items.some(item=>item.id===id))return;
    this.setData({navigating:true});wx.navigateTo({url:`/pages/management-order-detail/index?id=${encodeURIComponent(id)}`,fail:()=>this.setData({navigating:false})});},
  back(){if(!this.data.visible||this.data.navigating)return;this.setData({navigating:true});wx.navigateBack({fail:()=>wx.redirectTo({url:"/pages/management/index"})});}
});
