import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "@cisme/config";
import { formalPaymentProtocol } from "../../services/api/src/formalPaymentProtocol";

const roots:string[]=[];
afterAll(async()=>{await Promise.all(roots.map(root=>rm(root,{recursive:true,force:true})));});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks();vi.useRealTimers();});

async function fixture(){
  const root=await mkdtemp(join(tmpdir(),"cisme-formal-protocol-"));roots.push(root);
  const merchant=generateKeyPairSync("rsa",{modulusLength:2048,
    publicKeyEncoding:{type:"spki",format:"pem"},privateKeyEncoding:{type:"pkcs8",format:"pem"}});
  const platform=generateKeyPairSync("rsa",{modulusLength:2048,
    publicKeyEncoding:{type:"spki",format:"pem"},privateKeyEncoding:{type:"pkcs8",format:"pem"}});
  const serial="AABBCCDD00112233";
  const paths={merchant:join(root,"merchant.pem"),platform:join(root,"platform.pem"),
    apiKey:join(root,"api-v3-key"),manifest:join(root,"trusted-public-keys.json")};
  await Promise.all([
    writeFile(paths.merchant,merchant.privateKey,{mode:0o600}),
    writeFile(paths.platform,platform.publicKey,{mode:0o600}),
    writeFile(paths.apiKey,"12345678901234567890123456789012",{mode:0o600}),
    writeFile(paths.manifest,JSON.stringify({schemaVersion:1,
      keys:[{id:serial,publicKeyFile:paths.platform}]}),{mode:0o600})
  ]);
  const environment={APP_ENV:"test",DATABASE_URL:"postgres://unused/cisme_test",
    APP_SESSION_SECRET:"formal-protocol-session",ADMIN_API_TOKEN:"formal-protocol-admin",
    UPLOAD_TOKEN_SECRET:"formal-protocol-upload",WECHAT_APP_ID:"wx4eac2d4fb11d299b",
    COMMERCE_FORMAL_PROTOCOL_CONFIG_ENABLED:"true",COMMERCE_FORMAL_MERCHANT_ID:"1900000001",
    COMMERCE_FORMAL_MERCHANT_SERIAL:serial,
    COMMERCE_FORMAL_MERCHANT_PRIVATE_KEY_FILE:paths.merchant,
    COMMERCE_FORMAL_API_V3_KEY_FILE:paths.apiKey,
    COMMERCE_FORMAL_PLATFORM_TRUST_FILE:paths.manifest,
    COMMERCE_FORMAL_PAYMENT_NOTIFY_URL:"https://api.example.test/v1/payments/wechat/callback",
    COMMERCE_FORMAL_REFUND_NOTIFY_URL:"https://api.example.test/v1/payments/wechat/refund-callback"};
  return {paths,platform,serial,environment};
}

it.each([31,33,'newline'] as const)('rejects %s APIv3 key input without silently trimming it',async length=>{
  const f=await fixture();
  await writeFile(f.paths.apiKey,length==='newline'?'a'.repeat(32)+'\n':'a'.repeat(length));
  expect(()=>formalPaymentProtocol(loadConfig(f.environment),{} as pg.Pool)).toThrow('API_V3_KEY_INVALID');
});

it("starts with no formal profile and rejects incomplete or simultaneous simulated profiles",async()=>{
  expect(loadConfig({APP_ENV:"test",DATABASE_URL:"postgres://unused/cisme_test",
    APP_SESSION_SECRET:"session",ADMIN_API_TOKEN:"admin",UPLOAD_TOKEN_SECRET:"upload"}).commerce.formalProtocol).toBeUndefined();
  const {environment}=await fixture();
  expect(()=>loadConfig({...environment,COMMERCE_FORMAL_API_V3_KEY_FILE:""}))
    .toThrow("CONFIG_MISSING:COMMERCE_FORMAL_API_V3_KEY_FILE");
  expect(()=>loadConfig({...environment,COMMERCE_FORMAL_PAYMENT_NOTIFY_URL:"http://localhost/v1/payments/wechat/callback"}))
    .toThrow("FAIL_CLOSED:COMMERCE_FORMAL_PAYMENT_NOTIFY_URL_INVALID");
  expect(()=>loadConfig({...environment,COMMERCE_ORDER_FLOW_ENABLED:"true",
    COMMERCE_SIMULATED_PAYMENT_ENABLED:"true",COMMERCE_SIMULATED_CHANNEL_URL:"http://127.0.0.1:4444",
    COMMERCE_SIMULATED_MERCHANT_ID:"1900000001"}))
    .toThrow("FAIL_CLOSED:COMMERCE_PROTOCOL_PROFILES_MUTUALLY_EXCLUSIVE");
});

