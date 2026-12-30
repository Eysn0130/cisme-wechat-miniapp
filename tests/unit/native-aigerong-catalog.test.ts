// @vitest-environment jsdom
import {createRequire} from "node:module";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import type {CatalogProduct} from "../../apps/miniprogram/services/commerce";
import {catalogPlaceholderImage,nativeCatalogImage,orderThumbnail} from "../../apps/miniprogram/services/catalog";
import {commerceShopItems} from "../../apps/miniprogram/services/commerce-content";
import {nativePageComponents,nativePageTemplate} from "../helpers/native-page-template";

const m=vi.hoisted(()=>({catalogList:vi.fn(),catalogDetail:vi.fn(),prepareShareDetails:vi.fn(),requireMemberAccess:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>"",shouldReduceMotion:()=>true}));
vi.mock("../../apps/miniprogram/services/api",()=>({requireGuestCommunityAccess:()=>true,requireMemberAccess:m.requireMemberAccess,clearAuthenticationRedirectSuppression:vi.fn()}));
vi.mock("../../apps/miniprogram/services/commerce",()=>({catalogList:m.catalogList,catalogDetail:m.catalogDetail}));
vi.mock("../../apps/miniprogram/services/share",()=>({prepareShareDetails:m.prepareShareDetails,registerIncomingShare:vi.fn()}));
vi.mock("../../apps/miniprogram/services/page-requests",()=>({cancelPageReads:vi.fn()}));
vi.mock("../../apps/miniprogram/services/read-presentation",()=>({retainReadPresentation:()=>true}));
vi.mock("../../apps/miniprogram/services/commerce-command-store",()=>({commerceContextRevision:()=>1}));

