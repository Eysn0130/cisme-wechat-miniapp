import type {CatalogProduct} from "./commerce";
import {formatCnyCents} from "./presentation";
import {nativeCatalogImage,syntheticOwnedCatalogImage} from "./catalog";

export interface ProductMedia {src:string; label:string; width:number; height:number}
export interface CommerceContent {
  code:string; name:string; subline:string; headline:string[]; qualifier:string; sourcePrice:string;
  gift:string; variant:string; value:string; card:string; hero:string; gallery:ProductMedia[];
}
const galleryPhoto=(n:number,file:string,label:string,size:number):ProductMedia=>({
  src:`/pages/product/assets/product${n}-${file}.jpg`,label,width:size,height:size
});
const content=(n:number,fields:Omit<CommerceContent,"card"|"hero"|"gallery">,photos:[string,string][]):CommerceContent=>({...fields,
  card:`/assets/commerce/product${n}-hero-v2.jpg`,hero:`/assets/commerce/product${n}-hero-v2.jpg`,
  gallery:[galleryPhoto(n,n===1?"campaign-v2":"campaign-v1",`${fields.name}、赠品及预售权益`,1120),
    ...photos.map(([file,label])=>galleryPhoto(n,file,label,1000))]});

/** Owner-approved product materials, not inventory, prices, qualification or a publication record. */
export const commerceContent:readonly CommerceContent[]=[
  content(1,{code:"aigerong-moisture-shampoo-280",name:"净润小紫瓶 280mL",subline:"买 280 mL，享 600 mL",headline:["发根要蓬，","头皮要润"],qualifier:"首批预售价",sourcePrice:"198",gift:"赠 正装护发素",variant:"净润小紫瓶 280mL",value:""},[
    ["bottle-v1","净润小紫瓶正装与杯形瓶盖"],["lather-v1","净润小紫瓶泡沫质地示意"]
  ]),
  content(2,{code:"aigerong-scalp-repair-essence-100",name:"头皮紧致修护精华液",subline:"买正装头皮精华，赠洗护双正装",headline:["头皮紧实，","发根立得住"],qualifier:"售价",sourcePrice:"298",gift:"赠 洗护双正装",variant:"头皮紧致修护精华液 100ml",value:"套组价值 ¥763"},[
    ["tube-v1","头皮紧致修护精华液正装与管身"],["comb-v1","头皮精华梳齿导头细节"]
  ])
];
// The catalog maps the two historical 4:3 paths to wide shop artwork.
// The remaining local choices (test photo and fallback icon) are square.
export function catalogGalleryPhoto(src:string,label:string):ProductMedia {
  if (/^\/assets\/commerce\/product[12]-hero-v2\.jpg$/.test(src)) return {src,label,width:1870,height:841};
  const size=src===syntheticOwnedCatalogImage?320:256;
  return {src,label,width:size,height:size};
}

export function approvedCommerceContent(code:string){return commerceContent.find(item=>item.code===code);}

export function commercePresentation(live:CatalogProduct|null,materials?:CommerceContent){
  if(live&&(typeof live.price!=="number"||formatCnyCents(live.price)===null))throw Error("CATALOG_PRICE_INVALID");
  if(!live&&!materials)return null;
  // Only an exact, server-published admin code can connect a material to checkout.
  const bound=Boolean(live&&(!materials||(live.code===materials.code&&live.sourceKind==="admin")));
  return {...live,id:live?.id??materials!.code,code:live?.code??materials!.code,
    name:materials?.name??live!.name,subtitle:materials?.subline??live!.subtitle,
    image:materials?.card??nativeCatalogImage(live?.image),hero:materials?.hero??nativeCatalogImage(live?.image),
    headline:materials?.headline??[live!.name],displayPrice:live?formatCnyCents(live.price)!:materials!.sourcePrice,
    qualifier:materials&&(!live||formatCnyCents(live.price)===materials.sourcePrice)?materials.qualifier:"当前售价",materials:materials??null,catalogBound:bound,
    purchaseEnabled:Boolean(bound&&live?.purchaseEnabled),variants:live?.variants??[],
    availability:live?(live.sellability==="out_of_stock"?"暂时缺货":live.purchaseEnabled?"选择规格":"暂未开售"):"商品准备中"};
}

export function commerceShopItems(items:CatalogProduct[]){
  const featured=commerceContent.map(c=>commercePresentation(items.find(p=>p.code===c.code&&p.sourceKind==="admin")??null,c)!);
  return [...featured,...items.filter(p=>!commerceContent.some(c=>c.code===p.code)).map(p=>commercePresentation(p)!)];
}
