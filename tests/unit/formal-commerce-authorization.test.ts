import {mkdtemp,writeFile,rm,chmod,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,it,expect,vi} from 'vitest';
import type {AppConfig} from '@cisme/config';
import {commerceAuthorization,commerceTransport} from '../../services/api/src/formalCommerceAuthorization';
const roots:string[]=[];
afterEach(async()=>{vi.unstubAllGlobals();vi.restoreAllMocks();await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'cisme-command-unit-'));roots.push(root);
 const path=join(root,'synthetic-authorization.json');
 const grant={schemaVersion:1,mode:'ordinary-merchant-commerce-commands',environment:'production',appId:'wx4eac2d4fb11d299b',merchantId:'1900000001',approvalReference:'SYNTHETIC-UNIT-ONLY',expiresAt:'2030-01-01T00:00:00Z',capabilities:['order.create','payment.prepare']};
 await writeFile(path,JSON.stringify(grant),{mode:0o600});
 return {path,grant,config:{env:'production'} as AppConfig,profile:{appId:grant.appId,merchantId:grant.merchantId,commerceAuthorizationFile:path} as NonNullable<AppConfig['commerce']['formalProtocol']>};
}
it('does not mistake recovery, staging, broad permissions or a path for live commerce approval',async()=>{
 const f=await fixture(),authorize=commerceAuthorization(f.config,f.profile);
 expect(authorize('payment.prepare')).toBe('SYNTHETIC-UNIT-ONLY');expect(()=>authorize('refund.submit')).toThrow();
 for(const change of [{mode:'ordinary-merchant-recovery-only'},{environment:'staging'},{appId:'wx0000000000000000'},
  {merchantId:'1900000002'},{expiresAt:'bad'},{expiresAt:'2000-01-01T00:00:00Z'},{approvalReference:''},{capabilities:['*']},
  {capabilities:['payment.prepare','payment.prepare']},{capabilities:['transfer.submit']}]){
  await writeFile(f.path,JSON.stringify({...f.grant,...change}));expect(()=>authorize('payment.prepare')).toThrow();
 }
 await writeFile(f.path,JSON.stringify(f.grant));expect(()=>commerceAuthorization({...f.config,env:'staging'},f.profile)('payment.prepare')).toThrow();
 await chmod(f.path,0o644);expect(()=>authorize('payment.prepare')).toThrow();
 await unlink(f.path);expect(()=>authorize('payment.prepare')).toThrow();
 const {commerceAuthorizationFile,...absent}=f.profile;expect(()=>commerceAuthorization(f.config,absent)('payment.prepare')).toThrow();
});
it('dispatches the three ordinary checkout writes, rechecks every send and never permits transfer',async()=>{
 const network=vi.fn(async(_input:unknown,_init:RequestInit)=>new Response('{}'));vi.stubGlobal('fetch',network);vi.spyOn(console,'info').mockImplementation(()=>{});
 const command=vi.fn(()=> 'SYNTHETIC-UNIT-ONLY'),recovery=vi.fn(()=> 'SYNTHETIC-RECOVERY-ONLY'),transport=commerceTransport(command,recovery);
 for(const url of ['https://api.mch.weixin.qq.com/v3/fund-app/mch-transfer/transfer-bills','https://evil.test/v3/pay/transactions/jsapi',
  'http://api.mch.weixin.qq.com/v3/pay/transactions/jsapi','https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi?override=1',
  'https://api.mch.weixin.qq.com/v3/pay/partner/transactions/jsapi'])await expect(transport(url,{method:'POST'})).rejects.toThrow();
 expect(network).not.toHaveBeenCalled();
 for(const [path,cap] of [['/v3/pay/transactions/jsapi','payment.prepare'],['/v3/pay/transactions/out-trade-no/ORDER123/close','payment.close'],['/v3/refund/domestic/refunds','refund.submit']]){
  await transport('https://api.mch.weixin.qq.com'+path,{method:'POST',body:'{}'});expect(command).toHaveBeenLastCalledWith(cap);
 }
 expect(network).toHaveBeenCalledTimes(3);expect(network.mock.calls[0]?.[1]).toMatchObject({redirect:'error'});
 command.mockImplementation(()=>{throw Error('REVOKED');});await expect(transport('https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi',{method:'POST',body:'{}'})).rejects.toThrow('REVOKED');
 expect(network).toHaveBeenCalledTimes(3);
 await transport('https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/ORDER123');expect(recovery).toHaveBeenCalledWith('payment.query');
});

