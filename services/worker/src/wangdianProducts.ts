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
