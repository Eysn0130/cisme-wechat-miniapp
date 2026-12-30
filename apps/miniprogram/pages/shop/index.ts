import {dismissNativeKeyboardOnTap} from "../../services/native-keyboard";
import { openPackage, stopOpening } from "../../services/package-navigation";
import { requireGuestCommunityAccess, requireMemberAccess } from "../../services/api";
import { cancelPageReads } from "../../services/page-requests";
import {retainReadPresentation} from "../../services/read-presentation";
import {catalogList} from "../../services/commerce";
import {catalogPlaceholderImage} from "../../services/catalog";
import {currentChromeStyle,shouldReduceMotion} from "../../services/layout";
import {sectionTabValue} from "../../services/section-tabs";
import {categories,commerceShopItems,recommendations,shopResults,type ShopCard} from "./catalog";
import {ShopRotation,shopTransitionMs} from "./rotation";

type Slide=ReturnType<typeof recommendations>[number];
type State={
  rotation:ShopRotation; observer?:WechatMiniprogram.IntersectionObserver;
  touch?:{pageX:number;pageY:number}|undefined; loaded:Set<string>
};
function ready(slide:Slide,state:State){
  return state.loaded.has(slide.id)&&(slide.edition!=="01"||state.loaded.has(slide.id+"-tube"));
}
const rotations=new WeakMap<object,State>();
function dispose(owner:object){
  const old=rotations.get(owner);
  old?.rotation.destroy();old?.observer?.disconnect();rotations.delete(owner);
}

