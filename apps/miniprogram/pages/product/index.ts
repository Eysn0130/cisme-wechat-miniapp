import {incomingOfficerShare} from '../../services/officer-attribution';
import {canRecoverShareVisit,type OfficerVisit} from '../../services/share-visit-store';
import{sectionTabValue}from'../../services/section-tabs';
import {clearAuthenticationRedirectSuppression,requireGuestCommunityAccess,requireMemberAccess} from "../../services/api";
import { cancelPageReads } from "../../services/page-requests";
import {retainReadPresentation} from "../../services/read-presentation";
import {catalogShareCover,nativeCatalogImage} from "../../services/catalog";
import {catalogDetail} from "../../services/commerce";
import {approvedCommerceContent,catalogGalleryPhoto,commercePresentation,productDetailImages,type ProductMedia,type ProductDetailImage} from "./product-details";
import {currentChromeStyle,shouldReduceMotion} from "../../services/layout";
import {CampaignRotation} from "../../services/campaign-rotation";
import {formatCnyCents} from "../../services/presentation";
import {prepareShareDetails,registerIncomingShare} from "../../services/share";
import {commerceContextRevision} from "../../services/commerce-command-store";
import {qualificationPurchaseQuery} from "../../services/sharing-qualification-purchase";
import {editionMedia} from "./v4-media";
import {productGalleryPreviewUrls} from "./gallery-preview";

