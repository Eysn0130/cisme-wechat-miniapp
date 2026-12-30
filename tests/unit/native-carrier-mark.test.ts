import {afterEach,expect,it,vi} from 'vitest';
import {carrierMark} from '../../apps/miniprogram/services/carrier-mark';
afterEach(()=>vi.unstubAllGlobals());
it('identifies four supported carriers without inferring them from a waybill or accepting a mismatched code',()=>{
  for(const apiBaseUrl of ['https://api.cisme.cn','https://staging-api.cisme.cn','https://untrusted.invalid']){
    vi.stubGlobal('getApp',()=>({globalData:{apiBaseUrl}}));
    const site=apiBaseUrl==='https://api.cisme.cn'?apiBaseUrl:'https://staging-api.cisme.cn';
    expect(carrierMark('圆通速递','YTO')).toBe(site+'/v1/catalog/public-images/7f2663b436e16150c73de725ac6c49a4c34d46f7eb50aa4dd435bdfb199873a8.png');
    expect(carrierMark('中通快递','ZTO')).toBe(site+'/v1/catalog/public-images/311d95618516e7bda36808b2473146c32a91b1853c6d2c857e08110ae6e12639.png');
    expect(carrierMark('顺丰速运','SF')).toBe('/assets/commerce/sf-express-mark.png');
    expect(carrierMark('京东快递')).toBe('/assets/commerce/jd-logistics-mark.png');
    expect(carrierMark('圆通速递','ZTO')).toBe('');
    expect(carrierMark('京东物流','OTHER')).toBe('');
    expect(carrierMark('同城配送')).toBe('');
    expect(carrierMark('未知','SF')).toBe('');
  }
});
