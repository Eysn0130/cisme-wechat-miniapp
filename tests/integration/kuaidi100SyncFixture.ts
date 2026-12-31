import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import type pg from 'pg';
import type {AppConfig} from '@cisme/config';
import {Kuaidi100Error,queryKuaidi100} from '../../services/api/src/kuaidi100Tracking.js';
import {kuaidiDetailCodec} from '../../services/api/src/kuaidi100Detail.js';
import {reportBinding} from '../../services/api/src/huiceTracking.js';
import {transaction} from '../../services/api/src/db.js';
import {saveTrackingSnapshot} from '../../services/api/src/shipmentTrackingSnapshot.js';
import {kuaidi100Profile,kuaidi100WatchTag,runKuaidi100Cycle,startKuaidi100} from '../../services/worker/src/kuaidi100Sync.js';

type Query=typeof queryKuaidi100;
const appId='wx-synthetic',merchantId='1234567890',wdtScope='1'.repeat(64);
const config={env:'test',commerce:{fulfillment:{appId,merchantId}},contacts:{hashKey:'b'.repeat(64),encryptionKey:'a'.repeat(64),keyVersion:'test'}} as AppConfig;
const hour=3600000,ago=(hours:number)=>new Date(Date.now()-hours*hour).toISOString();
// The carrier timestamps events to the second. Distinct status changes must
// have distinct scan times even when a fast fixture runs within one second.
const observed=(state='in_transit')=>({observedAt:ago(0),events:state?[{time:ago(state==='delivered'?0.1:0.25),state,message:''}]:[]});

