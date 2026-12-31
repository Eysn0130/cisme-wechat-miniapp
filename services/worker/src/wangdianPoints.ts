import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import type { AuthorityService } from '../../api/src/authority.js';
import { transaction } from '../../api/src/db.js';
import type { AddressPayload, DeliveryAddressService } from '../../api/src/deliveryAddress.js';
import { deliveryParcel } from '../../api/src/deliveryCarrier.js';
import { launchFulfillmentPolicy } from '../../api/src/fulfillmentPolicy.js';
import { isPointsWarehouseBinding, pointsWarehouseTid } from '../../api/src/pointsWarehouse.js';
import type { WdtCall } from './wangdianClient.js';
import type { WdtOrdersConfig } from './wangdianOrders.js';
import { approvedV4Mapping, wdtV4PairKitSha256 } from './wangdianProducts.js';
import type { WdtShipment } from './wangdianSync.js';
import {
  pushWdtTrade, queryWdtTrade, wdtBeijingTime, wdtPointsNumber, wdtReceiver,
  type WdtTrade, type WdtTradeCheck
} from './wangdianTrade.js';

type Request = {
  id:string; created_at:Date; sku_code:string; product_code:string; quantity:number; points_cost:number;
  item_snapshot:{unitPoints:number;cashPriceCents:number};
};
type Marker = {
  state:string; tid:string; skuCode:string; productCode:string;
  expected?:WdtTradeCheck; recId?:string; tradeId?:string; shippedAt?:string; logisticsType?:string;
};
type Redemption = Request & {
  sku_id:string; member_id:string; state:string; item_snapshot:Request['item_snapshot'] & {wdt:Marker};
  encrypted_address:string; address_hmac:string; key_version:string;
  carrier_name:string|null; carrier_code:string|null; tracking_number:string|null;
};

function requirePoints(ok:unknown):asserts ok {
  if(!ok)throw new Error('WDT_POINTS_INVALID');
}

// Reuse the approved physical components only. A points price can be set
// independently of the cash price. Neither constitutes an ERP cash tender.
function lines(row:Request,approval:string) {
  const sku=approvedV4Mapping(approval)?.[row.sku_code], offer=sku?.offer;
  const {quantity:n,item_snapshot:item}=row;
  requirePoints(sku && offer && offer.productCode===row.product_code && offer.unitPriceCents===item.cashPriceCents
    && Number.isInteger(n) && n>=1 && n<=99 && Number.isSafeInteger(item.unitPoints) && item.unitPoints>0
    && Number.isSafeInteger(row.points_cost) && item.unitPoints*n===row.points_cost);
  const tid=pointsWarehouseTid(row.id);
  requirePoints(wdtPointsNumber.test(tid));
  const parts=[{...sku,name:offer.primaryName,quantity:offer.primaryUnits??1},...offer.parts];
  requirePoints(new Set(parts.map(p=>p.specNo)).size===parts.length);
  const order_list:WdtTrade['order_list']=parts.map((p,index)=>({
    oid:tid+'-'+(index+1),goods_id:p.goodsId,spec_id:p.specId,spec_no:p.specNo,goods_name:p.name,
    num:n*p.quantity,status:30,refund_status:0,price:'0.00',adjust_amount:'0.00',discount:'0.00',share_discount:'0.00'
  }));
  return {tid,order_list};
}

export function buildWdtPointsTrade(row:Request,address:AddressPayload,approval:string):WdtTrade {
  const {tid,order_list}=lines(row,approval);
  const time=wdtBeijingTime(row.created_at);
  launchFulfillmentPolicy(address);
  // As for approved samples, Y requires a settled zero-due header for release.
  // No commerce order, WeChat payment, shipping registration or commission.
  return {tid,trade_status:30,pay_status:2,delivery_term:1,trade_time:time,pay_time:time,
    buyer_nick:'CISME-'+tid,...wdtReceiver(address),post_amount:'0.00',cod_amount:'0.00',paid:'0.00',order_list};
}

