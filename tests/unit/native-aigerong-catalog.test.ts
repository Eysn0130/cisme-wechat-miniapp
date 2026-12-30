// @vitest-environment jsdom
import {createRequire} from "node:module";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import type {CatalogProduct} from "../../apps/miniprogram/services/commerce";
import {catalogPlaceholderImage,nativeCatalogImage,orderThumbnail} from "../../apps/miniprogram/services/catalog";
import {commerceShopItems} from "../../apps/miniprogram/services/commerce-content";
import {nativePageComponents,nativePageTemplate} from "../helpers/native-page-template";

const m=vi.hoisted(()=>({catalogList:vi.fn(),catalogDetail:vi.fn(),prepareShareDetails:vi.fn(),requireMemberAccess:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>"",shouldReduceMotion:()=>true}));
vi.mock("../../apps/miniprogram/services/api",()=>({requireGuestCommunityAccess:()=>true,requireMemberAccess:m.requireMemberAccess}));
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
 const edition="0"+(i+1),code="aigerong-v4-"+edition,price=prices[i]!,available=i<5,quantity=available?8:0;
 return {id:code,code,name,productId:"product-"+edition,subtitle:"规格 "+edition,description:"每单赠品 "+edition,
   image:"/v1/catalog/aigerong-v4/"+edition+"/cover.jpg",sourceKind:"admin",publicationStatus:"published",qualificationStatus:"eligible",currency:"CNY",
   price,version:1,inStock:available,purchaseEnabled:available,stockOnHand:quantity,sellability:available?"purchasable":"out_of_stock",
   variants:[{id:"sku-"+edition,code:"AIGERONG_V4_"+edition,label:"规格 "+edition,active:true,inStock:available,priceCents:price,priceVersion:1,version:1,
    currency:"CNY",availableQuantity:quantity,stockOnHand:quantity,purchaseEnabled:available,inventoryVersion:1}]};
});
let page:any,rendered:any,origin:string;
beforeEach(()=>{
 vi.resetModules();vi.resetAllMocks();origin=staging;
 vi.stubGlobal("getApp",()=>({globalData:{sessionToken:"synthetic-member",apiBaseUrl:origin}}));
 vi.stubGlobal("wx",{showShareMenu:vi.fn(),hideShareMenu:vi.fn(),previewImage:vi.fn(),navigateTo:vi.fn()});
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
it("renders live single and set cards in fixed code order, without resurrecting the retired bundles",async()=>{
 await import("../../apps/miniprogram/pages/shop/index");
 expect(page.data.items).toHaveLength(0);
 await page.load();
 const shop=render("shop");
 expect(shop.querySelectorAll(".shop-product--lead")).toHaveLength(1);
 expect(shop.querySelectorAll(".shop-product--single")).toHaveLength(2);
 expect(shop.querySelectorAll(".shop-product--set")).toHaveLength(4);
 expect(shop.querySelectorAll(".shop-product__name").map((n:any)=>n.dom.textContent)).toEqual(names);
 expect(shop.querySelectorAll(".shop-product__price").map((n:any)=>n.dom.textContent)).toEqual(display.map(p=>"¥"+p));
 expect(shop.querySelectorAll(".shop-product__availability")).toHaveLength(2);
 expect(shop.querySelectorAll(".shop-gift")).toHaveLength(7);
 expect(commerceShopItems(offers.slice(1,4)).map(c=>c.layout)).toEqual(["single","single","set"]);
 m.catalogList.mockRejectedValueOnce(Error("offline"));await page.load();
 expect(page.data.items).toHaveLength(0);expect(page.data.error).toBeTruthy();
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
 const folder=staging+item.image!.slice(0,-9);
 expect(page.data.gallery.map((p:any)=>p.src)).toEqual(["cover","main-01","main-02","main-03","main-04","main-05"].map(key=>folder+key+".jpg"));
 expect(page.data.details).toHaveLength(index===6?8:11);
 expect(page.data.details.every((p:any,n:number)=>p.width===750&&p.src===folder+"detail-"+String(n+1).padStart(2,"0")+".jpg")).toBe(true);
 expect(page.data.details.reduce((sum:number,p:any)=>sum+p.height,0)).toBe([10780,11050,11300,11700,12280,11070,8050][index]);
 const view=render("product");
 expect(view.querySelector(".product-info .product-amount").dom.textContent).toBe(display[index]);
 expect(view.querySelector(".product-gift").dom.textContent).toBe(item.description);
 expect(view.querySelectorAll(".product-detail-image")).toHaveLength(page.data.details.length);
 expect(page.onShareAppMessage()).toMatchObject({title:item.name,imageUrl:staging+item.image,path:"/pages/product/index?id="+item.code+"&share_id=synthetic-share"});
 page.openSku();page.increase();view.setData(page.data);
 expect(view.querySelector(".product-sheet .product-amount").dom.textContent).toBe(display[index]);
 expect(view.querySelector(".product-sheet").dom.textContent).toContain(item.description);
 page.confirmSku();page.openCheckout();
 if(index<5)expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:"/pages/checkout/index?product="+item.code+"&sku="+item.variants[0]!.id+"&quantity=2"}));
 else expect(wx.navigateTo).not.toHaveBeenCalled();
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
 m.catalogDetail.mockResolvedValue({...item,price:15700,variants:[{...item.variants[0],priceCents:15700}]});
 await page.load();expect(page.data.selected).toBe(false);
 m.catalogDetail.mockRejectedValue({status:404,code:"CATALOG_PRODUCT_NOT_FOUND"});
 await page.load();expect(page.data.item).toBeNull();expect(page.data.errorKind).toBe("missing");
 page.openCheckout();expect(wx.navigateTo).not.toHaveBeenCalled();
});