it("pins independent public keys, validates a signed response and never uses a live transport by default",async()=>{
  const {environment,platform,serial,paths}=await fixture();
  const config=loadConfig(environment),pool={} as pg.Pool;
  const inert=formalPaymentProtocol(config,pool)!;
  expect(inert.networkAuthorized).toBe(false);
  await expect(inert.channel.queryByMerchantOrderNumber("CSORDER0001"))
    .rejects.toThrow("FAIL_CLOSED:FORMAL_WECHAT_PAY_OUTBOUND_NOT_AUTHORIZED");
  let expectedSerial=serial;
  const fake=(async(_url:string|URL|Request)=>{
    const raw=JSON.stringify({appid:environment.WECHAT_APP_ID,mchid:environment.COMMERCE_FORMAL_MERCHANT_ID,
      out_trade_no:"CSORDER0001",trade_type:"JSAPI",trade_state:"SUCCESS",
      transaction_id:"synthetic-transaction",success_time:"2026-09-13T00:00:00Z",
      amount:{total:100,currency:"CNY"},payer:{openid:"synthetic-openid"}});
    const timestamp=Math.floor(Date.now()/1000).toString(),nonce="synthetic-nonce";
    const signature=sign("RSA-SHA256",Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),
      platform.privateKey).toString("base64");
    return new Response(raw,{status:200,headers:{"Wechatpay-Serial":expectedSerial,
      "Wechatpay-Timestamp":timestamp,"Wechatpay-Nonce":nonce,"Wechatpay-Signature":signature}});
  }) as typeof fetch;
  const isolated=formalPaymentProtocol(config,pool,fake)!;
  expect((await isolated.channel.queryByMerchantOrderNumber("CSORDER0001")).trade_state).toBe("SUCCESS");
  expectedSerial="UNKNOWN_SERIAL_0001";
  await expect(isolated.channel.queryByMerchantOrderNumber("CSORDER0001"))
    .rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
  await writeFile(paths.manifest,JSON.stringify({schemaVersion:1,keys:[{id:serial,publicKeyFile:paths.platform},
    {id:serial,publicKeyFile:paths.platform}]}));
  expect(()=>formalPaymentProtocol(config,pool)).toThrow("FAIL_CLOSED:FORMAL_WECHAT_PAY_TRUST_ID_INVALID");
  expect(()=>formalPaymentProtocol({...config,env:"production"},pool,fake))
    .toThrow("FAIL_CLOSED:FORMAL_WECHAT_PAY_TEST_TRANSPORT_ONLY");
});

