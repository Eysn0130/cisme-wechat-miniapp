import { createHash } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '@cisme/domain';
import { transaction } from '../../api/src/db.js';
import type { AuthorityService } from '../../api/src/authority.js';
import { AftersaleService } from '../../api/src/aftersale.js';
import type { DeliveryAddressService } from '../../api/src/deliveryAddress.js';
import type { OrderFulfillmentService } from '../../api/src/orderFulfillment.js';
import { shipmentAftersaleHold, shipmentRefundHold } from '../../api/src/fulfillmentPolicy.js';
import { OperationBudget, runWithOperationBudget } from '../../api/src/operationBudget.js';
import { shippingPayment } from '../../api/src/shippingPayment.js';
import type { ShippingBinding } from '../../api/src/wechatOrderShipping.js';
import { buildWdtTrade, pushWdtTrade, queryWdtTrade, type WdtTradeCheck } from './wangdianTrade.js';
import { cismeWdtMapping, approvedV4Mapping } from './wangdianProducts.js';
import type { WdtCall } from './wangdianClient.js';
import {queryWdtParcelHistory} from './wangdianParcel.js';
import {originalTrade,originalAftersale} from './wangdianOriginal.js';
import type { WdtShipment } from './wangdianSync.js';
import { loadWdtAftersales, pushWdtAftersale, queryWdtReturn } from './wangdianAftersale.js';

export type WdtOrdersConfig = {
  scope: string; actorId: string; shopId: string; warehouseNo: string; startAt: string;
  appId: string; merchantId: string; approvalReference: string;
  carriers: Record<string, { erpName: string; code: string; name: string }>;
  orderNumbers?: string[]; warehouseId?:string; shopName?:string; shopNo?:string; warehouseName?:string;
  rawTradeQuery?:boolean; rawRefundQuery?:boolean; approvedKitSha256?:string;
};

const eligible = `o.status='paid' AND o.transaction_source_kind='verified_commerce'
  AND o.created_at >= $1 AND o.paid_at >= $1
  AND EXISTS(SELECT FROM commerce_wdt_route r WHERE r.active AND r.start_at=$1 AND r.scope=$3)
  AND ($2::text[] IS NULL OR o.order_number=ANY($2::text[]))
  AND NOT (${shipmentRefundHold}) AND NOT (${shipmentAftersaleHold})
  AND NOT EXISTS (SELECT FROM commerce_shipment WHERE order_id=o.id)
  AND NOT EXISTS (SELECT FROM commerce_shipping_sync WHERE order_id=o.id)
  AND NOT EXISTS (SELECT FROM commerce_wdt_trade WHERE order_id=o.id)
  AND NOT EXISTS (SELECT FROM commerce_wdt_review WHERE order_id=o.id
    AND (external_order OR next_check_at>clock_timestamp()))`;

type Journal = {order_id:string; state:string; expected:WdtTradeCheck; version:number; logistics_rec_id:string|null};
type Candidate = {id:string; order_number:string; member_id:string};
export type WdtShippingCheck = (binding:ShippingBinding)=>Promise<void>;

export class WdtOrders {
  constructor(private pool: pg.Pool, private cfg: WdtOrdersConfig, private call: WdtCall,
    private authority: AuthorityService, private addresses: DeliveryAddressService,
    private service: Pick<OrderFulfillmentService,'dispatch'|'warehouseParcel'>,
    private verifyShipping?: WdtShippingCheck) {}

