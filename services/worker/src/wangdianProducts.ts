import { createHash } from 'node:crypto';
import type { WdtSku } from './wangdianTrade.js';

import { protectedText } from '@cisme/config';

// Internal SKU, barcode and WMS identifiers live only in the protected
// worker configuration. A missing file never enables production requests.
type Binding={specNo:string;wmsItemId:string;barcode:string};
function loadBindings(){
  const path=process.env.CISME_WANGDIAN_PRODUCTS_FILE;
  if(!path)return;
  try{
    const bindings:Record<string,Binding>=JSON.parse(protectedText(path));
    const entries=Object.values(bindings);
    if(entries.length!==6||entries.some(v=>!v||typeof v.specNo!=='string'||!/^[a-zA-Z0-9._:-]{1,40}$/.test(v.specNo)
      ||typeof v.wmsItemId!=='string'||!/^\d{1,20}$/.test(v.wmsItemId)
      ||typeof v.barcode!=='string'||!v.barcode.trim()||v.barcode.length>80)
      ||[...['specNo','wmsItemId','barcode'] as const].some(k=>new Set(entries.map(v=>v[k])).size!==6))return;
    return bindings;
  }catch{return;}
}
const bindings=loadBindings();
function product(code:string,position:number,name:string,size:string){
  const {specNo,wmsItemId,barcode}=bindings?.[code]??{specNo:'TEST-SPEC-'+position+'-1',wmsItemId:String(position),barcode:''};
  return {goodsId:code,specId:code,specNo,name,size,wmsItemId,barcode};
}

export const cismeWdtProducts = [
  product('AIGERONG_MOISTURE_280',1,'净润小紫瓶 280mL','280mL'),
  product('AIGERONG_CONDITIONER_280',2,'柔光强韧护发乳 280mL','280mL'),
  product('AIGERONG_SCALP_ESSENCE_100',3,'头皮紧致修护精华液','100mL'),
  product('AIGERONG_MOISTURE_10',4,'头皮净润氨基酸洗发水 10mL','10mL'),
  product('AIGERONG_CONDITIONER_10',5,'柔光强韧护发乳 10mL','10mL'),
  product('AIGERONG_HAIR_TOWEL',6,'熹芃-干发巾','')
] as const;
export const cismeWdtStockProducts=cismeWdtProducts;
export const wdtBindingsConfigured=!!bindings&&cismeWdtProducts.every(v=>bindings[v.specId]?.specNo===v.specNo);
const [shampoo,conditioner,essence,smallShampoo,smallConditioner,towel]=cismeWdtProducts;
const sku=({goodsId,specId,specNo}:typeof shampoo)=>({goodsId,specId,specNo});
const gift=(p:typeof shampoo,quantity=1)=>({...sku(p),name:p.name,quantity});
const samples=(n:number)=>[gift(smallShampoo,n),gift(smallConditioner,n)];

// Owner-approved, non-recursive picks per purchased unit. Changing any
// physical item invalidates the live grant. No historical enrollment.
export const cismeWdtMapping:Record<string,WdtSku>={
  [shampoo.specId]:{...sku(shampoo),gifts:[gift(conditioner),...samples(2)]},
  [essence.specId]:{...sku(essence),gifts:[gift(shampoo),gift(conditioner),...samples(3),gift(towel)]}
};
export const wdtKitSha256=createHash('sha256').update(JSON.stringify([cismeWdtProducts,cismeWdtMapping])).digest('hex');

// Keep the original identifier, pick list and approval hash intact for older
// carts and paid orders. A new shop SKU is a recipe, never an ERP spec_no.
// Only the verified, individually bound warehouse items are transmitted.
function v4(id:string, unitPriceCents:number, primary:typeof shampoo,
  otherUnits:readonly (typeof shampoo)[], gifts:ReturnType<typeof gift>[], primaryUnits?:2):WdtSku{
  return {...sku(primary),gifts,offer:{
    productCode:'aigerong-v4-'+id, unitPriceCents, primaryName:primary.name,
    parts:otherUnits.map(p=>gift(p)), giftBasis:'order', ...(primaryUnits?{primaryUnits}:{})
  }};
}

// The original approval stays limited to offers 01–05, even during rollout.
export const cismeWdtV4Mapping:Record<string,WdtSku>={
  ...cismeWdtMapping,
  AIGERONG_V4_01:v4('01',16800,essence,[],samples(3)),
  AIGERONG_V4_02:v4('02',12800,shampoo,[],samples(2)),
  AIGERONG_V4_03:v4('03',12800,conditioner,[],samples(2)),
  AIGERONG_V4_04:v4('04',19800,shampoo,[conditioner],samples(3)),
  AIGERONG_V4_05:v4('05',32800,shampoo,[conditioner,essence],[...samples(4),gift(towel)])
};
export const wdtV4KitSha256=createHash('sha256').update(JSON.stringify([cismeWdtProducts,cismeWdtV4Mapping])).digest('hex');

// Two units of one bound spec, never two order lines or an extra ERP item.
// 07 remains unavailable until the cosmetic bag is bound and approved.
export const cismeWdtV4DoubleMapping:Record<string,WdtSku>={
  ...cismeWdtV4Mapping,
  AIGERONG_V4_06:v4('06',29800,essence,[],samples(5),2)
};
export const wdtV4DoubleKitSha256=createHash('sha256').update(JSON.stringify([cismeWdtProducts,cismeWdtV4DoubleMapping])).digest('hex');

// Each choice is an explicit sales SKU. The original 04 still picks one of
// each. No new physical bindings and no expansion of an existing live grant.
export const cismeWdtV4PairMapping:Record<string,WdtSku>={
  ...cismeWdtV4DoubleMapping,
  AIGERONG_V4_04_SS:v4('04',19800,shampoo,[],samples(3),2),
  AIGERONG_V4_04_CC:v4('04',19800,conditioner,[],samples(3),2)
};
export const wdtV4PairKitSha256=createHash('sha256').update(JSON.stringify([cismeWdtProducts,cismeWdtV4PairMapping])).digest('hex');
export function approvedV4Mapping(hash?:string){
  if(hash===wdtV4PairKitSha256)return cismeWdtV4PairMapping;
  if(hash===wdtV4DoubleKitSha256)return cismeWdtV4DoubleMapping;
  if(hash===wdtV4KitSha256)return cismeWdtV4Mapping;
}
