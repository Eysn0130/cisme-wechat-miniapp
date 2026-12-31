import {createHash,createHmac,randomUUID} from 'node:crypto';
import type pg from 'pg';
import {migrationReadOnly,protectedText,type AppConfig} from '@cisme/config';
import {DomainError} from '@cisme/domain';
import {AuthorityService} from '../../api/src/authority.js';
import {transaction,type DbClient} from '../../api/src/db.js';
import {shipmentAftersaleHold,shipmentRefundHold} from '../../api/src/fulfillmentPolicy.js';
import {reportBinding} from '../../api/src/huiceTracking.js';
import {shippingPayment} from '../../api/src/shippingPayment.js';
import {sharingDisputeSql} from '../../api/src/sharingOfficerV2.js';
import type {ShippingSyncService} from '../../api/src/shippingSync.js';
import {saveTrackingSnapshot,type TrackingObservation} from '../../api/src/shipmentTrackingSnapshot.js';
import {kuaidiDetailCodec} from '../../api/src/kuaidi100Detail.js';
import {kuaidi100Scans,queryKuaidi100,Kuaidi100Error,type Kuaidi100ErrorKind} from '../../api/src/kuaidi100Tracking.js';
import {startWorkerLoop} from './loop.js';

type Sync=Pick<ShippingSyncService,'parcelWithClient'>;
type Fixture={read:()=>string;query:typeof queryKuaidi100};
type HistoricalParcel={shipmentId:string;version:number;revision:string;binding:string};
type Grant={
  schemaVersion:1;enabled:true;environment:'production'|'test';mode:'wdt-yto-tracking';
  appId:string;merchantId:string;actorId:string;approvalReference:string;wdtScope:string;
  startsAt:string;expiresAt:string;plan:'free'|'prepaid';noOverage:true;autoRenew:false;
  maxQueries:number;maxParcels?:number;customer:string;key:string;
  historical?:{approvalReference:string;parcels:HistoricalParcel[]};
  existing?:{approvalReference:string;inTransitSince:string;warehouseVerifiedAt:string};
};
type Candidate={
  id:string;version:number;shipping_sync_id:string;order_id:string;member_id:string;
  revision:string;paid_at:Date;order_number:string;historical:boolean;
  shipped_at:Date;logistics_rec_id:string|null;request_key:string;binding_hmac:string|null;
};
type Job={row:Candidate;lease:string;number:string;payment:string};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ref=/^[A-Za-z0-9._:-]{8,120}$/;
const hex=/^[a-f0-9]{64}$/;
const token=/^[-A-Za-z0-9_]{1,128}$/;
const matches=(value:unknown,re:RegExp)=>typeof value==='string'&&re.test(value);
function instant(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))return NaN;
  const t=Date.parse(value);
  const iso=value.includes('.')?value:value.slice(0,-1)+'.000Z';
  return Number.isFinite(t)&&new Date(t).toISOString()===iso?t:NaN;
}
function exact(value:unknown,keys:string[]){
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
}
export function kuaidi100Profile(config:AppConfig,raw:string,now=Date.now()):Grant|undefined{
  let p:Grant;
  try{p=JSON.parse(raw);}catch{return;}
  const identity=config.commerce.fulfillment;
  if(!identity||!matches(config.contacts.hashKey,hex)||!exact(p,['schemaVersion','enabled','environment','mode','appId',
    'merchantId','actorId','approvalReference','wdtScope','startsAt','expiresAt','plan','noOverage','autoRenew',
    'maxQueries','maxParcels','customer','key','existing','historical'])||p.enabled!==true||p.schemaVersion!==1||p.mode!=='wdt-yto-tracking'||
    (config.env!=='production'&&config.env!=='test')||p.environment!==config.env||
    !identity.appId||!identity.merchantId||p.appId!==identity.appId||p.merchantId!==identity.merchantId||
    !matches(p.actorId,uuid)||!matches(p.approvalReference,ref)||!matches(p.wdtScope,hex)||
    !(instant(p.startsAt)<=now&&now<instant(p.expiresAt))||(p.plan!=='free'&&p.plan!=='prepaid')||
    p.noOverage!==true||p.autoRenew!==false||!Number.isSafeInteger(p.maxQueries)||p.maxQueries<1||p.maxQueries>2147483647||
    (p.maxParcels!==undefined&&(!Number.isSafeInteger(p.maxParcels)||p.maxParcels<1||p.maxParcels>p.maxQueries))||
    !matches(p.customer,token)||!matches(p.key,token))return;
  const prior=p.existing;
  if(prior!==undefined&&(!exact(prior,['approvalReference','inTransitSince','warehouseVerifiedAt'])||
    !matches(prior.approvalReference,ref)||prior.approvalReference===p.approvalReference||
    !(instant(prior.inTransitSince)<instant(p.startsAt)&&instant(prior.inTransitSince)<=instant(prior.warehouseVerifiedAt)&&
      instant(prior.warehouseVerifiedAt)<=now)))return;
  const priorShipments=p.historical;
  if(priorShipments!==undefined){
    if(!exact(priorShipments,['approvalReference','parcels'])||!matches(priorShipments.approvalReference,ref)||
      [p.approvalReference,prior?.approvalReference].includes(priorShipments.approvalReference)||
      !Array.isArray(priorShipments.parcels)||!priorShipments.parcels.length||priorShipments.parcels.length>49)return;
    const ids=new Set<string>(),bindings=new Set<string>();
    for(const entry of priorShipments.parcels){
      if(!exact(entry,['shipmentId','version','revision','binding'])||!matches(entry.shipmentId,uuid)||
        !Number.isSafeInteger(entry.version)||entry.version<1||entry.version>2147483647||!matches(entry.revision,uuid)||
        !matches(entry.binding,hex)||ids.has(entry.shipmentId.toLowerCase())||bindings.has(entry.binding))return;
      ids.add(entry.shipmentId.toLowerCase());
      bindings.add(entry.binding);
    }
  }
  return p;
}

