import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@cisme/config';

// Only synthetic temporary manifests are opened. No merchant files or network.
const profile={
 APP_ENV:'production',DATABASE_URL:'postgres://local/test',APP_SESSION_SECRET:'synthetic-session',
 UPLOAD_TOKEN_SECRET:'synthetic-upload',ADMIN_API_TOKEN:'synthetic-admin',OBJECT_STORAGE_PROFILE:'synthetic',
 WECHAT_APP_ID:'wx4eac2d4fb11d299b',WECHAT_APP_SECRET:'synthetic',
 CONTACT_ENCRYPTION_KEY:'a'.repeat(64),CONTACT_HASH_KEY:'b'.repeat(64),
 COMMERCE_ORDER_FLOW_ENABLED:'true',COMMERCE_FORMAL_PROTOCOL_CONFIG_ENABLED:'true',
 COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE:'/synthetic/commands',
 COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:'/synthetic/recovery',
 COMMERCE_FORMAL_MERCHANT_ID:'1900000001',COMMERCE_FORMAL_MERCHANT_SERIAL:'SYNTHETIC_MERCHANT',
 COMMERCE_FORMAL_MERCHANT_PRIVATE_KEY_FILE:'/synthetic/key',COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE:'/synthetic/cert',
 COMMERCE_FORMAL_API_V3_KEY_FILE:'/synthetic/v3',COMMERCE_FORMAL_PLATFORM_TRUST_FILE:'/synthetic/trust',
 COMMERCE_FORMAL_PAYMENT_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/callback',
 COMMERCE_FORMAL_REFUND_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/refund-callback',
 COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/transfer-callback',
 COMMERCE_FORMAL_TRANSFER_SCENE_ID:'1005'
};
const profit={
 WECHAT_PROFIT_SHARING_ENABLED:'true',WECHAT_PROFIT_SHARING_EFFECTIVE_ON:'2025-01-01',
 WECHAT_PROFIT_SHARING_RELATION:'PARTNER',WECHAT_PROFIT_SHARING_MAX_BPS:'3000',WECHAT_PROFIT_SHARING_FREEZE_DAYS:'30'
};
const transfer={
 WECHAT_OFFICER_TRANSFER_ENABLED:'true',WECHAT_OFFICER_TRANSFER_CUTOFF:'2025-01-01T12:34:56.123Z',
 WECHAT_OFFICER_TRANSFER_PER_BILL_CENTS:'20000',WECHAT_OFFICER_TRANSFER_PER_USER_DAILY_CENTS:'200000',
 WECHAT_OFFICER_TRANSFER_DAILY_CENTS:'5000000'
};
const enabled={...profile,...profit,...transfer};

describe('old transfer flags cannot reopen a general officer payout channel',()=>{
 it('never derives a merchant transfer from checkout, transfer scene or split grants',()=>{
  for(const env of [profile,{...profile,...profit},{...profile,...profit,WECHAT_OFFICER_TRANSFER_ENABLED:'false'}])
   expect(loadConfig(env).wechatOfficerTransfer).toBeUndefined();
 });
 it('rejects a leftover enabled, paused or partially configured payout channel',()=>{
  for(const env of [enabled,{...profile,...transfer},{...enabled,WECHAT_OFFICER_TRANSFER_ENABLED:'false'},
   {...profile,WECHAT_OFFICER_TRANSFER_ENABLED:'true'},{...profile,WECHAT_OFFICER_TRANSFER_CUTOFF:transfer.WECHAT_OFFICER_TRANSFER_CUTOFF}])
   expect(()=>loadConfig(env)).toThrow('WECHAT_OFFICER_TRANSFER_RETIRED');
 });
});


const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const cohort=Array.from({length:33},(_,i)=>(i+1).toString(16).padStart(64,'0'));
const digest=(rows:string[])=>createHash('sha256').update(rows.join('\n')).digest('hex');
function reviewed(rows=cohort){
 const dir=mkdtempSync(join(tmpdir(),'cisme-officer-cohort-'));dirs.push(dir);
 const file=join(dir,'reviewed.json');
 writeFileSync(file,JSON.stringify(rows),{mode:0o600});
 return {...profile,...profit,WECHAT_OFFICER_SUPPLEMENT_ENABLED:'true',
  WECHAT_OFFICER_SUPPLEMENT_CUTOFF:'2025-01-01T16:00:00.000Z',
  WECHAT_OFFICER_SUPPLEMENT_EFFECTIVE_ON:'2025-01-02',
  WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE:file,WECHAT_OFFICER_SUPPLEMENT_COHORT_SHA256:digest(rows),
  WECHAT_OFFICER_SUPPLEMENT_PER_BILL_CENTS:'20000',WECHAT_OFFICER_SUPPLEMENT_DAILY_CENTS:'5000000',
  WECHAT_OFFICER_SUPPLEMENT_PER_USER_DAILY_CENTS:'200000'};
}

