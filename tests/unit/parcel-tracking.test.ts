import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {queryJdTracking} from '../../services/api/src/parcelTracking.js';

const clock = () => Date.parse('2026-12-01T02:35:00Z');
const waybill = 'JD-FIXTURE-00001';
const credentials = {appKey:'test-key',appSecret:'test-secret',accessToken:'test-token',
  customerCode:'TEST-CISME',userIdentity:'TEST',expiresAt:'2027-01-01T00:00:00Z'};
let directory: string;
let file: string;
const node = (operationType: string, operationCode: string, operationTime: string) => ({
  waybillNo:waybill,operationType,operationCode,operationTime,remark:'合成承运商节点',
  operatorName:'不返回的字段',extend:{operatorPhone:'不返回的字段'}
});
const reply = (trackings: unknown[]) => Response.json({content:{code:1000,data:[{trackings}]}});
beforeEach(() => {
  directory=mkdtempSync(join(tmpdir(),'cisme-jd-tracking-test-'));
  file=join(directory,'merchant.json');
  writeFileSync(file,JSON.stringify(credentials),{mode:0o600});
});
afterEach(() => rmSync(directory,{recursive:true,force:true}));

it('signs the exact JD Standard Tracking SDK request and shows only verified current parcel observations', async () => {
  const collected=node('2002','200001','2026-11-30 16:30:00');
  const provider=vi.fn(async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url=new URL(String(input));
    expect(url.origin+url.pathname).toBe('https://api.jdl.com/jd/tracking/query');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      'LOP-DN':'Tracking_JD',app_key:'test-key',access_token:'test-token',timestamp:'2026-12-01 10:35:00',
      v:'2.0',sign:'kKAd5we77+nAuRNJbSPJsNadhS9BaF2dNp6/IEdWy84=',algorithm:'HMacSHA256'
    });
    expect(options).toMatchObject({method:'POST',redirect:'error',headers:{'Content-Type':'application/json;charset=UTF-8'}});
    expect(JSON.parse(String(options?.body))).toEqual([{referenceNumber:waybill,referenceType:'20000',customerCode:'TEST-CISME',scope:0,userIdentity:'TEST'}]);
    return reply([collected,node('2006','10034','2026-12-01 09:30:00'),
      node('2006','200094','2026-12-01 10:30:00'),collected,node('2006','10042','2026-12-01 09:00:00')]);
  });
  const result=await queryJdTracking(file,waybill.toLowerCase(),provider,clock);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(result).toEqual({status:'available',events:[
    {label:'已退回',time:'2026-12-01T02:30:00.000Z',message:'合成承运商节点'},
    {label:'已签收',time:'2026-12-01T01:30:00.000Z',message:'合成承运商节点'},
    {label:'部分签收',time:'2026-12-01T01:00:00.000Z',message:'合成承运商节点'},
    {label:'已揽收',time:'2026-11-30T08:30:00.000Z',message:'合成承运商节点'}
  ]});
});

it('separates carrier-empty, account-denied and interrupted queries', async () => {
  const provider=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({code:2010}))
    .mockResolvedValueOnce(Response.json({code:2001,msg:'provider-secret'}))
    .mockResolvedValueOnce(Response.json({code:2100}))
    .mockRejectedValueOnce(Error('unlogged signed upstream URL'));
  expect(await queryJdTracking(file,waybill,provider,clock)).toEqual({status:'empty',events:[]});
  expect(await queryJdTracking(file,waybill,provider,clock)).toEqual({status:'unavailable',events:[]});
  expect(await queryJdTracking(file,waybill,provider,clock)).toEqual({status:'unavailable',events:[]});
  await expect(queryJdTracking(file,waybill,provider,clock)).rejects.toMatchObject({code:'PARCEL_TRACKING_UNAVAILABLE',status:503});
});