function check(row:Redemption,cfg:WdtOrdersConfig,claimed=true):WdtTradeCheck {
  requirePoints(isPointsWarehouseBinding(row,cfg.scope,cfg.startAt));
  const marker=row.item_snapshot.wdt;
  requirePoints(marker.productCode===row.product_code && marker.skuCode===row.sku_code);
  // Drain mode may no longer carry a live export approval. Compare the exact
  // committed OIDs, quantities and spec numbers against the original recipe.
  const {tid,order_list}=lines(row,claimed?wdtV4PairKitSha256:cfg.approvedKitSha256??'');
  const expected={tid,paid:'0.00',order_list:order_list.map(({oid,spec_no,num})=>({oid,spec_no,num}))};
  requirePoints(tid===marker.tid && (!cfg.orderNumbers || cfg.orderNumbers.includes(tid)) &&
    (claimed?isDeepStrictEqual(marker.expected,expected):marker.expected===undefined));
  return expected;
}

const bound=`g.created_at>=$1 AND g.item_snapshot @> '{"wdt":{"v":1}}'
  AND g.item_snapshot#>>'{wdt,scope}'=$2 AND ($3::text[] IS NULL OR g.item_snapshot#>>'{wdt,tid}'=ANY($3))
  AND g.item_snapshot#>>'{wdt,tid}'='CP'||upper(replace(g.id::text,'-',''))`;
const queued=`g.state='placed' AND g.item_snapshot#>>'{wdt,state}'='queued'
  AND g.tracking_number IS NULL AND g.carrier_code IS NULL AND g.carrier_name IS NULL
  AND EXISTS(SELECT FROM commerce_wdt_route WHERE active AND start_at=$1 AND scope=$2)`;
const pending=`g.state='placed' AND g.item_snapshot#>>'{wdt,state}' IN ('sending','accepted','unknown','matched','conflict')`;
const catalog=`FROM member_points_redemption g JOIN catalog_sku s ON s.id=g.sku_id
  JOIN catalog_product p ON p.id=s.product_id`;
const read=`SELECT g.*,s.code AS sku_code,p.code AS product_code ${catalog} WHERE ${bound}`;
const delayed=`(g.item_snapshot#>>'{wdt,nextCheckAt}' IS NULL OR g.item_snapshot#>>'{wdt,nextCheckAt}'<=$4)`;
const patch=`item_snapshot=jsonb_set(item_snapshot,'{wdt}',(item_snapshot->'wdt')||$2::jsonb)`;

export class WdtPointsOrders {
  constructor(private pool:pg.Pool,private cfg:WdtOrdersConfig,private call:WdtCall,
    private authority:AuthorityService,private addresses:DeliveryAddressService) {}

  private params(){return [this.cfg.startAt,this.cfg.scope,this.cfg.orderNumbers??null];}

  // A short read lease lets a malformed or temporarily unavailable record move
  // behind other redemptions. A queued lease never bars a member cancellation.
  private async take(initial:boolean) {
    const now=new Date(), nextCheckAt=new Date(+now+300_000).toISOString();
    const result=await this.pool.query<Redemption>(`WITH candidate AS (
      SELECT g.id,s.code AS sku_code,p.code AS product_code ${catalog}
      WHERE ${bound} AND ${initial?queued:pending} AND ${delayed}
      ORDER BY g.item_snapshot#>>'{wdt,nextCheckAt}' NULLS FIRST,g.created_at,g.id LIMIT 1 FOR UPDATE OF g SKIP LOCKED)
      UPDATE member_points_redemption g SET item_snapshot=jsonb_set(item_snapshot,'{wdt,nextCheckAt}',to_jsonb($5::text))
      FROM candidate c WHERE c.id=g.id RETURNING g.id,g.sku_id,g.created_at,g.quantity,g.points_cost,g.item_snapshot,
      c.sku_code,c.product_code`,[...this.params(),now.toISOString(),nextCheckAt]);
    return result.rows[0];
  }

