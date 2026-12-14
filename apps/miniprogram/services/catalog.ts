export const catalogPlaceholderImage = "/assets/icons/spray-bottle-plum.svg";
export const syntheticOwnedCatalogImage = "/assets/cisme/synthetic-owned-acceptance.jpg";

// Historic catalog and order snapshots may still name unapproved prototype
// images. Never show or fetch those paths after their removal from the package.
export function nativeCatalogImage(image: string | null | undefined): string {
  if (!image || (image.startsWith("/assets/cisme/") && image !== syntheticOwnedCatalogImage)) return catalogPlaceholderImage;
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

// Resolve by the ordered product, even for historical snapshots with a stale cover.
export function orderThumbnail(code:string|null|undefined,image:string|null|undefined,dir:string){
 const n=code==='aigerong-moisture-shampoo-280'?1:code==='aigerong-scalp-repair-essence-100'?2:0;
 return n?dir+'/order-product-'+n+'.jpg':nativeCatalogImage(image);
}
