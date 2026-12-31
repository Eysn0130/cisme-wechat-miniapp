import { describe, expect, it, vi } from 'vitest';
import { shippingReadDelaySeconds } from '../../services/api/src/shippingSync.js';
import { receiptObservation, shippingObservation, shippingSyncAction, unifiedShippingPayload, WechatOrderShippingClient,
  type ShippingBinding, type UnifiedParcel } from '../../services/api/src/wechatOrderShipping.js';

const binding: ShippingBinding = { merchantId: '1900000001', merchantOrderNumber: 'CM20260922TEST',
  transactionId: 'synthetic-transaction-0001', payerOpenid: 'synthetic-openid', payerTotalCents: 59800 };
const parcel: UnifiedParcel = { trackingNumber: 'SYNTHETIC0001', carrierCode: 'SF',
  description: 'CISME 护理套组 × 1', receiverContactMasked: '****1234' };
const uploadTime = '2026-09-22T08:00:00.000Z';
function observed(patch: Record<string, unknown> = {}) {
  return { transaction_id: binding.transactionId, merchant_id: binding.merchantId,
    merchant_trade_no: binding.merchantOrderNumber, openid: binding.payerOpenid,
    paid_amount: binding.payerTotalCents, order_state: 2, in_complaint: false,
    shipping: { delivery_mode: 1, logistics_type: 1, finish_shipping: true, finish_shipping_count: 1,
      shipping_list: [{ tracking_no: parcel.trackingNumber, express_company: parcel.carrierCode }] }, ...patch };
}

