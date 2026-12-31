import {shipmentRefundHold,shipmentAftersaleHold,warehouseRouted} from './fulfillmentPolicy.js';
import {shippingPayment} from './shippingPayment.js';
import {parcelReview,parcelReviewReasons} from './shipmentReceipt.js';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DomainError } from '@cisme/domain';
import { AuthorityService } from './authority.js';
import { transaction, type DbClient } from './db.js';
import {deliveryParcel} from './deliveryCarrier.js';
import { shippingSyncAction, unifiedShippingPayload, type ShippingBinding, type ShippingSyncState,
  type UnifiedParcel, type WechatOrderShippingClient } from './wechatOrderShipping.js';

type Row = { id: string; order_id: string; created_by_member_id: string; request_key: string;
  request_hmac: string; encrypted_parcel: string; key_version: string; upload_time: Date;
  state: ShippingSyncState; query_attempts: number; claim_token: string | null;
  created_at: Date; dispatched_at: Date | null; updated_at: Date };
type Options = { enabled: boolean; appId: string; merchantId: string;
  encryptionKey: string; hashKey: string; keyVersion: string };
type Correction = ReturnType<typeof deliveryParcel> & {shipmentVersion:number};
type CorrectionTarget={id:string;version:number;delivery_method:string;carrier_name:string;logistics_state:string;receipt_confirmed_at:Date|null};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fail(code: string, status = 409): never { throw new DomainError(code, '发货操作需核对，请保留原记录联系运营处理', status); }
function view(row: Row) { return { id: row.id, orderId: row.order_id, state: row.state, queryAttempts: row.query_attempts }; }

/** The journal counter saturates at five and includes pre-upload queries.
 * Use the DB clock and a separate, immutable start per phase. A delayed
 * upload still gets a full day of query-only verification after dispatch. */
export function shippingReadDelaySeconds(attempts: number, elapsedMs: number): number | null {
  const age = Math.floor(elapsedMs / 1000);
  if (!Number.isFinite(age) || age < 0 || age >= 86400) return null;
  const interval = attempts < 5 ? 5 * 2 ** attempts :
    age < 900 ? 300 : age < 3600 ? 900 : age < 14400 ? 3600 : 14400;
  return Math.min(interval, 86400 - age);
}

/** Durable dispatch-before-network journal. No HTTP route or live grant is
 * enabled by this service; the release composition must supply both explicitly.
 * A platform observation never writes local receipt/refund/completion facts. */
export class ShippingSyncService {
  constructor(private readonly pool: pg.Pool, private readonly authority: AuthorityService,
    private readonly options: Options, private readonly channel: Pick<WechatOrderShippingClient, 'query' | 'uploadOnce'>
      & Partial<Pick<WechatOrderShippingClient,'authorizeUpload'|'prepareUpload'>>) {}

