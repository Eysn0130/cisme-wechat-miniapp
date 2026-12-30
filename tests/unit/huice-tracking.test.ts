import {expect,it,vi} from 'vitest';
import {importHuiceTracking,mergedReportScans,parseHuiceReport,reportBinding} from '../../services/api/src/huiceTracking.js';

const time=new Date(Date.now()-3600000).toISOString(),paid=new Date(Date.parse(time)-10000);
const scan={state:'in_transit',time};
const number='YT0000000000001',order='CM-SYNTHETIC';
const binding=reportBinding(order,number),input=[{binding,events:[scan]}];
const prepare=(parcel={carrierCode:'YTO',trackingNumber:number},snapshot?:unknown)=>{
 const writes:string[]=[];
 const client={query:vi.fn(async(sql:string,values?:unknown[])=>{
  if(sql.includes('greatest(o.created_at,o.paid_at) AS paid'))return {rows:[{order_number:order,id:'synthetic',version:1,paid,shipping_sync_id:'sync'}]};
  if(sql.includes('FROM commerce_shipment_tracking_snapshot'))return {rows:snapshot?[snapshot]:[]};
  if(sql.includes('FOR UPDATE'))return {rowCount:1};
  if(sql.includes('INSERT INTO')){
   if(sql.includes('tracking_snapshot'))expect(values?.[3]).toBe('huice_logistics');
   expect(JSON.stringify(values)).not.toContain(number);writes.push(sql);return {rowCount:1};
  }
  throw Error('unexpected statement');
 })};
 const source={parcelWithClient:vi.fn().mockResolvedValue(parcel)};
 return {run:(write=false)=>importHuiceTracking(client as any,source,input,write),writes};
};
it('requires the original pair, a supported state, unique scans and strictly dated observations',()=>{
 expect(reportBinding(order,number)).not.toBe(reportBinding(order+'A',number));
 expect(parseHuiceReport(input,new Date())).toEqual(input);
 for(const bad of [[],[...input,...input],[{...input[0],phone:'unknown'}],...[{...scan,time:'2026-02-30'},
  {...scan,time:new Date(Date.now()+100000).toISOString()},{...scan,state:'paid'},{...scan,message:'private'}]
  .map(value=>[{binding,events:[value]}]),[{binding,events:[scan,scan]}]]){
   expect(()=>parseHuiceReport(bad,new Date())).toThrow('HUICE_REPORT_INVALID');
 }
 expect(()=>mergedReportScans([],input[0]!.events,new Date())).toThrow();
 expect(()=>mergedReportScans([{...scan,state:'delivered',message:''}],[scan],paid)).toThrow();
 expect(mergedReportScans([{...scan,message:'private'}],[scan],paid)).toEqual([{...scan,message:''}]);
});
it('does not read a similar number as authority to modify another parcel',async()=>{
 for(const parcel of [{carrierCode:'JD',trackingNumber:number},{carrierCode:'YTO',trackingNumber:'YT0000000000002'}]){
  const test=prepare(parcel);
  expect(await test.run()).toMatchObject({matched:0,applied:0});
  await expect(test.run(true)).rejects.toThrow('HUICE_REPORT_UNMATCHED');
  expect(test.writes).toEqual([]);
 }
});
it('only writes a matched snapshot and audit on apply, never a shipment, receipt or settlement',async()=>{
 const test=prepare();
 expect(await test.run()).toEqual({received:1,matched:1,changed:1,events:1,applied:0});
 expect(test.writes).toEqual([]);
 expect(await test.run(true)).toMatchObject({applied:1});
 expect(test.writes).toHaveLength(2);
 expect(test.writes[0]).toContain('INSERT INTO commerce_shipment_tracking_snapshot');
 expect(test.writes[1]).toContain('INSERT INTO audit_log');
 const repeat=prepare(undefined,{source:'huice_logistics',observed_at:new Date(),checked_at:new Date(),not_before:paid,events:[scan]});
 expect(await repeat.run(true)).toMatchObject({matched:1,applied:0});
 expect(repeat.writes).toEqual([]);
});
