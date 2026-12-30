import {describe,it,expect,vi} from 'vitest';
import type pg from 'pg';
import {OrderFulfillmentService} from '../../services/api/src/orderFulfillment.js';
import {applyVerifiedCourierReceipt,parcelReview} from '../../services/api/src/shipmentReceipt.js';
import {WdtOrders} from '../../services/worker/src/wangdianOrders.js';
import type {DbClient} from '../../services/api/src/db.js';

vi.mock('../../services/api/src/db.js',()=>({
  transaction:async(pool:pg.Pool,run:(db:unknown)=>Promise<unknown>)=>run(pool)
}));
vi.mock('../../services/api/src/authority.js',()=>({
  requireHistoricalMemberWithClient:async()=> 'test-owner'
}));
vi.mock('../../services/worker/src/wangdianParcel.js',()=>({
  queryWdtParcelHistory:async()=> 'cancelled'
}));

const orderId='11111111-1111-4111-8111-111111111111';
const authority={requireWithClient:vi.fn()} as unknown as ConstructorParameters<typeof OrderFulfillmentService>[1];
const signed=new Date('2026-12-30T00:00:00.000Z');

describe('warehouse parcel review',()=>{
  it('supersedes an old carrier signature, keeps correction accessible and suppresses WeChat confirmation',async()=>{
    let review=true;
    const query=vi.fn(async(sql:string)=>{
      if(sql.includes('FROM commerce_order o WHERE o.id='))return {rows:[{status:'paid'}]};
      if(sql.includes('SELECT * FROM commerce_shipment'))return {rows:[{id:'s',order_id:orderId,logistics_state:'shipped',
        shipping_sync_id:'sync',delivery_method:'express',shipped_at:signed,receipt_confirmed_at:null}]};
      if(sql.includes('FROM commerce_shipping_sync y')){
        expect(sql).toContain(parcelReview('y.order_id'));
        return {rows:[{state:'synced',signed_at:signed,parcel_review:review}]};
      }
      if(sql.includes('FROM commerce_wechat_receipt_observation w')){
        expect(sql).toContain(parcelReview('o.id'));
        return {rows:[{observed_at:signed,platform_order_state:2,in_complaint:false,receipt_held:review}]};
      }
      if(sql.includes('FROM idempotency_operation'))return {rows:[]};
      if(sql.includes('FROM commerce_shipment_tracking_snapshot')){
        expect(review).toBe(false);
        return {rows:[]};
      }
      throw new Error('unexpected projection query');
    });
    const service=new OrderFulfillmentService({query} as unknown as pg.Pool,authority,{} as never,
      {parcelWithClient:async()=>({trackingNumber:'TEST-00001'})} as never,true);
    const blocked={deliveredAt:null,wechatReceipt:{canOpenComponent:false}};
    expect(await service.detailMine('owner',orderId)).toMatchObject({...blocked,logisticsState:'exception',trackingNumber:null});
    expect(await service.detailManagement('admin',orderId)).toMatchObject({...blocked,logisticsState:'shipped',trackingNumber:'TEST-00001'});
    review=false;
    expect(await service.detailMine('owner',orderId)).toMatchObject({deliveredAt:signed.toISOString(),
      logisticsState:'delivered',wechatReceipt:{canOpenComponent:true}});
    expect(query.mock.calls.filter(([sql])=>sql.includes('FROM commerce_shipment_tracking_snapshot'))).toHaveLength(1);
  });

  it('checks each unresolved parcel reason inside the same SQL update used by the receipt watcher',async()=>{
    const query=vi.fn(async(_sql:string)=>({rows:[]}));
    expect(await applyVerifiedCourierReceipt({query} as unknown as DbClient,orderId,'query')).toBeNull();
    const update=query.mock.calls[0]![0];
    expect(update).toContain('UPDATE commerce_shipment');
    expect(update).toContain('AND NOT ('+parcelReview('o.id'));
    for(const reason of ['CANCELLED','MULTIPLE','CONFLICT'])expect(update).toContain('WDT_PARCEL_'+reason);
    expect(query.mock.calls.some(([sql])=>sql.includes('INSERT INTO'))).toBe(false);
  });

  it.each([true,false])('rechecks the original parcel under lock after external cancellation, correction = %s',async corrected=>{
    const query=vi.fn(async(sql:string,args:unknown[])=>{
      if(sql.includes('UPDATE commerce_wdt_trade'))return {rows:[{order_id:orderId,expected:{}}]};
      if(sql.includes('FROM commerce_order WHERE'))return {rows:[{id:orderId}]};
      if(sql.includes('FROM commerce_shipment WHERE'))return {rows:[{id:'s'}]};
      if(sql.includes('FROM commerce_shipment_correction'))return {rowCount:corrected?1:0};
      if(sql.includes('INSERT INTO commerce_wdt_review'))return {rowCount:1};
      throw new Error('unexpected parcel query '+args.length);
    });
    const worker=new WdtOrders({query} as unknown as pg.Pool,{warehouseId:'1',shopId:'2',warehouseNo:'TEST',
      scope:'scope',actorId:'actor',approvalReference:'synthetic',merchantId:'synthetic',appId:'synthetic',
      startAt:signed.toISOString(),carriers:{}},vi.fn(),authority,{} as never,
      {dispatch:vi.fn(),warehouseParcel:async()=>({recId:'1',trackingNumber:'TEST-00001',shippedAt:signed.toISOString(),
        carrierName:'测试快递',carrierCode:'TEST'})});
    if(corrected)await expect(worker.checkRecentParcel()).resolves.toBe(true);
    else await expect(worker.checkRecentParcel()).rejects.toMatchObject({code:'WDT_PARCEL_REVIEW'});
    expect(query.mock.calls[1]![0]).toMatch(/FROM commerce_order .*FOR UPDATE/);
    expect(query.mock.calls[2]![0]).toMatch(/FROM commerce_shipment .*FOR UPDATE/);
    expect(query.mock.calls[3]![0]).toContain('FROM commerce_shipment_correction');
    expect(query.mock.calls.filter(([sql])=>sql.includes('INSERT INTO')).map(([,args])=>args))
      .toEqual(corrected?[]:[[orderId,'WDT_PARCEL_CANCELLED']]);
  });
});
