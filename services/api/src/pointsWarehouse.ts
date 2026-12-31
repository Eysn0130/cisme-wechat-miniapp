import {DomainError} from '@cisme/domain';
import {aigerongCatalog,mappedOffer} from './aigerongCatalog.js';
import type {DbClient} from './db.js';

type Offer={product_code:string;sku_code:string;unit_price_cents:number};
type Snapshot=Record<string,unknown>;
type Redemption={id:string;created_at:Date|string;item_snapshot:Snapshot};
const approved=new Set(aigerongCatalog.filter(p=>p.stockMapped).map(p=>p.code));

export function pointsWarehouseTid(id:string):string{
  if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))throw Error('POINTS_REDEMPTION_ID_INVALID');
  return 'CP'+id.replaceAll('-','').toUpperCase();
}

export function pointsBodyOnly(code:string){return approved.has(code);}

// Capture the active route only at creation, never on a listing or a retry.
// A warehouse worker can only claim a redemption explicitly tagged here.
export async function pointsWarehouseSeed(c:DbClient,environment:string,id:string,offer:Offer,now:Date){
  if(!approved.has(offer.product_code))return {};
  if(!mappedOffer(offer.product_code,offer.sku_code,offer.unit_price_cents))
    throw new DomainError('POINTS_GIFT_UNAVAILABLE','商品当前不可兑换',409);
  const route=(await c.query<{scope:string;start_at:Date}>(`SELECT scope,start_at FROM commerce_wdt_route
    WHERE active AND start_at<=$1 AND start_at<=clock_timestamp() FOR SHARE`,[now])).rows[0];
  if(!route){
    if(environment==='production')throw new DomainError('POINTS_WAREHOUSE_UNAVAILABLE','暂时无法安排发货，请稍后再试',503);
    return {};
  }
  return {wdt:{v:1,scope:route.scope,startAt:route.start_at.toISOString(),tid:pointsWarehouseTid(id),
    productCode:offer.product_code,skuCode:offer.sku_code,state:'queued'}};
}

function marker(row:Redemption){
  const value=row.item_snapshot?.wdt;
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Snapshot:null;
}

export function isPointsWarehouseBinding(row:Redemption,scope:string,startAt:string):boolean{
  const w=marker(row);
  if(!w||w.v!==1||w.scope!==scope||!/^[a-f0-9]{64}$/.test(scope)||typeof w.startAt!=='string'||
    typeof w.productCode!=='string'||typeof w.skuCode!=='string'||typeof w.tid!=='string')return false;
  const start=Date.parse(startAt),price=row.item_snapshot.cashPriceCents;
  const created=row.created_at instanceof Date?row.created_at.getTime():Date.parse(row.created_at);
  return approved.has(w.productCode)&&typeof price==='number'&&mappedOffer(w.productCode,w.skuCode,price)&&
    row.item_snapshot.productCode===w.productCode&&Number.isFinite(start)&&Date.parse(w.startAt)===start&&
    created>=start&&w.tid===pointsWarehouseTid(row.id);
}

export function publicPointsItem(item:Snapshot){
  const {wdt:_,...visible}=item;
  return visible;
}

// An unknown marker is never a legacy gift. Claiming and cancelling take the
// same redemption row lock, so only one operation can own the queued state.
export function pointsWarehouseView(row:Redemption&{state:string}){
  const warehouseManaged=Object.hasOwn(row.item_snapshot,'wdt'),w=marker(row);
  const queued=w?.state==='queued'&&!Object.hasOwn(w,'expected')&&typeof w.scope==='string'&&typeof w.startAt==='string'&&
    isPointsWarehouseBinding(row,w.scope,w.startAt);
  return {warehouseManaged,canCancel:row.state==='placed'&&(!warehouseManaged||queued)};
}
