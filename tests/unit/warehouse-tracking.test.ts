import {describe,it,expect,vi} from 'vitest';
import type pg from 'pg';
import {DomainError} from '@cisme/domain';
import {CommerceCourierWatch,queryCarrierObservation} from '../../services/api/src/commerceCourierTracking.js';
import {kuaidiDetailCodec,type KuaidiScan} from '../../services/api/src/kuaidi100Detail.js';
import {readTrackingSnapshot,saveTrackingSnapshot} from '../../services/api/src/shipmentTrackingSnapshot.js';
import {WechatLogisticsClient,type LogisticsTrack} from '../../services/api/src/wechatLogistics.js';
import {WechatLogisticsQueryClient} from '../../services/api/src/wechatLogisticsQuery.js';
import type {DbClient} from '../../services/api/src/db.js';

vi.mock('../../services/api/src/db.js',()=>({
  transaction:async(pool:pg.Pool,run:(db:unknown)=>Promise<unknown>)=>run(pool)
}));

const now=new Date('2025-12-30T11:00:00Z');
const scan='2025-12-30T10:11:12.000Z';
const observation:LogisticsTrack={observedAt:now.toISOString(),events:[
  {time:scan,state:'delivered',code:300003,message:'private remark'}
]};
const identity={shipmentId:'shipment',version:3,parcelRevision:'corrected'};
const failure=(code:string,status=503)=>new DomainError(code,'Unavailable',status);

