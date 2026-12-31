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
  offer('06','头皮精华双瓶套组','100 mL × 2',29800,'每单赠洗护体验装各 5 条'),
  offer('07','净润洗护旅行套装','10 mL × 10',3990,'每单赠洗护体验装各 1 条及化妆包 1 只',false)
] as const;
const byCode=new Map(aigerongCatalog.map(item=>[item.code,item]));
export const pairChoices=[
  aigerongCatalog[3].sku,
  {code:'AIGERONG_V4_04_SS',label:'洗发水 280 mL × 2',priceCents:19800},
  {code:'AIGERONG_V4_04_CC',label:'护发乳 280 mL × 2',priceCents:19800}
] as const;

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
  if(code==='aigerong-v4-04')return pairChoices.some(s=>s.code===sku&&s.priceCents===priceCents);
  const item=byCode.get(code);
  return !!item&&item.sku.code===sku&&item.sku.priceCents===priceCents&&(!requireStock||item.stockMapped);
}
export function mappedEdition(code:string,sku:string,label:string,price:number,version:number){
  if(!mappedOffer(code,sku,price))return false;
  if(code==='aigerong-v4-04')return version===1&&pairChoices.some(s=>s.code===sku&&s.label===label);
  const current=byCode.get(code);
  return !current||current.sku.label===label&&version===(current.id==='06'?2:1);
}
export function checkOffer(code:string,sku:string,priceCents:number,requireStock=true){
  if(!mappedOffer(code,sku,priceCents,requireStock))
    throw new DomainError('CATALOG_PRODUCT_NOT_SELLABLE','商品规格或售价已更新，请返回商城刷新',409);
}

// Released units can be split across more promotional orders. Points orders
// hold no gifts at all. Keep those units off all sales surfaces until a full
// lower-only warehouse plan, started after the release, actually committed.
function heldSql(sku:'s.id'|'$1'){
  return `(WITH observed AS (
    SELECT CASE WHEN count(*)=6 AND count(DISTINCT scope)=1 AND min(observed_at)=max(observed_at)
      AND bool_and(applied) THEN min(observed_at) END AS at FROM commerce_wdt_stock WHERE source='warehouse'
  ), released AS (
    SELECT quantity, released_at AS at FROM commerce_inventory_reservation
      WHERE sku_id=${sku} AND status='released' AND quantity>1
    UNION ALL
    SELECT quantity,updated_at FROM member_points_redemption
      WHERE sku_id=${sku} AND state='cancelled' AND item_snapshot @> '{"wdt":{"v":1}}'
    UNION ALL
    SELECT delta,adjusted_at FROM catalog_inventory_adjustment
      WHERE sku_id=${sku} AND adjusted_by IN ('system:unshipped-refund','system:aftersale-restock') AND delta>0
  )
  SELECT coalesce(sum(r.quantity),0) FROM released r CROSS JOIN observed
    WHERE (observed.at IS NULL OR r.at>=observed.at)
    AND EXISTS (SELECT FROM commerce_wdt_route WHERE active))`;
}

// For buyer-facing catalog and points offer projections. Management sees the
// original ledger balance. Checkout independently rechecks under the SKU lock.
export const publicStockSql=`CASE WHEN s.code~'^AIGERONG_V4_(0[1-6]|04_(SS|CC))$'
  THEN greatest(i.reserved_quantity,i.stock_on_hand-${heldSql('s.id')})::int ELSE i.stock_on_hand END`;

export async function unverifiedReleases(db:import('./db.js').DbClient,code:string,skuId:string){
  if(!byCode.has(code))return 0;
  const result=await db.query(`SELECT ${heldSql('$1')} AS held`,[skuId]);
  return Number(result.rows[0].held);
}