it('binds certificate merchant CN, serial, validity and private key before authorizing recovery network',async()=>{
  const {execFileSync}=await import('node:child_process');
  const {X509Certificate}=await import('node:crypto');
  const {readFile,chmod}=await import('node:fs/promises');
  const f=await fixture(),certificate=join(f.paths.merchant,'../merchant-certificate.pem');
  execFileSync('openssl',['req','-new','-x509','-key',f.paths.merchant,'-subj','/CN=1900000001','-days','1',
    '-set_serial','0xAABBCCDD00112233','-out',certificate],{stdio:'ignore'});
  await chmod(certificate,0o600);
  const config=loadConfig({...f.environment,COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE:certificate});
  expect(formalPaymentProtocol(config,{} as pg.Pool)!.networkAuthorized).toBe(false); // credential presence is not a grant
  const cert=new X509Certificate(await readFile(certificate));expect(cert.serialNumber).toBe(f.serial);
  const other=await fixture();
  for(const patch of [{merchantPrivateKeyFile:other.paths.merchant},{merchantId:'1900000002'},{merchantSerial:'AABBCCDD00112234'},{merchantPrivateKeyFile:f.paths.platform}]){
    expect(()=>formalPaymentProtocol({...config,commerce:{...config.commerce,formalProtocol:{...config.commerce.formalProtocol!,...patch}}},{} as pg.Pool)).toThrow();
  }
  const grantPath=join(f.paths.merchant,'../grant.json');
  await writeFile(grantPath,JSON.stringify({schemaVersion:1,mode:'ordinary-merchant-recovery-only',environment:'staging',
    appId:config.wechat.appId,merchantId:'1900000001',approvalReference:'synthetic-cert-approval',
    expiresAt:new Date(Date.now()+60000).toISOString(),capabilities:['payment.query','payment.callback']}),{mode:0o600});
  const noCert={...config,env:'staging' as const,commerce:{...config.commerce,formalProtocol:{...config.commerce.formalProtocol!,recoveryAuthorizationFile:grantPath}}};
  delete noCert.commerce.formalProtocol.merchantCertificateFile;
  const protocol=formalPaymentProtocol(noCert,{} as pg.Pool)!;
  expect(()=>protocol.authorizeRecovery('payment.callback')).not.toThrow();
  expect(()=>protocol.authorizeRecovery('payment.query')).toThrow('MERCHANT_CERTIFICATE_REQUIRED');
});

it('permits production command configuration only with both explicit grant paths and still rejects missing grant contents',async()=>{
  const f=await fixture();
  const environment={...f.environment,APP_ENV:'production',WECHAT_APP_SECRET:'synthetic-config-only',
    OBJECT_STORAGE_PROFILE:'production-reviewed',COMMERCE_ORDER_FLOW_ENABLED:'true',
    COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE:join(f.paths.merchant,'../commands-missing.json'),
    COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:join(f.paths.merchant,'../recovery-missing.json')};
  const config=loadConfig(environment);
  expect(config.commerce.orderFlowEnabled).toBe(true);
  const protocol=formalPaymentProtocol(config,{} as pg.Pool)!;
  expect(()=>protocol.authorizeCommerce!('order.create')).toThrow();
  expect(()=>protocol.authorizeRecovery('payment.callback')).toThrow();
  expect(()=>loadConfig({...environment,COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:''})).toThrow('FORMAL_APPROVAL_REQUIRED');
  const experience=loadConfig({...environment,APP_ENV:'staging'});
  expect(experience.commerce.formalProtocol?.commerceAuthorizationFile).toBe(environment.COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE);
  expect(()=>formalPaymentProtocol(experience,{} as pg.Pool)!.authorizeCommerce!('order.create')).toThrow();
});

async function approvedFixture(){
  // Synthetic identities and a stubbed external network. The production
  // protocol itself receives no testTransport or runtime bypass.
  const {execFileSync}=await import('node:child_process');
  const {chmod}=await import('node:fs/promises');
  const f=await fixture(),root=join(f.paths.merchant,'..');
  const certificate=join(root,'merchant-certificate.pem');
  execFileSync('openssl',['req','-new','-x509','-key',f.paths.merchant,'-subj','/CN=1900000001',
    '-days','1','-set_serial','0xAABBCCDD00112233','-out',certificate],{stdio:'ignore'});
  await chmod(certificate,0o600);
  const commerce=join(root,'commerce.json'),recovery=join(root,'recovery.json');
  const common={schemaVersion:1,environment:'production',appId:f.environment.WECHAT_APP_ID,
    merchantId:f.environment.COMMERCE_FORMAL_MERCHANT_ID,approvalReference:'SYNTHETIC-R4-UNIT-ONLY',
    expiresAt:new Date(Date.now()+7*86400000).toISOString()};
  const commandGrant={...common,mode:'ordinary-merchant-commerce-commands',capabilities:['order.create','payment.prepare']};
  await writeFile(commerce,JSON.stringify(commandGrant),{mode:0o600});
  await writeFile(recovery,JSON.stringify({...common,mode:'ordinary-merchant-recovery-only',
    capabilities:['payment.query','payment.callback','refund.query','refund.callback','bill.read']}),{mode:0o600});
  const environment={...f.environment,APP_ENV:'production',WECHAT_APP_SECRET:'synthetic-config-only',
    OBJECT_STORAGE_PROFILE:'production-reviewed',COMMERCE_ORDER_FLOW_ENABLED:'true',
    COMMERCE_FORMAL_COMMERCE_AUTHORIZATION_FILE:commerce,COMMERCE_FORMAL_RECOVERY_AUTHORIZATION_FILE:recovery,
    COMMERCE_FORMAL_MERCHANT_CERTIFICATE_FILE:certificate};
  return {f,root,commandGrant,common,environment,commerce};
}

