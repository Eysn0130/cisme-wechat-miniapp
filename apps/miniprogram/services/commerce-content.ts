import type {CatalogProduct} from "./commerce";
import {formatCnyCents} from "./presentation";
import {catalogCover,catalogEdition,legacyProduct,nativeCatalogImage} from "./catalog";

export function approvedCommerceContent(code:string){
  const n=legacyProduct(code);
  return n?{hero:'/assets/commerce/product'+n+'-hero-v2.jpg'}:undefined;
}

export function catalogOffer(p:CatalogProduct){
  const displayPrice=typeof p.price==="number"&&formatCnyCents(p.price);
  if(!displayPrice)throw Error("CATALOG_PRICE_INVALID");
  const edition=catalogEdition(p.code),sku=p.variants?.[0],image=nativeCatalogImage(p.image);
  if(edition&&(p.code!==p.id||p.sourceKind!=="admin"||p.publicationStatus!=="published"||p.qualificationStatus!=="eligible"
    ||image!==nativeCatalogImage(catalogCover(edition))||!sku||p.variants.length!==1||sku.code!=="AIGERONG_V4_"+edition
    ||sku.priceCents!==p.price||sku.currency!=="CNY"||!sku.active))throw Error("CATALOG_BINDING_INVALID");
  return {edition,displayPrice,image,
    availability:p.sellability==="out_of_stock"?"暂时缺货":p.purchaseEnabled?"选择规格":"暂未开售"};
}

export function commerceShopItems(items:CatalogProduct[]){
  const cards=items.map(p=>{
    const offer=catalogOffer(p),materials=approvedCommerceContent(p.code);
    return {...offer,id:p.id,code:p.code,name:p.name,subtitle:p.subtitle,materials,
      image:materials?.hero??offer.image,gift:offer.edition?p.description?.split("。")[0]:"",
      purchaseEnabled:p.purchaseEnabled&&(!materials||p.sourceKind==="admin")};
  }).sort((a,b)=>Number(a.edition||8)-Number(b.edition||8));
  const singles=cards.filter(c=>Number(c.edition)<=3).length;
  return cards.map((c,i)=>({...c,layout:i>=singles?"set":!i&&singles%2?"lead":"single"}));
}