  // Scan only orders created after the switch. A paid legacy order may already
  // have been handed to the warehouse manually under another reference.
  async exportNext() {
    const {pool,cfg} = this;
    const params = [cfg.startAt, cfg.orderNumbers ?? null,cfg.scope];
    const candidates = (await pool.query<Candidate>(`SELECT o.id,o.order_number,o.member_id FROM commerce_order o
      WHERE ${eligible} ORDER BY o.paid_at,o.id LIMIT 10`, params)).rows;
    let deferred:unknown;
    // Bound the additional wait for WeChat in a pass, so a provider outage
    // cannot starve the separate shipment, return and points lanes.
    const deadline=performance.now()+15_000;
    for (const candidate of candidates) {
      if(performance.now()>=deadline)break;
      try {
        if(await this.exportCandidate(candidate,deadline))return true;
      } catch(error) {
        deferred=error;
        const exists=error instanceof DomainError && error.code==='WDT_ORDER_EXISTS';
        // Only preflight failures may be retried. Journalled sends are always
        // reconciled by the original order number, even if the POST timed out.
        await transaction(pool,async db=>{
          const own=await db.query(`SELECT o.id FROM commerce_order o WHERE ${eligible} AND o.id=$4
            FOR UPDATE OF o`,[...params,candidate.id]);
          if(own.rowCount)await db.query(`INSERT INTO commerce_wdt_review(order_id,reason,external_order,next_check_at)
            VALUES($1,$2,$3,clock_timestamp()+interval '5 minutes') ON CONFLICT(order_id) DO UPDATE SET
              reason=excluded.reason,external_order=excluded.external_order,next_check_at=excluded.next_check_at`,
            [candidate.id,error instanceof DomainError?error.code:'WDT_PREFLIGHT_FAILED',exists]);
        },'SERIALIZABLE');
      }
    }
    if(deferred)throw deferred;
    return false;
  }

  private async checkPayment(candidate:Candidate,deadline:number) {
    const {pool,cfg,verifyShipping}=this;
    if(!verifyShipping)throw new DomainError('WDT_WECHAT_CHECK_REQUIRED','微信发货查询未配置',503);
    await this.authority.require(cfg.actorId,'commerce.fulfillment.manage');
    const payment=await shippingPayment(pool,{orderId:candidate.id},cfg.appId,cfg.merchantId);
    if(!payment||payment.owner!==candidate.member_id||payment.binding.merchantOrderNumber!==candidate.order_number)
      throw new Error('WDT_PAYMENT_UNVERIFIED');
    // Never hold a transaction or reserve a send while the order is missing
    // from WeChat. A late read may finish, but cannot initiate any export.
    const snapshot=JSON.stringify(payment);
    const budget=new OperationBudget(Math.max(1,Math.min(5_000,deadline-performance.now())));
    try {
      budget.check();
      await Promise.race([
        runWithOperationBudget(budget,()=>verifyShipping(payment.binding)),
        new Promise<never>((_,reject)=>budget.signal.addEventListener('abort',()=>reject(budget.signal.reason),{once:true}))
      ]);
      budget.check();
    } catch(error) {
      if(error instanceof DomainError && /^WECHAT_[A-Z0-9_]{1,56}$/.test(error.code))throw error;
      throw new DomainError('WDT_WECHAT_CHECK_UNAVAILABLE','微信发货查询暂不可用',503);
    } finally {budget.dispose();}
    return snapshot;
  }

