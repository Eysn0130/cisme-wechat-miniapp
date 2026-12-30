import {expect,it} from 'vitest';
import {aigerongCatalog,checkOffer,offerCoverPath,offerImage,mappedOffer} from '../../services/api/src/aigerongCatalog';
import {catalogPublicImageUrl} from '../../services/api/src/catalogPublicMedia';
import {cismeWdtV4DoubleMapping} from '../../services/worker/src/wangdianProducts';

it('ties each new retail code to its mini program price, one SKU and its own verified warehouse recipe',()=>{
  const amounts=[16800,12800,12800,19800,32800,29800,3990];
  expect(aigerongCatalog.map(r=>r.sku.priceCents)).toEqual(amounts);
  for(const [i,p] of aigerongCatalog.entries()){
    const id='0'+(i+1);
    expect(p.code).toEqual('aigerong-v4-'+id);
    expect(p.sku.code).toEqual('AIGERONG_V4_'+id);
    expect(mappedOffer(p.code,p.sku.code,amounts[i]!)).toBe(i<6);
    const sku=cismeWdtV4DoubleMapping[p.sku.code];
    if(i<6)expect(sku?.offer).toMatchObject({productCode:p.code,unitPriceCents:amounts[i],giftBasis:'order'});
    else expect(sku).toBeUndefined();
    expect(()=>checkOffer(p.code,p.sku.code,amounts[i]!+1,false)).toThrow();
    expect(()=>checkOffer(p.code,'AIGERONG_SCALP_ESSENCE_100',amounts[i]!)).toThrow();
    expect(mappedOffer('legacy',p.sku.code,amounts[i]!)).toBe(false);
    const path='/v1/catalog/aigerong-v4/'+id+'/cover.jpg';
    expect(offerCoverPath(p.code)).toBe(path);
    expect(offerImage(p.code,null,'test')).toBe('https://staging-api.cisme.cn'+path);
    expect(offerImage(p.code,null,'production')).toBe('https://api.cisme.cn'+path);
    expect(catalogPublicImageUrl('https://api.cisme.cn',p.code)).toBe('https://api.cisme.cn'+path);
    expect(()=>catalogPublicImageUrl('https://invalid.example',p.code)).toThrow();
  }
});
it('publishes the two-bottle price and exactly one sample set, without unlocking the travel gift',()=>{
  const pair=aigerongCatalog.find(p=>p.id==='06')!;
  expect(pair).toMatchObject({stockMapped:true,description:'每单赠洗护体验装各 5 条',
    sku:{code:'AIGERONG_V4_06',label:'100 mL × 2',priceCents:29800}});
  expect(mappedOffer(pair.code,'AIGERONG_SCALP_ESSENCE_100',29800)).toBe(false);
  expect(mappedOffer(pair.code,'AIGERONG_V4_05',29800)).toBe(false);
  expect(mappedOffer('aigerong-v4-07','AIGERONG_V4_07',3990)).toBe(false);
});
it('leaves historical orders unchanged and never treats malformed offer ids as media paths',()=>{
  expect(offerImage('aigerong-scalp-repair-essence-100','/old.jpg','production')).toBe('/old.jpg');
  expect(mappedOffer('aigerong-scalp-repair-essence-100','AIGERONG_SCALP_ESSENCE_100',29800)).toBe(true);
  expect(offerCoverPath('aigerong-v4-01/../../file')).toBeUndefined();
  expect(mappedOffer('aigerong-v4-08','AIGERONG_V4_08',12800)).toBe(false);
});