Page({
  dismissNativeKeyboardOnTap,
  data:{packageOpening:"",chromeStyle:currentChromeStyle(),items:commerceShopItems([]),catalogLoaded:false,
    loading:true,manualRead:false,navigating:false,loadAttempt: 0,pageAlive:true,error:"",
    categories,category:"all",searching:false,query:"",slides:[] as Slide[],current:0,duration:shopTransitionMs,
    split:-1,showcase:true},
  cards:[] as ShopCard[],visible:true,
  onShow(){
    if(!requireGuestCommunityAccess("/pages/shop/index"))return;
    this.data.pageAlive=true;this.visible=true;
    rotations.get(this)?.rotation.configure({visible:true,suspended:!this.data.showcase});
    this.setData({navigating:false});
    const tab=this.getTabBar?.();
    tab?.syncActive?.(1);
    tab?.setData({active:1,externalBusy:false});
    void this.load("entry");
  },
  onHide(){
    this.visible=false;
    rotations.get(this)?.rotation.configure({visible:false});
    if(this.data.manualRead)this.setData({manualRead:false});
    stopOpening(this);this.data.loadAttempt += 1;cancelPageReads(this);
  },
  onUnload(){dispose(this);this.data.pageAlive = false;this.onHide();},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  async onPullDownRefresh(){await this.load();wx.stopPullDownRefresh();},
  imageFailed(e:WechatMiniprogram.CustomEvent){
    const {index,id}=e.currentTarget.dataset;
    const item=this.data.items[index];
    if(!item||item.id!==id||item.image===catalogPlaceholderImage)return;
    this.setData({[`items[${index}].image`]:catalogPlaceholderImage,[`items[${index}].parts`]:[]});
  },
  selection(category:string,searching:boolean,query:string){
    const items=shopResults(this.cards,category,searching,query);
    const showcase=category==="all"&&!searching;
    return {items,category,searching,query,showcase,split:showcase?items.findIndex(c=>c.category==="set"||c.category==="travel"):-1};
  },
  filter(category:string,searching=false,query=""){
    if(this.data.navigating)return;
    const next=this.selection(category,searching,query);
    rotations.get(this)?.rotation.configure({suspended:!next.showcase});
    this.setData(next);
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  chooseCategory(e:WechatMiniprogram.CustomEvent){
    const value=sectionTabValue(e);
    if(categories.some(tab=>tab.id===value))this.filter(value);
  },
  search(){this.filter(this.data.category,!this.data.searching);},
  typeSearch(e:WechatMiniprogram.Input){this.filter(this.data.category,true,e.detail.value);},
  async load(reason?:unknown){
    cancelPageReads(this);
    const attempt=this.data.loadAttempt+1;
    const preserve = retainReadPresentation(this);
    if(!preserve){dispose(this);this.cards=[];}
    this.setData({loadAttempt:attempt,manualRead:reason!=="entry",...(!preserve?{items:commerceShopItems([]),catalogLoaded:false,slides:[],current:0}:{}),loading:true,error:""});
    try{
      const catalog=await catalogList(undefined,this);
      if(!this.data.pageAlive || this.data.loadAttempt !== attempt)return;
      this.cards=commerceShopItems(catalog.items);
      const {category,searching,query}=this.data;
      const result=this.selection(category,searching,query),slides=recommendations(this.cards);
      // Keep the same keyed layout on return when the server still agrees.
      if(preserve&&this.data.catalogLoaded&&JSON.stringify(result.items)===JSON.stringify(this.data.items)
          &&JSON.stringify(slides)===JSON.stringify(this.data.slides)){
        this.setData({loading:false,error:""});return;
      }
      this.setData({...result,catalogLoaded:true,loading:false,error:""});
      this.present(slides);
    }catch{
      if(!this.data.pageAlive||this.data.loadAttempt!==attempt)return;
      dispose(this);this.cards=[];
      this.setData({items:[],slides:[],current:0,catalogLoaded:false,loading:false,error:"商品库存暂未更新，请重试。"});
    }
  },
  present(slides:Slide[]){
    const previous=rotations.get(this);
    const active=this.data.slides[this.data.current]?.id;
    const current=Math.max(0,slides.findIndex(s=>s.id===active));
    dispose(this);
    if(!slides.length){this.setData({slides,current});return;}
    const reduced=shouldReduceMotion();
    const state:State={rotation:new ShopRotation(slides.length,index=>this.setData({current:index}),current),
      loaded:previous?.loaded||new Set()};
    rotations.set(this,state);
    state.rotation.configure({visible:this.visible,reduced,suspended:!this.data.showcase||this.data.navigating});
    this.setData({slides,current,duration:reduced?0:shopTransitionMs},()=>{
      if(rotations.get(this)!==state)return;
      // Unchanged keyed images need not fire a second load on return from detail.
      slides.forEach((s,i)=>{if(ready(s,state))state.rotation.setReady(i);});
      if(!this.createIntersectionObserver)return;
      const observer=this.createIntersectionObserver({thresholds:[0,.5]});
      state.observer=observer;
      const top=getApp<IAppOption>().globalData.chromeMetrics?.topbarHeight||0;
      observer.relativeToViewport({top:-top}).observe("#shop-feature",e=>{
        if(rotations.get(this)===state)state.rotation.configure({inViewport:e.intersectionRatio>=.5});
      });
    });
  },
  slideLoaded(e:WechatMiniprogram.CustomEvent){
    const {id,layer}=e.currentTarget.dataset;
    const state=rotations.get(this);
    const index=this.data.slides.findIndex(s=>s.id===id),slide=this.data.slides[index];
    if(!state||!slide)return;
    state.loaded.add(layer==="tube"?id+"-tube":id);
    if(ready(slide,state))state.rotation.setReady(index);
  },
  slideFailed(e:WechatMiniprogram.CustomEvent){
    const {id}=e.currentTarget.dataset;
    if(!this.data.pageAlive)return;
    const state=rotations.get(this);
    state?.loaded.delete(id);state?.loaded.delete(id+"-tube");
    if(this.data.slides.some(s=>s.id===id))this.present(this.data.slides.filter(s=>s.id!==id));
  },
  beginSlide(e:WechatMiniprogram.TouchEvent){
    const state=rotations.get(this);if(!state)return;
    state.touch=e.touches[0];state.rotation.beginTouch();
  },
  endSlide(e:WechatMiniprogram.TouchEvent){
    const state=rotations.get(this);if(!state)return;
    const a=state.touch,b=e.changedTouches[0];state.touch=undefined;
    state.rotation.endTouch(!a||!b||Math.abs(a.pageX-b.pageX)>8||Math.abs(a.pageY-b.pageY)>8);
  },
  cancelSlide(){rotations.get(this)?.rotation.endTouch(true);},
  slideChanged(e:WechatMiniprogram.CustomEvent<{current:number}>){rotations.get(this)?.rotation.changed(e.detail.current);},
  slideFinished(e:WechatMiniprogram.CustomEvent<{current:number}>){rotations.get(this)?.rotation.finished(e.detail.current);},
  openSlide(e:WechatMiniprogram.TouchEvent){
    const {index,id}=e.currentTarget.dataset;
    if(this.data.slides[index]?.id===id&&rotations.get(this)?.rotation.canActivate(index))this.openProduct(e);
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
    rotations.get(this)?.rotation.configure({suspended:true});
    this.setData({navigating:true});
    this.getTabBar?.()?.setData({externalBusy:true});
    openPackage(this,{url,fail:()=>{
      if(!this.data.pageAlive||!this.data.navigating)return;
      this.setData({navigating:false});
      rotations.get(this)?.rotation.configure({suspended:!this.data.showcase});
      wx.showToast({title:label+"暂时无法打开",icon:"none"});
    }});
  }
});