it('loads, authorizes and dispatches the ordinary-merchant command with a bound certificate; missing, revoked and expired inputs fail closed',async()=>{
  const {f,common,environment,commandGrant,commerce}=await approvedFixture();
  const config=loadConfig(environment);
  const publicId='PUB_KEY_ID_SYNTHETIC_R5';
  await writeFile(f.paths.manifest,JSON.stringify({schemaVersion:1,activePublicKeyId:publicId,
    keys:[{id:publicId,publicKeyFile:f.paths.platform}]}));
  let invalidResponse=false;
  const outbound=vi.fn(async(input:unknown,init:RequestInit)=>{
    expect(String(input)).toBe('https://api.mch.weixin.qq.com/v3/pay/transactions/jsapi');
    expect(new Headers(init.headers).get('Wechatpay-Serial')).toBe(publicId);
    expect(new Headers(init.headers).get('Authorization')).toContain(`serial_no="${f.serial}"`);
    expect(JSON.parse(String(init.body))).toMatchObject({appid:common.appId,mchid:common.merchantId});
    const raw=JSON.stringify({prepay_id:'synthetic-prepay-only'}),timestamp=String(Math.floor(Date.now()/1000)),nonce='synthetic-response';
    return new Response(raw,{headers:{'Wechatpay-Serial':invalidResponse?'UNKNOWN_SERIAL':publicId,
      'Wechatpay-Timestamp':timestamp,'Wechatpay-Nonce':nonce,
      'Wechatpay-Signature':sign('RSA-SHA256',Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),f.platform.privateKey).toString('base64')}});
  });
  vi.stubGlobal('fetch',outbound);vi.spyOn(console,'info').mockImplementation(()=>{});
  const input={appId:common.appId,outTradeNo:'SYNTHETICORDER01',payerOpenid:'synthetic-openid',totalCents:100,
    description:'synthetic test',notifyUrl:config.commerce.formalProtocol!.paymentNotifyUrl,expiresAt:new Date(Date.now()+600000)};
  const protocol=formalPaymentProtocol(config,{} as pg.Pool)!;
  expect(protocol.authorizeCommerce!('order.create')).toBe(common.approvalReference);
  expect((await protocol.channel.createJsapiPrepay(input)).prepayId).toBe('synthetic-prepay-only');
  const {merchantCertificateFile,...profileWithoutCertificate}=config.commerce.formalProtocol!;
  const noCertificate={...config,commerce:{...config.commerce,formalProtocol:profileWithoutCertificate}};
  const callbackOnly=formalPaymentProtocol(noCertificate,{} as pg.Pool)!;
  expect(()=>callbackOnly.authorizeRecovery('payment.callback')).not.toThrow();
  await expect(callbackOnly.channel.createJsapiPrepay(input)).rejects.toThrow('MERCHANT_CERTIFICATE_REQUIRED');
  expect(outbound).toHaveBeenCalledTimes(1);
  invalidResponse=true;
  await expect(protocol.channel.createJsapiPrepay(input)).rejects.toMatchObject({code:'WECHAT_PAY_FACT_INVALID'});
  await writeFile(commerce,JSON.stringify({...commandGrant,expiresAt:'2000-01-01T00:00:00Z'}));
  await expect(protocol.channel.createJsapiPrepay(input)).rejects.toMatchObject({code:'FORMAL_COMMERCE_NOT_AUTHORIZED'});
  const restarted=formalPaymentProtocol(config,{} as pg.Pool)!;
  expect(()=>restarted.authorizeRecovery('payment.callback')).not.toThrow();
  await expect(restarted.channel.createJsapiPrepay(input)).rejects.toMatchObject({code:'FORMAL_COMMERCE_NOT_AUTHORIZED'});
  await writeFile(commerce,JSON.stringify(commandGrant));
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+2*86400000);
  await expect(protocol.channel.createJsapiPrepay(input)).rejects.toThrow('MERCHANT_CERTIFICATE_REQUIRED');
  expect(()=>formalPaymentProtocol(config,{} as pg.Pool)).toThrow('MERCHANT_CERTIFICATE_BINDING');
  expect(outbound).toHaveBeenCalledTimes(2);
});


