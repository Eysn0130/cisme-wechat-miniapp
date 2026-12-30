import {catalogOffer} from "../../services/commerce-content";
import type {CatalogProduct} from "../../services/commerce";
import {formatCnyCents} from "../../services/presentation";
import {syntheticOwnedCatalogImage} from "../../services/catalog";

export interface ProductMedia {src:string; label:string; width:number; height:number; failed?:boolean}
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
  const offer=live?catalogOffer(live):null;
  if(!live&&!materials)return null;
  // Only an exact, server-published admin code can connect a material to checkout.
  const bound=Boolean(live&&(!materials||(live.code===materials.code&&live.sourceKind==="admin")));
  return {...live,id:live?.id??materials!.code,code:live?.code??materials!.code,
    name:materials?.name??live!.name,subtitle:materials?.subline??live!.subtitle,
    image:materials?.card??offer!.image,hero:materials?.hero??offer!.image,edition:offer?.edition,
    headline:materials?.headline??[live!.name],displayPrice:offer?.displayPrice??materials!.sourcePrice,
    qualifier:materials&&(!live||formatCnyCents(live.price)===materials.sourcePrice)?materials.qualifier:"当前售价",materials:materials??null,catalogBound:bound,
    purchaseEnabled:Boolean(bound&&live?.purchaseEnabled),variants:live?.variants??[],
    availability:offer?.availability??"商品准备中"};
}


export interface ProductDetailImage extends ProductMedia {
  previewOnly?: boolean;
}

// Source sheets are preserved under docs/design/commerce-20261110/assets/products.
// Each packaged image preserves the full approved sheet at its native aspect ratio.
const moistureDetails: ProductDetailImage[] = [
  {src:"/pages/product/assets/1-5359.jpg",label:"净润小紫瓶配方",width:960,height:1200},
  {src:"/pages/product/assets/1-5360.jpg",label:"柔光强韧护发乳配方",width:960,height:1314},
  {src:"/pages/product/assets/1-5361.jpg",label:"香调",width:960,height:1200},
  {src:"/pages/product/assets/1-5363.jpg",label:"洗护使用方法",width:960,height:1200},
  {src:"/pages/product/assets/1-5362.jpg",label:"试用与退货说明",width:960,height:640},
  {src:"/pages/product/assets/1-5364.jpg",label:"试用与退货说明另一版式",width:960,height:640,previewOnly:true},
];

const essenceDetails: ProductDetailImage[] = [
  {src:"/pages/product/assets/2-5366.jpg",label:"头皮精华产品介绍",width:934,height:1684},
  {src:"/pages/product/assets/2-5368.jpg",label:"精华液、梳齿与质地",width:960,height:960},
  {src:"/pages/product/assets/2-5369.jpg",label:"头皮精华配方亮点",width:960,height:1200},
  {src:"/pages/product/assets/2-5370.jpg",label:"精华液配方与包装展示",width:960,height:1440},
  {src:"/pages/product/assets/2-5367.jpg",label:"梳齿导头使用方法",width:960,height:960},
  {src:"/pages/product/assets/2-5371.jpg",label:"使用答疑",width:960,height:960},
];

export function productDetailImages(code: string): ProductDetailImage[] {
  switch(code){
    case "aigerong-moisture-shampoo-280": return moistureDetails;
    case "aigerong-scalp-repair-essence-100": return essenceDetails;
    default: return [];
  }
}
