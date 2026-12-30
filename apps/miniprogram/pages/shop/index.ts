import { openPackage, stopOpening } from "../../services/package-navigation";
import { requireGuestCommunityAccess, requireMemberAccess } from "../../services/api";
import { cancelPageReads } from "../../services/page-requests";
import {retainReadPresentation} from "../../services/read-presentation";
import {catalogList} from "../../services/commerce";
import {catalogPlaceholderImage} from "../../services/catalog";
import {commerceShopItems as shopCatalog} from "../../services/commerce-content";
import {currentChromeStyle} from "../../services/layout";

function displayParts(text:string){
  return text.split(/(\d{1,4}(?:\.\d{1,2})? ?(?:ml|l|毫升|升)(?![a-z])|洗发水$|护发乳$|精华液$|两件套$|三件套$|双瓶套组$|旅行套装$|各 *\d+ *条|及.{1,10}$)/i);
}
function commerceShopItems(items:Parameters<typeof shopCatalog>[0]){
  return shopCatalog(items).map(c=>({...c,nameParts:displayParts(c.name),subtitleParts:displayParts(c.subtitle||''),giftParts:displayParts(c.gift||'')}));
}

Page({
  data:{packageOpening:"",chromeStyle:currentChromeStyle(),items:commerceShopItems([]),catalogLoaded:false,loading:true,navigating:false,loadAttempt: 0,pageAlive:true,error:""},
  onShow(){
    if(!requireGuestCommunityAccess("/pages/shop/index"))return;
    this.data.pageAlive=true;
    this.setData({navigating:false});
    const tab=this.getTabBar?.();
    tab?.syncActive?.(1);
    tab?.setData({active:1,externalBusy:false});
    void this.load();
  },
  onHide(){stopOpening(this);this.data.loadAttempt += 1;cancelPageReads(this);},
  onUnload(){stopOpening(this);this.data.pageAlive = false;this.onHide();},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  async onPullDownRefresh(){await this.load();wx.stopPullDownRefresh();},
  imageFailed(e:WechatMiniprogram.CustomEvent){
    const {index,src}=e.currentTarget.dataset;
    if(src!==catalogPlaceholderImage&&this.data.items[index]?.image===src)this.setData({[`items[${index}].image`]:catalogPlaceholderImage});
  },
  async load(){
    cancelPageReads(this);
    const attempt=this.data.loadAttempt+1;
    const preserve = retainReadPresentation(this);
    this.setData({loadAttempt:attempt,...(!preserve?{items:commerceShopItems([]),catalogLoaded:false}:{}),loading:true,error:""});
    try{
      const catalog=await catalogList(undefined,this);
      if(!this.data.pageAlive || this.data.loadAttempt !== attempt)return;
      const items=commerceShopItems(catalog.items);
      this.setData({items,catalogLoaded:true,loading:false,error:""});
    }catch{
      if(this.data.pageAlive&&this.data.loadAttempt===attempt)
        this.setData({items:commerceShopItems([]),catalogLoaded:false,loading:false,error:"商品库存暂未更新，请重试。"});
    }
  },
  openProduct(event:WechatMiniprogram.TouchEvent){
    const id=String(event.currentTarget.dataset.id??"");
    if(id)this.open(`/pages/product/index?id=${encodeURIComponent(id)}`,"商品详情");
  },
  openOrders(){
    const url="/pages/orders/index";
    if(!this.data.navigating&&requireMemberAccess(url))this.open(url,"订单");
  },
  open(url:string,label:string){
    if(!this.data.pageAlive)return;
    if(this.data.navigating)return;
    this.setData({navigating:true});
    this.getTabBar?.()?.setData({externalBusy:true});
    openPackage(this,{url,fail:()=>{
      if(!this.data.pageAlive||!this.data.navigating)return;
      this.setData({navigating:false});
      wx.showToast({title:label+"暂时无法打开",icon:"none"});
    }});
  }
});
