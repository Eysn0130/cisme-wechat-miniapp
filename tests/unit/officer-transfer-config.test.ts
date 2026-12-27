import { describe, expect, it } from 'vitest';
import { loadConfig } from '@cisme/config';

// Pure parsing. No merchant files are opened and no network calls are made.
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

describe('historical officer transfer configuration',()=>{
 it('keeps an ordinary merchant profile, scene or profit-sharing approval separate from historical transfers',()=>{
  for(const env of [profile,{...profile,...profit},{...profile,...profit,WECHAT_OFFICER_TRANSFER_ENABLED:'false'}])
   expect(loadConfig(env).wechatOfficerTransfer).toBeUndefined();
  expect(()=>loadConfig({...profile,...transfer})).toThrow('WECHAT_OFFICER_TRANSFER_DEPENDENCIES');
 });
 it('preserves the exact UTC cutoff and integer limits while submissions are paused',()=>{
  const expected={enabled:true,cutoff:transfer.WECHAT_OFFICER_TRANSFER_CUTOFF,perBillCents:20000,perUserDailyCents:200000,dailyCents:5000000};
  expect(loadConfig(enabled).wechatOfficerTransfer).toEqual(expected);
  for(const flag of ['false',undefined]){
   const paused=loadConfig({...enabled,WECHAT_OFFICER_TRANSFER_ENABLED:flag,WECHAT_PROFIT_SHARING_ENABLED:'false',COMMERCE_ORDER_FLOW_ENABLED:'false'});
   expect(paused.wechatOfficerTransfer).toEqual({...expected,enabled:false});
  }
  expect(loadConfig({...enabled,WECHAT_OFFICER_TRANSFER_PER_BILL_CENTS:'10',WECHAT_OFFICER_TRANSFER_PER_USER_DAILY_CENTS:'10',
   WECHAT_OFFICER_TRANSFER_DAILY_CENTS:'10'}).wechatOfficerTransfer).toMatchObject({perBillCents:10,perUserDailyCents:10,dailyCents:10});
 });
 it('refuses unknown flags and malformed, ambiguous or future cutoffs',()=>{
  for(const flag of ['TRUE','1','yes',' true ',''])
   expect(()=>loadConfig({...enabled,WECHAT_OFFICER_TRANSFER_ENABLED:flag})).toThrow('CONFIG_INVALID:WECHAT_OFFICER_TRANSFER_ENABLED');
  for(const cutoff of [undefined,'','2025-01-01','2025-01-01T00:00:00Z','2025-01-01T00:00:00.000+08:00',
   '2025-02-29T00:00:00.000Z','2025-02-30T12:45:00.000Z',new Date(Date.now()+86400000).toISOString()])
   expect(()=>loadConfig({...enabled,WECHAT_OFFICER_TRANSFER_CUTOFF:cutoff})).toThrow('CONFIG_INVALID:WECHAT_OFFICER_TRANSFER_TERMS');
 });
 it('validates the single, per-user and merchant caps together, including during recovery',()=>{
  for(const [variable,invalid] of [
   ['WECHAT_OFFICER_TRANSFER_PER_BILL_CENTS',[undefined,'','-1','9','10.5','20001']],
   ['WECHAT_OFFICER_TRANSFER_PER_USER_DAILY_CENTS',[undefined,'NaN','19999','200001']],
   ['WECHAT_OFFICER_TRANSFER_DAILY_CENTS',[undefined,'199999','5000001','Infinity','200000.1']]
  ] as const)for(const value of invalid)for(const flag of ['true','false'])
   expect(()=>loadConfig({...enabled,[variable]:value,WECHAT_OFFICER_TRANSFER_ENABLED:flag})).toThrow('CONFIG_INVALID:WECHAT_OFFICER_TRANSFER_TERMS');
 });
 it('requires the individual officer scene and the exact payment host and callback path',()=>{
  for(const scene of [undefined,'1006','1005x'])
   expect(()=>loadConfig({...enabled,COMMERCE_FORMAL_TRANSFER_SCENE_ID:scene})).toThrow('WECHAT_OFFICER_TRANSFER_DEPENDENCIES');
  for(const url of [undefined,'http://example.invalid/v1/payments/wechat/transfer-callback',
   'https://different.invalid/v1/payments/wechat/transfer-callback','https://example.invalid/v1/payments/wechat/callback',
   'https://example.invalid/v1/payments/wechat/transfer-callback?x=1','https://user@example.invalid/v1/payments/wechat/transfer-callback'])
   expect(()=>loadConfig({...enabled,COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:url})).toThrow(/TRANSFER_NOTIFY_URL|OFFICER_TRANSFER_DEPENDENCIES/);
 });
 it('keeps the live trust, encryption and recovery dependencies mandatory',()=>{
  for(const variable of ['CONTACT_ENCRYPTION_KEY','COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE',
   'COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE','COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE'])
   expect(()=>loadConfig({...enabled,[variable]:undefined})).toThrow(/FAIL_CLOSED/);
 });
});