describe('WeChat shipping protocol: PRD §8.2 / WX-PAY-MAKE-01', () => {
  it('permits warehouse export only after a read-only check of the paid, unshipped order', async()=>{
    const calls:string[]=[];
    let reply:unknown;
    const check=new WechatOrderShippingClient(async()=>'fixture',
      capability=>{expect(capability).toBe('shipping.query');},
      async(url,init)=>{
        calls.push(new URL(String(url)).pathname);
        expect(JSON.parse(String(init?.body))).toEqual({transaction_id:binding.transactionId,
          merchant_id:binding.merchantId,merchant_trade_no:binding.merchantOrderNumber});
        return Response.json(reply);
      });
    for(const shipping of [undefined,{}, {finish_shipping:false,finish_shipping_count:0,shipping_list:[]}]){
      reply={errcode:0,order:observed({order_state:1,shipping})};
      await expect(check.assertAwaitingDispatch(binding)).resolves.toBeUndefined();
    }
    reply={errcode:10060001};
    await expect(check.assertAwaitingDispatch(binding)).rejects.toMatchObject({code:'WECHAT_SHIPPING_ORDER_NOT_FOUND'});
    for(const patch of [{order_state:2},{order_state:3},{order_state:4},{order_state:5},{order_state:6},
      {order_state:99},{in_complaint:true},{shipping:observed().shipping},{shipping:{finish_shipping_count:1}},
      {shipping:null},{paid_amount:1},{openid:'other'},{merchant_id:'1234567'},{transaction_id:'other'},
      {merchant_trade_no:'other'},{sub_merchant_id:'1234567'}]){
      reply={errcode:0,order:observed({order_state:1,shipping:{},...patch})};
      await expect(check.assertAwaitingDispatch(binding)).rejects.toThrow();
    }
    expect(new Set(calls)).toEqual(new Set(['/wxa/sec/order/get_order']));
  });
  it('constructs a single physical parcel with the persisted timestamp and masked contact', () => {
    const payload = unifiedShippingPayload(binding, parcel, uploadTime);
    expect(payload).toMatchObject({ order_key: { order_number_type: 2, transaction_id: binding.transactionId },
      logistics_type: 1, delivery_mode: 1, upload_time: uploadTime, payer: { openid: binding.payerOpenid } });
    expect(payload.shipping_list).toHaveLength(1);
    expect(payload.shipping_list[0]).toMatchObject({contact:{receiver_contact:'****1234'}});
    for (const receiverContactMasked of ['13800131234', '****123', '****1234\n']) {
      expect(() => unifiedShippingPayload(binding, { ...parcel, receiverContactMasked }, uploadTime)).toThrow();
    }
    const { receiverContactMasked: _contact, ...withoutContact } = parcel;
    expect(() => unifiedShippingPayload(binding, withoutContact, uploadTime)).toThrow();
    expect(() => unifiedShippingPayload(binding, { ...parcel, description: '字'.repeat(121) }, uploadTime)).toThrow();
    expect(() => unifiedShippingPayload(binding, parcel, '2026-02-30T00:00:00.000Z')).toThrow();
  });

  it.each([['local_delivery',2],['pickup',4]] as const)('uses the actual non-courier method %s without a waybill', (deliveryMethod,logisticsType) => {
    const handoff={deliveryMethod,description:parcel.description};
    expect(unifiedShippingPayload(binding,handoff,uploadTime)).toMatchObject({logistics_type:logisticsType,delivery_mode:1});
    expect(unifiedShippingPayload(binding,handoff,uploadTime).shipping_list).toEqual([{item_desc:parcel.description}]);
    const shipping={delivery_mode:1,logistics_type:logisticsType,finish_shipping:true,finish_shipping_count:1,goods_desc:parcel.description};
    expect(shippingObservation(observed({shipping}),binding,handoff).decision).toBe('matched');
    expect(shippingObservation(observed({shipping:{...shipping,shipping_list:[{goods_desc:parcel.description}]} }),binding,handoff).decision).toBe('matched');
    expect(shippingObservation(observed({shipping:{...shipping,logistics_type:3}}),binding,handoff).decision).toBe('conflict');
    expect(shippingObservation(observed({shipping:{...shipping,shipping_list:[{tracking_no:'OTHER0001'}]}}),binding,handoff).decision).toBe('conflict');
    expect(shippingObservation(observed({shipping,in_complaint:true}),binding,handoff).decision).toBe('conflict');
  });

  it.each(['transaction_id', 'merchant_id', 'merchant_trade_no', 'openid', 'paid_amount'])
    ('refuses a different %s even if the shipment looks identical', field => {
      expect(() => shippingObservation(observed({ [field]: 'wrong' }), binding, parcel))
        .toThrow('发货信息需核对');
    });

  it('accepts only exact cash or the independently verified coupon-inclusive payment total', () => {
    const discounted={...binding,payerTotalCents:58100,verifiedDiscount:{paymentTotalCents:59800,discountCents:1700}};
    for (const paid_amount of [58100,59800]) {
      const order=observed({paid_amount,order_state:1,shipping:undefined});
      expect(shippingObservation(order,discounted,parcel).decision).toBe('not_uploaded');
      expect(receiptObservation(order,discounted)).toEqual({platformOrderState:1,inComplaint:false});
      expect(shippingObservation(observed({paid_amount,in_complaint:true}),discounted,parcel).decision).toBe('conflict');
    }
    expect(unifiedShippingPayload(discounted,parcel,uploadTime)).toEqual(unifiedShippingPayload(binding,parcel,uploadTime));
    const refuse=(source:ShippingBinding,raw:unknown)=>{
      expect(()=>shippingObservation(raw,source,parcel)).toThrow();
      expect(()=>receiptObservation(raw,source)).toThrow();
    };
    for (const paid_amount of [0,58099,58101,59799,59801,'59800',null,undefined])refuse(discounted,observed({paid_amount}));
    for (const key of ['transaction_id','merchant_trade_no','merchant_id','openid','sub_merchant_id'])
      refuse(discounted,observed({[key]:'other'}));
    refuse({...binding,payerTotalCents:58100},observed());
    for (const discountCents of [0,-1,1699,1701,1700.1,Number.NaN])
      refuse({...discounted,verifiedDiscount:{paymentTotalCents:59800,discountCents}},observed());
    refuse({...discounted,verifiedDiscount:{paymentTotalCents:Number.MAX_SAFE_INTEGER+1,discountCents:1700}},observed());
  });

  it('does not confuse shipping synchronization with receipt, settlement, complaint or refund', () => {
    expect(shippingObservation(observed(), binding, parcel)).toEqual({ decision: 'matched', platformOrderState: 2, inComplaint: false });
    expect(shippingObservation(observed({ order_state: 5 }), binding, parcel).decision).toBe('conflict');
    expect(shippingObservation(observed({ in_complaint: true }), binding, parcel).decision).toBe('conflict');
    expect(shippingObservation(observed({ order_state: 1, shipping: undefined }), binding, parcel).decision).toBe('not_uploaded');
    expect(shippingObservation(observed({ order_state: 3, shipping: undefined }), binding, parcel).decision).toBe('conflict');
    expect(shippingObservation(observed({ order_state: 1, shipping: {} }), binding, parcel).decision).toBe('not_uploaded');
    expect(shippingObservation(observed({ order_state: 2, shipping: {} }), binding, parcel).decision).toBe('conflict');
    const wrong = observed(); wrong.shipping.shipping_list[0]!.tracking_no = 'OTHER';
    expect(shippingObservation(wrong, binding, parcel).decision).toBe('conflict');
  });

  it('reads receipt states 1–6 and future enums without interpreting 5/6 as receipt', async () => {
    for (const state of [1,2,3,4,5,6,99]) {
      expect(receiptObservation(observed({order_state:state,shipping:undefined}),binding))
        .toEqual({platformOrderState:state,inComplaint:false});
    }
    for(const field of ['transaction_id','merchant_id','merchant_trade_no','openid','paid_amount'])
      expect(()=>receiptObservation(observed({[field]:'wrong'}),binding)).toThrow();
    for(const invalid of [null,'3',3.2,0])
      expect(()=>receiptObservation(observed({order_state:invalid}),binding)).toThrow();
    expect(()=>receiptObservation(observed({in_complaint:'false'}),binding)).toThrow();
    const transport=vi.fn(async()=>new Response(JSON.stringify({errcode:0,order:observed({order_state:3})})));
    const upload=vi.spyOn(WechatOrderShippingClient.prototype,'uploadOnce');
    let queryGrantChecks=0;
    const client=new WechatOrderShippingClient(async()=> 'synthetic-token',capability=>{
      expect(capability).toBe('shipping.query');
      queryGrantChecks++;
    },transport);
    expect(await client.queryOrder(binding)).toEqual({platformOrderState:3,inComplaint:false});
    expect(transport).toHaveBeenCalledTimes(1);
    expect(queryGrantChecks).toBe(3);
    expect(upload).not.toHaveBeenCalled();upload.mockRestore();
  });

  it('defaults to no outbound permission before acquiring credentials', async () => {
    const token = vi.fn(async () => 'synthetic-token'), transport = vi.fn();
    const client = new WechatOrderShippingClient(token, undefined, transport);
    await expect(client.query(binding, parcel)).rejects.toMatchObject({ code: 'WECHAT_SHIPPING_OUTBOUND_NOT_AUTHORIZED' });
    expect(token).not.toHaveBeenCalled(); expect(transport).not.toHaveBeenCalled();
  });

  it('checks expiry/revocation again after token acquisition', async () => {
    let active = true;
    const token = async () => { active = false; return 'synthetic-token'; };
    const authorize = () => { if (!active) throw Error('REVOKED'); }, transport = vi.fn();
    await expect(new WechatOrderShippingClient(token, authorize, transport).query(binding, parcel)).rejects.toThrow('REVOKED');
    expect(transport).not.toHaveBeenCalled();
  });

  it('uses only the fixed official endpoint, bounded response and no redirects', async () => {
    const transport = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, order: observed() })));
    const client = new WechatOrderShippingClient(async () => 'synthetic-token', () => {}, transport);
    expect((await client.query(binding, parcel)).decision).toBe('matched');
    expect(transport.mock.calls[0]).toEqual([
      'https://api.weixin.qq.com/wxa/sec/order/get_order?access_token=synthetic-token',
      expect.objectContaining({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) })
    ]);
  });

  it('distinguishes a missing platform order from a verified order that can be uploaded',async()=>{
    const transport=vi.fn(async()=>new Response(JSON.stringify({errcode:10060001,errmsg:"支付单不存在"})));
    const client=new WechatOrderShippingClient(async()=>"synthetic-token",()=>{},transport);
    await expect(client.query(binding,parcel)).rejects.toMatchObject({code:"WECHAT_SHIPPING_ORDER_NOT_FOUND"});
    expect(transport).toHaveBeenCalledOnce();
  });

  it('backs off by phase age after the durable query counter saturates and stops at one day',()=>{
    expect([1,2,3,4].map(n=>shippingReadDelaySeconds(n,0))).toEqual([10,20,40,80]);
    expect([0,900,3600,14400,86399,86400].map(seconds=>shippingReadDelaySeconds(5,seconds*1000)))
      .toEqual([300,900,3600,14400,1,null]);
    expect(shippingReadDelaySeconds(1,86400_000)).toBeNull();
    expect(shippingReadDelaySeconds(5,Number.NaN)).toBeNull();
    expect(shippingReadDelaySeconds(5,-1)).toBeNull();
  });

  it('extends reads only and rejects conflicting, disputed or inconsistent upload observations',()=>{
    const pending={decision:'not_uploaded' as const,platformOrderState:1,inComplaint:false};
    for (const state of ['dispatching','verifying'] as const) {
      expect(shippingSyncAction(state,5,pending,true)).toEqual({state:'verifying',action:'query'});
      expect(shippingSyncAction(state,5,{...pending,decision:'conflict'},true)).toEqual({state:'manual_review',action:'none'});
    }
    for(const state of ['prepared','dispatching','verifying'] as const){
      for(const bad of [{...pending,inComplaint:true},{...pending,platformOrderState:2},
        {...pending,decision:'matched' as const,platformOrderState:5}]){
        expect(shippingSyncAction(state,5,bad,true)).toEqual({state:'manual_review',action:'none'});
      }
    }
    for (const state of ['manual_review','synced'] as const)
      expect(shippingSyncAction(state,5,pending,true)).toEqual({state,action:'none'});
  });

  it('never retries uploads or leaks token URLs on timeout, rejection or oversized response', async () => {
    const cases = [async () => { throw Error('https://api.weixin.qq.com/?access_token=SECRET'); },
      async () => new Response(JSON.stringify({ errcode: 10060023, errmsg: 'SECRET unchanged' })),
      async () => new Response(JSON.stringify({ errcode: 0, extra: 'x'.repeat(70_000) }))];
    for (const fetcher of cases) {
      const transport = vi.fn(fetcher);
      const client = new WechatOrderShippingClient(async () => 'SECRET', () => {}, transport);
      await expect(client.uploadOnce(binding, parcel, uploadTime)).rejects.toMatchObject({ code: 'WECHAT_SHIPPING_UPLOAD_OUTCOME_UNKNOWN' });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it('refreshes a token rejected by WeChat and uploads only the same validated parcel',async()=>{
    let current='old';
    const transport=vi.fn(async(input:any)=>Response.json({errcode:String(input).endsWith('=old')?42001:0}));
    const client=new WechatOrderShippingClient(async()=>current,()=>{},transport,()=>{current='new';});
    expect(await client.uploadOnce(binding,parcel,uploadTime)).toEqual({acknowledged:true});
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('queries after crash or uncertain outcome and never consumes re-shipping on an automatic retry', () => {
    const absent = { decision: 'not_uploaded' as const, platformOrderState: 1, inComplaint: false };
    expect(shippingSyncAction('prepared', 0)).toEqual({ state: 'prepared', action: 'query' });
    expect(shippingSyncAction('prepared', 1, absent)).toEqual({ state: 'dispatching', action: 'upload_once' });
    expect(shippingSyncAction('prepared',5,absent).action).toBe('upload_once');
    for (const state of ['dispatching', 'verifying'] as const) {
      for (let attempts = 0; attempts < 5; attempts++) expect(shippingSyncAction(state, attempts, absent).action).toBe('query');
      expect(shippingSyncAction(state, 5, absent)).toEqual({ state: 'manual_review', action: 'none' });
    }
    expect(shippingSyncAction('verifying', 3, { ...absent, decision: 'matched', platformOrderState: 2 }))
      .toEqual({ state: 'synced', action: 'none' });
    expect(shippingSyncAction('manual_review', 8, { ...absent, decision: 'matched' }).state).toBe('manual_review');
  });
});