describe('current parcel observations',()=>{
  it('lets the bound WeChat provider fill in missing JD events without fabricating receipt',async()=>{
    const wechat=vi.fn(async()=>observation);
    for(const status of ['empty','unavailable'] as const){
      const result=await queryCarrierObservation(async()=>({status,events:[]}),wechat);
      expect(result).toMatchObject({provider:'wechat_logistics',tracking:{status:'available',events:[{label:'已签收'}]}});
    }
    expect(wechat).toHaveBeenCalledTimes(2);
    expect(await queryCarrierObservation(async()=>{throw failure('PARCEL_TRACKING_UNAVAILABLE');},wechat))
      .toMatchObject({provider:'wechat_logistics'});
    await expect(queryCarrierObservation(async()=>{throw failure('LOGISTICS_BINDING_CHANGED',409);},wechat))
      .rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
    expect(wechat).toHaveBeenCalledTimes(3);
  });

  it('keeps verified JD results and distinguishes an empty response from an unavailable service',async()=>{
    const wechat=vi.fn(async()=>{throw failure('SHIPPING_OUTBOUND_NOT_AUTHORIZED');});
    const events=[{time:scan,label:'已揽收',message:''}];
    expect(await queryCarrierObservation(async()=>({status:'available',events}),wechat)).toMatchObject({provider:'jd_logistics'});
    expect(await queryCarrierObservation(async()=>({status:'empty',events:[]}),wechat,false)).toMatchObject({provider:'jd_logistics'});
    expect(wechat).not.toHaveBeenCalled();
    expect(await queryCarrierObservation(async()=>({status:'empty',events:[]}),wechat))
      .toMatchObject({provider:'jd_logistics',tracking:{status:'empty'}});
    await expect(queryCarrierObservation(async()=>{throw failure('PARCEL_TRACKING_UNAVAILABLE');},wechat))
      .rejects.toMatchObject({code:'PARCEL_TRACKING_UNAVAILABLE'});
    await expect(queryCarrierObservation(undefined,wechat)).rejects.toMatchObject({code:'SHIPPING_OUTBOUND_NOT_AUTHORIZED'});
    await expect(queryCarrierObservation(async()=>({status:'empty',events:[]}),async()=>{throw failure('LOGISTICS_BINDING_CHANGED',409);}))
      .rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  });

  it.each([40001,40014,42001])('evicts expired token %d without repeating the request',async errcode=>{
    const fetcher=vi.fn(async()=>Response.json({errcode}));
    const invalidate=vi.fn();
    const binding={appId:'wx1234567890abcdef',merchantId:'1234567890',merchantOrderNumber:'CM20261230AAAFBBBD1111',
      transactionId:'synthetic-transaction',payerOpenid:'synthetic-owner',payerTotalCents:123};
    const viewer=new WechatLogisticsClient(async()=>'test-only',()=>{},fetcher,invalidate);
    await expect(viewer.query(binding,'SF','SF1234567890')).rejects.toMatchObject({code:'LOGISTICS_QUERY_UNAVAILABLE'});
    const query=new WechatLogisticsQueryClient(async()=>'test-only',()=>{},fetcher,'query',invalidate);
    await expect(query.assertReady(binding)).rejects.toMatchObject({code:'LOGISTICS_QUERY_NOT_READY'});
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('refreshes empty and unfinished timelines even if the buyer confirmed, retaining a final delivered snapshot',async()=>{
    const read=async(events:unknown[],ageMs:number,received:boolean,warehouse=true)=>{
      const query=vi.fn(async()=>({rows:[{source:'wechat_logistics',checked_at:new Date(Date.now()-ageMs),
        observed_at:now,not_before:new Date('2025-12-30T10:00:00Z'),events}]}));
      const snapshot=await readTrackingSnapshot({query} as unknown as DbClient,{...identity,warehouse},received);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('parcel_revision=$2'),['shipment','corrected']);
      return snapshot?.refreshDue;
    };
    expect(await read([],30_000,false)).toBe(false);
    expect(await read([],61_000,true)).toBe(true);
    expect(await read([],301_000,true,false)).toBe(false);
    expect(await read(observation.events,121_000,false,true)).toBe(true);
    expect(await read(observation.events,121_000,false,false)).toBe(false);
    expect(await read([{time:scan,state:'in_transit'}],301_000,true)).toBe(true);
    expect(await read([{time:scan,label:'已签收'}],301_000,true)).toBe(false);
    expect(await read(observation.events,301_000,false)).toBe(true);
    expect(await read(observation.events,301_000,true)).toBe(false);
    expect(await read([...observation.events,{time:scan,state:'cancelled'}],301_000,true)).toBe(true);
  });

  it('binds an archived huice scan to the current parcel, minimizes fields and never asks the buyer to refresh it',async()=>{
    const events=[
      {time:'2025-12-30T18:00:00+08:00',state:'collected',message:'PRIVATE'},
      {time:scan,state:'in_transit',label:'PRIVATE',note:'PRIVATE'},
      {time:'2025-12-30T10:00:00.000Z',state:'collected'},
      {time:'2025-12-30T09:59:59.000Z',state:'collected'},
      {time:'2025-12-30T10:09:10.000Z',label:'PRIVATE'},
      {time:'2025-12-30T10:09:10.000Z',state:'PRIVATE'},
      {time:'2025-12-30T11:00:01.000Z',state:'delivered'},
      {time:'2025-12-30T10:11:12',state:'delivered'},null
    ];
    const query=vi.fn(async()=>({rows:[{source:'huice_logistics',observed_at:now,
      checked_at:new Date(0),not_before:new Date('2025-12-30T10:00:00.321Z'),events}]}));
    const result=await readTrackingSnapshot({query} as unknown as DbClient,identity,false);
    expect(result).toEqual({source:'huice_logistics',observedAt:now.toISOString(),refreshDue:false,
      events:[{time:scan,state:'in_transit',message:''},{time:'2025-12-30T10:00:00.000Z',state:'collected',message:''}]});
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('parcel_revision=$2'),['shipment','corrected']);
  });

  it('rejects broken or empty report snapshots and never relies on an unrecognized provider',async()=>{
    const read=(events:unknown,source='huice_logistics',observed_at=now)=>readTrackingSnapshot({
      query:async()=>({rows:[{source,events,observed_at,not_before:new Date(0),checked_at:now}]})
    } as unknown as DbClient,identity,false);
    for(const events of [null,[],{},[{time:'2025-02-31T12:00:00Z',state:'delivered'}],
      [{time:scan,state:'PRIVATE',label:'已签收'}],Array.from({length:201},()=>({time:scan,state:'delivered'}))])
      expect(await read(events)).toBeNull();
    expect(await read(observation.events,'unsupported')).toBeNull();
    expect(await read(observation.events,'huice_logistics',new Date(NaN))).toBeNull();
    expect(await read([{time:'2099-01-01T00:00:00Z',state:'delivered'}],'huice_logistics',new Date('2099-01-02T00:00:00Z'))).toBeNull();
    const jd=await read([{time:scan,label:'待自提',message:'PRIVATE'}],'jd_logistics');
    expect(jd?.events).toEqual([{time:scan,label:'待自提',message:''}]);
  });

  it('never archives provider remarks or exposes late, superseded writes as a successful observation',async()=>{
    const query=vi.fn(async(_sql:string,_args:unknown[])=>({rowCount:0}));
    expect(await saveTrackingSnapshot({query} as unknown as DbClient,identity,'wechat_logistics',observation)).toBe(false);
    const [sql,args]=query.mock.calls[0]!;
    expect(sql).toContain('version=$2 FOR SHARE');
    expect(args.slice(0,4)).toEqual(['shipment',3,'corrected','wechat_logistics']);
    expect(JSON.parse(String(args[5]))).toEqual([{time:scan,state:'delivered',message:''}]);
  });

  it('preserves the full current response when earlier scans exceed count or byte limits',async()=>{
    const codec=kuaidiDetailCodec('ab'.repeat(32),'synthetic');
    const at=(seconds:number)=>new Date(Date.parse(scan)-seconds*1000).toISOString();
    const events=Array.from({length:200},(_,i)=>({time:at(i),state:'in_transit',message:''}));
    let stored:unknown[]=events;
    const client={query:async(sql:string,args:unknown[])=>{
      if(sql.includes('INSERT INTO commerce_shipment_tracking_snapshot')){
        stored=JSON.parse(String(args[5]));
        return {rowCount:1};
      }
      return {rows:[{source:'kuaidi100',events:stored,observed_at:now,checked_at:now,not_before:new Date(0)}]};
    }} as unknown as DbClient;
    const save=(rows:KuaidiScan[])=>saveTrackingSnapshot(client,identity,'kuaidi100',
      {observedAt:now.toISOString(),events:[events[0]!]},{codec,rows});
    const archived=()=>codec.open(identity,(stored[0] as {encryptedDetails:string}).encryptedDetails);
    expect(await save([{time:at(500),context:'Previous scan'}])).toBe(true);
    const fresh=Array.from({length:200},(_,i)=>({time:i?at(200+i):scan,context:'Current scan '+i}));
    expect(await save(fresh)).toBe(true);
    expect(archived()).toEqual(fresh);
    expect((await readTrackingSnapshot(client,identity,false,codec))?.events).toHaveLength(399);
    expect((await readTrackingSnapshot(client,identity,false))?.events).toEqual(events);
    expect(await save([...fresh,fresh[0]!])).toBe(false);
    expect(archived()).toEqual(fresh);
    const large=(second:number)=>[{time:at(second),context:'模拟'.repeat(30000)}];
    expect(await save(large(201))).toBe(true);
    expect(await save(large(202))).toBe(true);
    expect(archived()).toHaveLength(200);
    expect(await save(large(203))).toBe(true);
    expect(archived()).toHaveLength(1);
    expect(archived()).toEqual(large(203));
  });

  it.each(['wechat_logistics','jd_logistics','huice_logistics','kuaidi100'] as const)
    ('never treats plaintext on a %s snapshot as authorized scan text',async source=>{
      const detail='已到达杭州转运中心',state='in_transit';
      const events=[
        {time:scan,state,detail,message:'PRIVATE',context:'PRIVATE',location:'PRIVATE',status:'PRIVATE'},
        {time:'2025-12-30T10:10:00.000Z',state,message:detail},
        {time:'2025-12-30T10:09:00.000Z',state,detail:'联系电话 13800000000',message:'PRIVATE'},
        {time:'2025-12-30T10:08:00.000Z',state:'collected',detail,message:'PRIVATE'},
        {time:'2025-12-30T10:07:00.000Z',label:'已揽收',detail:'上海已揽收',message:'PRIVATE'}
      ];
      const expected=[
        {time:scan,state,message:''},
        {time:events[1]!.time,state,message:''},
        {time:events[2]!.time,state,message:''},
        {time:events[3]!.time,state:'collected',message:''},
        {time:events[4]!.time,label:'已揽收',message:''}
      ];
      const query=vi.fn(async(sql:string,args:unknown[])=>{
        if(sql.includes('INSERT INTO commerce_shipment_tracking_snapshot')){
          expect(JSON.parse(String(args[5]))).toEqual(expected);
          return {rowCount:1};
        }
        return {rows:[]};
      });
      expect(await saveTrackingSnapshot({query} as unknown as DbClient,identity,source,{observedAt:now.toISOString(),events})).toBe(true);
      // Recheck the untrusted original values as if already present in an old archive.
      const codec={seal:vi.fn(),open:vi.fn(()=>{throw Error('Synthetic failed authentication');})};
      const snapshot=await readTrackingSnapshot({query:async()=>({rows:[{
        source,events:[{...events[0],encryptedDetails:'invalid'},...events.slice(1)],
        observed_at:now,checked_at:now,not_before:new Date(0)
      }]})} as unknown as DbClient,identity,false,codec);
      expect(snapshot?.events).toEqual(expected);
      expect(codec.open).toHaveBeenCalledTimes(source==='kuaidi100'?1:0);
      expect(JSON.stringify(snapshot)).not.toMatch(/encryptedDetails|PRIVATE|invalid|13800000000/);
    });
});