  private gate() {
    if (!this.options.enabled) fail('SHIPPING_SYNC_DISABLED', 503);
    if (!/^[a-f0-9]{64}$/i.test(this.options.encryptionKey) || !/^[a-f0-9]{64}$/i.test(this.options.hashKey)
      || !/^[A-Za-z0-9._:-]{1,80}$/.test(this.options.keyVersion)) fail('SHIPPING_VAULT_UNAVAILABLE', 503);
  }
  private seal(id: string, orderId: string, parcel: UnifiedParcel) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(this.options.encryptionKey, 'hex'), iv);
    cipher.setAAD(Buffer.from(`shipping:${id}:${orderId}:${this.options.keyVersion}`));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(parcel), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
  }
  private open(row: Pick<Row,'id'|'order_id'|'encrypted_parcel'|'key_version'>): UnifiedParcel {
    if (row.key_version !== this.options.keyVersion) fail('SHIPPING_KEY_VERSION_UNAVAILABLE', 503);
    try {
      const bytes = Buffer.from(row.encrypted_parcel, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(this.options.encryptionKey, 'hex'), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      decipher.setAAD(Buffer.from(`shipping:${row.id}:${row.order_id}:${row.key_version}`));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')) as UnifiedParcel;
    } catch { fail('SHIPPING_PARCEL_AUTHENTICATION_FAILED', 503); }
  }

  private async binding(client: DbClient, orderId: string): Promise<ShippingBinding> {
    const order = (await client.query(`SELECT id,status,transaction_source_kind,order_number FROM commerce_order
      WHERE id=$1 FOR UPDATE`, [orderId])).rows[0];
    if (!order || order.status !== 'paid' || order.transaction_source_kind !== 'verified_commerce') fail('SHIPPING_SETTLED_ORDER_REQUIRED');
    // Any unresolved/approved refund or composition conflict requires manual review.
    const blocked = (await client.query(`SELECT
      EXISTS(SELECT 1 FROM commerce_refund_request WHERE order_id=$1 AND state IN ('requested','approved')) OR
      EXISTS(SELECT 1 FROM commission_payment_composition_observation WHERE order_id=$1) AS blocked`, [orderId])).rows[0].blocked;
    if (blocked) fail('SHIPPING_FINANCIAL_REVIEW_REQUIRED');
    const paid=await shippingPayment(client,{orderId},this.options.appId,this.options.merchantId);
    if(!paid||paid.binding.merchantOrderNumber!==order.order_number)fail('SHIPPING_PAYMENT_BINDING_REQUIRED');
    return paid.binding;
  }

  async prepare(actor: string | undefined, orderId: string, requestKey: string, parcel: UnifiedParcel, evidenceReference: string) {
    this.gate(); await this.authority.require(actor, 'commerce.fulfillment.manage');
    return transaction(this.pool, client => this.prepareWithClient(client, actor, orderId, requestKey, parcel, evidenceReference), 'SERIALIZABLE');
  }

  /** Compose local shipment + sync intent in ONE caller-owned DB transaction.
   * This method performs no external I/O and rechecks authority itself. */
  async prepareWithClient(client: DbClient, actor: string | undefined, orderId: string, requestKey: string,
    parcel: UnifiedParcel, evidenceReference: string, warehouse?: {scope:string;recId:string}) {
    this.gate();
    if (!UUID.test(orderId) || !/^[A-Za-z0-9._:-]{8,200}$/.test(requestKey)
      || !/^[A-Za-z0-9._:-]{8,120}$/.test(evidenceReference)) fail('SHIPPING_REQUEST_INVALID', 422);
    // Normalize before HMAC/sealing so extra input keys cannot enter storage or network.
    const normalized: UnifiedParcel = parcel.deliveryMethod !== undefined
      ? { deliveryMethod: parcel.deliveryMethod, description: parcel.description }
      : { trackingNumber: parcel.trackingNumber, carrierCode: parcel.carrierCode,
        description: parcel.description, ...(parcel.receiverContactMasked ? { receiverContactMasked: parcel.receiverContactMasked } : {}) };
    const fingerprint = createHmac('sha256', Buffer.from(this.options.hashKey, 'hex'))
      .update(JSON.stringify({ orderId, parcel: normalized, evidenceReference })).digest('hex');
    {
      await this.authority.requireWithClient(client, actor, 'commerce.fulfillment.manage');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`shipping:${actor}:${requestKey}`]);
      const existing = (await client.query<Row>(`SELECT * FROM commerce_shipping_sync
        WHERE order_id=$1 OR (created_by_member_id=$2 AND request_key=$3)`, [orderId, actor, requestKey])).rows;
      if (existing.length) {
        const row = existing[0]!;
        if (existing.length === 1 && row.created_by_member_id === actor && row.request_key === requestKey && row.request_hmac === fingerprint) return view(row);
        fail('SHIPPING_PROPOSAL_CONFLICT');
      }
      const binding = await this.binding(client, orderId);
      // binding() locks the same order as the warehouse exporter. Only the
      // internal, verified callback can take over a warehouse-owned order.
      if (warehouse) {
        const receipt = await client.query(`UPDATE commerce_wdt_trade
          SET state='shipped',logistics_rec_id=$3,updated_at=clock_timestamp()
          WHERE order_id=$1 AND scope=$2 AND state IN ('sending','unknown','matched','accepted')`,
          [orderId,warehouse.scope,warehouse.recId]);
        if(!receipt.rowCount) fail('WDT_SHIPMENT_CONFLICT');
      } else if ((await client.query(`SELECT 1 FROM commerce_wdt_trade WHERE order_id=$1
        UNION ALL SELECT 1 FROM commerce_wdt_review WHERE order_id=$1 AND external_order
        UNION ALL SELECT 1 FROM commerce_order o WHERE o.id=$1 AND ${warehouseRouted}`,[orderId])).rowCount) {
        throw new DomainError('WDT_DISPATCH_OWNED','此订单已交云仓，请先核对仓库发货状态',409);
      }
      if((await client.query("SELECT 1 FROM commerce_aftersale_case WHERE order_id=$1 AND state NOT IN ('cancelled','rejected')",[orderId])).rowCount)
        fail('SHIPPING_AFTERSALE_REVIEW_REQUIRED');
      const uploadTime = new Date().toISOString(); unifiedShippingPayload(binding, normalized, uploadTime);
      const id = randomUUID();
      const row = (await client.query<Row>(`INSERT INTO commerce_shipping_sync(id,order_id,created_by_member_id,
        request_key,request_hmac,encrypted_parcel,key_version,evidence_reference,upload_time)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [id, orderId, actor, requestKey, fingerprint, this.seal(id, orderId, normalized), this.options.keyVersion, evidenceReference, uploadTime])).rows[0]!;
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.shipping_prepared','commerce_shipping_sync',$2,$3,$4)`,
      [`member:${actor}`, id, { orderId, state: row.state }, `shipping:${id}`]);
      return view(row);
    }
  }

  /** Internal projection; the caller must hold owner/fulfillment authority. */
  async parcelWithClient(client: DbClient, jobId: string): Promise<UnifiedParcel & {correctedCarrierName?:string;correctionId?:string}> {
    this.gate();
    const correction=(await client.query<Pick<Row,'id'|'order_id'|'encrypted_parcel'|'key_version'>&{carrier_name:string}>(`SELECT
      c.id,s.order_id,c.encrypted_parcel,c.key_version,c.carrier_name
      FROM commerce_shipment s JOIN commerce_shipment_correction c ON c.shipment_id=s.id
      WHERE s.shipping_sync_id=$1 ORDER BY c.source_version DESC LIMIT 1`,[jobId])).rows[0];
    if(correction)return {...this.open(correction),correctionId:correction.id,correctedCarrierName:correction.carrier_name};
    const row=(await client.query<Row>('SELECT * FROM commerce_shipping_sync WHERE id=$1',[jobId])).rows[0];
    if(!row) fail('SHIPPING_PROPOSAL_MISSING');
    return this.open(row);
  }

  /** Explicit operator recovery is QUERY ONLY. Never resets attempts or enables upload.
   * Provider I/O is outside DB transactions; authority/binding are rechecked on return. */
  async reconcile(actor: string | undefined, orderId: string, requestKey: string, raw: Record<string, unknown>,
    receiverMask?: (client:DbClient)=>Promise<string>) {
    this.gate(); await this.authority.require(actor, 'commerce.fulfillment.manage');
    if (!UUID.test(orderId) || !/^[A-Za-z0-9._:-]{8,100}$/.test(requestKey)
      || Object.keys(raw).some(key => !['evidenceReference','correction'].includes(key))
      || typeof raw.evidenceReference !== 'string' || !/^[A-Za-z0-9._:-]{8,120}$/.test(raw.evidenceReference))
      fail('SHIPPING_RECOVERY_INPUT_INVALID', 422);
    let correction: Correction|undefined;
    if(raw.correction!==undefined){
      if(!raw.correction||typeof raw.correction!=='object'||Array.isArray(raw.correction))fail('SHIPPING_RECOVERY_INPUT_INVALID',422);
      const value=raw.correction as Record<string,unknown>;
      if(Object.keys(value).some(key=>!['shipmentVersion','carrierName','carrierCode','trackingNumber'].includes(key))
        ||!Number.isSafeInteger(value.shipmentVersion)||Number(value.shipmentVersion)<1)fail('SHIPPING_RECOVERY_INPUT_INVALID',422);
      correction={...deliveryParcel(value,{requireCode:true,trackingLimit:64,problem:'SHIPPING_RECOVERY_INPUT_INVALID'}),shipmentVersion:Number(value.shipmentVersion)};
    }
    const fingerprint = createHmac('sha256', Buffer.from(this.options.hashKey, 'hex'))
      .update(JSON.stringify({ orderId, evidenceReference: raw.evidenceReference, ...(correction?{correction}:{}) })).digest('hex');
    const correctionTarget=async(client:DbClient,version:number)=>{
      const target=(await client.query<CorrectionTarget>(`SELECT id,version,delivery_method,carrier_name,logistics_state,receipt_confirmed_at
        FROM commerce_shipment WHERE order_id=$1 FOR UPDATE`,[orderId])).rows[0];
      if(!target||target.version!==version||target.delivery_method!=='express'||target.logistics_state!=='shipped'
        ||target.receipt_confirmed_at||(await client.query(`SELECT 1 FROM commerce_aftersale_case
          WHERE order_id=$1 AND state NOT IN ('cancelled','rejected')
          UNION ALL SELECT 1 FROM commission_refund_intent WHERE order_id=$1 AND state<>'closed'`,[orderId])).rowCount)
        fail('SHIPMENT_CORRECTION_STATE_CHANGED');
      return target;
    };
    const replay = async (client: DbClient) => {
      const record = (await client.query(`SELECT request_hash,response_body FROM idempotency_operation
        WHERE principal_id=$1 AND operation='commerce.shipping.reconcile' AND idempotency_key=$2`,
        [`member:${actor}`, requestKey])).rows[0];
      if (record && record.request_hash !== fingerprint) fail('SHIPPING_RECOVERY_IDEMPOTENCY_CONFLICT');
      return record?.response_body;
    };
    const source = await transaction(this.pool, async client => {
      await this.authority.requireWithClient(client, actor, 'commerce.fulfillment.manage');
      const prior = await replay(client); if (prior) return { prior };
      const binding = await this.binding(client, orderId);
      const row = (await client.query<Row>('SELECT * FROM commerce_shipping_sync WHERE order_id=$1', [orderId])).rows[0];
      if (!row || (row.state !== 'manual_review' && (!correction||row.state!=='synced'))) fail('SHIPPING_MANUAL_REVIEW_REQUIRED');
      const original=this.open(row);
      if(!correction)return {row,binding,parcel:original};
      const target=await correctionTarget(client,correction.shipmentVersion);
      const current=await this.parcelWithClient(client,row.id);
      if(current.carrierCode===correction.carrierCode&&current.trackingNumber===correction.trackingNumber
        && (current.correctedCarrierName??target.carrier_name)===correction.carrierName)
        throw new DomainError('SHIPMENT_CORRECTION_UNCHANGED','请填写更正后的物流信息',422);
      if(correction.carrierCode==='SF'&&!receiverMask)fail('SHIPPING_RECOVERY_INPUT_INVALID',422);
      const parcel:UnifiedParcel={description:original.description,carrierCode:correction.carrierCode,trackingNumber:correction.trackingNumber,
        ...(correction.carrierCode==='SF'?{receiverContactMasked:await receiverMask!(client)}:{})};
      return {row,binding,parcel,target};
    });
    if (source.prior) return source.prior;
    const observation = await this.channel.query(source.binding!, source.parcel!);
    return transaction(this.pool, async client => {
      await this.authority.requireWithClient(client, actor, 'commerce.fulfillment.manage');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`shipping-reconcile:${actor}:${requestKey}`]);
      const prior = await replay(client); if (prior) return prior;
      const currentBinding = await this.binding(client, orderId);
      if (JSON.stringify(currentBinding) !== JSON.stringify(source.binding)) fail('SHIPPING_RECOVERY_BINDING_CHANGED');
      const row = (await client.query<Row>('SELECT * FROM commerce_shipping_sync WHERE id=$1 FOR UPDATE', [source.row!.id])).rows[0]!;
      if (!['manual_review', 'synced'].includes(row.state)) fail('SHIPPING_RECOVERY_STATE_CHANGED');
      let correctionRecorded=false;
      if(correction){
        const target=await correctionTarget(client,correction.shipmentVersion);
        if(target.id!==source.target?.id)fail('SHIPMENT_CORRECTION_STATE_CHANGED');
        if(observation.decision==='matched'&&observation.platformOrderState===2){
          const correctionId=randomUUID();
          await client.query(`INSERT INTO commerce_shipment_correction(id,shipment_id,source_version,corrected_by,carrier_name,
            encrypted_parcel,key_version,evidence_reference,platform_order_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [correctionId,target.id,target.version,actor,correction.carrierName,this.seal(correctionId,orderId,source.parcel!),
            this.options.keyVersion,raw.evidenceReference,observation.platformOrderState]);
          await client.query('UPDATE commerce_shipment SET version=version+1 WHERE id=$1',[target.id]);
          await client.query(`DELETE FROM commerce_wdt_review WHERE order_id=$1 AND NOT external_order
            AND reason IN ${parcelReviewReasons}`,[orderId]);
          correctionRecorded=true;
        }
      }
      const verified=observation.decision==='matched'&&(!correction||correctionRecorded);
      if (row.state === 'manual_review' && verified) {
        await client.query(`UPDATE commerce_shipping_sync SET state='synced',last_code='MANUAL_QUERY_MATCHED',
          platform_order_state=$2,updated_at=clock_timestamp() WHERE id=$1`, [row.id, observation.platformOrderState]);
      }
      const result = { id: row.id, orderId, state: row.state === 'synced' || verified ? 'synced' : 'manual_review',
        queryOutcome: observation.decision, queryOnly: true, ...(correction?{correctionRecorded}:{}) };
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
        VALUES($1,'commerce.shipping.reconcile','commerce_shipping_sync',$2,$3,$4)`,
        [`member:${actor}`,row.id,{...result,evidenceReference:raw.evidenceReference,platformOrderState:observation.platformOrderState},`shipping-reconcile:${row.id}`]);
      await client.query(`INSERT INTO idempotency_operation(principal_id,operation,idempotency_key,request_hash,response_status,response_body,business_key)
        VALUES($1,'commerce.shipping.reconcile',$2,$3,200,$4,$5)`,
        [`member:${actor}`,requestKey,fingerprint,result,`shipping-reconcile:${row.id}:${requestKey}`]);
      return result;
    });
  }

  async processOne(id: string): Promise<string> {
    this.gate(); if (!UUID.test(id)) fail('SHIPPING_ID_INVALID', 422);
    const claim = await transaction(this.pool, async client => {
      const row = (await client.query<Row>(`SELECT * FROM commerce_shipping_sync WHERE id=$1
        AND state IN ('prepared','dispatching','verifying') AND next_attempt_at<=clock_timestamp()
        AND (lease_until IS NULL OR lease_until<clock_timestamp()) FOR UPDATE SKIP LOCKED`, [id])).rows[0];
      if (!row) return null;
      const token = randomUUID();
      const updated = (await client.query<Row>(`UPDATE commerce_shipping_sync SET claim_token=$2,
        lease_until=clock_timestamp()+interval '1 minute',query_attempts=LEAST(5,query_attempts+1),
        updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [id, token])).rows[0]!;
      return updated;
    });
    if (!claim) return 'idle';
    let binding: ShippingBinding, parcel: UnifiedParcel;
    const finish = async (state: ShippingSyncState, code: string, platformState: number | null = null, delay = 0) => {
      const result = await this.pool.query(`UPDATE commerce_shipping_sync SET state=$3,last_code=$4,
        platform_order_state=$5,claim_token=NULL,lease_until=NULL,
        next_attempt_at=clock_timestamp()+($6*interval '1 second'),updated_at=clock_timestamp()
        WHERE id=$1 AND claim_token=$2 AND lease_until>clock_timestamp()`,
      [id, claim.claim_token, state, code, platformState, delay]);
      return result.rowCount ? state : 'stale_claim';
    };
    const start = claim.state === 'prepared' ? claim.created_at : claim.dispatched_at;
    if (!(start instanceof Date) || !Number.isFinite(+start) || claim.state === 'prepared' && claim.dispatched_at !== null)
      return finish('manual_review', 'SHIPPING_DISPATCH_HISTORY_INVALID');
    const delay = shippingReadDelaySeconds(claim.query_attempts, +claim.updated_at - +start);
    const retryRead = (code: string, platformState: number | null = null) => delay === null
      ? finish('manual_review', code, platformState)
      : finish(claim.state === 'prepared' ? 'prepared' : 'verifying', code, platformState, delay);
    try {
      binding = await transaction(this.pool, async client => {
        if (claim.state === 'prepared') await this.authority.requireWithClient(client, claim.created_by_member_id, 'commerce.fulfillment.manage');
        return this.binding(client, claim.order_id);
      });
      parcel = this.open(claim);
    } catch (error) {
      if(error instanceof DomainError)return finish('manual_review','LOCAL_BINDING_OR_PARCEL_REVIEW');
      return retryRead('LOCAL_BINDING_UNAVAILABLE');
    }
    try {
      const observation = await this.channel.query(binding, parcel);
      const next = shippingSyncAction(claim.state, claim.query_attempts, observation, claim.state !== 'prepared' && delay !== null);
      if (next.action === 'query') return retryRead(observation.decision.toUpperCase(), observation.platformOrderState);
      if (next.action !== 'upload_once') {
        return finish(next.state, observation.decision.toUpperCase(), observation.platformOrderState);
      }
      this.channel.authorizeUpload?.(binding); // A query-only grant must not consume dispatch.
      const uploadTime=claim.upload_time.toISOString();
      const upload=await this.channel.prepareUpload?.(binding,parcel,uploadTime)
        ?? (()=>this.channel.uploadOnce(binding,parcel,uploadTime));
      const dispatch = await transaction(this.pool, async client => {
        await this.authority.requireWithClient(client, claim.created_by_member_id, 'commerce.fulfillment.manage');
        const current=await this.binding(client,claim.order_id); // Locks the order through the dispatch decision.
        if(JSON.stringify(current)!==JSON.stringify(binding))fail('SHIPPING_RECOVERY_BINDING_CHANGED');
        if((await client.query(`SELECT 1 FROM commerce_order o WHERE o.id=$1 AND ${parcelReview('o.id')}`,
          [claim.order_id])).rowCount)fail('WDT_PARCEL_REVIEW');
        const held=await client.query(`SELECT 1 FROM commerce_order o WHERE o.id=$1
          AND ( ( ${shipmentRefundHold} ) OR ${shipmentAftersaleHold} )`,[claim.order_id]);
        if(held.rowCount)fail('SHIPPING_FINANCIAL_REVIEW_REQUIRED');
        return client.query(`UPDATE commerce_shipping_sync SET state='dispatching',dispatched_at=clock_timestamp(),
          updated_at=clock_timestamp() WHERE id=$1 AND claim_token=$2 AND state='prepared' AND dispatched_at IS NULL
          AND lease_until>clock_timestamp() RETURNING id`, [id, claim.claim_token]);
      });
      if (!dispatch.rowCount) return 'stale_claim';
      try {
        await upload();
        return finish('verifying', 'UPLOAD_ACKNOWLEDGED_QUERY_REQUIRED', null, 10);
      } catch { return finish('verifying', 'UPLOAD_OUTCOME_UNKNOWN_QUERY_REQUIRED', null, 10); }
    } catch (error) {
      if(error instanceof DomainError && ['WDT_PARCEL_REVIEW','WECHAT_SHIPPING_ORDER_BINDING_MISMATCH',
        'SHIPPING_RECOVERY_BINDING_CHANGED','SHIPPING_FINANCIAL_REVIEW_REQUIRED','CAPABILITY_REQUIRED'].includes(error.code))
        return finish('manual_review',error.code);
      if(error instanceof DomainError && ['WECHAT_SHIPPING_ORDER_NOT_FOUND','WECHAT_SHIPPING_AMOUNT_UNVERIFIED'].includes(error.code))
        return retryRead(error.code);
      return retryRead('QUERY_UNAVAILABLE');
    }
  }
}
