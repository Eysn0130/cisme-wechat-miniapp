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

describe('profit sharing is the sole officer payout channel',()=>{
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