function validProductCode(value:string){return /^[a-z0-9][a-z0-9-]{2,63}$/.test(value);}
const anchors=["goods","details","reviews"];
const galleryDwell=3000,galleryTransition=220;
Page({
  data:{fulfillmentOpen:false,qrScene:"",incomingResolving:false,requestedCouponId:'',chromeStyle:currentChromeStyle(),id:"",item:null as any,catalog:null as any,gallery:[] as ProductMedia[],galleryIndex:0,galleryDuration:galleryTransition,details:[] as ProductDetailImage[],anchor:"goods",selectedSku:null as any,quantity:1,selected:false,sheetOpen:false,draftSku:null as any,draftQuantity:1,shareId:"",officerShareId:"",loading:true,navigating:false,loadAttempt: 0,pageAlive:true,leaving:false,errorKind:"none" as "none"|"selection"|"missing"|"load",errorTitle:"",error:""},
  anchorTimer:null as ReturnType<typeof setTimeout>|null,visible:false,shareOwner:'',shareContext:-1,shareImage:'',timelineHint:false,qualificationKey:'', incomingVisit:null as OfficerVisit|null,previewOpening:false,requestedReviews:false,
  galleryRotation:null as CampaignRotation|null,galleryObserver:null as WechatMiniprogram.IntersectionObserver|null,
  onLoad(query:Record<string,string|undefined>){const id=query.id??"",requestedCouponId=/^[0-9a-f-]{36}$/i.test(query.coupon??'')?query.coupon!: '';this.qualificationKey=query.sharingQualification??'';this.timelineHint=query.shareTimeline==='1';this.requestedReviews=query.tab==='reviews';this.setData({id,pageAlive:true,requestedCouponId});if(validProductCode(id)){void registerIncomingShare(query.share_id,"product",id);if(query.officer_share)void incomingOfficerShare(query.officer_share,id,{onVisit:visit=>{
    this.incomingVisit=visit;
  }}).catch(()=>{});}
  if(query.scene){let scene='';try{scene=decodeURIComponent(query.scene);}catch{}if(/^[0-9a-f]{32}$/.test(scene)){this.setData({qrScene:scene});void this.resolveQr();}}wx.hideShareMenu();},
  async resolveQr(){if(this.data.incomingResolving||!this.data.qrScene)return;this.setData({incomingResolving:true,loading:true,error:''});try{const code=await incomingOfficerShare(this.data.qrScene,undefined,{...(this.incomingVisit?{previous:this.incomingVisit}:{}),onVisit:visit=>{this.incomingVisit=visit;}});if(!this.data.pageAlive)return;if(!code)throw Error('SHARE_UNAVAILABLE');if(this.incomingVisit)this.incomingVisit.productCode=code;this.setData({id:code,incomingResolving:false});if(this.visible)this.onShow();}catch{if(this.data.pageAlive)this.setData({incomingResolving:false,loading:false,error:'分享商品暂时无法打开，请重试',errorKind:'load'});}},
  onShow(){this.visible=true;if(this.data.incomingResolving)return;if(!this.data.id&&this.data.qrScene){void this.resolveQr();return;}if(!requireGuestCommunityAccess("/pages/product/index?id="+encodeURIComponent(this.data.id)))return;this.setData({pageAlive:true,leaving:false,navigating:false});this.resumeGallery();void this.load();},
  onHide(){this.visible=false;this.data.loadAttempt += 1;cancelPageReads(this);this.setData({sheetOpen:false});this.galleryRotation?.configure({visible:false});this.clearAnchorTimer();},
  onUnload(){this.visible=false;this.data.pageAlive = false;this.data.loadAttempt += 1;cancelPageReads(this);this.clearGalleryRotation();this.clearAnchorTimer();},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});this.resumeGallery();this.syncAnchor();},
  clearAnchorTimer(){if(this.anchorTimer)clearTimeout(this.anchorTimer);this.anchorTimer=null;},
  onPageScroll(){if(this.anchorTimer)return;this.anchorTimer=setTimeout(()=>{this.anchorTimer=null;this.syncAnchor();},100);},
  syncAnchor(){if(!this.visible||!this.data.item)return;const q=wx.createSelectorQuery();q.select(".product-nav").boundingClientRect();for(const id of anchors)q.select(`#${id}`).boundingClientRect();q.exec(rects=>{if(!this.visible||!rects[0])return;let active="goods";for(let i=1;i<rects.length;i++)if(rects[i]&&rects[i].top<=rects[0].bottom+5)active=anchors[i-1]!;if(active!==this.data.anchor)this.setData({anchor:active});});},
  jumpAnchor(event:WechatMiniprogram.TouchEvent){
    const id=sectionTabValue(event,"anchor");
    if(anchors.includes(id))this.scrollToAnchor(id);
  },
  scrollToAnchor(id:string){
    const query=wx.createSelectorQuery();
    query.select(".product-nav").boundingClientRect();
    query.select(`#${id}`).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec(([header,target,viewport])=>{
      if(!this.visible||!header||!target||!viewport)return;
      wx.pageScrollTo({scrollTop:Math.max(0,viewport.scrollTop+target.top-header.bottom),duration:0});
      this.setData({anchor:id});
    });
  },
  async load(){if(!this.data.id&&this.data.qrScene){await this.resolveQr();return;}
    cancelPageReads(this);
    const attempt=this.data.loadAttempt+1,token=getApp<IAppOption>().globalData.sessionToken,context=commerceContextRevision();this.shareOwner='';this.shareContext=-1;this.shareImage='';wx.hideShareMenu();const preserve=retainReadPresentation(this,this.data.id);
    const previousSku=preserve?this.data.selectedSku?.id:"",previousQuantity=preserve?this.data.quantity:1;
    const materials=approvedCommerceContent(this.data.id);
    this.setData({loadAttempt:attempt,...(!preserve?{item:null,catalog:null}:{}),shareId:"",officerShareId:"",loading:true,navigating:false,errorKind:"none",errorTitle:"",error:""});
    if(!preserve)this.clearGalleryRotation();
    if(!validProductCode(this.data.id)){this.setData({loading:false,errorKind:"selection",errorTitle:"先选一件商品",error:"请从商城选择商品，再查看详细资料。"});return;}
    try{
      const detail=await catalogDetail(this.data.id,this);
      const raw=materials&&!(detail.code===materials.code&&detail.sourceKind==="admin")?null:detail;
      if(!this.data.pageAlive || this.data.loadAttempt !== attempt)return;
      if(detail.code!==this.data.id)throw new Error("CATALOG_BINDING_INVALID");
      if(raw&&formatCnyCents(raw.price)===null)throw new Error("CATALOG_PRICE_INVALID");
      this.present(raw,materials,previousSku,previousQuantity);this.setData({loading:false});
      if(this.data.item){
        // Attribution links require a real server product, not just approved materials.
        if(raw){
          const share=await prepareShareDetails("product",this.data.id);
          const current=()=>this.visible&&this.data.pageAlive&&this.data.loadAttempt===attempt&&
            token===getApp<IAppOption>().globalData.sessionToken&&context===commerceContextRevision();
          if(!current())return;
          if(this.timelineHint&&!share?.officerShareId){
            wx.showToast({title:"专属分享暂未就绪，请重试",icon:"none"});
            return;
          }
          if(!share?.shareId)return;
          this.shareOwner=token;this.shareContext=context;
          this.shareImage=catalogShareCover(materials?.hero??nativeCatalogImage(raw.image),'/pages/product/assets');
          this.setData({shareId:share.shareId,officerShareId:share.officerShareId??""});
          wx.showShareMenu({menus:["shareAppMessage","shareTimeline"],success:()=>{
            if(!this.timelineHint||!current())return;
            this.timelineHint=false;
            wx.showToast({title:"点右上角 ··· 分享到朋友圈",icon:"none",duration:3200});
          },fail:()=>{
            if(this.timelineHint&&current())wx.showToast({title:"朋友圈分享菜单暂不可用",icon:"none"});
          }});
        }
      }
    }catch(error){
      if(!this.data.pageAlive||this.data.loadAttempt!==attempt)return;
      const problem=error as {status?:number;code?:string};const missing=problem.status===404&&problem.code==="CATALOG_PRODUCT_NOT_FOUND";
      this.clearGalleryRotation();
      this.setData({item:null,catalog:null,selectedSku:null,selected:false,gallery:[],details:[],loading:false,errorKind:missing?"missing":"load",errorTitle:missing?"这件商品暂不可用":"商品资料暂时未同步",error:missing?"商品已下架或暂不可见，请返回商城选择。":"商品资料暂时无法加载，请检查网络后重试。"});
    }
  },
  present(raw:any,materials:ReturnType<typeof approvedCommerceContent>,previousSku:string,previousQuantity:number){
    const product=commercePresentation(raw,materials);
    if(!product){this.setData({item:null,catalog:null,errorKind:"missing",errorTitle:"这件商品暂不可用",error:"请返回商城选择商品。"});return;}
    const variants=product.variants.map(sku=>{
      const displayPrice=formatCnyCents(sku.priceCents);
      return {...sku,displayPrice,priceQualifier:displayPrice===product.displayPrice?product.qualifier:"当前售价"};
    });
    // Keep the approved offer intact when it already names the gift. Avoid showing that gift twice.
    const offer=product.subtitle||'';
    const includesGift=!!materials?.gift&&offer.replace(/\s/g,'').includes(materials.gift.replace(/\s/g,''));
    const item={...product,variants,selectorOffer:product.edition?product.description:includesGift?offer:materials?.gift||'',showSubtitle:!!offer&&!includesGift};
    const previous=item.variants.find(s=>s.id===previousSku&&s.active&&s.purchaseEnabled);
    const selectedSku=previous??item.variants.find(s=>s.active&&s.purchaseEnabled)??item.variants.find(s=>s.active)??null;
    const quantity=Math.max(1,Math.min(previousQuantity,99,Math.max(1,selectedSku?.availableQuantity??1)));
    // Reserve the first photo’s canvas before loading. Changing slides never moves the price or detail anchors.
    const media=product.edition?editionMedia(product.edition,item.image,item.name):null;
    const gallery=media?.gallery??materials?.gallery??[catalogGalleryPhoto(item.image,item.name)];
    const sameGallery=this.data.item?.code===item.code&&gallery.every((photo,index)=>photo.src===this.data.gallery[index]?.src)
      &&gallery.length===this.data.gallery.length;
    const galleryIndex=sameGallery?this.data.galleryIndex:0;
    if(!sameGallery)this.clearGalleryRotation();
    const rotation=gallery.length>1&&!this.galleryRotation
      ?new CampaignRotation(gallery.length,index=>this.setGalleryIndex(index),galleryDwell,galleryTransition):null;
    if(rotation){
      this.galleryRotation=rotation;
      this.resumeGallery();
    }
    const selected=this.data.selected&&previous?.priceCents===this.data.selectedSku?.priceCents&&Boolean(previous)&&quantity===previousQuantity;
    const details=media?.details??(materials?productDetailImages(materials.code):[]);
    this.setData({item,catalog:{items:[item]},gallery,galleryIndex,details,selectedSku,quantity,selected,errorKind:"none"},()=>{
      if(rotation&&rotation===this.galleryRotation)this.observeGallery(rotation);
      if(this.requestedReviews){
        this.requestedReviews=false;
        this.scrollToAnchor("reviews");
      }
    });
  },
  setGalleryIndex(index:number){if(this.data.gallery[index]&&index!==this.data.galleryIndex)this.setData({galleryIndex:index});},
  clearGalleryRotation(){
    this.galleryRotation?.destroy();
    this.galleryObserver?.disconnect();
    this.galleryRotation=null;
    this.galleryObserver=null;
  },
  resumeGallery(){
    const reduced=shouldReduceMotion();
    this.galleryRotation?.configure({visible:this.visible,suspended:this.data.sheetOpen||this.previewOpening,reduced});
    this.setData({galleryDuration:reduced?0:galleryTransition});
  },
  observeGallery(rotation:CampaignRotation){
    try{
      this.galleryObserver=this.createIntersectionObserver({thresholds:[0,.5]});
      this.galleryObserver.relativeToViewport().observe("#goods",({intersectionRatio}:{intersectionRatio:number})=>{
        if(rotation===this.galleryRotation)rotation.configure({inViewport:intersectionRatio>=.5});
      });
    }catch{ /* Page visibility and the SKU sheet still control playback. */ }
  },
  galleryImageResult(event:WechatMiniprogram.CustomEvent,ready:boolean){
    const {index,src}=event.currentTarget.dataset;
    if(this.data.gallery[index]?.src===src){
      this.galleryRotation?.setReady(index,ready);
      if(!ready)this.setData({[`gallery[${index}].failed`]:true});
    }
    this.syncAnchor();
  },
  galleryImageLoad(event:WechatMiniprogram.CustomEvent){this.galleryImageResult(event,true);},
  galleryImageError(event:WechatMiniprogram.CustomEvent){this.galleryImageResult(event,false);},
  galleryTouchStart(){this.galleryRotation?.beginTouch();},
  galleryTouchEnd(){this.galleryRotation?.endTouch(true);},
  galleryChange(event:WechatMiniprogram.CustomEvent<{current:number;source?:string}>){
    const {current,source}=event.detail;
    if(this.galleryRotation){
      if(source==="touch"||source===undefined||current===this.data.galleryIndex)this.galleryRotation.changed(current);
    }else this.setGalleryIndex(current);
  },
  galleryFinish(event:WechatMiniprogram.CustomEvent<{current:number}>){this.galleryRotation?.finished(event.detail.current);},
  selectGallery(event:WechatMiniprogram.TouchEvent){this.galleryRotation?.select(Number(event.currentTarget.dataset.index));},
  detailImageError(event:WechatMiniprogram.CustomEvent){
    const {index,src}=event.currentTarget.dataset;
    if(this.data.details[index]?.src===src)this.setData({[`details[${index}].failed`]:true});
  },
  previewGallery(){
    const index=this.data.galleryIndex;
    if(this.data.gallery[index]?.failed)this.setData({[`gallery[${index}].failed`]:false});
    return this.previewProductPhotos(this.data.gallery,index);
  },
  previewDetail(event:WechatMiniprogram.TouchEvent){
    const {details}=this.data;
    const index=details.findIndex(photo=>photo.src===event.currentTarget.dataset.src);
    if(details[index]?.failed)this.setData({[`details[${index}].failed`]:false});
    if(index>=0)return this.previewProductPhotos(details,index);
  },
  async previewProductPhotos(photos:ProductMedia[],index:number){
    const {id,loadAttempt}=this.data;
    if(this.previewOpening||!photos.length)return;
    this.previewOpening=true;
    this.galleryRotation?.configure({suspended:true});
    const current=()=>this.visible&&this.data.id===id&&this.data.loadAttempt===loadAttempt;
    const unavailable=()=>{if(current())wx.showToast({title:"图片暂时无法打开，请重试",icon:"none"});};
    try{
      const urls=await productGalleryPreviewUrls(photos.map(photo=>photo.src));
      if(current())wx.previewImage({current:urls[index]??urls[0]!,urls,fail:unavailable});
    }catch{unavailable();}
    finally{this.previewOpening=false;this.galleryRotation?.configure({suspended:this.data.sheetOpen});}
  },
  imageLoaded(){this.syncAnchor();},
  toggleFulfillment(){
    if(this.data.item?.edition&&!this.data.sheetOpen&&!this.data.navigating)this.setData({fulfillmentOpen:!this.data.fulfillmentOpen});
  },
  openSku(){if(!this.data.item||this.data.navigating||this.data.loading)return;this.galleryRotation?.configure({suspended:true});this.setData({sheetOpen:true,draftSku:this.data.selectedSku,draftQuantity:this.data.quantity});},
  closeSku(){if(this.data.navigating)return;this.setData({sheetOpen:false});this.galleryRotation?.configure({suspended:this.previewOpening});},
  stopPropagation(){},
  selectSku(event:WechatMiniprogram.TouchEvent){if(this.data.loading||this.data.navigating)return;const sku=this.data.item?.variants.find((s:any)=>s.id===String(event.currentTarget.dataset.id));if(!sku?.active||!sku.inStock)return;this.setData({draftSku:sku,draftQuantity:Math.max(1,Math.min(this.data.draftQuantity,sku.availableQuantity||1))});},
  decrease(){if(!this.data.navigating&&this.data.draftQuantity>1)this.setData({draftQuantity:this.data.draftQuantity-1});},
  increase(){if(this.data.navigating)return;const maximum=Math.min(99,this.data.draftSku?.availableQuantity??0);if(this.data.draftQuantity<maximum)this.setData({draftQuantity:this.data.draftQuantity+1});},
  confirmSku(){
    if(!this.data.sheetOpen)return;
    this.openCheckout();
  },
  buy(){if(this.data.selected&&this.data.selectedSku?.purchaseEnabled)this.openCheckout();else this.openSku();},
  openCheckout(){
    const {item,sheetOpen,loading,navigating,leaving,pageAlive}=this.data;
    if(!pageAlive||leaving||loading||navigating||!item?.catalogBound||!item.purchaseEnabled)return;
    const choice=sheetOpen?this.data.draftSku:this.data.selectedSku;
    const quantity=sheetOpen?this.data.draftQuantity:this.data.quantity;
    const sku=item.variants.find((s:any)=>s.id===choice?.id);
    if(!sku?.active||!sku.inStock||!sku.purchaseEnabled||sku.priceCents!==choice?.priceCents||
      !Number.isSafeInteger(quantity)||quantity<1||quantity>99||
      !Number.isSafeInteger(sku.availableQuantity)||quantity>sku.availableQuantity)return;
    // Keep the sheet visible until onHide. Closing it first flashes the detail page.
    if(sheetOpen)this.setData({selectedSku:sku,quantity,selected:true});
    const qualification=qualificationPurchaseQuery(this.qualificationKey,this.data.id);
    const coupon=this.data.requestedCouponId?`&coupon=${encodeURIComponent(this.data.requestedCouponId)}`:"";
    const visit=this.incomingVisit;
    const sharingSource=visit?.productCode===this.data.id&&canRecoverShareVisit(visit)
      ? `&officerShare=${encodeURIComponent(visit.shareId)}&officerVisit=${encodeURIComponent(visit.visitKey)}`
      : '';
    const url=`/pages/checkout/index?product=${encodeURIComponent(this.data.id)}&sku=${encodeURIComponent(sku.id)}&quantity=${quantity}${coupon}${qualification}${sharingSource}`;
    clearAuthenticationRedirectSuppression();
    if(!requireMemberAccess(url))return;
    this.setData({navigating:true});
    wx.navigateTo({url,fail:()=>{
      if(!this.data.pageAlive)return;
      this.setData({navigating:false});
      wx.showToast({title:"结算页暂时无法打开",icon:"none"});
    }});
  },
  openSupport(){if(this.data.navigating||!requireMemberAccess("/pages/support/index"))return;this.setData({navigating:true});wx.navigateTo({url:"/pages/support/index",fail:()=>{this.setData({navigating:false});wx.showToast({title:"客服暂时无法打开",icon:"none"});}});},
  back(){if(!this.data.pageAlive||this.data.leaving)return;if(this.data.sheetOpen){this.closeSku();return;}this.setData({leaving:true});const failed=()=>{if(this.data.pageAlive)this.setData({leaving:false});wx.showToast({title:"暂时无法返回，请重试",icon:"none"});};wx.navigateBack({fail:()=>wx.switchTab({url:"/pages/shop/index",fail:failed})});},
  productShare(){
    const own=this.shareOwner===getApp<IAppOption>().globalData.sessionToken&&this.shareContext===commerceContextRevision();
    const query=`id=${encodeURIComponent(this.data.id)}${own&&this.data.shareId?`&share_id=${this.data.shareId}`:""}${own&&this.data.officerShareId?`&officer_share=${this.data.officerShareId}`:""}`;
    return {title:this.data.item?.name??"CISME 商城",query,
      ...(own&&/(?:\.(?:jpe?g|png)|\/06\/cover\.jpg\?set=3)$/i.test(this.shareImage)?{imageUrl:this.shareImage}:{})};
  },
  onShareAppMessage(){
    const {query,...content}=this.productShare();
    return {...content,path:`/pages/product/index?${query}`};
  },
  onShareTimeline(){return this.productShare();}
});