const simulate=createRequire(import.meta.url)("miniprogram-simulate");
const staging="https://staging-api.cisme.cn",production="https://api.cisme.cn";
const names=["头皮紧致修护精华液","头皮净润氨基酸洗发水","柔光强韧护发乳","净润强韧洗护两件套","净护养三件套","头皮精华双瓶套组","净润洗护旅行套装"];
const prices=[16800,12800,12800,19800,32800,29800,3990];
const display=["168","128","128","198","328","298","39.90"];
const offers=names.map((name,i):CatalogProduct=>{
 const edition="0"+(i+1),code="aigerong-v4-"+edition,price=prices[i]!,available=i<6,quantity=available?8:0;
 return {id:code,code,name,productId:"product-"+edition,subtitle:"规格 "+edition,description:"每单赠品 "+edition,
   image:"/v1/catalog/aigerong-v4/"+edition+"/cover.jpg",sourceKind:"admin",publicationStatus:"published",qualificationStatus:"eligible",currency:"CNY",
   price,version:1,inStock:available,purchaseEnabled:available,stockOnHand:quantity,sellability:available?"purchasable":"out_of_stock",
   variants:[{id:"sku-"+edition,code:"AIGERONG_V4_"+edition,label:"规格 "+edition,active:true,inStock:available,priceCents:price,priceVersion:1,version:1,
    currency:"CNY",availableQuantity:quantity,stockOnHand:quantity,purchaseEnabled:available,inventoryVersion:1}]};
});
let page:any,rendered:any,origin:string;
beforeEach(()=>{
 vi.resetModules();vi.resetAllMocks();origin=staging;
 vi.stubGlobal("getCurrentPages",()=>[page]);
 const query={select:()=>({boundingClientRect:vi.fn()}),selectViewport:()=>({scrollOffset:vi.fn()}),exec:vi.fn()};
 vi.stubGlobal("getApp",()=>({globalData:{sessionToken:"synthetic-member",apiBaseUrl:origin}}));
 vi.stubGlobal("wx",{createSelectorQuery:()=>query,pageScrollTo:vi.fn(),showShareMenu:vi.fn(),hideShareMenu:vi.fn(),previewImage:vi.fn(),navigateTo:vi.fn(),showToast:vi.fn()});
 vi.stubGlobal("Page",(definition:any)=>{page={...definition,setData(values:any,done?:()=>void){
   for(const [name,value] of Object.entries(values)){
     const match=/^(gallery|details)\[(\d+)\].failed$/.exec(name);
     if(match)this.data[match[1]!][Number(match[2])].failed=value;
     else this.data[name]=value;
   }
   done?.();
 }};});
 m.catalogList.mockResolvedValue({items:[...offers].reverse()});
 m.requireMemberAccess.mockReturnValue(true);
 m.prepareShareDetails.mockResolvedValue({shareId:"synthetic-share"});
});
afterEach(()=>{page?.onUnload?.();page=null;rendered?.detach();rendered=null;vi.unstubAllGlobals();});
function render(name:string){
 rendered=simulate.render(simulate.load({template:nativePageTemplate("apps/miniprogram/pages/"+name+"/index.wxml"),data:structuredClone(page.data),
   usingComponents:{...nativePageComponents(simulate),"product-reviews":simulate.load({template:"<view/>"})}}));
 rendered.attach(document.body);
 return rendered;
}
it("shows A's three singles and four sets with their own prices and no duplicate promo copy",async()=>{
 await import("../../apps/miniprogram/pages/shop/index");
 expect(page.data.items).toHaveLength(0);
 await page.load();
 const shop=render("shop");
 expect(shop.querySelectorAll(".shop-product--single")).toHaveLength(3);
 expect(shop.querySelectorAll(".shop-product--set")).toHaveLength(4);
 expect(shop.querySelectorAll(".shop-product__name").map((n:any)=>n.dom.textContent)).toEqual(
  ["净润洗发水","强韧护发乳","头皮精华",names[4],names[3],names[5],names[6]]);
 const order=[1,2,0,4,3,5,6];
 expect(page.data.items.map((c:any)=>c.name)).toEqual(order.map(i=>names[i]));
 expect(shop.querySelectorAll(".shop-product__price").map((n:any)=>n.dom.textContent)).toEqual(order.map(i=>"¥"+display[i]));
 expect(shop.querySelectorAll(".shop-frost .shop-product__availability").map((n:any)=>n.dom.textContent)).toEqual(["暂时缺货"]);
 expect(page.data.items[5].parts.map((v:any)=>v.name)).toEqual(["serum","serum"]);
 expect(page.data.items[5].purchaseEnabled).toBe(true);
 expect(page.data.items[6].sold).toBe(true);
 expect(shop.querySelectorAll(".shop-gift")).toHaveLength(0);
 expect(shop.querySelectorAll("#shop-feature button")).toHaveLength(0);
 expect(page.data.slides.map((s:any)=>[s.id,s.displayPrice])).toEqual([3,4,0].map(i=>[offers[i]!.id,display[i]]));
 expect(commerceShopItems(offers.slice(1,4)).map(c=>c.layout)).toEqual(["single","single","set"]);
 m.catalogList.mockRejectedValueOnce(Error("offline"));await page.load();
 expect(page.data.items).toHaveLength(0);expect(page.data.slides).toHaveLength(0);expect(page.data.error).toBeTruthy();
});
it("filters without changing the complete gift policy and restores the active category after a search",async()=>{
 await import("../../apps/miniprogram/pages/shop/index");
 await page.load();
 const shop=render("shop");
 for(const [category,ids] of [["single",[1,2,0]],["set",[4,3,5]],["travel",[6]]] as const){
  page.chooseCategory({detail:{value:category}});
  shop.setData(page.data);
  expect(page.data.showcase).toBe(false);
  expect(shop.querySelectorAll(".shop-product__name").map((n:any)=>n.dom.textContent)).toEqual(ids.map(i=>names[i]));
  expect(shop.querySelectorAll(".shop-gift").map((n:any)=>n.dom.textContent)).toEqual(ids.map(i=>offers[i]!.description));
 }
 page.search();page.typeSearch({detail:{value:" 洗发水 "}});
 expect(page.data.items.map((s:any)=>s.id)).toEqual([offers[1]!.id]);
 page.typeSearch({detail:{value:"无此商品"}});expect(page.data.items).toHaveLength(0);
 page.search();expect(page.data.items[0].id).toBe(offers[6]!.id);
 page.chooseCategory({detail:{value:"all"}});expect(page.data.showcase).toBe(true);
 expect(page.data.items).toHaveLength(7);
});
it("excludes unavailable or inconsistent offers and retains the active product when its index changes",async()=>{
 await import("../../apps/miniprogram/pages/shop/index");
 await page.load();page.slideChanged({detail:{current:1}});
 const pair=offers[3]!,trio=offers[4]!,essence=offers[0]!;
 m.catalogList.mockResolvedValueOnce({items:[{...pair,variants:[{...pair.variants[0],availableQuantity:0}]},trio,essence]});
 await page.load();
 expect(page.data.current).toBe(0);
 expect(page.data.slides.map((s:any)=>s.id)).toEqual([trio.id,essence.id]);
 expect(page.data.items.find((i:any)=>i.id===pair.id).sold).toBe(true);
 page.slideFailed({currentTarget:{dataset:{id:trio.id}}});
 expect(page.data.slides.map((s:any)=>s.id)).toEqual([essence.id]);
 m.catalogList.mockResolvedValueOnce({items:[{...pair,sellability:"browse_only",purchaseEnabled:false}, {...trio,variants:[{...trio.variants[0],purchaseEnabled:false}]}]});
 await page.load();expect(page.data.slides).toHaveLength(0);
 expect(page.data.items.every((i:any)=>!i.sold)).toBe(true);
});
it("never animates entry, retains an unchanged catalog and ties the serum slide to both images",async()=>{
 await import("../../apps/miniprogram/pages/shop/index");
 await page.load("entry");
 expect(page.data.manualRead).toBe(false);
 const first=page.data.items;
 page.onHide();page.onShow();await vi.waitFor(()=>expect(page.data.loading).toBe(false));
 expect(page.data.items).toBe(first);
 const e={currentTarget:{dataset:{id:offers[0]!.id,index:2}}};
 page.slideChanged({detail:{current:2}});page.slideLoaded(e);page.openSlide(e);
 expect(wx.navigateTo).not.toHaveBeenCalled();
 page.slideLoaded({currentTarget:{dataset:{...e.currentTarget.dataset,layer:"tube"}}});
 page.openSlide(e);expect(wx.navigateTo).toHaveBeenCalledTimes(1);
});
it("only binds the correct catalog identity, source, site, SKU, stock and price to each edition",()=>{
 const sample=offers[0]!,sku=sample.variants[0]!;
 const card=(overrides:Partial<CatalogProduct>)=>commerceShopItems([{...sample,...overrides}])[0]!;
 expect(card({image:staging+sample.image}).image).toBe(staging+sample.image);
 for(const patch of [{id:offers[1]!.id},{image:production+sample.image},{image:offers[2]!.image},{sourceKind:"synthetic_test" as const},{variants:[]},
  {variants:[{...sku,code:"AIGERONG_V4_05"}]},{variants:[sku,sku]},{price:19800}])
   expect(()=>card(patch)).toThrow("CATALOG_BINDING_INVALID");
 expect(card({price:15100,variants:[{...sku,priceCents:15100}]}).displayPrice).toBe("151");
 expect(nativeCatalogImage("/v1/catalog/aigerong-v4/02/../../cover.jpg")).toBe(catalogPlaceholderImage);
 origin=production;
 expect(card({image:production+sample.image}).image).toBe(production+sample.image);
 expect(orderThumbnail(sample.code,offers[5]!.image,"/old")).toBe(production+sample.image);
 expect(orderThumbnail("aigerong-scalp-repair-essence-100",sample.image,"/old")).toBe("/old/order-product-2.jpg");
});
it.each(offers.map((item,index)=>({item,index})))("binds cover, slides, full-height screens, sharing and order selection to $item.code",async({item,index})=>{
 await import("../../apps/miniprogram/pages/product/index");
 m.catalogDetail.mockResolvedValue(item);
 page.visible=true;page.onLoad({id:item.code});await page.load();
 expect(page.data.fulfillmentOpen).toBe(false);
 page.toggleFulfillment();expect(page.data.fulfillmentOpen).toBe(true);
 page.toggleFulfillment();expect(page.data.fulfillmentOpen).toBe(false);
 const folder=staging+item.image!.slice(0,-9),rev=index===5?"?set=3":"";
 expect(page.data.gallery.map((p:any)=>p.src)).toEqual(["cover","main-01","main-02","main-03","main-04","main-05"].map(key=>folder+key+".jpg"+rev));
 expect(page.data.details).toHaveLength(index===6?8:11);
 expect(page.data.details.every((p:any,n:number)=>p.width===750&&p.src===folder+"detail-"+String(n+1).padStart(2,"0")+".jpg"+rev)).toBe(true);
 expect(page.data.details.reduce((sum:number,p:any)=>sum+p.height,0)).toBe([10780,11050,11300,11700,12280,11070,8050][index]);
 const view=render("product");
 expect(view.querySelector(".product-info .product-amount").dom.textContent).toBe(display[index]);
 expect(view.querySelector(".product-gift").dom.textContent).toBe(item.description);
 expect(view.querySelectorAll(".product-detail-image")).toHaveLength(page.data.details.length);
 expect(page.onShareAppMessage()).toMatchObject({title:item.name,imageUrl:staging+item.image+rev,path:"/pages/product/index?id="+item.code+"&share_id=synthetic-share"});
 if(index<6)page.buy();else page.openSku();
 expect(wx.navigateTo).not.toHaveBeenCalled();
 page.increase();view.setData(page.data);
 expect(view.querySelector(".product-sheet .product-amount").dom.textContent).toBe(display[index]);
 expect(view.querySelector(".product-sheet").dom.textContent).toContain(item.description);
 expect(view.querySelector(".product-sheet__confirm").dom.textContent).toBe(index<6?"立即购买":"暂时缺货");
 page.confirmSku();
 expect(wx.navigateTo).toHaveBeenCalledTimes(index<6?1:0);
 if(index<6)expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:"/pages/checkout/index?product="+item.code+"&sku="+item.variants[0]!.id+"&quantity=2"}));
 else expect(wx.navigateTo).not.toHaveBeenCalled();
 page.confirmSku();
 expect(wx.navigateTo).toHaveBeenCalledTimes(index<6?1:0);
});
it("keeps an editable selection on navigation failure and discards cancelled or stale drafts",async()=>{
 await import("../../apps/miniprogram/pages/product/index");
 const item=offers[5]!;
 m.catalogDetail.mockResolvedValue(item);
 page.visible=true;page.onLoad({id:item.code});await page.load();
 page.buy();page.increase();page.closeSku();page.confirmSku();
 expect(page.data).toMatchObject({selected:false,quantity:1});
 page.openSku();page.increase();
 const sku=page.data.draftSku;
 for(const patch of [{id:"gone"},{active:false},{priceCents:1},{availableQuantity:1},{inStock:false},{purchaseEnabled:false}]){
   page.data.item.variants=[{...sku,...patch}];page.confirmSku();
 }
 expect(wx.navigateTo).not.toHaveBeenCalled();
 page.data.item.variants=[sku];
 page.confirmSku();
 expect(wx.navigateTo).toHaveBeenCalledOnce();
 page.increase();page.closeSku();
 expect(page.data).toMatchObject({navigating:true,sheetOpen:true,draftQuantity:2});
 vi.mocked(wx.navigateTo).mock.calls[0]![0].fail!({errMsg:"test"});
 expect(page.data).toMatchObject({navigating:false,sheetOpen:true,draftQuantity:2});
 page.increase();page.confirmSku();
 expect(wx.navigateTo).toHaveBeenLastCalledWith(expect.objectContaining({url:expect.stringContaining("&quantity=3")}));
 page.onHide();expect(page.data.sheetOpen).toBe(false);
 page.visible=true;await page.load();page.openSku();
 expect(page.data.draftQuantity).toBe(3);
});
it("carries the coupon, qualifying purchase and matching officer visit through the sheet",async()=>{
 const {beginQualificationPurchase}=await import("../../apps/miniprogram/services/sharing-qualification-purchase");
 const {shareVisitOrigin}=await import("../../apps/miniprogram/services/share-visit-store");
 await import("../../apps/miniprogram/pages/product/index");
 const item=offers[4]!,coupon="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
 const key=beginQualificationPurchase({},"synthetic-member",item.code);
 expect(key).not.toBe("");
 m.catalogDetail.mockResolvedValue(item);
 page.visible=true;page.onLoad({id:item.code,coupon,sharingQualification:key});await page.load();
 const visit={origin:shareVisitOrigin(),productCode:item.code,shareId:"a".repeat(32),visitKey:"synthetic-visit-123"};
 page.incomingVisit=visit;page.openSku();page.confirmSku();
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:"/pages/checkout/index?product="+item.code+
   "&sku="+item.variants[0]!.id+"&quantity=1&coupon="+coupon+"&sharingQualification="+key+
   "&officerShare="+visit.shareId+"&officerVisit="+visit.visitKey}));
});
it("retries only the failed image, invalidates a changed price selection, and closes on a withdrawn item",async()=>{
 await import("../../apps/miniprogram/pages/product/index");
 const item=offers[0]!;
 page.visible=true;page.onLoad({id:item.code});m.catalogDetail.mockResolvedValue(item);await page.load();
 page.syncAnchor=vi.fn();
 const media=(src:string)=>({currentTarget:{dataset:{index:0,src}}});
 const src=page.data.details[0].src;
 page.detailImageError(media("previous"));expect(page.data.details[0].failed).toBeUndefined();
 page.detailImageError(media(src));expect(page.data.details[0].failed).toBe(true);
 await page.previewDetail(media(src));expect(page.data.details[0].failed).toBe(false);
 expect(wx.previewImage).toHaveBeenCalledWith(expect.objectContaining({current:src}));
 page.openSku();page.confirmSku();expect(page.data.selected).toBe(true);
 expect(wx.navigateTo).toHaveBeenCalledOnce();
 vi.mocked(wx.navigateTo).mockClear();page.onHide();page.visible=true;
 m.catalogDetail.mockResolvedValue({...item,price:15700,variants:[{...item.variants[0],priceCents:15700}]});
 await page.load();expect(page.data.selected).toBe(false);
 m.catalogDetail.mockRejectedValue({status:404,code:"CATALOG_PRODUCT_NOT_FOUND"});
 await page.load();expect(page.data.item).toBeNull();expect(page.data.errorKind).toBe("missing");
 page.openCheckout();expect(wx.navigateTo).not.toHaveBeenCalled();
});

it('upgrades a stale double-serum cover while rejecting unrelated query strings',async()=>{
 const {nativeCatalogImage,catalogPlaceholderImage}=await import('../../apps/miniprogram/services/catalog');
 const path='/v1/catalog/aigerong-v4/06/cover.jpg';
 for(const rev of ['', '?set=2','?set=3'])expect(nativeCatalogImage(path+rev)).toBe(staging+path+'?set=3');
 expect(nativeCatalogImage(path+'?set=3&other=1')).toBe(catalogPlaceholderImage);
});
