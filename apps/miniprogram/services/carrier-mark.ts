// Only a verified carrier name can select artwork. No waybill or user identifiers in image URLs.
export function carrierMark(name?:string|null,code?:string|null){
  const n=name?.trim();
  const id=n==='圆通速递'||n==='圆通快递'||n==='圆通'?'YTO':
    n==='中通快递'||n==='中通'?'ZTO':n==='京东快递'||n==='京东物流'?'JD':
    n==='顺丰速运'||n==='顺丰'||n==='顺丰快递'?'SF':'';
  if(!id||code&&code!==id)return '';
  if(id==='JD')return '/assets/commerce/jd-logistics-mark.png';
  if(id==='SF')return '/assets/commerce/sf-express-mark.png';
  const origin=getApp<IAppOption>().globalData.apiBaseUrl==='https://api.cisme.cn'?'https://api.cisme.cn':'https://staging-api.cisme.cn';
  const key=id==='YTO'?'7f2663b436e16150c73de725ac6c49a4c34d46f7eb50aa4dd435bdfb199873a8':
    '311d95618516e7bda36808b2473146c32a91b1853c6d2c857e08110ae6e12639';
  return origin+'/v1/catalog/public-images/'+key+'.png';
}