  async exportNext(){
    const {pool,cfg,call}=this;
    const approval=cfg.approvedKitSha256;
    if(!cfg.warehouseId||!approvedV4Mapping(approval)||!approval)return false;
    const candidate=await this.take(true);
    if(!candidate)return false;
    const expected=check(candidate,cfg,false);
    requirePoints(approvedV4Mapping(approval)?.[candidate.sku_code]?.offer);
    // Existing ERP orders must never be overwritten or adopted automatically.
    const prior=await queryWdtTrade(call,cfg.shopId,expected,cfg.warehouseNo);
    const trade=await transaction(pool,async db=>{
      await this.authority.requireWithClient(db,cfg.actorId,'commerce.fulfillment.manage');
      const row=(await db.query<Redemption>(`${read} AND ${queued} AND g.id=$4 FOR UPDATE OF g SKIP LOCKED`,
        [...this.params(),candidate.id])).rows[0];
      if(!row)return;
      requirePoints(isDeepStrictEqual(check(row,cfg,false),expected));
      if(prior!=='missing'){
        // No expected check means this collision cannot be reconciled as ours.
        await db.query(`UPDATE member_points_redemption SET ${patch} WHERE id=$1`,[row.id,{state:'conflict'}]);
        return 'collision';
      }
      const spent=await db.query(`SELECT FROM member_points_redemption g WHERE g.id=$1
        AND EXISTS(SELECT FROM member_points_redemption_event e WHERE e.redemption_id=g.id AND e.action='redeem'
          AND e.actor_member_id=g.member_id AND e.request_sha256=g.request_sha256)
        AND g.points_cost=(SELECT sum(a.amount) FROM member_points_gift_allocation a
          WHERE a.redemption_id=g.id AND NOT a.returned)`,[row.id]);
      requirePoints(spent.rowCount);
      const address=this.addresses.openOrderSnapshot(row.member_id,row.id,row.encrypted_address,row.address_hmac,row.key_version);
      const value=buildWdtPointsTrade(row,address,approval);
      await db.query(`UPDATE member_points_redemption SET ${patch} WHERE id=$1`,[row.id,{
        state:'sending',expected,actorId:cfg.actorId,approvalReference:cfg.approvalReference,
        nextCheckAt:new Date(Date.now()+60_000).toISOString()
      }]);
      return value;
    },'SERIALIZABLE');
    if(!trade)return false;
    if(trade==='collision')throw new Error('WDT_POINTS_COLLISION');
    // No network writes inside a transaction. The committed intent excludes
    // manual dispatch/cancellation and is never returned to the send queue.
    let state='unknown';
    try{
      await pushWdtTrade(call,cfg.shopId,trade);
      state='accepted';
    }finally{
      await pool.query(`UPDATE member_points_redemption SET ${patch}
        WHERE id=$1 AND state='placed' AND item_snapshot#>>'{wdt,state}'='sending'`,
        [candidate.id,{state,nextCheckAt:new Date().toISOString()}]);
    }
    return true;
  }

  async reconcileOne(){
    const {cfg}=this;
    if(!cfg.warehouseId)return false;
    const row=await this.take(false);
    if(!row)return false;
    const expected=check(row,cfg);
    let direct:WdtShipment|undefined;
    const remote=await queryWdtTrade(this.call,cfg.shopId,expected,cfg.warehouseNo,undefined,false,
      {warehouseId:cfg.warehouseId,onShipped:value=>{direct=value;}});
    if(remote==='shipped'){
      if(!direct||!await this.receive(direct))throw new Error('WDT_POINTS_SHIPMENT_REVIEW');
    }else{
      const state=remote==='missing'?'unknown':remote==='matched'?'matched':'conflict';
      await this.pool.query(`UPDATE member_points_redemption SET ${patch}
        WHERE id=$1 AND state='placed' AND item_snapshot#>>'{wdt,state}'=$3`,
        [row.id,{state},row.item_snapshot.wdt.state]);
      if(state!=='matched')throw new Error('WDT_POINTS_REVIEW_REQUIRED');
    }
    return true;
  }

