import {expect,it} from 'vitest';
import {baseRule,checkoutRule,referencePrice} from '../../services/api/src/checkoutPrice';
import {aigerongCatalog} from '../../services/api/src/aigerongCatalog';

it('freezes only an approved SKU comparison without changing the checkout calculation',()=>{
  const retail=[29800,19800,19800,29800,45800,52800,undefined];
  for(const base of ['launch-base-price-free-shipping-v1','activity-coupon-v1','member-points-discount-v1']){
    for(const [i,p] of aigerongCatalog.entries()){
      const line={product_code:p.code,sku_code:p.sku.code,sku_label:p.sku.label,unit_price_cents:p.sku.priceCents};
      const sku={...line,amount_cents:p.sku.priceCents,price_version:i===5?2:1,source_kind:'admin',currency:'CNY'};
      const version=checkoutRule(base,sku);
      expect(baseRule(version)).toBe(base);
      expect(referencePrice(version,[line])).toBe(retail[i]);
      expect(referencePrice(base,[line])).toBeUndefined();
      expect(referencePrice(version,[line,line])).toBeUndefined();
      expect(referencePrice(version,[{...line,unit_price_cents:line.unit_price_cents+1}])).toBeUndefined();
      expect(referencePrice(version,[{...line,sku_label:'another size'}])).toBeUndefined();
      for(const patch of [{source_kind:'legacy_preview'},{sku_code:'other'},{currency:'USD'},
        {price_version:sku.price_version+1},{amount_cents:sku.amount_cents+1},{sku_label:'different'}]){
        expect(checkoutRule(base,{...sku,...patch})).toBe(base);
      }
      expect(baseRule(version+'x')).toBe(version+'x');
      expect(referencePrice(version+'x',[line])).toBeUndefined();
    }
  }
});