  private async exportCandidate(candidate:Candidate,deadline:number) {
      const {pool,cfg}=this;
      const params=[cfg.startAt,cfg.orderNumbers??null,cfg.scope];
      const checkedPayment=await this.checkPayment(candidate,deadline);
      // Check the external ID before exporting personal data. Never overwrite
      // an existing platform order, including one created by an operator.
      const prior = await this.call('trade_query',{shop_id:cfg.shopId,src_tid:candidate.order_number});
      if ((prior.code!==0 && prior.code!=='0') || prior.message ||
          (prior.error_count!=null && Number(prior.error_count)!==0))throw new Error('WDT_QUERY_FAILED');
      if (prior.errors!=null&&(!Array.isArray(prior.errors)||prior.errors.length))throw new Error('WDT_QUERY_FAILED');
      const zero=prior.total_count===0||prior.total_count==='0';
      if(Array.isArray(prior.trades)&&prior.trades.length)
        throw new DomainError('WDT_ORDER_EXISTS','请核对云仓已有订单',409);
      if(!(zero&&prior.trades===null&&prior.message==='' ||
        Array.isArray(prior.trades)&&!prior.trades.length&&(zero||prior.total_count===undefined)))
        throw new Error('WDT_QUERY_AMBIGUOUS');
      if(cfg.rawTradeQuery===true){
        if(!cfg.shopNo)throw new Error('WDT_SHOP_MISMATCH');
        const raw=await originalTrade(this.call,{shopId:cfg.shopId,shopNo:cfg.shopNo},candidate.order_number);
        if(raw==='exists')throw new DomainError('WDT_ORDER_EXISTS','云仓已有此订单',409);
        if(raw!=='missing')throw new Error('WDT_QUERY_AMBIGUOUS');
      }
      const trade = await transaction(pool, async db => {
        await this.authority.requireWithClient(db,cfg.actorId,'commerce.fulfillment.manage');
        const order = (await db.query(`SELECT o.*,a.encrypted_payload,a.payload_hmac,a.key_version FROM commerce_order o
          JOIN commerce_order_address a ON a.order_id=o.id WHERE ${eligible} AND o.id=$4
          FOR UPDATE OF o SKIP LOCKED`, [...params,candidate.id])).rows[0];
        if (!order) return;
        const payment = await shippingPayment(db,{orderId:order.id},cfg.appId,cfg.merchantId);
        if (!payment || payment.owner!==order.member_id || JSON.stringify(payment)!==checkedPayment)
          throw new Error('WDT_PAYMENT_UNVERIFIED');
        const lines = (await db.query('SELECT * FROM commerce_order_line WHERE order_id=$1 ORDER BY line_number',[order.id])).rows;
        const address = this.addresses.openOrderSnapshot(order.member_id,order.id,order.encrypted_payload,order.payload_hmac,order.key_version);
        const mapping=approvedV4Mapping(cfg.approvedKitSha256)??cismeWdtMapping;
        const value = buildWdtTrade(order,lines,address,mapping,payment.binding);
        const expected: WdtTradeCheck = {tid:value.tid,paid:value.paid,
          order_list:value.order_list.map(({oid,spec_no,num})=>({oid,spec_no,num}))};
        // Only the owner of the committed intent may transmit once. A crash
        // at either side of the HTTP boundary is recovered by query, not POST.
        const claimed = await db.query(`INSERT INTO commerce_wdt_trade(order_id,scope,actor_id,approval_reference,
          expected,state,next_check_at) VALUES($1,$2,$3,$4,$5,'sending',clock_timestamp()+interval '1 minute')
          ON CONFLICT DO NOTHING`,[order.id,cfg.scope,cfg.actorId,cfg.approvalReference,expected]);
        if (claimed.rowCount) {
          await db.query('DELETE FROM commerce_wdt_review WHERE order_id=$1 AND NOT external_order',[order.id]);
          return value;
        }
      },'SERIALIZABLE');
      if (!trade) return false;
      let state='unknown';
      try {
        // The previous transaction has completed. A refund arriving before
        // the first network attempt takes priority. No I/O has occurred yet.
        const suppressed=await transaction(pool,async db=>{
          await db.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[candidate.id]);
          const held=(await db.query(`SELECT FROM commerce_order o WHERE o.id=$1
            AND (o.status<>'paid' OR (${shipmentAftersaleHold}) OR (${shipmentRefundHold}))`,[candidate.id])).rowCount;
          if(!held)return false;
          await db.query("DELETE FROM commerce_wdt_trade WHERE order_id=$1 AND state='sending'",[candidate.id]);
          return true;
        },'SERIALIZABLE');
        if(suppressed)return false;
        await pushWdtTrade(this.call,cfg.shopId,trade);
        state='accepted';
      } finally {
        await pool.query(`UPDATE commerce_wdt_trade SET state=$2,updated_at=clock_timestamp(),
          next_check_at=clock_timestamp()+interval '5 seconds' WHERE order_id=$1 AND state='sending'`,[candidate.id,state]);
      }
      return true;
  }

  async reconcileOne() {
    const {pool,cfg}=this;
    const row=(await pool.query<Journal>(`UPDATE commerce_wdt_trade SET next_check_at=clock_timestamp()+interval '5 minutes'
      WHERE order_id=(SELECT w.order_id FROM commerce_wdt_trade w WHERE scope=$1
        AND state IN ('sending','unknown','accepted','matched','cancelled','conflict')
        AND next_check_at<=clock_timestamp() ORDER BY next_check_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`,[cfg.scope])).rows[0];
    if(!row)return false;
    const pending=await pool.query(`SELECT 1 FROM commerce_wdt_aftersale a
      JOIN commerce_aftersale_case c ON c.id=a.case_id WHERE c.order_id=$1 AND a.state='accepted'
      AND a.erp_status IN (2,3,4) AND NOT EXISTS (SELECT FROM commerce_wdt_aftersale newer
        WHERE newer.case_id=a.case_id AND newer.state='accepted'
          AND (newer.case_version,newer.erp_status)>(a.case_version,a.erp_status)) LIMIT 1`,[row.order_id]);
    let direct:WdtShipment|undefined;
    const state=await queryWdtTrade(this.call,cfg.shopId,row.expected,cfg.warehouseNo,undefined,!!pending.rowCount,
      cfg.warehouseId ? {warehouseId:cfg.warehouseId,onShipped:value=>{direct=value;}} : undefined);
    let next=state==='missing'?'unknown':state==='shipped'?'matched':state==='refund_hold'?'conflict':state;
    if(state==='missing'&&cfg.rawTradeQuery===true&&cfg.shopNo&&['sending','unknown','accepted'].includes(row.state)){
      const raw=await originalTrade(this.call,{shopId:cfg.shopId,shopNo:cfg.shopNo},row.expected.tid,row.expected);
      if(raw==='accepted'||raw==='conflict')next=raw;
    }
    await pool.query(`UPDATE commerce_wdt_trade SET state=$2,updated_at=clock_timestamp()
      WHERE order_id=$1 AND state=$3`,[row.order_id,next,row.state]);
    // Some stores clear the sync queue independently. Direct recovery uses
    // the same carrier, parcel and cancellation checks; never ACK a trade ID.
    if(state==='shipped' && direct && !await this.receive(direct))throw new Error('WDT_SHIPMENT_REVIEW');
    if(next==='unknown'||next==='conflict'||next==='cancelled')throw new Error('WDT_REVIEW_REQUIRED');
    return true;
  }

  // State 5 is ERP cancellation only. Release the refund hold only after
  // receiving an independent warehouse interception reference for this order.
  async confirmIntercept(tid:string,reference:string){
    const {pool,cfg}=this;
    const row=(await pool.query<Journal>(`SELECT w.* FROM commerce_wdt_trade w JOIN commerce_order o ON o.id=w.order_id
      WHERE w.scope=$1 AND o.order_number=$2 AND w.state='cancelled'`,[cfg.scope,tid])).rows[0];
    if(!row||row.expected.tid!==tid||!reference||
      await queryWdtTrade(this.call,cfg.shopId,row.expected,cfg.warehouseNo)!=='cancelled')return;
    await transaction(pool,async db=>{
      await this.authority.requireWithClient(db,cfg.actorId,'commerce.fulfillment.manage');
      await db.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[row.order_id]);
      await this.authority.requireWithClient(db,cfg.actorId,'commerce.aftersale.review');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['wdt-intercept:'+reference]);
      const changed=await db.query(`UPDATE commerce_wdt_trade SET state='intercepted',intercept_reference=$2,updated_at=clock_timestamp()
        WHERE order_id=$1 AND state='cancelled' AND NOT EXISTS(SELECT FROM commerce_shipment WHERE order_id=$1)
          AND NOT EXISTS(SELECT FROM commerce_wdt_trade WHERE intercept_reference=$2)
          AND EXISTS(SELECT FROM commerce_aftersale_case c JOIN commerce_wdt_aftersale a ON a.case_id=c.id
            WHERE c.order_id=$1 AND a.state='accepted' AND a.erp_status=2 AND c.state NOT IN ('cancelled','rejected'))`,
        [row.order_id,reference]);
      if(!changed.rowCount)throw new Error('WDT_INTERCEPT_CONFLICT');
      await db.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,trace_id)
        VALUES($1,'commerce.warehouse.intercept','commerce_order',$2,'WDT_INTERCEPT_CONFIRMED',$3)`,
        ['member:'+cfg.actorId,row.order_id,cfg.approvalReference]);
    });
  }

  async receive(item:WdtShipment) {
    const {pool,cfg}=this;
    if(item.shopId!==cfg.shopId)return false;
    const row=(await pool.query<Journal>(`SELECT w.*,o.version FROM commerce_order o JOIN commerce_wdt_trade w ON w.order_id=o.id
      WHERE o.order_number=$1 AND w.scope=$2 AND o.status='paid'`,[item.tid,cfg.scope])).rows[0];
    const carrier=cfg.carriers[item.logisticsType];
    if(!row || !carrier || carrier.erpName!==item.logisticsName ||
        row.expected.tid!==item.tid || row.expected.order_list.length!==item.oids.length ||
        !row.expected.order_list.every(line=>item.oids.includes(line.oid)))return false;
    if(await queryWdtTrade(this.call,cfg.shopId,row.expected,cfg.warehouseNo,item,false,
      cfg.warehouseId?{warehouseId:cfg.warehouseId}:undefined)!=='shipped')return false;
    if(row.state==='shipped'){
      const verified=await this.service.warehouseParcel(cfg.actorId,row.order_id,cfg.scope);
      return !!verified&&(verified.recId===item.recId||verified.recId==='T'+item.tradeId)&&verified.trackingNumber===item.trackingNumber
        &&verified.carrierName===carrier.name&&verified.carrierCode===carrier.code&&verified.shippedAt===item.shippedAt;
    }
    const key='wdt:'+createHash('sha256').update(cfg.scope+':'+item.recId).digest('hex');
    await this.service.dispatch(cfg.actorId,row.order_id,key,{
      carrierCode:carrier.code,carrierName:carrier.name,trackingNumber:item.trackingNumber,
      shippedAt:item.shippedAt,evidenceReference:key,expectedOrderVersion:row.version
    },{scope:cfg.scope,recId:item.recId});
    return true;
  }

  async checkRecentParcel(){
    const {pool,cfg}=this;
    if(!cfg.warehouseId)return false;
    const row=(await pool.query<Journal>(`UPDATE commerce_wdt_trade SET next_check_at=clock_timestamp()+interval '1 hour'
      WHERE order_id=(SELECT w.order_id FROM commerce_wdt_trade w JOIN commerce_shipment s ON s.order_id=w.order_id
        WHERE scope=$1 AND state='shipped' AND s.shipped_at>clock_timestamp()-interval '72 hours'
        AND next_check_at<=clock_timestamp() ORDER BY next_check_at LIMIT 1 FOR UPDATE OF w SKIP LOCKED)
      RETURNING *`,[cfg.scope])).rows[0];
    if(!row)return false;
    const parcel=await this.service.warehouseParcel(cfg.actorId,row.order_id,cfg.scope);
    if(!parcel)return true; // corrections stay under operator control
    const result=await queryWdtParcelHistory(this.call,{warehouseId:cfg.warehouseId,shopId:cfg.shopId,
      warehouseNo:cfg.warehouseNo},row.expected,parcel.trackingNumber,parcel.shippedAt);
    if(result!=='clear'){
      const recorded=await transaction(pool,async db=>{
        await db.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[row.order_id]);
        const shipment=(await db.query(`SELECT id FROM commerce_shipment WHERE order_id=$1 FOR UPDATE`,[row.order_id])).rows[0];
        // A correction can commit between the external lookup and this lock.
        // Never attach that historical result to the replacement parcel.
        if(!shipment||(await db.query('SELECT 1 FROM commerce_shipment_correction WHERE shipment_id=$1',[shipment.id])).rowCount)
          return false;
        await db.query(`INSERT INTO commerce_wdt_review(order_id,reason,external_order,next_check_at)
          VALUES($1,$2,false,clock_timestamp()+interval '1 hour')
          ON CONFLICT(order_id) DO UPDATE SET reason=excluded.reason,next_check_at=excluded.next_check_at
          WHERE NOT commerce_wdt_review.external_order`,
          [row.order_id,'WDT_PARCEL_'+result.toUpperCase()]);
        return true;
      });
      if(!recorded)return true;
      throw new DomainError('WDT_PARCEL_REVIEW','请核查云仓撤销或异常运单',409);
    }
    return true;
  }

  async syncAftersales() {
    const {cfg,pool}=this;
    await this.authority.require(cfg.actorId,'commerce.aftersale.review');
    const rows=(await pool.query<Journal>(`WITH batch AS (
      SELECT w.order_id FROM commerce_wdt_trade w WHERE scope=$1 AND (state IN ('matched','shipped','intercepted','cancelled')
        OR (state='conflict' AND EXISTS(SELECT FROM commerce_aftersale_case c JOIN commerce_wdt_aftersale a ON a.case_id=c.id
          WHERE c.order_id=w.order_id AND c.state IN ('cancelled','rejected') AND a.state='accepted'
          AND a.erp_status IN (2,3,4) AND a.case_version<c.version)))
      AND EXISTS (SELECT FROM commerce_aftersale_case c WHERE c.order_id=w.order_id)
      ORDER BY w.aftersale_check_at NULLS FIRST,w.order_id LIMIT 40 FOR UPDATE SKIP LOCKED
    ) UPDATE commerce_wdt_trade w SET aftersale_check_at=clock_timestamp()
      FROM batch WHERE batch.order_id=w.order_id RETURNING w.order_id,w.expected,w.state`,[cfg.scope])).rows;
    let failed=false;
    for(const row of rows) {
      try {
        await this.syncCases(row);
      }catch{failed=true;}
    }
    if(failed)throw new Error('WDT_AFTERSALE_REVIEW');
  }

  private async syncCases(row:Journal){
    const {cfg,pool}=this;
      if(!cfg.shopNo)throw new Error('WDT_SHOP_MISMATCH');
      for(const item of await loadWdtAftersales(pool,cfg.shopId,row.order_id,row.expected)) {
        const previous=(await pool.query(`SELECT a.*,a.updated_at<clock_timestamp()-interval '1 minute' AS recoverable,EXISTS(
          SELECT FROM commerce_aftersale_event e JOIN commerce_aftersale_case c ON c.id=e.case_id
          WHERE e.case_id=a.case_id AND e.action='approve_refund_without_return'
            AND e.case_version>a.case_version AND c.kind='return_refund' AND c.return_tracking IS NULL
        ) AS changed_to_refund_only FROM commerce_wdt_aftersale a WHERE a.case_id=$1
          ORDER BY a.case_version DESC,a.erp_status DESC LIMIT 1`,[item.caseId])).rows[0];
        if(previous && previous.state!=='accepted'){
          // Reconcile a lost ACK on the exact submitted version only. A
          // different claim or an absent record never permits a second POST.
          if(!cfg.rawRefundQuery||!previous.recoverable||previous.case_version!==item.version||previous.erp_status!==item.status||
            !await originalAftersale(this.call,{shopId:cfg.shopId,shopNo:cfg.shopNo},item))
            throw new Error('WDT_AFTERSALE_UNKNOWN');
          await pool.query(`UPDATE commerce_wdt_aftersale SET state='accepted',updated_at=clock_timestamp()
            WHERE case_id=$1 AND case_version=$2 AND erp_status=$3 AND state IN ('sending','unknown')
            AND updated_at<clock_timestamp()-interval '1 minute'`,[item.caseId,item.version,item.status]);
          continue;
        }
        if(row.state==='conflict'){
          if(!previous || ![2,3,4].includes(previous.erp_status) || ![1,7].includes(item.status) ||
            previous.case_version>=item.version)continue;
          const status=await queryWdtTrade(this.call,cfg.shopId,row.expected,cfg.warehouseNo,undefined,true);
          if(status!=='refund_hold' && status!=='matched' && status!=='cancelled')throw new Error('WDT_AFTERSALE_CONFLICT');
        }
        if(!previous && (row.state==='cancelled'||row.state==='intercepted'))continue;
        if(!previous && [1,7].includes(item.status))continue;
        if(previous && (previous.case_version>item.version || previous.erp_status===5 && item.status!==5))continue;
        // Once a return is in transit, both its lines and waybill are
        // immutable. Receipt, inspection and approval all map to Y status 4.
        // Reuse the accepted journal entry without re-posting the same body.
        // Requests for more information do not change Y status 2. The
        // exception is a physical return changed to a refund without return.
        const same=previous?.erp_status===item.status &&
          (previous.case_version===item.version || item.type===2 && [3,4].includes(item.status) ||
            item.status===2 && !(item.type===4 && previous.changed_to_refund_only));
        const receiptVersion:number=same?previous.case_version:item.version;
        const args=[item.caseId,receiptVersion,item.status];
        if(!same) {
          const claimed=await pool.query(`INSERT INTO commerce_wdt_aftersale(case_id,case_version,erp_status,state)
            SELECT id,version,$3,'sending' FROM commerce_aftersale_case WHERE id=$1 AND version=$2
            AND NOT EXISTS(SELECT FROM commerce_wdt_aftersale a WHERE a.case_id=$1 AND a.state<>'accepted')
            ON CONFLICT DO NOTHING`,args);
          if(!claimed.rowCount)continue;
          let state='unknown';
          try {
            await pushWdtAftersale(this.call,item,cfg.shopNo);
            state='accepted';
          } finally {
            await pool.query(`UPDATE commerce_wdt_aftersale SET state=$4,updated_at=clock_timestamp()
              WHERE case_id=$1 AND case_version=$2 AND erp_status=$3 AND state='sending'`,[...args,state]);
          }
        }
        if(item.type===2 && [4,5].includes(item.status)) {
          let receipt=same?previous.receipt:null;
          if(receipt!=='received'){
            if(!cfg.warehouseId)throw new Error('WDT_WAREHOUSE_MISMATCH');
            receipt=await queryWdtReturn(this.call,item,{warehouseNo:cfg.warehouseNo,warehouseId:cfg.warehouseId,shopNo:cfg.shopNo});
            await pool.query(`UPDATE commerce_wdt_aftersale SET receipt=$4,updated_at=clock_timestamp()
              WHERE case_id=$1 AND case_version=$2 AND erp_status=$3 AND state='accepted'
              AND receipt IS DISTINCT FROM 'received'`,[...args,receipt]);
            if(receipt==='conflict')throw new Error('WDT_RETURN_REVIEW');
          }
          // Retry a failed local transition from the saved receipt, even
          // after a process restart. Never trigger inspection or payment.
          if(receipt==='received' && item.inTransit && row.state==='shipped'){
            const key='wdt-receive:'+item.caseId+':'+item.version;
            await new AftersaleService(pool,this.authority).act(cfg.actorId,item.caseId,key,
              {action:'receive_return',expectedVersion:item.version,note:'云仓已核实退货入库'},true,undefined,
              {warehouse:{scope:cfg.scope,orderId:row.order_id,receiptVersion}});
          }
        }
      }
  }
}
