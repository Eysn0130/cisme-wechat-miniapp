import {DomainError} from '@cisme/domain';

// Product identity is independent of both the warehouse's single-item barcode
// and the historical offer. In particular, neither 198 nor 298 identifies a kit.
function offer(id:string,name:string,label:string,priceCents:number,description:string,stockMapped=true){
  return {id,code:'aigerong-v4-'+id,name,subtitle:label,description,stockMapped,
    sku:{code:'AIGERONG_V4_'+id,label,priceCents}};
}
export const aigerongCatalog=[
  offer('01','头皮紧致修护精华液','100 mL',16800,'每单赠洗护体验装各 3 条'),
  offer('02','头皮净润氨基酸洗发水','280 mL',12800,'每单赠洗护体验装各 2 条'),
  offer('03','柔光强韧护发乳','280 mL',12800,'每单赠洗护体验装各 2 条'),
  offer('04','净润强韧洗护两件套','洗护各 280 mL',19800,'每单赠洗护体验装各 3 条'),
  offer('05','净护养三件套','洗护各 280 mL · 精华 100 mL',32800,'每单赠洗护体验装各 4 条及干发巾 1 条'),
  offer('06','头皮精华双瓶套组','100 mL × 2',29800,'每单赠洗护体验装各 5 条及头皮按摩梳 1 把',false),
  offer('07','净润洗护旅行套装','10 mL × 10',3990,'每单赠洗护体验装各 1 条及化妆包 1 只',false)
] as const;
const byCode=new Map(aigerongCatalog.map(item=>[item.code,item]));

// Only these exact product codes can resolve to first-party media. No user-
// supplied hosts, arbitrary catalog paths, or archived originals are served.
export function offerCoverPath(code:string){
  const item=byCode.get(code);
  return item?'/v1/catalog/aigerong-v4/'+item.id+'/cover.jpg':undefined;
}
export function offerImage(code:string,original:string|null,env:string){
  const path=offerCoverPath(code);
  return path?(env==='production'?'https://api.cisme.cn':'https://staging-api.cisme.cn')+path:original;
}
export function mappedOffer(code:string,sku:string,priceCents:number,requireStock=true){
  if(!code.startsWith('aigerong-v4-')&&!sku.startsWith('AIGERONG_V4_'))return true;
  const item=byCode.get(code);
  return !!item&&item.sku.code===sku&&item.sku.priceCents===priceCents&&(!requireStock||item.stockMapped);
}
export function checkOffer(code:string,sku:string,priceCents:number,requireStock=true){
  if(!mappedOffer(code,sku,priceCents,requireStock))
    throw new DomainError('CATALOG_PRODUCT_NOT_SELLABLE','商品规格或售价已更新，请返回商城刷新',409);
}