const sharingTerms={effectiveOn:'2026-12-01',maxBps:3000,freezeDays:30,relationType:'PARTNER'} as const;
const approvedSharing={...sharingTerms,grossBps:3000,taxReserveBps:300,personalOpenid:true};
const sharingUrl='https://api.mch.weixin.qq.com/v3/profitsharing/';
const jsapiUrl='https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi';
const sharingPrepay={method:'POST',body:JSON.stringify({settle_info:{profit_sharing:true}})};
it('requires a protected, environment-bound grant matching the approved individual split terms',async()=>{
 const f=await fixture();
 const config={...f.config,wechatProfitSharingEnabled:true,wechatProfitSharing:sharingTerms,wechatProfitSharingEffectiveOn:sharingTerms.effectiveOn};
 const authorize=commerceAuthorization(config,f.profile);
 const full={...f.grant,capabilities:['profitsharing.query','profitsharing.submit','payment.prepare'],profitSharing:approvedSharing};
 for(const capability of ['profitsharing.query','profitsharing.submit'] as const)expect(()=>authorize(capability)).toThrow();
 await writeFile(f.path,JSON.stringify(full));
 expect(authorize('profitsharing.query')).toBe(f.grant.approvalReference);
 expect(authorize('profitsharing.submit')).toBe(f.grant.approvalReference);
 const paused=commerceAuthorization({...config,wechatProfitSharingEnabled:false},f.profile);
 expect(paused('profitsharing.query')).toBe(f.grant.approvalReference);
 expect(()=>paused('profitsharing.submit')).toThrow();
 expect(()=>commerceAuthorization(f.config,f.profile)('profitsharing.submit')).toThrow();
 for(const change of [{personalOpenid:false},{personalOpenid:'true'},{grossBps:2700},{taxReserveBps:90},
   {maxBps:3100},{freezeDays:29},{relationType:'USER'},{effectiveOn:'2026-12-02'}]){
  await writeFile(f.path,JSON.stringify({...full,profitSharing:{...approvedSharing,...change}}));
  expect(()=>authorize('profitsharing.submit')).toThrow();
  expect(()=>authorize('profitsharing.query')).toThrow();
  expect(authorize('payment.prepare')).toBe(f.grant.approvalReference);
 }
 for(const change of [{profitSharing:undefined},{environment:'staging'},{merchantId:'1900000002'},
  {appId:'wx0000000000000001'},{expiresAt:'2001-01-01T00:00:00Z'}]){
  await writeFile(f.path,JSON.stringify({...full,...change}));
  expect(()=>authorize('profitsharing.submit')).toThrow();
 }
 await writeFile(f.path,JSON.stringify({...full,capabilities:['profitsharing.submit']}));
 expect(()=>authorize('profitsharing.submit')).toThrow();
 await writeFile(f.path,JSON.stringify({...full,capabilities:['profitsharing.query']}));
 expect(authorize('profitsharing.query')).toBe(f.grant.approvalReference);
 expect(()=>authorize('profitsharing.submit')).toThrow();
 await unlink(f.path);
 expect(()=>authorize('profitsharing.query')).toThrow();
});
it('never lets a legacy payment grant reserve money for sharing or dispatch personal payouts',async()=>{
 const f=await fixture(),network=vi.fn(async()=>new Response('{}'));
 vi.stubGlobal('fetch',network);vi.spyOn(console,'info').mockImplementation(()=>{});
 const config={...f.config,wechatProfitSharingEnabled:true,wechatProfitSharing:sharingTerms,wechatProfitSharingEffectiveOn:sharingTerms.effectiveOn};
 const recovery=vi.fn(()=>f.grant.approvalReference),transport=commerceTransport(commerceAuthorization(config,f.profile),recovery);
 const ordinary={method:'POST',body:JSON.stringify({amount:{total:10000}})};
 await transport(jsapiUrl,ordinary);
 const submit={method:'POST',body:'{}'};
 for(const extra of [[],['profitsharing.query'],['profitsharing.submit']]){
  await writeFile(f.path,JSON.stringify({...f.grant,capabilities:[...f.grant.capabilities,...extra],profitSharing:approvedSharing}));
  await expect(transport(jsapiUrl,sharingPrepay)).rejects.toThrow();
 }
 await writeFile(f.path,JSON.stringify(f.grant));
 for(const path of ['receivers/add','orders','orders/unfreeze'])
  await expect(transport(sharingUrl+path,submit)).rejects.toThrow();
 await expect(transport(sharingUrl+'orders/S01?transaction_id=TX01')).rejects.toThrow();
 await expect(transport(jsapiUrl,{method:'POST',body:'{'})).rejects.toThrow();
 await expect(transport(new Request(jsapiUrl,sharingPrepay))).rejects.toThrow();
 expect(network).toHaveBeenCalledTimes(1);expect(recovery).not.toHaveBeenCalled();
 const full={...f.grant,capabilities:[...f.grant.capabilities,'profitsharing.query','profitsharing.submit'],profitSharing:approvedSharing};
 await writeFile(f.path,JSON.stringify(full));
 await transport(jsapiUrl,sharingPrepay);
 await transport(sharingUrl+'orders',submit);
 await writeFile(f.path,JSON.stringify({...full,capabilities:['profitsharing.query']}));
 await expect(transport(sharingUrl+'orders',submit)).rejects.toThrow();
 await transport(sharingUrl+'orders/S01?transaction_id=TX01');
 expect(network).toHaveBeenCalledTimes(4);
});
it('limits profit sharing traffic to the approved method/path pairs and keeps logs free of request bodies',async()=>{
 const requestId='synthetic_request_id_001';
 const network=vi.fn(async()=>new Response('{}',{headers:{'Request-ID':requestId}}));
 vi.stubGlobal('fetch',network);
 const logs=vi.spyOn(console,'info').mockImplementation(()=>{});
 const command=vi.fn(()=> 'SYNTHETIC-UNIT-ONLY'),recovery=vi.fn(()=> 'SYNTHETIC-RECOVERY-ONLY');
 const transport=commerceTransport(command,recovery),body=JSON.stringify({account:'synthetic_private_account'});
 for(const [method,paths] of [
   ['GET',['orders/S01?transaction_id=TX01','transactions/TX01/amounts','bills?bill_date=2026-12-01']],
   ['POST',['receivers/add','orders','orders/unfreeze']]
 ] as const){
  for(const path of paths){
   await transport(sharingUrl+path,method==='POST'?{method,body}:{method});
   expect(command).toHaveBeenLastCalledWith(method==='POST'?'profitsharing.submit':'profitsharing.query');
   expect(network).toHaveBeenLastCalledWith(sharingUrl+path,expect.objectContaining({method,redirect:'error',signal:expect.any(AbortSignal)}));
   expect(logs).toHaveBeenLastCalledWith(expect.stringContaining(requestId));
  }
 }
 expect(JSON.stringify(logs.mock.calls)).not.toContain('synthetic_private_account');
 for(const path of ['receivers/delete','return-orders','bills','bills?bill_date=2026-12-01&extra=1',
   'bills?bill_date=26-12-01','orders?override=true','orders/unfreeze?x=y','orders/S01',
   'orders/S01?transaction_id=TX01&transaction_id=TX02','orders/S01?transaction_id=','transactions/TX01/amounts?extra=1',
   'orders/S01?transaction_id='+'1'.repeat(33),'orders/'+'1'.repeat(65)+'?transaction_id=TX01']){
  for(const method of ['GET','POST'])await expect(transport(sharingUrl+path,{method})).rejects.toThrow();
 }
 for(const url of [sharingUrl.replace('https:','http:'),sharingUrl.replace('api.mch.weixin.qq.com','example.invalid'),
   sharingUrl.replace('.com/','.com:444/'),sharingUrl.replace('https://','https://usr@')])
  await expect(transport(url+'orders',{method:'POST',body})).rejects.toThrow();
 await expect(transport(sharingUrl+'orders',{method:'DELETE'})).rejects.toThrow();
 expect(recovery).not.toHaveBeenCalled();expect(network).toHaveBeenCalledTimes(6);
 for(const path of ['/v3/billdownload/file','/v3/bill/downloadurl']){
  await transport('https://api.mch.weixin.qq.com'+path+'?token=synthetic_private_token');
  expect(recovery).toHaveBeenLastCalledWith('bill.read');
 }
 expect(JSON.stringify(logs.mock.calls)).not.toContain('synthetic_private_token');
 expect(network).toHaveBeenCalledTimes(8);
});