export function kuaidi100WatchTag(hashKey:string,wdtScope:string,trackingNumber:string){
  if(!hex.test(hashKey)||!hex.test(wdtScope)||!/^YT\d{13}$/.test(trackingNumber))throw Error('KUAIDI100_BINDING_INVALID');
  return createHmac('sha256',Buffer.from(hashKey,'hex')).update('cisme-kd100:'+wdtScope+':YTO:'+trackingNumber).digest('hex');
}

// A declined claim or a closed, unsuccessful refund no longer holds the parcel.
// Active or successful refunds, including partial ones, still block tracking.
export const kuaidi100FulfillmentHold=`(${shipmentAftersaleHold} OR ${shipmentRefundHold})`;

// New dispatches require a WDT whole-order receipt. Only explicitly approved,
// already-seeded pre-cutover parcels may follow the separate historical path.
// Only already-followed parcels can continue beyond WDT's 72h admission window.
const eligible=`
  FROM commerce_shipment s
  JOIN commerce_order o ON o.id=s.order_id
  JOIN member m ON m.id=o.member_id
  JOIN commerce_wdt_route r ON r.active AND r.scope=$1
  LEFT JOIN commerce_wdt_trade w ON w.order_id=o.id
  LEFT JOIN LATERAL (SELECT c.id FROM commerce_shipment_correction c WHERE c.shipment_id=s.id
    ORDER BY c.source_version DESC LIMIT 1) correction ON true
  JOIN commerce_shipping_sync y ON y.id=s.shipping_sync_id AND y.order_id=o.id
  LEFT JOIN commerce_kuaidi100_watch k ON k.shipment_id=s.id
  WHERE (
      (w.scope=r.scope AND w.state='shipped' AND w.logistics_rec_id IS NOT NULL AND correction.id IS NULL
        AND w.expected->>'tid'=o.order_number AND jsonb_array_length(w.expected->'order_list')>0
        AND y.created_by_member_id=s.created_by_member_id AND y.request_key=y.evidence_reference
        AND o.created_at>=r.start_at AND o.paid_at>=r.start_at
        AND ((o.created_at>=$2 AND o.paid_at>=$2) OR
          ($3::timestamptz IS NOT NULL AND s.shipped_at BETWEEN $3 AND $4 AND s.created_at<=$4)))
      OR (w.order_id IS NULL AND o.created_at<r.start_at AND o.paid_at<r.start_at AND s.shipped_at<r.start_at
        AND k.first_check_at IS NOT NULL AND k.first_check_at<=clock_timestamp()
        AND s.id=ANY($5::uuid[]))
    )
    AND s.shipped_at BETWEEN greatest(o.paid_at,clock_timestamp()-interval '14 days') AND clock_timestamp()
    AND (s.shipped_at>=clock_timestamp()-interval '72 hours' OR k.first_check_at IS NOT NULL)
    AND o.transaction_source_kind='verified_commerce' AND o.status='paid' AND m.status='active'
    AND s.delivery_method='express' AND s.logistics_state='shipped' AND s.receipt_confirmed_at IS NULL
    AND NOT EXISTS(SELECT FROM commerce_wdt_review v WHERE v.order_id=o.id)
    AND NOT ${kuaidi100FulfillmentHold}
    AND NOT ${sharingDisputeSql('s')}
    AND NOT EXISTS(SELECT FROM commerce_courier_tracking t WHERE t.shipment_id=s.id AND t.signed_at IS NOT NULL)
    AND NOT EXISTS(SELECT FROM commerce_shipment_tracking_snapshot t WHERE t.shipment_id=s.id
      AND t.parcel_revision=coalesce(correction.id,s.shipping_sync_id) AND ((w.order_id IS NOT NULL AND t.source='huice_logistics')
        OR t.events->0->>'state' IN ('delivered','cancelled') OR t.events->0->>'label' IN ('已签收','已取消','已退回')))`;