  async receive(item:WdtShipment) {
    const {pool,cfg}=this;
    const carrier=cfg.carriers[item.logisticsType];
    if(!cfg.warehouseId||!wdtPointsNumber.test(item.tid)||item.shopId!==cfg.shopId||
      !carrier||carrier.erpName!==item.logisticsName||!/^[1-9]\d{0,19}$/.test(item.tradeId)||
      (!/^[1-9]\d{0,19}$/.test(item.recId)&&item.recId!=='T'+item.tradeId))return false;
    const query=`${read} AND g.item_snapshot#>>'{wdt,tid}'=$4 AND (${pending}
      OR g.state IN ('shipped','received','return_requested','returned') AND g.item_snapshot#>>'{wdt,state}'='shipped')`;
    const params=[...this.params(),item.tid];
    const r=(await pool.query<Redemption>(query,params)).rows[0];
    if(!r||!r.item_snapshot.wdt.expected||Date.parse(item.shippedAt)<Math.floor(+r.created_at/1000)*1000)return false;
    const expected=check(r,cfg);
    if(item.oids.length!==expected.order_list.length||!expected.order_list.every(l=>item.oids.includes(l.oid)))return false;
    const parcel=deliveryParcel({carrierCode:carrier.code,carrierName:carrier.name,trackingNumber:item.trackingNumber},
      {requireCode:true,trackingLimit:64,problem:'WDT_INVALID_PARCEL'});
    if(parcel.trackingNumber!==item.trackingNumber||parcel.carrierCode!==carrier.code||parcel.carrierName!==carrier.name||
      await queryWdtTrade(this.call,cfg.shopId,expected,cfg.warehouseNo,item,false,{warehouseId:cfg.warehouseId})!=='shipped')
      return false;
    return transaction(pool,async db=>{
      await this.authority.requireWithClient(db,cfg.actorId,'commerce.fulfillment.manage');
      // JSON reservations don't have commerce_wdt_trade's unique receipt key.
      // Serialize the small commit section across workers in this shop.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['wdt-points-ship:'+cfg.scope]);
      const row=(await db.query<Redemption>(query+' FOR UPDATE OF g',params)).rows[0];
      if(!row||!isDeepStrictEqual(check(row,cfg),expected))return false;
      const marker=row.item_snapshot.wdt;
      const replay=marker.state==='shipped';
      if(replay && (marker.tradeId!==item.tradeId||marker.shippedAt!==item.shippedAt||
        marker.logisticsType!==item.logisticsType||row.carrier_name!==carrier.name||row.carrier_code!==carrier.code||
        row.tracking_number!==item.trackingNumber))return false;
      if(!replay && (row.tracking_number||row.carrier_code||row.carrier_name))return false;
      const direct='T'+item.tradeId;
      if(replay && marker.recId!==direct && (!marker.recId||!/^[1-9]\d{0,19}$/.test(marker.recId)||
        (marker.recId!==item.recId && item.recId!==direct)))return false;
      const duplicate=await db.query(`SELECT FROM member_points_redemption g WHERE g.id<>$1 AND
        (g.tracking_number=$2 OR (g.item_snapshot#>>'{wdt,scope}'=$3 AND
        (g.item_snapshot#>>'{wdt,recId}'=$4 OR g.item_snapshot#>>'{wdt,tradeId}'=$5)))
        UNION ALL SELECT FROM commerce_wdt_trade WHERE scope=$3 AND logistics_rec_id IN ($4,$6)`,
        [row.id,item.trackingNumber,cfg.scope,item.recId,item.tradeId,direct]);
      if(duplicate.rowCount)return false;
      if(replay){
        if(marker.recId===direct&&item.recId!==direct)
          await db.query(`UPDATE member_points_redemption SET ${patch} WHERE id=$1`,[row.id,{recId:item.recId}]);
        return true;
      }
      const receipt={state:'shipped',recId:item.recId,tradeId:item.tradeId,shippedAt:item.shippedAt,logisticsType:item.logisticsType};
      await db.query(`UPDATE member_points_redemption SET ${patch},state='shipped',version=version+1,
        carrier_name=$3,carrier_code=$4,tracking_number=$5,updated_at=clock_timestamp() WHERE id=$1`,
        [row.id,receipt,carrier.name,carrier.code,item.trackingNumber]);
      const digest=createHash('sha256').update(JSON.stringify([expected,receipt,parcel])).digest('hex');
      await db.query(`INSERT INTO member_points_redemption_event
        (redemption_id,action,operation_id,actor_member_id,request_sha256,reason,occurred_at)
        VALUES($1,'ship',$2,$3,$4,'云仓整单发货',clock_timestamp())`,
        [row.id,'wdt/points/'+item.tid,cfg.actorId,digest]);
      return true;
    });
  }
}
