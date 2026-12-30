import {createHash,randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import type {AppConfig} from '@cisme/config';
import {kuaidi100Profile} from '../../services/worker/src/kuaidi100Sync.js';

const identity={appId:'wx-synthetic',merchantId:'1234567890'};
const config={env:'test',commerce:{fulfillment:identity},contacts:{hashKey:'a'.repeat(64)}} as AppConfig;
const grant={...identity,schemaVersion:1,enabled:true,environment:'test',mode:'wdt-yto-tracking',actorId:randomUUID(),
  approvalReference:'fixture-budget',wdtScope:'b'.repeat(64),startsAt:'2026-12-30T00:00:00Z',
  expiresAt:'2027-01-01T00:00:00Z',plan:'prepaid',noOverage:true,autoRenew:false,maxQueries:49,
  customer:'SYNTHETIC_CUSTOMER',key:'SYNTHETIC_KEY'};
const list=Array.from({length:49},(_,i)=>({shipmentId:randomUUID(),revision:randomUUID(),version:i+1,
  binding:createHash('sha256').update(String(i)).digest('hex')}));
const profile=(historical?:unknown)=>kuaidi100Profile(config,JSON.stringify({...grant,historical}),Date.parse('2026-12-31T00:00:00Z'));
it('permits only explicitly approved, bounded and versioned historical parcels',()=>{
  const approvalReference='fixture-historical';
  expect(profile()?.historical).toBeUndefined();
  expect(profile({approvalReference,parcels:list})?.historical?.parcels).toEqual(list);
  for(const patch of [{shipmentId:'*'},{version:0},{version:1.2},{version:'1'},{version:2147483648},
    {revision:''},{binding:'1'.repeat(63)},{binding:'z'.repeat(64)},{trackingNumber:'PRIVATE'}])
    expect(profile({approvalReference,parcels:[{...list[0],...patch}]})).toBeUndefined();
  for(const parcels of [null,[],[null],[...list,list[0]],[list[0],{...list[1],shipmentId:list[0]!.shipmentId.toUpperCase()}],
    [list[0],{...list[1],binding:list[0]!.binding}]])
    expect(profile({approvalReference,parcels})).toBeUndefined();
  for(const historical of [null,{approvalReference,parcels:list,includeAll:true},{parcels:list},
    {approvalReference:grant.approvalReference,parcels:list}])expect(profile(historical)).toBeUndefined();
});