describe('reviewed historical supplement',()=>{
 it('defaults to off, binds all 33 entries and separates query-only mode from ordinary profit sharing',()=>{
  expect(loadConfig({...profile,...profit,WECHAT_OFFICER_SUPPLEMENT_ENABLED:'false'}).wechatOfficerTransfer).toBeUndefined();
  const env=reviewed();
  const parsed=loadConfig(env);
  expect(parsed.wechatProfitSharing?.effectiveOn).toBe(profit.WECHAT_PROFIT_SHARING_EFFECTIVE_ON);
  expect(parsed.wechatOfficerTransfer).toEqual({enabled:true,cutoff:env.WECHAT_OFFICER_SUPPLEMENT_CUTOFF,
   effectiveOn:'2025-01-02',cohort,cohortCount:33,cohortSha256:digest(cohort),
   perBillCents:20000,perUserDailyCents:200000,dailyCents:5000000});
  expect(Object.isFrozen(parsed.wechatOfficerTransfer?.cohort)).toBe(true);
  const paused=loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_ENABLED:'false',WECHAT_PROFIT_SHARING_ENABLED:'false',
   COMMERCE_ORDER_FLOW_ENABLED:'false'});
  expect(paused.wechatOfficerTransfer).toEqual({...parsed.wechatOfficerTransfer,enabled:false});
  for(const key of Object.keys(env).filter(k=>k.startsWith('WECHAT_OFFICER_SUPPLEMENT_')))
   expect(()=>loadConfig({...env,[key]:undefined})).toThrow('SUPPLEMENT_TERMS');
  expect(()=>loadConfig({...env,...transfer})).toThrow('WECHAT_OFFICER_TRANSFER_RETIRED');
 });
 it('rejects malformed, unsorted, duplicated and substituted files even under canonical names',()=>{
  for(const list of [cohort.slice(1),[...cohort,'f'.repeat(64)],[...cohort].reverse(),[cohort[1]!,...cohort.slice(1)],
    [...cohort.slice(0,32),'F'.repeat(64)],[...cohort.slice(0,32),'f'.repeat(63)]])
   expect(()=>loadConfig(reviewed(list))).toThrow('SUPPLEMENT_COHORT');
  const env=reviewed(),file=env.WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE;
  expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_COHORT_SHA256:'0'.repeat(64)})).toThrow('SUPPLEMENT_COHORT');
  expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE:'relative.json'})).toThrow('SUPPLEMENT_COHORT');
  symlinkSync(file,file+'.link');
  expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE:file+'.link'})).toThrow('SUPPLEMENT_COHORT');
  chmodSync(file,0o644);
  expect(()=>loadConfig(env)).toThrow('SUPPLEMENT_COHORT');
  chmodSync(file,0o600);writeFileSync(file,'not-json');
  expect(()=>loadConfig(env)).toThrow('SUPPLEMENT_COHORT');
 });
 it('requires a historical UTC boundary, an independent Shanghai date, verified scene and same-origin callback',()=>{
  const env=reviewed();
  for(const value of ['true ','1','TRUE','0',''])expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_ENABLED:value})).toThrow('SUPPLEMENT_TERMS');
  for(const value of ['2025-01-01','2025-02-29','2099-01-01','2025-01-02 '])
   expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_EFFECTIVE_ON:value})).toThrow('SUPPLEMENT_DATES');
  for(const value of ['2025-01-01','2025-02-29T00:00:00.000Z','2099-01-01T00:00:00.000Z','invalid'])
   expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_CUTOFF:value})).toThrow('SUPPLEMENT_DATES');
  for(const change of [{COMMERCE_FORMAL_TRANSFER_SCENE_ID:'1000'},{COMMERCE_FORMAL_TRANSFER_SCENE_ID:''},
    {COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:'https://unrelated.invalid/v1/payments/wechat/transfer-callback'},
    {COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:'https://actor@example.invalid/v1/payments/wechat/transfer-callback'},
    {WECHAT_PROFIT_SHARING_ENABLED:'false',WECHAT_PROFIT_SHARING_EFFECTIVE_ON:''}])
   expect(()=>loadConfig({...env,...change})).toThrow('SUPPLEMENT_DEPENDENCIES');
 });
 it('accepts only ordered integer-cent caps within each approved ceiling',()=>{
  const env=reviewed();
  for(const n of ['9','20001','-1','10.0','1e2','010'])
   expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_PER_BILL_CENTS:n})).toThrow('SUPPLEMENT_LIMITS');
  for(const n of ['19999','200001'])
   expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_PER_USER_DAILY_CENTS:n})).toThrow('SUPPLEMENT_LIMITS');
  for(const n of ['199999','5000001','9007199254740992'])
   expect(()=>loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_DAILY_CENTS:n})).toThrow('SUPPLEMENT_LIMITS');
  expect(loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_PER_BILL_CENTS:'10',WECHAT_OFFICER_SUPPLEMENT_PER_USER_DAILY_CENTS:'10',
   WECHAT_OFFICER_SUPPLEMENT_DAILY_CENTS:'10'}).wechatOfficerTransfer?.dailyCents).toBe(10);
 });
});