const candidate=`SELECT s.id,s.version,s.shipping_sync_id,s.order_id,s.shipped_at,o.member_id,
  coalesce(correction.id,s.shipping_sync_id) AS revision,o.order_number,o.paid_at,w.order_id IS NULL AS historical,
  w.logistics_rec_id,y.request_key,k.binding_hmac ${eligible}`;
const unique=` AND k.parcel_revision=coalesce(correction.id,s.shipping_sync_id) AND k.binding_hmac IS NOT NULL
   AND NOT EXISTS(SELECT FROM commerce_kuaidi100_watch other
     WHERE other.binding_hmac=k.binding_hmac AND other.shipment_id<>s.id)`;
const lock=' FOR UPDATE OF s SKIP LOCKED FOR SHARE OF o,m,r,y SKIP LOCKED';

type Failure=Kuaidi100ErrorKind|'changed';
const fatal=(reason?:Failure)=>reason==='config'||reason==='quota'||reason==='limited';
const stopAfter=(event?:TrackingObservation['events'][number])=>event?.state==='delivered'||event?.state==='cancelled';

/** One debit and at most one adapter call. No HTTP inside a retryable transaction. */
export async function runKuaidi100Cycle(config:AppConfig,pool:pg.Pool,sync:Sync,path:string,fixture?:Fixture){
  if(migrationReadOnly()||!path||!(fixture?config.env==='test'&&typeof fixture.query==='function'&&typeof fixture.read==='function'
    :config.env==='production'))return 'disabled';
  const query=fixture?fixture.query:queryKuaidi100;
  const read=fixture?fixture.read:()=>protectedText(path);
  const raw=read(),p=kuaidi100Profile(config,raw);
  if(!p)return 'disabled';
  const current=()=>{
    try{return !migrationReadOnly()&&Date.now()<instant(p.expiresAt)&&Date.now()>=instant(p.startsAt)&&read()===raw;}
    catch{return false;}
  };
  const authority=new AuthorityService(pool,config.env);
  const hmac=(domain:string,value:string)=>createHmac('sha256',Buffer.from(config.contacts.hashKey!,'hex'))
    .update('cisme-kd100:'+domain+':'+value).digest('hex');
  const fingerprint=hmac('grant',raw);
  const approved=new Map((p.historical?.parcels??[]).map(item=>[item.shipmentId.toLowerCase(),item]));
  const scope=[p.wdtScope,p.startsAt,p.existing?.inTransitSince??null,p.existing?.warehouseVerifiedAt??null,[...approved.keys()]];
  const ref=p.approvalReference;
  const authorized=async(c:DbClient)=>{
    if(!current())return false;
    try{await authority.requireWithClient(c,p.actorId,'commerce.fulfillment.manage');return current();}
    catch(error){if(error instanceof DomainError&&error.code==='CAPABILITY_REQUIRED')return false;throw error;}
  };
  const complete=async(c:DbClient)=>!(await c.query(`SELECT 1 ${eligible} AND k.shipment_id IS NULL LIMIT 1`,scope)).rowCount;
  const resolve=async(c:DbClient,row:Candidate)=>{
    const prior=row.historical?approved.get(row.id):undefined;
    if(row.historical){
      if(!prior||row.version!==prior.version||row.revision!==prior.revision.toLowerCase())return;
    }else{
      const key='wdt:'+createHash('sha256').update(p.wdtScope+':'+row.logistics_rec_id).digest('hex');
      if(row.request_key!==key||!row.logistics_rec_id)return;
      // A nullable outer join cannot be locked directly. Serialize the selected
      // WDT receipt here, before opening its encrypted parcel.
      const locked=await c.query(`SELECT FROM commerce_wdt_trade WHERE order_id=$1 AND scope=$2
        AND state='shipped' AND logistics_rec_id=$3 FOR SHARE`,[row.order_id,p.wdtScope,row.logistics_rec_id]);
      if(!locked.rowCount)return;
    }
    if(!current())throw Error('KUAIDI100_AUTHORIZATION_CHANGED');
    const paid=await shippingPayment(c,{orderId:row.order_id},p.appId,p.merchantId);
    if(!paid||paid.owner!==row.member_id||paid.orderId!==row.order_id||paid.binding.payerTotalCents<=0)return;
    if(!current())throw Error('KUAIDI100_AUTHORIZATION_CHANGED');
    const parcel=await sync.parcelWithClient(c,row.shipping_sync_id);
    if(parcel.deliveryMethod||(parcel.correctionId??row.shipping_sync_id)!==row.revision||parcel.carrierCode!=='YTO'||!/^YT\d{13}$/.test(parcel.trackingNumber))return;
    if(prior&&prior.binding!==reportBinding(row.order_number,parcel.trackingNumber))return;
    return {number:parcel.trackingNumber,payment:paid.paymentInboxId,
      tag:kuaidi100WatchTag(config.contacts.hashKey!,p.wdtScope,parcel.trackingNumber)};
  };
  const job=await transaction(pool,async(c):Promise<Job|'interrupted'|undefined>=>{
    if(!await authorized(c))return;
    await c.query(`INSERT INTO commerce_kuaidi100_budget(approval_reference,profile_hmac,starts_at,expires_at,max_queries)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[ref,fingerprint,p.startsAt,p.expiresAt,p.maxQueries]);
    const budget=(await c.query(`SELECT lease_id,lease_until<=clock_timestamp() AS interrupted
      FROM commerce_kuaidi100_budget WHERE approval_reference=$1 AND profile_hmac=$2
      AND starts_at<=clock_timestamp() AND expires_at>clock_timestamp() AND stopped_reason IS NULL
      AND (used_queries<max_queries OR lease_id IS NOT NULL) FOR UPDATE SKIP LOCKED`,[ref,fingerprint])).rows[0];
    if(!budget)return;
    if(budget.lease_id){
      if(!budget.interrupted)return;
      // Keep the original charge and the parcel's cooldown. A late response
      // cannot publish after losing its lease, even during the next request.
      await c.query(`UPDATE commerce_kuaidi100_budget SET lease_id=NULL,lease_until=NULL
        WHERE approval_reference=$1 AND lease_id=$2 AND lease_until<=clock_timestamp()`,[ref,budget.lease_id]);
      return 'interrupted';
    }
    // Bounded local admission pass. A concurrent locked or still-unindexed
    // parcel prevents all I/O until its same-number check is possible.
    const fresh=await c.query<Candidate>(candidate+' AND k.shipment_id IS NULL ORDER BY s.id LIMIT 16'+lock,scope);
    for(const row of fresh.rows){
      const parcel=await resolve(c,row);
      await c.query(`INSERT INTO commerce_kuaidi100_watch(shipment_id,parcel_revision,binding_hmac,next_check_at)
        VALUES($1,$2,$3,CASE WHEN $3::text IS NOT NULL THEN clock_timestamp() END) ON CONFLICT DO NOTHING`,
        [row.id,row.revision,parcel?.tag??null]);
    }
    if(!await complete(c))return;
    // The prepaid allowance counts distinct waybills; polling an admitted
    // parcel during its 14-day watch uses only the separate request budget.
    // The grant row lock serializes admissions, including failed first calls.
    const full=p.maxParcels!==undefined&&(await c.query(`SELECT count(*) >= $1::integer AS full
      FROM commerce_kuaidi100_watch WHERE first_check_at >= $2`,[p.maxParcels,p.startsAt])).rows[0].full;
    const row=(await c.query<Candidate>(candidate+unique+
      (full?' AND k.first_check_at IS NOT NULL':'')+
      ' AND k.next_check_at<=clock_timestamp() ORDER BY k.next_check_at,s.id LIMIT 1'+lock,scope)).rows[0];
    if(!row)return;
    const parcel=await resolve(c,row);
    if(!parcel||row.binding_hmac!==parcel.tag){
      // A stale authorization cannot starve unrelated parcels or disable a
      // later corrected revision. No allowance is spent on this skip.
      await c.query(`UPDATE commerce_kuaidi100_watch SET next_check_at=clock_timestamp()+interval '1 hour'
        WHERE shipment_id=$1 AND parcel_revision=$2`,[row.id,row.revision]);
      return;
    }
    const lease=randomUUID();
    const debit=await c.query(`UPDATE commerce_kuaidi100_budget SET used_queries=used_queries+1,lease_id=$2,
      lease_until=clock_timestamp()+interval '1 minute' WHERE approval_reference=$1
      AND lease_id IS NULL AND used_queries<max_queries AND expires_at>clock_timestamp() RETURNING lease_id`,[ref,lease]);
    if(!debit.rowCount)return;
    // A crash cannot refund a charge or create an immediate retry.
    await c.query(`UPDATE commerce_kuaidi100_watch SET first_check_at=coalesce(first_check_at,clock_timestamp()),
      next_check_at=clock_timestamp()+interval '61 minutes'
      WHERE shipment_id=$1`,[row.id]);
    return {row,lease,number:parcel.number,payment:parcel.payment};
  });
  if(!job)return 'idle';
  if(job==='interrupted')return job;
  const {row,lease}=job;
  const check=async(c:DbClient)=>{
    if(!await authorized(c))return false;
    const item=(await c.query<Candidate>(candidate+unique+' AND s.id=$6'+lock,[...scope,row.id])).rows[0];
    if(!item||item.order_id!==row.order_id||item.member_id!==row.member_id||item.version!==row.version||
      item.shipping_sync_id!==row.shipping_sync_id||item.logistics_rec_id!==row.logistics_rec_id||
      item.revision!==row.revision||item.historical!==row.historical||+item.paid_at!==+row.paid_at||
      item.binding_hmac!==row.binding_hmac||+item.shipped_at!==+row.shipped_at||!await complete(c))return false;
    const parcel=await resolve(c,item);
    return !!parcel&&parcel.tag===row.binding_hmac&&parcel.number===job.number&&parcel.payment===job.payment;
  };
  let result:TrackingObservation|undefined,reason:Failure|undefined;
  try{
    const ready=await transaction(pool,async c=>{
      const held=await c.query(`SELECT 1 FROM commerce_kuaidi100_budget WHERE approval_reference=$1
        AND lease_id=$2 AND stopped_reason IS NULL AND expires_at>clock_timestamp()
        AND lease_until>clock_timestamp()+interval '10 seconds' FOR UPDATE`,[ref,lease]);
      return held.rowCount===1&&await check(c);
    });
    if(!ready||!current())reason='changed';
    else result=await query({customer:p.customer,key:p.key},
      {carrierCode:'YTO',trackingNumber:job.number});
  }catch(error){
    reason=error instanceof Kuaidi100Error?error.kind:'unavailable';
  }
  return transaction(pool,async c=>{
    // A revoked/replaced grant cannot publish an in-flight response. Persist
    // provider denials independently of changes to the shipment or member.
    const completed=await c.query(`UPDATE commerce_kuaidi100_budget SET lease_id=NULL,lease_until=NULL,
      stopped_reason=coalesce(stopped_reason,$3) WHERE approval_reference=$1 AND lease_id=$2
      RETURNING stopped_reason,expires_at>clock_timestamp() AS active`,[ref,lease,fatal(reason)?reason:null]);
    const budget=completed.rows[0];
    if(!budget||budget.stopped_reason)return 'stopped';
    if(!budget.active||reason==='changed'||!current())return 'changed';
    if(reason==='invalid'){
      // A malformed response for one waybill cannot suspend other parcels.
      // Keep the last trusted timeline and retry at the maximum backoff.
      await c.query(`UPDATE commerce_kuaidi100_watch SET next_check_at=clock_timestamp()+interval '16 hours'
        WHERE shipment_id=$1 AND parcel_revision=$2`,[row.id,row.revision]);
      return 'invalid';
    }
    if(reason==='phone'||reason==='parcel'){
      await c.query('UPDATE commerce_kuaidi100_watch SET next_check_at=NULL WHERE shipment_id=$1 AND parcel_revision=$2',
        [row.id,row.revision]);
      return 'unsupported';
    }
    const notBefore=row.historical?row.paid_at:row.shipped_at;
    const bound=(e:{time:string})=>Date.parse(e.time)>=Math.floor(+notBefore/1000)*1000;
    const events=result?.events.filter(bound)??[];
    if(!events.length||!result){
      await c.query(`UPDATE commerce_kuaidi100_watch SET empty_count=least(4,empty_count+1),
          next_check_at=clock_timestamp()+interval '1 hour'*(1<<least(4,empty_count+1))
        WHERE shipment_id=$1 AND parcel_revision=$2`,[row.id,row.revision]);
      return reason?'unavailable':'empty';
    }
    if(!await check(c)||!current())return 'changed';
    const rows=kuaidi100Scans(result).filter(bound);
    const details=rows.length?{codec:kuaidiDetailCodec(config.contacts.encryptionKey!,config.contacts.keyVersion),rows}:undefined;
    const saved=await saveTrackingSnapshot(c,{shipmentId:row.id,parcelRevision:row.revision,version:row.version,
      warehouse:!row.historical},'kuaidi100',{observedAt:result.observedAt,events},details);
    if(!saved)return 'stale';
    await c.query(`UPDATE commerce_kuaidi100_watch SET empty_count=0,
      next_check_at=CASE WHEN $2 THEN NULL ELSE clock_timestamp()+interval '1 hour' END WHERE shipment_id=$1`,
      [row.id,stopAfter(events[0])]);
    return 'saved';
  });
}

export function startKuaidi100(config:AppConfig,pool:pg.Pool,sync:Sync|undefined,path:string|undefined){
  if(config.env!=='production'||!path||!sync)return;
  return startWorkerLoop(async()=>{
    const status=await runKuaidi100Cycle(config,pool,sync,path);
    if(status==='stopped')console.error('CISME_KUAIDI100_STOPPED');
    if(status==='invalid')console.error('CISME_KUAIDI100_INVALID_PARCEL');
    if(status==='interrupted')console.error('CISME_KUAIDI100_LEASE_EXPIRED');
    return false;
  },()=>console.error('CISME_KUAIDI100_SYNC_FAILED'),60_000);
}