function fixture(opts:{warehouse?:boolean;authorized?:boolean;validPayment?:boolean;correctedDuringRequest?:boolean}={}){
  let current=true;
  const query=vi.fn(async(sql:string,_args?:unknown[])=>{
    if(sql.includes('WITH due AS'))return {rows:[{shipment_id:'shipment',next_check_at:'lease'}]};
    if(sql.includes(' AS warehouse'))return {rows:[{order_id:'order',version:3,shipping_sync_id:'original',
      member_id:'owner',carrier_name:'旧名称',warehouse:opts.warehouse!==false}]};
    if(sql.includes('commerce_verified_payment_amount'))return {rows:opts.validPayment===false?[]:[{
      id:'order',member_id:'owner',order_number:'CM20261230AAAFBBBD1111',payer_openid:'synthetic-owner',payment_inbox_id:'inbox',
      provider_transaction_id:'synthetic-transaction',payer_total_cents:'123',discount_cents:'0'
    }]};
    if(sql.includes('SELECT 1 FROM commerce_shipment'))return {rowCount:current?1:0};
    if(sql.includes('SELECT s.shipped_at'))return {rows:[{shipped_at:new Date('2025-12-30T09:00:00Z')}]};
    if(sql.includes('UPDATE commerce_courier_tracking')||sql.includes('INSERT INTO commerce_shipment_tracking_snapshot'))return {rowCount:1};
    throw Error('Unexpected SQL');
  });
  const channel=vi.fn(async()=>{if(opts.correctedDuringRequest)current=false;return observation;});
  const lookup=vi.fn(async()=>({status:'unavailable' as const,events:[]}));
  const suffix=vi.fn();
  const watch=new CommerceCourierWatch({query} as unknown as pg.Pool,
    {parcelWithClient:async()=>({carrierCode:'SF',trackingNumber:'SF1234567890',description:'synthetic',
      correctedCarrierName:'顺丰速运',correctionId:identity.parcelRevision})},
    {orderPhoneSuffix:suffix},lookup,{
      appId:'wx1234567890abcdef',merchantId:'1234567890',authorized:()=>opts.authorized!==false,
      client:{query:channel}
    });
  return {watch,query,channel,lookup,suffix};
}