export async function kdScenario(pool:pg.Pool,scenario:'details'|'worker'|'conflicts'|'denied'|'prior'|'quota'|'revoked'|'age'|'historical'|'historyHold'|'parcels'|
  'invalid'|'interrupted'|'merge'|'config'|'limited'){
  const actorId=randomUUID(),buyer=randomUUID(),product=randomUUID(),sku=randomUUID(),address=randomUUID();
  const history=scenario==='historical'||scenario==='historyHold';
  const grant={schemaVersion:1,enabled:true,environment:'test',mode:'wdt-yto-tracking',actorId,
    appId,merchantId,wdtScope,approvalReference:'fixture-kd-grant',startsAt:ago(scenario==='prior'||history?0.5:400),
    expiresAt:ago(-24),plan:'free',noOverage:true,autoRenew:false,maxQueries:scenario==='quota'?1:15,
    customer:'SYNTHETIC_CUSTOMER',key:'SYNTHETIC_SECRET'};
  let raw=JSON.stringify(grant);
  const parse=(patch:Record<string,unknown>)=>kuaidi100Profile(config,JSON.stringify({...grant,...patch}));
  for(const invalid of [{enabled:false},{autoRenew:true},{plan:'uncapped'},{noOverage:false},{maxQueries:0},
    {maxParcels:0},{maxParcels:1.5},{maxParcels:17},{maxQueries:1.5},{startsAt:ago(-2)},{expiresAt:ago(1)},{environment:'production'},{merchantId:'99999999'},
    {endpoint:'https://example.invalid'},{existing:{inTransitSince:ago(10)}},{wdtScope:'*'},{customer:''}])
    assert.equal(parse(invalid),undefined);
  assert.equal(parse({plan:'prepaid'})?.plan,'prepaid');
  assert.equal(startKuaidi100(config,pool,undefined,undefined),undefined);
  await pool.query("INSERT INTO member(id,display_name) VALUES($1,'Synthetic operator'),($2,'Synthetic buyer')",[actorId,buyer]);
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic shipping','test','integration_fixture')`,[actorId]);
  await pool.query(`INSERT INTO catalog_product(id,code,name,source_kind,qualification_status,publication_status,
    created_by,updated_by,published_at) VALUES($1,'kd-fixture','Fixture','admin','eligible','published','fixture','fixture',now())`,[product]);
  await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
    VALUES($1,$2,'KD_SKU','Synthetic','fixture','fixture')`,[sku,product]);
  await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,key_version,label,client_request_key)
    VALUES($1,$2,'synthetic',$3,'test','home','kd-address-fixture')`,[address,buyer,'e'.repeat(64)]);
  await pool.query("INSERT INTO commerce_wdt_route(scope,start_at) VALUES($1,$2)",[wdtScope,ago(history?24:30*24)]);
  const parcels=new Map<string,{trackingNumber:string;carrierCode:string;description:string;correctionId?:string}>();
  let serial=0,calls=0;
  async function seed(number:number,mode='ordinary',age=1){
    const order=randomUUID(),sync=randomUUID(),id=randomUUID(),quote=randomUUID(),rec=String(++serial);
    const tid='CM20261231'+rec.padStart(12,'0'),at=ago(age),payment=ago(age+1);
    const key='wdt:'+createHash('sha256').update(wdtScope+':'+rec).digest('hex');
    await pool.query(`INSERT INTO commerce_checkout_quote(id,member_id,product_id,sku_id,address_id,address_version,quantity,
      currency,unit_price_cents,subtotal_cents,total_cents,pricing_rule_version,product_version,sku_version,price_version,
      status,idempotency_key,request_hash,expires_at,consumed_at)
      VALUES($1,$2,$3,$4,$5,1,1,'CNY',100,100,100,'kd-fixture',1,1,1,'consumed',$6,$7,now()+interval '1 day',now())`,
      [quote,buyer,product,sku,address,tid,'c'.repeat(64)]);
    await pool.query(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,subtotal_cents,total_cents,
      pricing_rule_version,expires_at,transaction_source_kind,paid_at,terminal_reason,created_at)
      VALUES($1,$2,$3,$4,'paid','CNY',100,100,'kd-fixture',now()+interval '1 day','verified_commerce',$5,'Verified payment',$5)`,
      [order,tid,buyer,quote,payment]);
    await pool.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,
      sku_label,quantity,unit_price_cents,line_subtotal_cents,line_total_cents)
      VALUES($1,1,$2,$3,'kd-fixture','Synthetic','KD_SKU','Synthetic',1,100,100,100)`,[order,product,sku]);
    if(mode!=='unpaid'){
      await pool.query(`INSERT INTO commerce_payment_attempt(order_id,out_trade_no,member_id,payer_openid,app_id,merchant_id,
        amount_cents,currency,quote_id,pricing_rule_version,quote_price_version,expires_at,state)
        VALUES($1,$2,$3,'synthetic-openid',$4,$5,100,'CNY',$6,'kd-fixture',1,now()+interval '1 hour','paid')`,
        [order,tid,buyer,appId,merchantId,quote]);
      await pool.query(`INSERT INTO commission_payment_inbox(notification_id,provider_transaction_id,order_id,app_id,merchant_id,
        amount_cents,currency,verified_paid_at,raw_sha256,state,applied_at,payer_total_cents,composition_status)
        VALUES($1,$2,$3,$4,$5,100,'CNY',now(),$6,'applied',now(),100,'full_cash')`,
        ['notice-'+tid,'transaction-'+tid,order,appId,merchantId,'a'.repeat(64)]);
    }
    if(mode!=='manual')await pool.query(`INSERT INTO commerce_wdt_trade(order_id,scope,actor_id,approval_reference,expected,state,logistics_rec_id)
      VALUES($1,$2,$3,'synthetic-wdt',$4,'shipped',$5)`,[order,wdtScope,actorId,{tid,order_list:[{oid:tid+'-1',spec_no:'fixture',num:1}]},rec]);
    await pool.query(`INSERT INTO commerce_shipping_sync(id,order_id,created_by_member_id,request_key,request_hmac,encrypted_parcel,key_version,evidence_reference)
      VALUES($1,$2,$3,$4,$5,'synthetic','test',$4)`,[sync,order,actorId,key,'f'.repeat(64)]);
    await pool.query(`INSERT INTO commerce_shipment(id,order_id,shipping_sync_id,carrier_name,shipped_at,created_by_member_id,created_at)
      VALUES($1,$2,$3,'Synthetic',$4,$5,$4)`,[id,order,sync,at,actorId]);
    if(mode==='correction')await pool.query(`INSERT INTO commerce_shipment_correction(shipment_id,source_version,corrected_by,
      carrier_name,encrypted_parcel,key_version,evidence_reference,platform_order_state)
      VALUES($1,1,$2,'Synthetic','synthetic','test','fixture-correction',2)`,[id,actorId]);
    if(mode==='aftersale')await pool.query(`INSERT INTO commerce_aftersale_case(order_id,member_id,kind,reason,lines,
      amount_cents,idempotency_key,request_hash) VALUES($1,$2,'return_refund','Synthetic return',$3,100,'synthetic-case',$4)`,
      [order,buyer,JSON.stringify([{quantity:1}]),'f'.repeat(64)]);
    if(mode==='refund')await pool.query(`INSERT INTO commerce_refund_request(order_id,requested_by_member_id,idempotency_key,request_hash,amount_cents,reason)
      VALUES($1,$2,'fixture-refund',$3,100,'Synthetic refund')`,[order,buyer,'a'.repeat(64)]);
    parcels.set(sync,{trackingNumber:'YT'+String(number).padStart(13,'0'),carrierCode:mode==='JD'?'JD':'YTO',description:'PRIVATE'});
    return {order,id,sync,tid};
  }
  const bind={parcelWithClient:async(_c:pg.PoolClient,id:string)=>parcels.get(id)!};
  const run=(reply:Query=async()=>observed())=>runKuaidi100Cycle(config,pool,bind,'/fixture-only',{
    read:()=>raw,query:async(credentials,parcel)=>{
      calls++;
      assert.equal(credentials.key,grant.key);
      assert.deepEqual(Object.keys(parcel).sort(),['carrierCode','trackingNumber']);
      assert.equal(parcel.carrierCode,'YTO');
      return reply(credentials,parcel);
    }});
  const due=async()=>pool.query('UPDATE commerce_kuaidi100_watch SET next_check_at=now() WHERE next_check_at IS NOT NULL');
  const budget=async()=>(await pool.query('SELECT used_queries,stopped_reason FROM commerce_kuaidi100_budget')).rows[0];
  const snapshots=async()=>(await pool.query('SELECT * FROM commerce_shipment_tracking_snapshot')).rows;
  const review=(order:string)=>pool.query(`INSERT INTO commerce_wdt_review(order_id,reason,next_check_at)
    VALUES($1,'WDT_PARCEL_MULTIPLE',now())`,[order]);
  if(history){
    const historical=async(number:number,mode:string,age=48)=>{
      const item=await seed(number,'manual',age),parcel=parcels.get(item.sync)!;
      let revision:string=item.sync,version=1;
      if(mode==='corrected'||mode==='wrongRevision'){
        revision=randomUUID();version=2;parcel.correctionId=revision;
        await pool.query(`INSERT INTO commerce_shipment_correction(id,shipment_id,source_version,corrected_by,carrier_name,
          encrypted_parcel,key_version,evidence_reference,platform_order_state)
          VALUES($1,$2,1,$3,'Synthetic','synthetic','test','fixture-corrected',2)`,[revision,item.id,actorId]);
        await pool.query('UPDATE commerce_shipment SET version=version+1 WHERE id=$1',[item.id]);
      }
      if(mode==='corrected'||mode==='open'||mode==='rejected')
        await pool.query(`INSERT INTO commerce_aftersale_case(order_id,member_id,kind,state,reason,lines,amount_cents,idempotency_key,request_hash)
          VALUES($1,$2,'return_refund',$3,'Synthetic',$4,100,$5,$6)`,[item.order,buyer,
             mode==='open'?'requested':mode==='corrected'?'cancelled':'rejected',JSON.stringify([{quantity:1}]),item.id,'a'.repeat(64)]);
      if(mode==='review')await review(item.order);
      const binding=reportBinding(item.tid,parcel.trackingNumber);
      const tag=kuaidi100WatchTag(config.contacts.hashKey!,wdtScope,parcel.trackingNumber);
      if(mode!=='unseeded')await pool.query(`INSERT INTO commerce_kuaidi100_watch(shipment_id,parcel_revision,binding_hmac,next_check_at,first_check_at)
        VALUES($1,$2,$3,now(),now()-interval '2 hours')`,[item.id,revision,tag]);
      if(mode==='corrected')await pool.query(`INSERT INTO commerce_shipment_tracking_snapshot
        (shipment_id,parcel_revision,source,observed_at,checked_at,events)
        VALUES($1,$2,'huice_logistics',now()-interval '1 hour',now()-interval '1 hour',$3)`,
        [item.id,revision,JSON.stringify([{time:ago(age+0.7),state:'collected',message:''}])]);
      return {shipmentId:item.id,version:mode==='wrongVersion'?version+1:version,
        revision:mode==='wrongRevision'?item.sync:revision,binding:mode==='wrongBinding'?'b'.repeat(64):binding};
    };
    if(scenario==='historical'){
      const corrected=await historical(1,'corrected'),ordinary=await historical(2,'rejected');
      raw=JSON.stringify({...grant,historical:{approvalReference:'fixture-historical',parcels:[corrected,ordinary]}});
      const early=ago(48.5);
      assert.equal(await run(async()=>({observedAt:ago(0),events:[
        {time:early,state:'in_transit',message:''},{time:ago(50),state:'assigned',message:''}]})),'saved');
      const saved=(await snapshots())[0];
      assert.equal(saved.shipment_id,corrected.shipmentId);
      assert.equal(saved.parcel_revision,corrected.revision);
      assert.equal(saved.source,'kuaidi100');
      assert.equal(saved.events[0].time,early);
      assert.ok(saved.events.some((e:{state:string})=>e.state==='collected'));
      assert.ok(!saved.events.some((e:{state:string})=>e.state==='assigned'));
      assert.equal(await run(async()=>observed('delivered')),'saved');
      assert.equal(calls,2);assert.equal((await snapshots()).length,2);
    }else{
      const denied=[];
      for(const mode of ['wrongBinding','wrongVersion','wrongRevision','review','open','unseeded','late'])
        denied.push(await historical(serial+1,mode,mode==='late'?5:48));
      await historical(10,'unlisted');
      raw=JSON.stringify({...grant,historical:{approvalReference:'fixture-historical',parcels:denied}});
      for(let i=0;i<=denied.length;i++)assert.equal(await run(),'idle');
      assert.equal(calls,0);assert.equal((await budget()).used_queries,0);
    }
    return;
  }
  if(scenario==='details'){
    const item=await seed(18);
    const at=(age:number)=>new Date(Date.parse(ago(age))+8*hour).toISOString().slice(0,19).replace('T',' ');
    const data=[{time:at(0.1),context:'合成派件信息，联系电话 0000-00000000'},
      {time:at(0.3),context:'转运站一'},{time:at(0.3),context:'转运站二'},
      {time:at(2.5),context:'旧运单内容不可见'}];
    data[2]!.time=data[1]!.time;
    assert.equal(await run((credentials,parcel)=>queryKuaidi100(credentials,parcel,async()=>Response.json({
      status:'200',state:'5',nu:parcel.trackingNumber,com:'yuantong',data}))), 'saved');
    const [snapshot]=await snapshots();
    assert.equal(calls,1);
    assert.doesNotMatch(JSON.stringify(snapshot),/合成|转运站|0000-00000000|旧运单/);
    const codec=kuaidiDetailCodec(config.contacts.encryptionKey!,config.contacts.keyVersion);
    const rows=codec.open({shipmentId:item.id,parcelRevision:item.sync},snapshot.events[0].encryptedDetails);
    assert.deepEqual(rows.map(e=>e.context),data.slice(0,3).map(e=>e.context));
    assert.equal(snapshot.events[0].state,'out_for_delivery');
    return;
  }
  if(scenario==='conflicts'){
    for(const mode of ['manual','JD','correction','refund','aftersale','unpaid'])await seed(serial+10,mode);
    await seed(22);await seed(22);
    await seed(23,'ordinary',74);
    await review((await seed(24)).order);
    assert.equal(await run(),'idle');assert.equal(calls,0);assert.equal((await budget()).used_queries,0);
    const selected=await seed(25);
    assert.equal(await run(async()=>{await review(selected.order);return observed();}),'changed');
    assert.equal(calls,1);assert.equal((await snapshots()).length,0);
    return;
  }
  if(scenario==='age'){
    const active=await seed(20,'ordinary',96),expired=await seed(21,'ordinary',14*24+1);
    for(const item of [active,expired]){
      const tag=createHmac('sha256',Buffer.from(config.contacts.hashKey!,'hex'))
        .update('cisme-kd100:'+wdtScope+':YTO:'+parcels.get(item.sync)!.trackingNumber).digest('hex');
      await pool.query(`INSERT INTO commerce_kuaidi100_watch(shipment_id,parcel_revision,binding_hmac,next_check_at,first_check_at)
        VALUES($1,$2,$3,now(),now()-interval '90 hours')`,[item.id,item.sync,tag]);
    }
    assert.equal(await run(async()=>observed('delivered')),'saved');
    assert.equal((await snapshots())[0].shipment_id,active.id);
    assert.equal(await run(),'idle');assert.equal(calls,1);return;
  }
  const one=await seed(1);
  if(scenario==='invalid'){
    assert.equal(await run(),'saved');
    const original=await snapshots();
    await due();
    assert.equal(await run(async()=>{throw new Kuaidi100Error('invalid');}),'invalid');
    assert.deepEqual(await snapshots(),original);
    assert.deepEqual(await budget(),{used_queries:2,stopped_reason:null});
    const wait=(await pool.query(`SELECT extract(epoch FROM next_check_at-clock_timestamp()) AS delay
      FROM commerce_kuaidi100_watch WHERE shipment_id=$1`,[one.id])).rows[0].delay;
    assert.ok(Number(wait)>16*3600-30&&Number(wait)<=16*3600);
    const other=await seed(2);
    assert.equal(await run(async()=>observed('delivered')),'saved');
    assert.ok((await snapshots()).some(row=>row.shipment_id===other.id));
    assert.equal(calls,3);
    await due();assert.equal(await run(async()=>observed('delivered')),'saved');
    assert.equal((await snapshots()).find(row=>row.shipment_id===one.id).events[0].state,'delivered');
    assert.equal(calls,4);return;
  }
  if(scenario==='interrupted'){
    assert.equal(await run(),'saved');
    const watch=async()=>(await pool.query(`SELECT first_check_at,next_check_at FROM commerce_kuaidi100_watch
      WHERE shipment_id=$1`,[one.id])).rows[0];
    const before=await watch(),lease=randomUUID();
    await pool.query(`UPDATE commerce_kuaidi100_budget SET lease_id=$1,lease_until=now()+interval '1 minute'`,[lease]);
    const other=await seed(2);
    assert.equal(await run(),'idle');assert.equal(calls,1);
    assert.equal((await pool.query('SELECT lease_id FROM commerce_kuaidi100_budget')).rows[0].lease_id,lease);
    await pool.query(`UPDATE commerce_kuaidi100_budget SET lease_until=now()-interval '1 second'`);
    assert.equal(await run(),'interrupted');assert.equal(calls,1);
    assert.deepEqual((await pool.query('SELECT lease_id,lease_until FROM commerce_kuaidi100_budget')).rows[0],
      {lease_id:null,lease_until:null});
    assert.deepEqual(await budget(),{used_queries:1,stopped_reason:null});
    assert.deepEqual(await watch(),before);
    assert.equal(await run(),'saved');
    assert.ok((await snapshots()).some(row=>row.shipment_id===other.id));
    assert.equal(calls,2);assert.equal((await budget()).used_queries,2);return;
  }
  if(scenario==='merge'){
    const early=ago(0.9),previous=ago(0.7),latest=ago(0.5);
    const event=(time:string,state:string)=>({time,state,message:''});
    const pickup=event(early,'collected'),transit=event(previous,'in_transit');
    await pool.query(`INSERT INTO commerce_shipment_tracking_snapshot
      (shipment_id,parcel_revision,source,observed_at,checked_at,events)
      VALUES($1,$2,'wechat_logistics',now()-interval '30 minutes',now()-interval '30 minutes',$3)`,
      [one.id,one.sync,JSON.stringify([transit,pickup])]);
    const conflicting=event(early,'in_transit');
    const initial=await snapshots();
    assert.equal(await run(async()=>({observedAt:ago(0),events:[event(previous,'delivered'),conflicting]})),'stale');
    assert.deepEqual(await snapshots(),initial);await due();
    const delivered=event(latest,'delivered');
    assert.equal(await run(async()=>({observedAt:ago(0),events:[delivered,event(latest,'held'),conflicting]})),'stale');
    assert.deepEqual(await snapshots(),initial);await due();
    assert.equal(await run(async()=>({observedAt:ago(0),events:[delivered,conflicting]})),'saved');
    const saved=(await snapshots())[0];
    assert.equal(saved.source,'kuaidi100');assert.equal(saved.parcel_revision,one.sync);
    assert.deepEqual(saved.events,[delivered,transit,pickup]);
    const signed=await snapshots();
    const regressed=await transaction(pool,c=>saveTrackingSnapshot(c,
      {shipmentId:one.id,version:1,parcelRevision:one.sync},'kuaidi100',
      {observedAt:ago(0),events:[event(ago(0.1),'in_transit'),conflicting]}));
    assert.equal(regressed,false);assert.deepEqual(await snapshots(),signed);
    await due();assert.equal(await run(),'idle');assert.equal(calls,3);return;
  }
  if(scenario==='parcels'){
    raw=JSON.stringify({...grant,maxParcels:1});
    assert.equal(await run(async()=>{throw Error('Synthetic connection loss');}),'unavailable');
    await seed(2);
    assert.equal(await run(),'idle');
    await due();
    assert.equal(await run(async()=>observed('delivered')),'saved');
    assert.equal((await snapshots())[0].shipment_id,one.id);
    assert.equal(await run(),'idle');
    assert.equal(calls,2);assert.equal((await budget()).used_queries,2);
    return;
  }
  if(scenario==='revoked'){
    assert.equal(await run(async()=>{raw='{}';return observed();}),'changed');
    assert.equal((await snapshots()).length,0);
    raw=JSON.stringify(grant);await due();
    assert.equal(await run(async()=>{
      await pool.query(`UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',
        revoke_reason='Synthetic withdrawal' WHERE member_id=$1`,[actorId]);return observed();
    }),'changed');
    assert.equal((await snapshots()).length,0);
    await due();assert.equal(await run(),'idle');assert.equal(calls,2);
    return;
  }
  if(scenario==='prior'){
    // A new grant with an overlapping window cannot mint another allowance.
    const grantPrior={...grant,existing:{approvalReference:'synthetic-backfill',inTransitSince:ago(3),warehouseVerifiedAt:ago(0.1)}};
    raw=JSON.stringify({...grantPrior,enabled:false});assert.equal(await run(),'disabled');assert.equal(calls,0);
    raw=JSON.stringify(grantPrior);assert.equal(await run(),'saved');assert.equal(calls,1);
    await due();raw=JSON.stringify({...grantPrior,approvalReference:'new-approval'});
    assert.equal(await run(),'idle');assert.equal(calls,1);
    return;
  }
  if(scenario==='denied'||scenario==='config'||scenario==='limited'){
    const reason=scenario==='denied'?'quota':scenario;
    assert.equal(await run(async()=>{throw new Kuaidi100Error(reason);}),'stopped');
    assert.equal((await budget()).stopped_reason,reason);await due();await run();assert.equal(calls,1);return;
  }
  if(scenario==='quota'){
    assert.equal(await run(async()=>{throw new Error('PRIVATE');}),'unavailable');await due();await run();
    assert.equal(calls,1);assert.equal((await budget()).used_queries,1);return;
  }
  const held=await pool.connect();
  try{
    await held.query('BEGIN');await held.query('SELECT id FROM commerce_shipment WHERE id=$1 FOR UPDATE',[one.id]);
    assert.equal(await run(),'idle');assert.equal(calls,0);
  }finally{await held.query('ROLLBACK');held.release();}
  const outcomes=await Promise.all([run(),run()]);
  assert.ok(outcomes.includes('saved'));assert.equal(calls,1);assert.equal(await run(),'idle');
  for(let i=1;i<=2;i++){
    await due();assert.equal(await run(async()=>observed('')),'empty');
    const wait=(await pool.query('SELECT extract(epoch FROM next_check_at-clock_timestamp()) AS delay FROM commerce_kuaidi100_watch')).rows[0];
    assert.ok(Number(wait.delay)>=(2**i)*3600-30);assert.equal((await snapshots()).length,1);
  }
  await due();assert.equal(await run(async()=>observed('delivered')),'saved');
  assert.equal(await run(),'idle');assert.equal(calls,4);
  const saved=await snapshots();
  assert.equal(saved[0].source,'kuaidi100');assert.equal(saved[0].events[0].state,'delivered');
  const mutable=(await pool.query(`SELECT s.logistics_state,s.receipt_confirmed_at,t.signed_at FROM commerce_shipment s
    LEFT JOIN commerce_courier_tracking t ON t.shipment_id=s.id WHERE s.id=$1`,[one.id])).rows[0];
  assert.deepEqual(mutable,{logistics_state:'shipped',receipt_confirmed_at:null,signed_at:null});
  const state=await pool.query('SELECT to_jsonb(b) AS budget,to_jsonb(w) AS watch FROM commerce_kuaidi100_budget b,commerce_kuaidi100_watch w');
  assert.doesNotMatch(JSON.stringify([saved,state.rows]),/SYNTHETIC_SECRET|YT0000000000001|SYNTHETIC_CUSTOMER|PRIVATE/);
}
