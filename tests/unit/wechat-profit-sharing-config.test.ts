import { expect, it } from 'vitest';
import { loadConfig } from '@cisme/config';

// Configuration parsing only. All resources below are deliberately synthetic.
const base={
  APP_ENV:'test',DATABASE_URL:'postgres://local/test',APP_SESSION_SECRET:'synthetic-session',
  ADMIN_API_TOKEN:'synthetic-admin',UPLOAD_TOKEN_SECRET:'synthetic-upload'
};
const sharing={
  WECHAT_PROFIT_SHARING_ENABLED:'true',WECHAT_PROFIT_SHARING_EFFECTIVE_ON:'2025-01-01',
  WECHAT_PROFIT_SHARING_RELATION:'PARTNER',WECHAT_PROFIT_SHARING_MAX_BPS:'3000',WECHAT_PROFIT_SHARING_FREEZE_DAYS:'30'
};
const deployed={
  ...base,APP_ENV:'production',WECHAT_APP_ID:'wx4eac2d4fb11d299b',WECHAT_APP_SECRET:'synthetic',
  OBJECT_STORAGE_PROFILE:'synthetic',CONTACT_ENCRYPTION_KEY:'a'.repeat(64),CONTACT_HASH_KEY:'b'.repeat(64),
  COMMERCE_ORDER_FLOW_ENABLED:'true',COMMERCE_FORMAL_PROTOCOL_CONFIG_ENABLED:'true',
  COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE:'/synthetic/commands',
  COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:'/synthetic/recovery',
  COMMERCE_FORMAL_MERCHANT_ID:'1900000001',COMMERCE_FORMAL_MERCHANT_SERIAL:'SYNTHETIC_MERCHANT',
  COMMERCE_FORMAL_MERCHANT_PRIVATE_KEY_FILE:'/synthetic/key',COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE:'/synthetic/cert',
  COMMERCE_FORMAL_API_V3_KEY_FILE:'/synthetic/v3',COMMERCE_FORMAL_PLATFORM_TRUST_FILE:'/synthetic/trust',
  COMMERCE_FORMAL_PAYMENT_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/callback',
  COMMERCE_FORMAL_REFUND_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/refund-callback'
};

it('does not infer profit sharing from a working ordinary merchant profile or general payment approval',()=>{
  for(const env of [base,deployed]){
    const config=loadConfig(env);
    expect(config.wechatProfitSharingEnabled).toBe(false);
    expect(config.wechatProfitSharingEffectiveOn).toBeNull();
    expect(config.wechatProfitSharing).toBeUndefined();
  }
});
it('accepts explicitly configured relation types and binds the effective date, maximum and freeze period',()=>{
  for(const relationType of ['PARTNER','DISTRIBUTOR','CUSTOM','USER']){
    const config=loadConfig({...deployed,...sharing,WECHAT_PROFIT_SHARING_RELATION:relationType});
    expect(config.wechatProfitSharingEnabled).toBe(true);
    expect(config.wechatProfitSharingEffectiveOn).toBe(sharing.WECHAT_PROFIT_SHARING_EFFECTIVE_ON);
    expect(config.wechatProfitSharing).toEqual({relationType,effectiveOn:'2025-01-01',maxBps:3000,freezeDays:30});
  }
  const paused=loadConfig({...deployed,...sharing,WECHAT_PROFIT_SHARING_ENABLED:'false'});
  expect(paused.wechatProfitSharingEnabled).toBe(false);
  expect(paused.wechatProfitSharing?.effectiveOn).toBe('2025-01-01');
});
it('rejects mistyped switches, missing or future effective dates, invalid caps and unsupported windows',()=>{
  for(const flag of ['TRUE','on','1',' true ',''])
    expect(()=>loadConfig({...base,...sharing,WECHAT_PROFIT_SHARING_ENABLED:flag})).toThrow('WECHAT_PROFIT_SHARING_ENABLED');
  for(const [variable,invalid] of [
    ['WECHAT_PROFIT_SHARING_EFFECTIVE_ON',[undefined,'','next-month','2025-02-29','2099-12-31']],
    ['WECHAT_PROFIT_SHARING_RELATION',[undefined,'','STAFF','MERCHANT_ID','partner']],
    ['WECHAT_PROFIT_SHARING_MAX_BPS',[undefined,'0','2699','2700.25','10001','invalid']],
    ['WECHAT_PROFIT_SHARING_FREEZE_DAYS',[undefined,'0','-1','31','1.5','invalid']]
  ] as const){
    for(const value of invalid)
      expect(()=>loadConfig({...base,...sharing,[variable]:value})).toThrow('WECHAT_PROFIT_SHARING_TERMS');
  }
});
it('requires a deployed command profile, recovery, certificate, encryption and checkout before enabling the new route',()=>{
  for(const change of [
    {COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE:undefined},
    {COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:undefined},
    {COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE:undefined},
    {CONTACT_ENCRYPTION_KEY:undefined},
    {CONTACT_ENCRYPTION_KEY:'f'.repeat(63)},
    {CONTACT_ENCRYPTION_KEY:'z'.repeat(64)},
    {COMMERCE_ORDER_FLOW_ENABLED:'false'}
  ])expect(()=>loadConfig({...deployed,...sharing,...change})).toThrow(/FAIL_CLOSED:(COMMERCE_ORDER_FLOW_FORMAL_APPROVAL_REQUIRED|WECHAT_PROFIT_SHARING_DEPENDENCIES)/);
  expect(()=>loadConfig({...base,...sharing,APP_ENV:'development'})).toThrow('WECHAT_PROFIT_SHARING_DEPENDENCIES');
});
it('retains reconciliation while ordering and new profit sharing are suspended',()=>{
 const config=loadConfig({...deployed,...sharing,COMMERCE_ORDER_FLOW_ENABLED:'false',WECHAT_PROFIT_SHARING_ENABLED:'false'});
 expect(config.wechatProfitSharing?.effectiveOn).toBe(sharing.WECHAT_PROFIT_SHARING_EFFECTIVE_ON);
 expect(config.wechatProfitSharingEnabled).toBe(false);
});

it('permits explicitly requested pre-cutover accrual only before split or transfer profile activation',()=>{
 const pre={...deployed,WECHAT_SHARING_PRE_CUTOVER:'true'};
 expect(loadConfig(deployed).wechatSharingPreCutover).toBe(false);
 expect(loadConfig(pre)).toMatchObject({wechatSharingPreCutover:true,wechatProfitSharingEnabled:false});
 expect(loadConfig({...pre,COMMERCE_ORDER_FLOW_ENABLED:'false'}).wechatSharingPreCutover).toBe(true);
 for(const flag of ['yes','1','True',' true ',''])
  expect(()=>loadConfig({...deployed,WECHAT_SHARING_PRE_CUTOVER:flag})).toThrow('CONFIG_INVALID:WECHAT_SHARING_PRE_CUTOVER');
 for(const changed of [sharing,{...sharing,WECHAT_PROFIT_SHARING_ENABLED:'false'},
   {COMMERCE_FORMAL_TRANSFER_SCENE_ID:'1005',COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:'https://example.invalid/v1/payments/wechat/transfer-callback'}])
   expect(()=>loadConfig({...pre,...changed})).toThrow('WECHAT_SHARING_PRE_CUTOVER_CONFLICT');
 expect(()=>loadConfig({...base,WECHAT_SHARING_PRE_CUTOVER:'true'})).toThrow('WECHAT_SHARING_PRE_CUTOVER_CONFLICT');
});
