import {expect,it} from 'vitest';
import {mappedEdition,mappedOffer,pairChoices} from '../../services/api/src/aigerongCatalog';
import {checkoutRule,baseRule,referencePrice} from '../../services/api/src/checkoutPrice';
import {CommerceCatalogService} from '../../services/api/src/commerceCatalog';
import {catalogAnswer,supportCatalogKnowledge} from '../../services/api/src/supportCatalogKnowledge';

const code='aigerong-v4-04',at=new Date('2026-12-01T00:00:00Z');
const row={id:'test-product',code,name:'净润强韧洗护两件套',subtitle:'洗护各 280 mL',description:'',shopping_points_multiplier:2,
  published_at:at,unpublished_at:null,created_at:at,updated_at:at,source_kind:'admin',qualification_status:'eligible',publication_status:'published'};
const choices=pairChoices.map((item,i)=>({id:'test-'+i,product_id:row.id,code:item.code,label:item.label,active:true,price_cents:19800,
  price_version:1,currency:'CNY',inventory_updated_at:at,stock_on_hand:i===1?1:0,reserved_quantity:0,inventory_version:1,version:1,
  sort_order:i,created_at:at,updated_at:at}));
function service(skus=choices,enabled=true){
  const db={query:async(sql:string)=>({rows:sql.includes('FROM catalog_sku')?skus:[row]})};
  return new CommerceCatalogService(db as never,{} as never,'production',true,()=>enabled);
}
it('keeps the original selection for installed clients while surfacing each buyable pair separately',async()=>{
  for(const item of [(await service().publicList({})).items[0]!,await service([...choices].reverse()).publicDetail(code)]){
    expect(item.variants.map(s=>s.code)).toEqual(['AIGERONG_V4_04']);
    expect(item.purchaseEnabled).toBe(false);
    expect(item.pairVariants?.map(s=>[s.label,s.purchaseEnabled,s.availableQuantity])).toEqual([
      ['洗护各 280 mL',false,0],['洗发水 280 mL × 2',true,1],['护发乳 280 mL × 2',false,0]]);
    expect(JSON.stringify(item)).not.toContain('reservedQuantity');
  }
  expect((await service(choices,false).publicDetail(code)).pairVariants?.some(x=>x.purchaseEnabled)).toBe(false);
  expect(await service(choices.slice(0,1)).publicDetail(code)).not.toHaveProperty('pairVariants');
  expect(await service(choices.map((v,i)=>i===2?{...v,label:'not confirmed'}:v)).publicDetail(code)).not.toHaveProperty('pairVariants');
});
it('binds retail comparisons to exact pair, size, version and quoted item',()=>{
  const rule='activity-coupon-v1';
  for(const s of choices){
    const line={product_code:code,sku_code:s.code,sku_label:s.label,unit_price_cents:19800};
    const ref=checkoutRule(rule,{...line,amount_cents:19800,source_kind:'admin',price_version:1,currency:'CNY'});
    expect(baseRule(ref)).toBe(rule);
    expect(mappedOffer(code,s.code,19800)).toBe(true);
    expect(mappedEdition(code,s.code,s.label,19800,1)).toBe(true);
    expect(mappedEdition(code,s.code,s.label,19800,2)).toBe(false);
    expect(mappedEdition(code,s.code,s.label,12800,1)).toBe(false);
    expect(mappedEdition('aigerong-v4-05',s.code,s.label,19800,1)).toBe(false);
    expect(referencePrice(ref,[line])).toBe(29800);
    for(const other of choices.filter(v=>v!==s)){
      expect(mappedEdition(code,s.code,other.label,19800,1)).toBe(false);
      expect(referencePrice(ref,[{...line,sku_code:other.code,sku_label:other.label}])).toBeUndefined();
    }
  }
});
it('answers from the selected pair instead of copying stock from a different combination',async()=>{
  const page=await service().publicList({});
  const answer=(q:string)=>catalogAnswer(supportCatalogKnowledge(page,q),q);
  expect(answer('两件套有哪些规格')).toContain('护发乳 280 mL × 2');
  expect(answer('两件套双洗有货吗')).toContain('洗发水 280 mL × 2 有货');
  expect(answer('两件套双护有货吗')).toContain('护发乳 280 mL × 2 暂时缺货');
  expect(answer('2瓶护发乳价格')).toContain('¥198.00');
  expect(answer('双洗多少钱')).not.toContain('护发乳');
});