it('runs the named cohort separately, fences enrollment on revocation and keeps query-only reconciliation alive',async()=>{
  const transfers=await import('../../services/api/src/sharingOfficerTransferChannel');
  const {SharingProfitWorker}=await import('../../services/api/src/sharingProfit');
  const {SharingProfitBills,SharingOfficerTransferBills}=await import('../../services/api/src/sharingProfitBill');
  const {startSharingPayments}=await import('../../services/worker/src/main');
  const network=vi.fn();vi.stubGlobal('fetch',network);vi.stubEnv('CISME_MIGRATION_READ_ONLY','false');
  const {environment,commandGrant,commerce,root}=await approvedFixture();
  const cohort=Array.from({length:33},(_,index)=>index.toString(16).padStart(64,'0'));
  const cohortSha256=createHash('sha256').update(cohort.join('\n')).digest('hex'),file=join(root,'cohort.json');
  await writeFile(file,JSON.stringify(cohort),{mode:0o600});
  const pool={} as pg.Pool;
  const base={...environment,CONTACT_ENCRYPTION_KEY:'a'.repeat(64),WECHAT_PROFIT_SHARING_ENABLED:'true',
    WECHAT_PROFIT_SHARING_EFFECTIVE_ON:'2025-01-01',WECHAT_PROFIT_SHARING_RELATION:'PARTNER',
    WECHAT_PROFIT_SHARING_FREEZE_DAYS:'30',WECHAT_PROFIT_SHARING_MAX_BPS:'3000',
    COMMERCE_FORMAL_TRANSFER_SCENE_ID:'1005',COMMERCE_FORMAL_TRANSFER_NOTIFY_URL:'https://api.example.test/v1/payments/wechat/transfer-callback'};
  const plain=loadConfig(base);
  expect(formalPaymentProtocol(plain,pool)?.supplementGateway).toBeUndefined();
  const env={...base,WECHAT_OFFICER_SUPPLEMENT_ENABLED:'true',WECHAT_OFFICER_SUPPLEMENT_EFFECTIVE_ON:'2025-01-02',
    WECHAT_OFFICER_SUPPLEMENT_COHORT_SHA256:cohortSha256,WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE:file,
    WECHAT_OFFICER_SUPPLEMENT_CUTOFF:'2025-01-01T23:00:00.000Z',WECHAT_OFFICER_SUPPLEMENT_PER_BILL_CENTS:'20000',
    WECHAT_OFFICER_SUPPLEMENT_PER_USER_DAILY_CENTS:'200000',WECHAT_OFFICER_SUPPLEMENT_DAILY_CENTS:'5000000'};
  const enabled=loadConfig(env),protocol=formalPaymentProtocol(enabled,pool)!;
  const {enabled:_,cohort:__,...terms}=enabled.wechatOfficerTransfer!;
  const query={...commandGrant,capabilities:['officer.transfer.query','profitsharing.query'],
    profitSharing:{...enabled.wechatProfitSharing,personalOpenid:true,taxReserveBps:300,grossBps:3000},officerTransfer:{...terms,sceneId:'1005'}};
  expect(protocol.officerTransferInbox).toBeDefined();
  expect(()=>protocol.supplementGateway!.authorize()).toThrow();
  await writeFile(commerce,JSON.stringify({...query,capabilities:[...query.capabilities,'officer.transfer.submit']}));
  expect(()=>protocol.supplementGateway!.authorize()).not.toThrow();
  const stage=vi.spyOn(transfers,'stageHistoricalTransfers').mockResolvedValue(0);
  const jobs=vi.spyOn(SharingProfitWorker.prototype,'runOne').mockResolvedValue(false);
  const conflicts=vi.spyOn(SharingProfitWorker.prototype,'recheckTransferConflict').mockResolvedValueOnce(true).mockResolvedValue(false);
  const splits=vi.spyOn(SharingProfitBills.prototype,'runOne').mockResolvedValue(false);
  const bills=vi.spyOn(SharingOfficerTransferBills.prototype,'runOne').mockResolvedValue(false);
  const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
  vi.useFakeTimers();
  const loop=startSharingPayments(enabled,pool,protocol)!;
  await vi.advanceTimersByTimeAsync(1);
  expect(stage).toHaveBeenCalledExactlyOnceWith(pool,enabled,enabled.commerce.formalProtocol,protocol.supplementGateway);
  expect(jobs).toHaveBeenCalledTimes(1);expect(splits).toHaveBeenCalledTimes(1);expect(bills).toHaveBeenCalledTimes(1);
  expect(conflicts).toHaveBeenCalledTimes(1);
  expect(errors).not.toHaveBeenCalled();
  await writeFile(commerce,JSON.stringify(query));
  await vi.advanceTimersByTimeAsync(5*60_000);
  expect(stage).toHaveBeenCalledTimes(1);expect(conflicts).toHaveBeenCalledTimes(2);
  expect(errors).toHaveBeenCalledWith('CISME_OFFICER_SUPPLEMENT_ENROLLMENT_FAILED',expect.any(Object));
  await loop.stop();
  const paused=loadConfig({...env,WECHAT_OFFICER_SUPPLEMENT_ENABLED:'false'});
  const readOnly=formalPaymentProtocol(paused,pool)!;
  expect(readOnly.officerTransferInbox).toBeDefined();
  expect(()=>readOnly.supplementGateway!.authorize()).toThrow();
  expect(readOnly.authorizeCommerce!('officer.transfer.query')).toBe(query.approvalReference);
  const recovery=startSharingPayments(paused,pool,readOnly)!;
  await vi.advanceTimersByTimeAsync(15*60_000);
  expect(stage).toHaveBeenCalledTimes(1);expect(bills).toHaveBeenCalledTimes(3);expect(splits).toHaveBeenCalledTimes(3);
  expect(conflicts).toHaveBeenCalledTimes(6);
  await writeFile(commerce,JSON.stringify(commandGrant));
  await vi.advanceTimersByTimeAsync(5*60_000);
  expect(conflicts).toHaveBeenCalledTimes(6);
  expect(errors).toHaveBeenCalledWith('CISME_OFFICER_SUPPLEMENT_CONFLICT_FAILED',expect.any(Object));
  await writeFile(commerce,JSON.stringify(query));
  let complete!:(found:boolean)=>void;
  conflicts.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{complete=resolve;}));
  await vi.advanceTimersByTimeAsync(10*60_000);
  expect(conflicts).toHaveBeenCalledTimes(7);
  let drained=false;
  const stopping=recovery.stop().then(()=>{drained=true;});
  await vi.advanceTimersByTimeAsync(5*60_000);
  expect(drained).toBe(false);
  complete(true);await stopping;
  expect(drained).toBe(true);
  const ordinary=startSharingPayments(plain,pool,formalPaymentProtocol(plain,pool))!;
  await vi.advanceTimersByTimeAsync(5*60_000);
  const beforeRevocation=splits.mock.calls.length;
  await writeFile(commerce,JSON.stringify(commandGrant));
  await vi.advanceTimersByTimeAsync(6*15*60_000);
  expect(splits).toHaveBeenCalledTimes(beforeRevocation);
  expect(errors).toHaveBeenCalledWith('CISME_SHARING_BILL_FAILED',expect.any(Object));
  await writeFile(commerce,JSON.stringify(query));
  await vi.advanceTimersByTimeAsync(15*60_000);
  expect(splits).toHaveBeenCalledTimes(beforeRevocation+1);
  await ordinary.stop();
  expect(conflicts).toHaveBeenCalledTimes(7);expect(stage).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);expect(network).not.toHaveBeenCalled();
});