it('rejects a different waybill or impossible time without returning partial data', async () => {
  const good=node('2002','200001','2026-11-30 16:30:00');
  const provider=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(reply([good,{...good,waybillNo:'JD-OTHER-00002'}]))
    .mockResolvedValueOnce(reply([{...good,operationTime:'2026-02-30 10:00:00'}]));
  await expect(queryJdTracking(file,waybill,provider,clock)).rejects.toMatchObject({code:'PARCEL_TRACKING_UNAVAILABLE'});
  await expect(queryJdTracking(file,waybill,provider,clock)).rejects.toMatchObject({code:'PARCEL_TRACKING_UNAVAILABLE'});
});

it('supports an authorized JD business unit and declines ambiguous credentials', async () => {
  const {customerCode: _customerCode, ...rest}=credentials;
  const config={...rest,businessUnitCode:'EBU-TEST'};
  const provider=vi.fn<typeof fetch>().mockResolvedValue(Response.json({code:2010}));
  writeFileSync(file,JSON.stringify({...config,customerCode:'TEST-CISME'}));
  expect(await queryJdTracking(file,waybill,provider,clock)).toMatchObject({status:'unavailable'});
  expect(provider).not.toHaveBeenCalled();
  writeFileSync(file,JSON.stringify(config));
  expect(await queryJdTracking(file,waybill,provider,clock)).toMatchObject({status:'empty'});
  const [query]=JSON.parse(String(provider.mock.calls[0]?.[1]?.body));
  expect(query).toMatchObject({businessUnitCode:'EBU-TEST'});
  expect(query).not.toHaveProperty('customerCode');
});

it('does no outbound work without current protected credentials and honors revocation during the query', async () => {
  const provider=vi.fn<typeof fetch>().mockImplementation(async () => {
    rmSync(file);
    return reply([node('2002','200001','2026-11-30 16:30:00')]);
  });
  expect(await queryJdTracking(undefined,waybill,provider,clock)).toMatchObject({status:'unavailable'});
  expect(await queryJdTracking(file,waybill,provider,()=>Date.parse(credentials.expiresAt))).toMatchObject({status:'unavailable'});
  chmodSync(file,0o644);
  expect(await queryJdTracking(file,waybill,provider,clock)).toMatchObject({status:'unavailable'});
  expect(provider).not.toHaveBeenCalled();
  chmodSync(file,0o600);
  expect(await queryJdTracking(file,waybill,provider,clock)).toEqual({status:'unavailable',events:[]});
  expect(provider).toHaveBeenCalledTimes(1);
});

it('accepts only a current unambiguous full delivery for a gift receipt', async () => {
  const {signedDelivery} = await import('../../services/api/src/parcelTracking.js');
  const now = new Date(clock()), time = now.toISOString();
  const signed = {time,label:'已签收',message:''};
  for (const label of ['已退回','部分签收','已拒收','物流更新','运输异常']) {
    expect(signedDelivery({status:'available',events:[signed,{...signed,label}]},now)).toBeNull();
  }
  expect(signedDelivery({status:'available',events:[signed]},new Date(+now-1))).toBeNull();
  expect(signedDelivery({status:'available',events:[signed]},now)).toEqual(now);
});

it('uses only the bound four-digit suffix once when JD rejects the merchant scope for this waybill',async()=>{
  const provider=vi.fn(async (_:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    const [request]=JSON.parse(String(init?.body));
    if(request.customerCode)return Response.json({code:2102});
    expect(request).toEqual({referenceNumber:waybill,referenceType:'20000',phone:'0123',scope:0,userIdentity:'TEST'});
    return reply([node('2006','10034','2026-12-01 09:30:00')]);
  });
  const suffix=vi.fn(async()=>'0123');
  expect(await queryJdTracking(file,waybill,provider,clock,suffix)).toMatchObject({status:'available',events:[{label:'已签收'}]});
  expect(provider).toHaveBeenCalledTimes(2);expect(suffix).toHaveBeenCalledTimes(1);
  const forbidden=vi.fn(async()=>Response.json({code:2100}));
  suffix.mockClear();expect(await queryJdTracking(file,waybill,forbidden,clock,suffix)).toMatchObject({status:'unavailable'});
  expect(suffix).not.toHaveBeenCalled();
});
