export const catalogPlaceholderImage = "/assets/icons/spray-bottle-plum.svg";
export const syntheticOwnedCatalogImage = "/assets/cisme/synthetic-owned-acceptance.jpg";

export const catalogEdition=(code?:string|null)=>/^aigerong-v4-(0[1-7])$/.exec(code||"")?.[1];
const parts:Record<string,string[]>={
  "01":["serum"],"02":["shampoo"],"03":["conditioner"],"04":["shampoo","conditioner"],
  "05":["serum","shampoo","conditioner"],"06":["serum","serum"],"07":["bag","sachets"]
};
export function catalogParts(id?:string){
  return (id && Object.prototype.hasOwnProperty.call(parts,id)?parts[id]!:[]).map((name,index)=>({name,key:name+index}));
}
export const catalogCover=(id:string)=>"/v1/catalog/aigerong-v4/"+id+"/cover.jpg";
export function nativeCatalogImage(image: string | null | undefined): string {
  if (!image || (image.startsWith("/assets/cisme/") && image !== syntheticOwnedCatalogImage)) return catalogPlaceholderImage;
  if(image.includes("/v1/catalog/aigerong-v4/")){
    const source=image.replace(/(\/06\/cover\.jpg)\?set=[23]$/, "$1");
    const match=/^(https:\/\/(?:staging-)?api\.cisme\.cn)?(\/v1\/catalog\/aigerong-v4\/0[1-7]\/cover\.jpg)$/.exec(source);
    if(!match)return catalogPlaceholderImage;
    const url=getApp<IAppOption>().globalData.apiBaseUrl;
    const origin=url==="https://api.cisme.cn"?url:"https://staging-api.cisme.cn";
    return match[1]&&match[1]!==origin?catalogPlaceholderImage:origin+match[2]+(match[2]?.endsWith("/06/cover.jpg")?"?set=3":"");
  }
  return image.replace(/^\/assets\/commerce\/(product[12])-glass-v4b\.jpg$/, '/assets/commerce/$1-hero-v2.jpg');
}

export function catalogShareCover(image:string,dir:string){
  return image.replace(/^\/assets\/commerce\/(product[12])-hero-v2\.jpg$/,`${dir}/$1-share.jpg`);
}

export function hiddenHistoricalCatalogImage(image: string | null | undefined): boolean {
  return Boolean(image?.startsWith("/assets/cisme/") && image !== syntheticOwnedCatalogImage);
}

export function catalogSkuLabel(productName: string, skuLabel: string): string {
  const product=productName?.trim()||"";
  const variant=skuLabel?.trim()||"";
  return product&&variant.startsWith(product)?variant.slice(product.length).replace(/^[\s·｜|:：-]+/u,""):variant;
}

export const legacyProduct=(code?:string|null)=>code==='aigerong-moisture-shampoo-280'?1:code==='aigerong-scalp-repair-essence-100'?2:0;
export function orderThumbnail(code:string|null|undefined,image:string|null|undefined,dir:string){
 const n=legacyProduct(code),id=catalogEdition(code);
 return n?dir+'/order-product-'+n+'.jpg':nativeCatalogImage(id?catalogCover(id):image);
}
