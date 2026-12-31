import {afterAll,expect,it} from 'vitest';
import {resetDatabase,testPool} from '@cisme/testkit';
import {AuthorityService} from '../../services/api/src/authority.js';
import {transaction} from '../../services/api/src/db.js';
import {OrderFulfillmentService} from '../../services/api/src/orderFulfillment.js';
import {kuaidiDetailCodec,type KuaidiScan} from '../../services/api/src/kuaidi100Detail.js';
import {readTrackingSnapshot,saveTrackingSnapshot,type TrackingEvent} from '../../services/api/src/shipmentTrackingSnapshot.js';
import {kdScenario} from './kuaidi100SyncFixture.js';

const pool=testPool();
afterAll(()=>pool.end());

it('enriches only the current waybill and retains verified details across partial scans',async()=>{
  await resetDatabase(pool);
  await kdScenario(pool,'prior');
  const row=(await pool.query(`SELECT s.id,s.version,s.order_id,s.shipping_sync_id,s.created_by_member_id,o.member_id
    FROM commerce_shipment s JOIN commerce_order o ON o.id=s.order_id`)).rows[0];
  const key={shipmentId:row.id,parcelRevision:row.shipping_sync_id,version:row.version};
  const codec=kuaidiDetailCodec('ab'.repeat(32),'fixture-v1');
  const read=(authorized=true)=>transaction(pool,c=>readTrackingSnapshot(c,key,false,authorized?codec:undefined));
  const save=(events:TrackingEvent[],rows?:KuaidiScan[],source:'kuaidi100'|'wechat_logistics'='kuaidi100')=>
    transaction(pool,c=>saveTrackingSnapshot(c,key,source,{observedAt:new Date().toISOString(),events},
      rows?{codec,rows}:undefined));
  const clock=Math.floor(Date.now()/1000)*1000;
  const scan=new Date(clock-900000).toISOString(),early=new Date(clock-1200000).toISOString();
  const precise=new Date(clock-900000+125).toISOString();
  const state='in_transit',detail='【合成网点】模拟快件，请联系 13800000000。';
  const pickup={time:early,state:'collected',message:''};
  const transit={time:precise,state,message:''};
  await pool.query(`UPDATE commerce_shipment_tracking_snapshot SET source='huice_logistics',events=$1,
    observed_at=now()-interval '1 minute',checked_at=now()-interval '1 minute' WHERE shipment_id=$2`,
    [JSON.stringify([transit,pickup]),row.id]);
  const extraTime=new Date(clock-1020000).toISOString();
  const scans=[
    {time:scan,context:detail,status:'原始状态',location:'模拟站点'},
    {time:scan,context:'取件码 TEST-0001'},
    {time:scan,context:'取件码 TEST-0001'},
    {time:extraTime,context:'未知历史扫描',status:'未分类'},
    {time:early,context:'模拟初始扫描'}
  ];
  const withStatus=(r:KuaidiScan,state='unknown')=>({time:r.time,state,message:'',detail:r.context,
    ...(r.status!==undefined?{status:r.status}:{}),...(r.location!==undefined?{location:r.location}:{})});
  expect(await save([{time:scan,state,detail,message:'PRIVATE'},{time:scan,state,message:''},pickup],scans)).toBe(true);
  const enriched=scans.map((r,i)=>withStatus(r,i===0?state:r.time===early?'collected':'unknown'));
  expect((await read())?.events).toEqual(enriched);
  expect((await read(false))?.events).toEqual([transit,pickup]);
  // A later partial response supplies every row at its second. Retain
  // omitted seconds and do not multiply repeated rows across polls.
  expect(await save([transit],scans.slice(0,3))).toBe(true);
  expect((await read())?.events).toEqual(enriched);
  expect(await save([{time:scan,state,message:'PRIVATE',detail:'PRIVATE'}])).toBe(true);
  expect(await save([{time:scan,state:'held',message:''}])).toBe(false);
  expect(await save([{time:new Date(clock-30000).toISOString(),state,message:''}],scans,'wechat_logistics')).toBe(false);
  expect((await read())?.events).toEqual(enriched);
  const stored=(await pool.query('SELECT events FROM commerce_shipment_tracking_snapshot WHERE shipment_id=$1',[row.id])).rows[0].events;
  expect(stored).toEqual([{...transit,encryptedDetails:expect.any(String)},pickup]);
  expect(JSON.stringify(stored)).not.toMatch(/PRIVATE|13800000000|TEST-0001|模拟|未知历史/);
  expect(codec.open(key,stored[0].encryptedDetails)).toEqual(scans);
  expect(codec.open({...key,shipmentId:'another'},stored[0].encryptedDetails)).toEqual([]);
  expect(codec.open({...key,parcelRevision:'another'},stored[0].encryptedDetails)).toEqual([]);
  const wrongKey=kuaidiDetailCodec('cd'.repeat(32),'fixture-v1');
  expect((await transaction(pool,c=>readTrackingSnapshot(c,key,false,wrongKey)))?.events).toEqual([transit,pickup]);

  const service=new OrderFulfillmentService(pool,new AuthorityService(pool,'test'),{} as never,{
    parcelWithClient:async()=>({carrierCode:'YTO',trackingNumber:'YT0000000000001',description:'Synthetic'})
  } as never,true,undefined,undefined,undefined,undefined,codec);
  const deliveryEvents=enriched.map(({message:_,...fields})=>fields);
  expect(await service.detailMine(row.member_id,row.order_id)).toHaveProperty('deliveryEvents',deliveryEvents);
  expect(await service.detailManagement(row.created_by_member_id,row.order_id)).toHaveProperty('deliveryEvents',deliveryEvents);
  expect(await service.trackingMine(row.member_id,row.order_id)).toMatchObject({source:'kuaidi100',events:enriched,refreshDue:false});
  const listing=await service.managementList(row.created_by_member_id,{state:'all'});
  expect(listing).toMatchObject({items:[{id:row.order_id}]});
  expect(JSON.stringify(listing)).not.toMatch(/deliveryEvents|encryptedDetails|13800000000|TEST-0001|模拟|未知历史/);
  expect(JSON.stringify((await pool.query('SELECT * FROM audit_log')).rows)).not.toMatch(/13800000000|TEST-0001|未知历史/);
  await expect(service.detailManagement(row.member_id,row.order_id)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  await expect(service.detailMine(row.created_by_member_id,row.order_id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  await expect(service.trackingMine(row.created_by_member_id,row.order_id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  await expect(service.trackingMine(row.member_id,row.order_id,true)).rejects.toMatchObject({code:'LOGISTICS_ACTIVE_SESSION_REQUIRED'});
  const updated={time:scan,context:'仅更新此秒'};
  expect(await save([transit],[updated])).toBe(true);
  expect((await read())?.events).toEqual([withStatus(updated,state),...enriched.slice(3)]);
  await pool.query(`INSERT INTO commerce_wdt_review(order_id,reason,next_check_at)
    VALUES($1,'WDT_PARCEL_CONFLICT',now())`,[row.order_id]);
  expect(await service.detailMine(row.member_id,row.order_id)).not.toHaveProperty('deliveryEvents');
  expect(await service.detailManagement(row.created_by_member_id,row.order_id)).not.toHaveProperty('deliveryEvents');
  await expect(service.trackingMine(row.member_id,row.order_id)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  const correction=(await pool.query(`INSERT INTO commerce_shipment_correction(shipment_id,source_version,corrected_by,
    carrier_name,encrypted_parcel,key_version,evidence_reference,platform_order_state)
    VALUES($1,$2,$3,'Synthetic','synthetic','test','fixture-correction',2) RETURNING id`,
    [row.id,row.version,row.created_by_member_id])).rows[0];
  await pool.query('UPDATE commerce_shipment SET version=version+1 WHERE id=$1',[row.id]);
  expect(await read()).toBeNull();
  const fresh={...key,version:key.version+1};
  expect(await transaction(pool,c=>saveTrackingSnapshot(c,fresh,'kuaidi100',
    {observedAt:new Date().toISOString(),events:[transit]},{codec,rows:scans}))).toBe(false);
  fresh.parcelRevision=correction.id;
  await transaction(pool,async c=>{
    expect(await saveTrackingSnapshot(c,fresh,'kuaidi100',{observedAt:new Date().toISOString(),events:[transit]})).toBe(true);
    expect((await readTrackingSnapshot(c,fresh,false,codec))?.events).toEqual([transit]);
  });
},30000);
