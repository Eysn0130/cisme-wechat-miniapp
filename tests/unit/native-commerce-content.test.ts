import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import sharp from 'sharp';
import {commerceContent,commerceShopItems,commercePresentation} from '../../apps/miniprogram/services/commerce-content';
import {catalogShareCover} from '../../apps/miniprogram/services/catalog';
import type {CatalogProduct} from '../../apps/miniprogram/services/commerce';

const live=(patch:Partial<CatalogProduct>={}):CatalogProduct=>({
  id:commerceContent[0]!.code,code:commerceContent[0]!.code,productId:'11111111-1111-4111-8111-111111111111',name:'服务端商品',subtitle:'服务端说明',description:'服务端原文',
  image:null,sourceKind:'admin',qualificationStatus:'eligible',publicationStatus:'published',version:3,currency:'CNY',price:19800,stockOnHand:100,inStock:true,purchaseEnabled:true,sellability:'purchasable',
  variants:[{id:'sku-1',code:'AIGERONG_MOISTURE_280',label:'280mL',currency:'CNY',priceCents:19800,priceVersion:1,stockOnHand:100,availableQuantity:100,inventoryVersion:2,inStock:true,purchaseEnabled:true,active:true,version:1}],...patch
});
describe('approved commerce content and server authority',()=>{
  it.each([
    ['aigerong-moisture-shampoo-280',1],
    ['aigerong-scalp-repair-essence-100',2]
  ] as const)('packages the square detail cover and matching 5:4 share cards for %s',async(code,index)=>{
    const materials=commerceContent.find(product=>product.code===code)!;
    const cover=materials.gallery[0]!;
    expect(cover).toMatchObject({src:`/pages/product/assets/product${index}-campaign-v1.jpg`,width:1120,height:1120});
    expect(await sharp('apps/miniprogram'+cover.src).metadata()).toMatchObject({width:cover.width,height:cover.height,format:'jpeg'});
    const productCard=catalogShareCover(materials.hero,'/pages/product/assets');
    const officerCard=catalogShareCover(materials.hero,'/pages/sharing-officer/assets');
    const card=readFileSync('apps/miniprogram'+productCard);
    expect(card).toEqual(readFileSync('apps/miniprogram'+officerCard));
    expect(await sharp(card).metadata()).toMatchObject({width:520,height:416,format:'jpeg'});
  });
  it('shows both supplied materials without inventing inventory or purchase availability',()=>{
    const items=commerceShopItems([]);expect(items).toHaveLength(2);
    expect(items.map(p=>p.displayPrice)).toEqual(['198','298']);
    for(const p of items){expect(p.catalogBound).toBe(false);expect(p.purchaseEnabled).toBe(false);expect(p.variants).toEqual([]);}
  });
  it('binds the exact admin product and preserves server stock and quote identifiers',()=>{
    const p=commerceShopItems([live()])[0]!;expect(p.catalogBound).toBe(true);expect(p.purchaseEnabled).toBe(true);
    expect(p.variants[0]).toMatchObject({id:'sku-1',availableQuantity:100,inventoryVersion:2,priceVersion:1});
  });
  it('does not bind a synthetic product or similar name to an approved physical product',()=>{
    expect(commerceShopItems([live({sourceKind:'synthetic_test'})])[0]!.purchaseEnabled).toBe(false);
    const items=commerceShopItems([live({id:'different-code',code:'different-code'})]);
    expect(items[0]!.catalogBound).toBe(false);expect(items[2]!.code).toBe('different-code');
  });
  it('uses newly confirmed server prices and disables depleted inventory',()=>{
    const p=commercePresentation(live({price:20100,purchaseEnabled:false,inStock:false,sellability:'out_of_stock'}),commerceContent[0])!;
    expect(p.displayPrice).toBe('201');expect(p.qualifier).toBe('当前售价');expect(p.purchaseEnabled).toBe(false);expect(p.availability).toBe('暂时缺货');
  });
  it('rejects invalid server prices rather than substituting a source-poster price',()=>{
    expect(()=>commercePresentation(live({price:null}),commerceContent[0])).toThrow('CATALOG_PRICE_INVALID');
  });
  it('leaves the two dated price and points posters out of the live product galleries',()=>{
    const originals=commerceContent.flatMap(p=>p.gallery.slice(1));expect(originals).toHaveLength(12);
    expect(new Set(originals.map(p=>p.src)).size).toBe(12);
    expect(originals.some(p=>p.src.endsWith('1-5358.jpg')||p.src.endsWith('2-5365.jpg'))).toBe(false);
    for(const p of originals){expect(p.width).toBeGreaterThan(0);expect(p.height).toBeGreaterThan(0);}
    expect(originals.find(p=>p.src.endsWith('1-5364.jpg'))?.label).toContain('另一尺寸');
  });
});