describe('warehouse courier watcher',()=>{
  it('checks the corrected non-JD parcel and saves the verified scan without settling any payment or receipt',async()=>{
    const {watch,query,channel,lookup,suffix}=fixture();
    await watch.runCycle();
    expect(channel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId:'wx1234567890abcdef',merchantId:'1234567890',payerOpenid:'synthetic-owner',payerTotalCents:123
    }),'SF','SF1234567890');
    expect(lookup).not.toHaveBeenCalled();
    expect(suffix).not.toHaveBeenCalled();
    const writes=query.mock.calls.filter(([sql])=>sql.includes('INSERT INTO commerce_shipment_tracking_snapshot'));
    expect(writes).toHaveLength(1);
    expect(writes[0]![1]?.slice(0,4)).toEqual(['shipment',3,'corrected','wechat_logistics']);
    expect(JSON.stringify(query.mock.calls)).not.toMatch(/private remark|UPDATE commerce_order |UPDATE commerce_shipment SET/);
  });

  it.each([{warehouse:false},{authorized:false}])('skips historical and unauthorized parcels %o',async opts=>{
    const {watch,channel,lookup}=fixture(opts);
    await watch.runCycle();
    expect(channel).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses an absent verified payment and ignores a waybill correction during the external read',async()=>{
    const invalid=fixture({validPayment:false});
    await expect(invalid.watch.runCycle()).rejects.toThrow('LOGISTICS_BINDING_CHANGED');
    expect(invalid.channel).not.toHaveBeenCalled();
    const changed=fixture({correctedDuringRequest:true});
    await changed.watch.runCycle();
    expect(changed.channel).toHaveBeenCalledOnce();
    expect(changed.query.mock.calls.some(([sql])=>sql.includes('INSERT INTO commerce_shipment_tracking_snapshot'))).toBe(false);
  });
});
