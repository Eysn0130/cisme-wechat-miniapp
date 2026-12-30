import {describe,it,expect,vi} from 'vitest';
import {existsSync,readFileSync} from 'node:fs';
import sharp from 'sharp';
import {commerceShopItems} from '../../apps/miniprogram/services/commerce-content';
import {commerceContent,commercePresentation,catalogGalleryPhoto} from '../../apps/miniprogram/pages/product/product-details';
import {catalogShareCover,nativeCatalogImage,syntheticOwnedCatalogImage,catalogPlaceholderImage} from '../../apps/miniprogram/services/catalog';
import {productDetailImages} from '../../apps/miniprogram/pages/product/product-details';
import {productGalleryPreviewUrls} from '../../apps/miniprogram/pages/product/gallery-preview';
import type {CatalogProduct} from '../../apps/miniprogram/services/commerce';

const live=(patch:Partial<CatalogProduct>={}):CatalogProduct=>({
  id:commerceContent[0]!.code,code:commerceContent[0]!.code,productId:'11111111-1111-4111-8111-111111111111',name:'服务端商品',subtitle:'服务端说明',description:'服务端原文',
  image:null,sourceKind:'admin',qualificationStatus:'eligible',publicationStatus:'published',version:3,currency:'CNY',price:19800,stockOnHand:100,inStock:true,purchaseEnabled:true,sellability:'purchasable',
  variants:[{id:'sku-1',code:'AIGERONG_MOISTURE_280',label:'280mL',currency:'CNY',priceCents:19800,priceVersion:1,stockOnHand:100,availableQuantity:100,inventoryVersion:2,inStock:true,purchaseEnabled:true,active:true,version:1}],...patch
});
describe('approved commerce content and server authority',()=>{
  it.each([
    ['aigerong-moisture-shampoo-280',1,'campaign-v2',['bottle','lather']],
    ['aigerong-scalp-repair-essence-100',2,'campaign-v1',['tube','comb']]
  ] as const)('packages distinct square product galleries and matching 5:4 share cards for %s',async(code,index,campaign,secondary)=>{
    const materials=commerceContent.find(product=>product.code===code)!;
    const cover=materials.gallery[0]!;
    expect(cover).toMatchObject({src:`/pages/product/assets/product${index}-${campaign}.jpg`,width:1120,height:1120});
    expect(materials.gallery.slice(1).map(photo=>photo.src)).toEqual(secondary.map(name=>`/pages/product/assets/product${index}-${name}-v1.jpg`));
    for(const photo of materials.gallery){
      expect(photo.width).toBe(photo.height);
      expect(await sharp('apps/miniprogram'+photo.src).metadata()).toMatchObject({width:photo.width,height:photo.height,format:'jpeg'});
    }
    const productCard=catalogShareCover(materials.hero,'/pages/product/assets');
    const officerCard=catalogShareCover(materials.hero,'/pages/sharing-officer/assets');
    const card=readFileSync('apps/miniprogram'+productCard);
    expect(card).toEqual(readFileSync('apps/miniprogram'+officerCard));
    expect(await sharp(card).metadata()).toMatchObject({width:520,height:416,format:'jpeg'});
  });
  it('keeps both historical materials available without inventing listings or inventory',()=>{
    expect(commerceShopItems([])).toEqual([]);
    const items=commerceContent.map(item=>commercePresentation(null,item)!);
    expect(items.map(p=>p.displayPrice)).toEqual(['198','298']);
    for(const p of items){expect(p.catalogBound).toBe(false);expect(p.purchaseEnabled).toBe(false);expect(p.variants).toEqual([]);}
  });
  it("matches gallery and loading heights without cropping packaging or descriptions",()=>{
    const read=(name:string)=>readFileSync("apps/miniprogram/"+name,"utf8");
    const markup=read("pages/product/index.wxml");
    expect(markup).toContain('style="padding-top:{{gallery[0].height * 100 / gallery[0].width}}%"');
    expect(markup).toMatch(/class="product-gallery__open"[^>]*>[\s\S]*?<image src="{{photo.src}}" mode="aspectFit"/);
    expect(markup).toContain('<catalog-thumbnail src="{{gallery[0].src}}" mode="aspectFit"/>');
    expect(markup).toMatch(/class="product-detail-image"[^>]*>[\s\S]*?mode="widthFix"/);
    const styles=read("pages/product/index.wxss");
    expect(styles).toMatch(/\.product-gallery\{[^}]*width:100%;height:0;/);
    expect(styles).toMatch(/\.product-cover\{position:absolute;top:0;left:0/);
    expect(styles).toContain(".product-page>.page-read-loading--inline{margin-top:0}");
    const skeleton=read("components/read-skeleton/index.wxss");
    expect(skeleton).toMatch(/\.sk-gallery\{height:0;padding-top:100%;border-radius:0/);
    expect(skeleton).toContain(".sk--product{padding-top:0}");
    expect(skeleton).toMatch(/\.sk-cover\{[^}]*border-radius:var\(--cisme-radius-control,/);
  });
  it.each(["/assets/commerce/product1-glass-v4b.jpg","/assets/commerce/product2-glass-v4b.jpg",syntheticOwnedCatalogImage,catalogPlaceholderImage])(
    "reserves the actual aspect of the resolved fallback for %s",async input=>{
      const src=nativeCatalogImage(input);
      const photo=catalogGalleryPhoto(src,"展示图");
      const actual=await sharp("apps/miniprogram"+src).metadata();
      expect(photo).toEqual({src,label:"展示图",width:actual.width,height:actual.height});
      expect(src).not.toContain("-glass-v4b");
    });
  it('keeps the confirmed 600 mL shampoo offer on the legacy detail and never substitutes a retired listing for a missing product',()=>{
    const shampoo=commerceContent[0]!;
    const catalog=live({subtitle:'买 280 mL，享 620 mL'});
    for(const item of [commercePresentation(null,shampoo),commercePresentation(catalog,shampoo)]){
      expect(item?.subtitle).toBe('买 280 mL，享 600 mL');
    }
  });
  it('binds the exact admin product and preserves server stock and quote identifiers',()=>{
    const p=commercePresentation(live(),commerceContent[0])!;expect(p.catalogBound).toBe(true);expect(p.purchaseEnabled).toBe(true);
    expect(commerceShopItems([live()])[0]).toMatchObject({id:p.id,purchaseEnabled:true,displayPrice:'198'});
    expect(p.variants[0]).toMatchObject({id:'sku-1',availableQuantity:100,inventoryVersion:2,priceVersion:1});
  });
  it('does not bind a synthetic product or similar name to an approved physical product',()=>{
    expect(commerceShopItems([live({sourceKind:'synthetic_test'})])[0]!.purchaseEnabled).toBe(false);
    const items=commerceShopItems([live({id:'different-code',code:'different-code'})]);
    expect(items).toHaveLength(1);expect(items[0]!.materials).toBeUndefined();expect(items[0]!.code).toBe('different-code');
  });
  it('uses newly confirmed server prices and disables depleted inventory',()=>{
    const p=commercePresentation(live({price:20100,purchaseEnabled:false,inStock:false,sellability:'out_of_stock'}),commerceContent[0])!;
    expect(p.displayPrice).toBe('201');expect(p.qualifier).toBe('当前售价');expect(p.purchaseEnabled).toBe(false);expect(p.availability).toBe('暂时缺货');
  });
  it('rejects invalid server prices rather than substituting a source-poster price',()=>{
    expect(()=>commercePresentation(live({price:null}),commerceContent[0])).toThrow('CATALOG_PRICE_INVALID');
  });
  it('keeps each approved detail sheet in its own detail area at the original aspect ratio',async()=>{
    const detailSheets=commerceContent.map(product=>productDetailImages(product.code));
    expect(detailSheets.map(sheets=>sheets.map(sheet=>sheet.src.split('/').pop()))).toEqual([
      ['1-5359.jpg','1-5360.jpg','1-5361.jpg','1-5363.jpg','1-5362.jpg','1-5364.jpg'],
      ['2-5366.jpg','2-5368.jpg','2-5369.jpg','2-5370.jpg','2-5367.jpg','2-5371.jpg'],
    ]);
    const photos=detailSheets.flat();
    const alternate=photos.filter(photo=>photo.previewOnly);
    expect(alternate.map(photo=>photo.src.split('/').pop())).toEqual(['1-5364.jpg']);
    expect(productDetailImages('other-product')).toEqual([]);

    const template=readFileSync('apps/miniprogram/pages/product/index.wxml','utf8');
    const details=template.split('id="details"')[1]!.split('id="reviews"')[0]!;
    expect(details).toContain('mode="widthFix"');
    expect(details).toContain('bindtap="previewDetail"');
    const archived=JSON.parse(readFileSync('docs/design/commerce-20261110/source-manifest.json','utf8'));
    expect(archived.files).toHaveLength(14);
    expect(archived.files.every((file:{copy:string})=>existsSync(`docs/design/commerce-20261110/${file.copy}`))).toBe(true);
    const galleryPaths=commerceContent.flatMap(product=>product.gallery.map(photo=>photo.src));
    for(const sheet of photos){
      expect(galleryPaths).not.toContain(sheet.src);
      const packaged=await sharp('apps/miniprogram'+sheet.src).metadata();
      const name=sheet.src.split('/').pop()!.replace('.jpg','.PNG');
      const original=await sharp(`docs/design/commerce-20261110/assets/products/${name}`).metadata();
      expect(packaged).toMatchObject({width:sheet.width,height:sheet.height,format:'jpeg'});
      expect(Math.abs(packaged.height*original.width/original.height-packaged.width)).toBeLessThan(1);
    }
  });

  it('copies the new shampoo cover once even if the old full-screen preview is cached',async()=>{
    const old='wxfile://usr/cisme-product-preview-product1-campaign-v1.jpg';
    const files=new Set([old]);
    const copyFile=vi.fn((args:{srcPath:string;destPath:string;success:()=>void})=>{
      expect(args.srcPath).toMatch(/^pages\/product\/assets\/product[12]-/);
      files.add(args.destPath);
      args.success();
    });
    const access=(args:{path:string;success:()=>void;fail:()=>void})=>files.has(args.path)?args.success():args.fail();
    vi.stubGlobal('wx',{env:{USER_DATA_PATH:'wxfile://usr'},getFileSystemManager:()=>({access,copyFile})});
    try{
      const local=commerceContent.flatMap(item=>item.gallery.map(photo=>photo.src));
      const remote='https://example.test/other-product.jpg';
      const sources=[...local,remote];
      const expected=local.map(path=>'wxfile://usr/cisme-product-preview-'+path.split('/').pop());
      expect(expected).not.toContain(old);
      expect(await productGalleryPreviewUrls(sources)).toEqual([...expected,remote]);
      expect(await productGalleryPreviewUrls(sources)).toEqual([...expected,remote]);
      expect(copyFile).toHaveBeenCalledTimes(local.length);
    }finally{
      vi.unstubAllGlobals();
    }
  });
});
