import {beforeAll,afterAll,describe,it,expect} from 'vitest';
import {randomUUID,generateKeyPairSync,createCipheriv,randomBytes,sign} from 'node:crypto';
import jpeg from 'jpeg-js';
import {loadConfig} from '@cisme/config';
import {testPool,resetDatabase,TEST_DATABASE_URL} from '@cisme/testkit';
import {createApp} from '../../services/api/src/server';
import {createApiGatewayStorage} from '../../services/api/src/storage';
import {JdGiftReceiptWatch} from '../../services/api/src/jdGiftReceipt';
import {ActivityRewardService} from '../../services/api/src/activityRewards';
import {AuthorityService} from '../../services/api/src/authority';
import {DeliveryAddressService} from '../../services/api/src/deliveryAddress';
import type {ParcelTracking} from '../../services/api/src/parcelTracking';
import {CareOnboardingService,careQuestions} from '../../services/api/src/careOnboarding';
import {settlePurchaseCoupon} from '../../services/api/src/rewardLedger';
import {transaction} from '../../services/api/src/db';
import {VerifiedPaymentInbox} from '../../services/api/src/verifiedPaymentInbox';
import {fulfillmentWorkbook} from '../../services/api/src/fulfillmentWorkbook';
import {collectRewardPortableData} from '../../services/api/src/rewardPrivacy';
import {VerifiedRefundInbox} from '../../services/api/src/verifiedRefundInbox';
import {MemberAdministration} from '../../services/api/src/memberAdministration';
const pool=testPool(),config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'reward-integration-session',ADMIN_API_TOKEN:'legacy-test',UPLOAD_TOKEN_SECRET:'reward-test-upload',OBJECT_STORAGE_DRIVER:'api_gateway',CONTACT_ENCRYPTION_KEY:'11'.repeat(32),CONTACT_HASH_KEY:'22'.repeat(32),CONTACT_KEY_VERSION:'reward-test-v1',COMMERCE_ORDER_FLOW_ENABLED:'true',WECHAT_APP_ID:'wx0000000000000001',WECHAT_APP_SECRET:'synthetic-no-network'});
let app:Awaited<ReturnType<typeof createApp>>,rewards:ActivityRewardService,operator:any,product:any,activity:any;
const auth=(p:any)=>({authorization:`Bearer ${p.sessionToken}`}),key=()=>`reward-test-${randomUUID()}`;
let actorAddress=0;
const person=async()=>{const r=await app.inject({method:'POST',url:'/v1/identity/dev',remoteAddress:`192.0.2.${++actorAddress}`,payload:{externalUserId:key(),displayName:'隔离奖励会员',consents:[{documentType:'privacy',version:'v1'},{documentType:'terms',version:'v1'}]}});expect(r.statusCode,r.body).toBe(200);return r.json();};
async function confirmWechatMember() {
  const consents = ['privacy', 'terms'].map(documentType => ({ documentType, version: 'v1' }));
  for (const { documentType, version } of consents) await pool.query(
    'INSERT INTO legal_document(document_type,version,title,body,operator_name,contact,active) VALUES($1,$2,$3,$3,$3,$4,true)',
    [documentType, version, '隔离奖励测试', 'test@example.invalid']);
  const displayName = '隔离微信新会员';
  const login = await app.inject({ method: 'POST', url: '/v1/identity/wechat', remoteAddress: `192.0.2.${++actorAddress}`,
    payload: { code: 'synthetic-reward-code', displayName, consents } });
  expect(login.statusCode, login.body).toBe(200);
  const member = login.json();
  const avatarDataUrl = 'data:image/jpeg;base64,' + jpeg.encode({ data: Buffer.alloc(16 * 16 * 4, 180), width: 16, height: 16 }, 80).data.toString('base64');
  const profile = await app.inject({ method: 'PUT', url: '/v1/me/profile', headers: auth(member),
    payload: { displayName, avatarDataUrl, expectedVersion: 0 } });
  expect(profile.statusCode, profile.body).toBe(200);
  return member;
}
async function address(p:any){const r=await app.inject({method:'POST',url:'/v1/me/addresses',headers:{...auth(p),'idempotency-key':key()},payload:{recipientName:'隔离收件人',phone:'13800000001',province:'上海市',city:'上海市',district:'浦东新区',detail:'隔离测试路1号',postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115',label:'home',isDefault:true}});expect(r.statusCode,r.body).toBe(200);return r.json();}
async function survey(p:any){const service=new CareOnboardingService(pool,config),v=await service.get(p.memberId);const answers=Object.fromEntries(careQuestions.map(q=>[q.id,q.sensitive?{status:'not_authorized',values:[]}:{status:'answered',values:[q.options[0]!.value]}]));return (await service.save(p.memberId,key(),{questionnaireVersion:v.questionnaireVersion,expectedVersion:v.profile?.version??0,currentQuestion:10,answers,consentChoice:'declined',consentVersion:v.sensitiveConsent.version},true)).profile!;}
async function issue(p:any,now?:Date){const r=await rewards.issue(operator.memberId,activity.id,key(),{batchId:'isolated-batch',awards:[{sourceRecordId:key(),memberId:p.memberId}]},now);return r.items[0]!.voucherId;}
async function ready(){const p=await person(),v=await issue(p),a=await address(p),s=await survey(p);return {p,v,a,s};}
const quote=(x:Awaited<ReturnType<typeof ready>>,bundleCode='moisture')=>rewards.quote(x.p.memberId,key(),{voucherId:x.v,bundleCode,addressId:x.a.id,addressVersion:x.a.version,surveyVersion:x.s.version});
async function claim(x:Awaited<ReturnType<typeof ready>>,bundleCode='moisture'){const q=await quote(x,bundleCode);return rewards.claim(x.p.memberId,key(),{quoteId:q.id});}
beforeAll(async()=>{
 await resetDatabase(pool);app=await createApp({config,pool,storage:createApiGatewayStorage(config),
  wechatIdentityFetcher:async()=>new Response(JSON.stringify({openid:key(),session_key:'synthetic-reward-session'}))});operator=await person();
 for(const capability of ['commerce.product.manage','commerce.qualification.manage','commerce.inventory.manage','commerce.order.read','commerce.fulfillment.manage','member.manage'])await pool.query("INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,$2,'fixture','活动旅行套隔离回归','test','integration_fixture')",[operator.memberId,capability]);
 const call=async(url:string,payload:any)=>{const r=await app.inject({method:'POST',url,headers:{...auth(operator),'idempotency-key':key()},payload});expect(r.statusCode,r.body).toBe(200);return r.json();};
 const created=await call('/v1/management/catalog/products',{code:'synthetic-reward-fullsize',name:'隔离正装',subtitle:'活动券验证',description:'隔离合成商品',imagePath:'/assets/icons/spray-bottle-plum.svg',sourceKind:'synthetic_test',sku:{code:'SYNTH_REWARD_198',label:'隔离正装规格',priceCents:19800}});
 const qualified=await call(`/v1/management/catalog/products/${created.productId}/qualification`,{expectedVersion:created.version,status:'eligible',reason:'隔离商品资格',evidenceRef:'fixture://reward/eligible'});
 product=await call(`/v1/management/catalog/products/${created.productId}/publication`,{expectedVersion:qualified.version,action:'publish',reason:'隔离正装上架'});
 await call(`/v1/management/catalog/skus/${product.variants[0].id}/inventory-adjustments`,{expectedVersion:product.variants[0].inventoryVersion,delta:100,reason:'隔离库存入账'});
 const authority=new AuthorityService(pool,'test');rewards=new ActivityRewardService(pool,config,authority,new DeliveryAddressService(pool,config));
 for(const code of ['conditioner100','dandruff50','moisture100'])await rewards.inventory(operator.memberId,key(),{code,expectedVersion:1,delta:30,reason:'隔离组件入库'});
 activity=await rewards.configure(operator.memberId,key(),{code:'reward-isolated-20261113',title:'隔离活动',expectedVersion:0,terms:{maxAwardsPerMember:1,voucherValidityDays:30,shippingCents:0,dispatchHours:72,restoreGraceDays:0,stockoutPolicy:'retain_until_expiry',eligibleProductIds:[product.productId]},action:'publish',reason:'隔离活动完整回归'});
});
afterAll(async()=>{await app?.close();await pool.end();});
describe('TRV-SHARE public invitations and two bundle stock',()=>{
 it('creates one reusable administrator link and exposes no member data to visitors',async()=>{
  const a=await rewards.prepareShare(operator.memberId,activity.id,key()),b=await rewards.prepareShare(operator.memberId,activity.id,key());
  expect(b.token).toBe(a.token);expect(a.token).toMatch(/^[a-f0-9]{64}$/);expect(a.path).toBe(`/pages/home/index?gift=${a.token}`);
  const publicRead=await app.inject({method:'GET',url:`/v1/rewards/invitations/${a.token}`});expect(publicRead.statusCode,publicRead.body).toBe(200);
  expect(publicRead.json().bundles.map((v:any)=>v.code)).toEqual(['moisture','dandruff']);
  expect(publicRead.json().bundles.map((v:any)=>v.available)).toEqual([true,true]);
  expect(publicRead.body).not.toMatch(/availableQuantity|reservedQuantity|components|expectedVersions|stock_on_hand/);
  expect(publicRead.body).not.toContain(operator.memberId);expect(publicRead.json()).not.toHaveProperty('created_by');
  const p=await person();await expect(rewards.prepareShare(p.memberId,activity.id,key())).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  expect((await app.inject({method:'POST',url:`/v1/me/rewards/invitations/${a.token}/accept`,headers:{'idempotency-key':key()},payload:{}})).statusCode).toBe(401);
  const invalid=a.token.slice(0,-1)+(a.token.endsWith('0')?'1':'0');await expect(rewards.invitation(invalid)).rejects.toMatchObject({code:'REWARD_LINK_UNAVAILABLE'});
 });
 it('lets active sharing officers share gifts without stock counts or automatic referral attribution',async()=>{
  const officer=await person(),existing=await person(),ordinary=await person();
  expect((await pool.query("SELECT 1 FROM catalog_product WHERE code='aigerong-scalp-repair-essence-100' AND publication_status='published'")).rowCount).toBe(0);
  await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state) SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
  const offers=await app.inject({method:'GET',url:'/v1/me/sharing-officer/reward-activities',headers:auth(officer)});expect(offers.statusCode,offers.body).toBe(200);
  expect(offers.json().activities[0].bundles.map((b:any)=>b.available)).toEqual([true,true]);expect(offers.body).not.toMatch(/availableQuantity|reserved|stock|components|confirmed|phone|address/);
  expect((await app.inject({method:'GET',url:'/v1/me/sharing-officer/reward-activities',headers:auth(ordinary)})).statusCode).toBe(403);
  const operation=key(),share=await rewards.prepareOfficerShare(officer.memberId,activity.id,operation);
  expect(share.path).toBe(`/pages/home/index?gift=${share.token}&officer_share=${share.officerShareId}`);
  expect((await rewards.prepareOfficerShare(officer.memberId,activity.id,key())).path).toBe(share.path);
  expect((await rewards.mine(officer.memberId)).vouchers).toHaveLength(0);
  const visit=await app.inject({method:'POST',url:`/v1/officer-shares/${share.officerShareId}/visits`,payload:{visitKey:key()}});expect(visit.statusCode,visit.body).toBe(200);
  expect(visit.json()).toMatchObject({productCode:null,visitToken:expect.any(String)});
  const joined=await confirmWechatMember();
  const bind=async(p:any,token:string)=>app.inject({method:'POST',url:'/v1/me/sharing-officer/commands',headers:{...auth(p),'idempotency-key':key()},payload:{action:'bind_visit',input:{visitToken:token}}});
  expect((await bind(joined,visit.json().visitToken)).statusCode).toBe(200);
  const oldVisit=await app.inject({method:'POST',url:`/v1/officer-shares/${share.officerShareId}/visits`,payload:{visitKey:key()}});expect((await bind(existing,oldVisit.json().visitToken)).statusCode).toBe(200);
  const code=(await pool.query('SELECT referral_code FROM sharing_officer WHERE member_id=$1',[officer.memberId])).rows[0].referral_code;
  for(const member of [joined,existing]){
   const wallet=await app.inject({url:'/v1/me/sharing-officer',headers:auth(member)});
   expect(wallet.statusCode,wallet.body).toBe(200);
   expect(wallet.json()).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:{code}});
  }
  await survey(joined);expect((await rewards.acceptInvitation(joined.memberId,share.token,key())).issued).toBe(true);expect((await rewards.acceptInvitation(joined.memberId,share.token,key())).issued).toBe(false);
  expect((await pool.query('SELECT 1 FROM sharing_customer_relation WHERE buyer_id=$1',[joined.memberId])).rowCount).toBe(0);
  await pool.query("UPDATE sharing_officer SET state='suspended',version=version+1 WHERE member_id=$1",[officer.memberId]);
  await expect(rewards.prepareOfficerShare(officer.memberId,activity.id,operation)).rejects.toMatchObject({code:'SHARING_OFFICER_INACTIVE'});
 });
 it('waits for first onboarding and retains the received voucher without reserving a physical set',async()=>{
  const share=await rewards.prepareShare(operator.memberId,activity.id,key()),p=await person();
  await expect(rewards.acceptInvitation(p.memberId,share.token,key())).rejects.toMatchObject({code:'REWARD_ONBOARDING_REQUIRED'});
  expect((await rewards.mine(p.memberId)).vouchers).toHaveLength(0);await survey(p);
  const before=(await pool.query('SELECT * FROM reward_component_inventory ORDER BY code')).rows;
  const received=await rewards.acceptInvitation(p.memberId,share.token,key());expect(received).toMatchObject({issued:true,memberId:p.memberId,voucher:{state:'unused',claimId:null}});
  expect((await rewards.mine(p.memberId)).vouchers[0]?.id).toBe(received.id);
  expect((await pool.query('SELECT * FROM reward_component_inventory ORDER BY code')).rows).toEqual(before);
  expect((await rewards.mine(p.memberId)).claims).toHaveLength(0);
 });
 it('never grants a second voucher when a link is forwarded or accepted with a new operation',async()=>{
  const share=await rewards.prepareShare(operator.memberId,activity.id,key()),p=await person();await survey(p);
  const a=await rewards.acceptInvitation(p.memberId,share.token,key()),again=await rewards.acceptInvitation(p.memberId,share.token,key());
  expect(again).toMatchObject({issued:false,id:a.id});expect((await rewards.mine(p.memberId)).vouchers).toHaveLength(1);
  const q=await person();await survey(q);const other=await rewards.acceptInvitation(q.memberId,share.token,key());expect(other.issued).toBe(true);expect(other.id).not.toBe(a.id);
  const rows=(await pool.query('SELECT source_record_id,batch_id FROM reward_award WHERE member_id=$1',[p.memberId])).rows;
  expect(rows).toHaveLength(1);expect(rows[0].source_record_id).toBe(`share:${share.id}:${p.memberId}`);
 });
 it('coalesces simultaneous accepts for the same canonical member into one voucher',async()=>{
  const share=await rewards.prepareShare(operator.memberId,activity.id,key()),p=await person();await survey(p);
  const received=await Promise.all([rewards.acceptInvitation(p.memberId,share.token,key()),rewards.acceptInvitation(p.memberId,share.token,key())]);
  expect(new Set(received.map(r=>r.id)).size).toBe(1);expect(received.filter(r=>r.issued)).toHaveLength(1);
  expect((await rewards.mine(p.memberId)).vouchers).toHaveLength(1);
  expect(Number((await pool.query('SELECT count(*) n FROM reward_award WHERE member_id=$1',[p.memberId])).rows[0].n)).toBe(1);
 });
 it('adjusts full sets without a typed reason and includes their shared conditioner atomically',async()=>{
  const before=(await rewards.management(operator.memberId)).bundles;
  const first=before.find(b=>b.code==='moisture')!,second=before.find(b=>b.code==='dandruff')!;
  const stock=(await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code')).rows;
  await rewards.bundleInventory(operator.memberId,key(),{bundleCode:'moisture',expectedVersions:first.expectedVersions,delta:50});
  await expect(rewards.bundleInventory(operator.memberId,key(),{bundleCode:'dandruff',expectedVersions:second.expectedVersions,delta:50})).rejects.toMatchObject({code:'REWARD_CHANGED'});
  const updated=(await rewards.management(operator.memberId)).bundles.find(b=>b.code==='dandruff')!;
  await rewards.bundleInventory(operator.memberId,key(),{bundleCode:'dandruff',expectedVersions:updated.expectedVersions,delta:50});
  const after=(await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code')).rows;
  for(const row of stock)expect(after.find(r=>r.code===row.code).stock_on_hand-row.stock_on_hand).toBe(row.code==='conditioner100'?100:50);
  const audit=(await pool.query("SELECT details FROM reward_event WHERE action='reward.bundle.stock.adjust' ORDER BY created_at DESC LIMIT 1")).rows[0];
  expect(audit.details).toMatchObject({reason:'管理员调整旅行洗护套库存',delta:50,bundleCode:'dandruff'});
 });
});
describe('TRV native service and HTTP business authority',()=>{
 it('binds awards to existing members, deduplicates award records and globally limits one voucher per user ID',async()=>{
  const p=await person(),source=key(),b={batchId:'first-batch',awards:[{sourceRecordId:source,memberId:p.memberId}]};
  const a=await rewards.issue(operator.memberId,activity.id,key(),b),again=await rewards.issue(operator.memberId,activity.id,key(),b);
  const distinct=await rewards.issue(operator.memberId,activity.id,key(),{batchId:'another-batch',awards:[{sourceRecordId:key(),memberId:p.memberId}]});
  expect(a.issued).toBe(1);expect(again.items[0]?.voucherId).toBe(a.items[0]?.voucherId);expect(distinct.issued).toBe(0);
  expect(Number((await pool.query('SELECT count(*) n FROM reward_voucher WHERE member_id=$1',[p.memberId])).rows[0].n)).toBe(1);
  const other=await person();await expect(rewards.issue(operator.memberId,activity.id,key(),{...b,awards:[{sourceRecordId:source,memberId:other.memberId}]})).rejects.toMatchObject({code:'REWARD_AWARD_CONFLICT'});
  await expect(rewards.issue(operator.memberId,activity.id,key(),{batchId:'missing',awards:[{sourceRecordId:key(),memberId:randomUUID()}]})).rejects.toMatchObject({code:'REWARD_MEMBER_NOT_FOUND'});
 });
 it('rejects ordinary-user management and cross-account voucher use',async()=>{
  const x=await ready(),other=await person();
  expect((await app.inject({method:'GET',url:'/v1/management/rewards',headers:auth(other)})).statusCode).toBe(403);
  await expect(rewards.quote(other.memberId,key(),{voucherId:x.v,bundleCode:'moisture',addressId:x.a.id,addressVersion:x.a.version,surveyVersion:x.s.version})).rejects.toMatchObject({code:'REWARD_VOUCHER_UNAVAILABLE'});
 });
 it('quotes explicit final choice with the correct capacity and requires completed current survey',async()=>{
  const x=await ready(),q=await quote(x,'dandruff');expect(q.item).toMatchObject({code:'dandruff',shampooMl:50,conditionerMl:100,totalMl:150});expect(q.totalCents).toBe(0);
  await pool.query('UPDATE member_care_profile SET version=version+1 WHERE member_id=$1',[x.p.memberId]);
  await expect(rewards.claim(x.p.memberId,key(),{quoteId:q.id})).rejects.toMatchObject({code:'REWARD_SURVEY_CHANGED'});
  expect((await rewards.mine(x.p.memberId)).vouchers[0]?.state).toBe('unused');
 });
 it('creates one durable zero-cash claim across duplicate requests without any points or payment effects',async()=>{
  const x=await ready(),q=await quote(x),operation=key(),before=(await pool.query('SELECT * FROM points_projection WHERE member_id=$1',[x.p.memberId])).rows;
  const a=await rewards.claim(x.p.memberId,operation,{quoteId:q.id}),b=await rewards.claim(x.p.memberId,operation,{quoteId:q.id});expect(b.id).toBe(a.id);
  expect((await rewards.commandReceipt(x.p.memberId,operation))).toMatchObject({status:'found',action:'reward.claim',record:{id:a.id}});
  expect((await rewards.detail(x.p.memberId,a.id)).item.totalMl).toBe(200);
  expect((await pool.query('SELECT * FROM points_projection WHERE member_id=$1',[x.p.memberId])).rows).toEqual(before);
  expect(Number((await pool.query('SELECT count(*) n FROM commerce_payment_attempt WHERE member_id=$1',[x.p.memberId])).rows[0].n)).toBe(0);
  await expect(rewards.claim(x.p.memberId,operation,{quoteId:randomUUID()})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
 });
 it('atomically fences an abandoned submission so a delayed request cannot consume the voucher',async()=>{
  const x=await ready(),q=await quote(x),operation=key();expect(await rewards.abandonCommand(x.p.memberId,operation)).toMatchObject({status:'abandoned'});
  await expect(rewards.claim(x.p.memberId,operation,{quoteId:q.id})).rejects.toMatchObject({code:'REWARD_COMMAND_ABANDONED'});
  expect((await rewards.mine(x.p.memberId)).vouchers[0]?.state).toBe('unused');
 });
 it('keeps shared conditioner atomic when two different bundles race for the last unit',async()=>{
  const a=await ready(),b=await ready();await pool.query("UPDATE reward_component_inventory SET stock_on_hand=1,reserved_quantity=0 WHERE code='conditioner100'");
  const qa=await quote(a,'moisture'),qb=await quote(b,'dandruff');
  const results=await Promise.allSettled([rewards.claim(a.p.memberId,key(),{quoteId:qa.id}),rewards.claim(b.p.memberId,key(),{quoteId:qb.id})]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect((await pool.query("SELECT stock_on_hand,reserved_quantity FROM reward_component_inventory WHERE code='conditioner100'")).rows[0]).toEqual({stock_on_hand:0,reserved_quantity:0});
  const loser=results[0]!.status==='rejected'?a:b;expect((await rewards.mine(loser.p.memberId)).vouchers[0]?.state).toBe('unused');
  await pool.query("UPDATE reward_component_inventory SET stock_on_hand=30 WHERE code='conditioner100'");
 });
 it('cancels an unshipped claim once, restores both components and the same voucher, and cannot restore a shipped award',async()=>{
  const x=await ready(),r=await claim(x),snapshot=(await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code')).rows;
  const op=key(),args={expectedVersion:1};await rewards.operate(x.p.memberId,r.id,op,'cancel',args);await rewards.operate(x.p.memberId,r.id,op,'cancel',args);
  const after=(await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code')).rows;
  for(const code of ['conditioner100','moisture100'])expect(after.find(v=>v.code===code).stock_on_hand).toBe(snapshot.find(v=>v.code===code).stock_on_hand+1);
  expect((await rewards.mine(x.p.memberId)).vouchers[0]?.state).toBe('unused');
  const next=await claim(x);await rewards.operate(operator.memberId,next.id,key(),'ship',{expectedVersion:1,carrierName:'隔离承运商',trackingNumber:'SYNTH123456'});
  await expect(rewards.operate(x.p.memberId,next.id,key(),'cancel',{expectedVersion:2})).rejects.toMatchObject({code:'REWARD_ALREADY_DISPATCHED'});
 });
 it('issues one 198-minus-20 coupon only after owner-confirmed receipt and encrypts delivery facts',async()=>{
  const x=await ready(),r=await claim(x);await expect(rewards.operate(x.p.memberId,r.id,key(),'receive',{expectedVersion:1})).rejects.toMatchObject({code:'REWARD_STATE_INVALID'});
  await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'隔离快递',trackingNumber:'ISOLATED123456'});
  const operation=key();await rewards.operate(x.p.memberId,r.id,operation,'receive',{expectedVersion:2});await rewards.operate(x.p.memberId,r.id,operation,'receive',{expectedVersion:2});
  const coupons=(await rewards.mine(x.p.memberId)).coupons;expect(coupons).toHaveLength(1);expect(coupons[0]).toMatchObject({thresholdCents:19800,discountCents:2000,state:'available'});
  expect(Date.parse(coupons[0]!.expiresAt)-Date.parse(coupons[0]!.issuedAt)).toBe(30*86400000);
  const raw=(await pool.query('SELECT encrypted_address,shipment_encrypted FROM activity_reward_claim WHERE id=$1',[r.id])).rows[0];expect(JSON.stringify(raw)).not.toContain('13800000001');expect(JSON.stringify(raw)).not.toContain('ISOLATED123456');
  const eligible=(await app.inject({method:'GET',url:`/v1/me/coupons/eligible?skuId=${product.variants[0].id}&quantity=1`,headers:auth(x.p)})).json();expect(eligible.items[0].id).toBe(coupons[0]!.id);
  const qr=await app.inject({method:'POST',url:'/v1/me/commerce/quotes',headers:{...auth(x.p),'idempotency-key':key()},payload:{skuId:product.variants[0].id,quantity:1,addressId:x.a.id,addressVersion:x.a.version,couponId:coupons[0]!.id}});expect(qr.statusCode,qr.body).toBe(200);expect(qr.json()).toMatchObject({subtotalCents:19800,couponDiscountCents:2000,totalCents:17800});
  const audit=(await pool.query("SELECT after_state FROM audit_log WHERE action='commerce.quote.create' AND object_id=$1",[qr.json().id])).rows[0];
  expect(audit?.after_state.totalCents).toBe(17800);
  const order=await app.inject({method:'POST',url:'/v1/me/orders',headers:{...auth(x.p),'idempotency-key':key()},payload:{quoteId:qr.json().id}});expect(order.statusCode,order.body).toBe(200);
  expect((await rewards.mine(x.p.memberId)).coupons[0]?.state).toBe('locked');
  await transaction(pool,c=>settlePurchaseCoupon(c,order.json().id,'consume',new Date()));expect((await rewards.mine(x.p.memberId)).coupons[0]?.state).toBe('used');
 });
 it('rechecks JD delivery at exactly seven days and issues a single coupon under concurrent workers',async()=>{
  const x=await ready(),r=await claim(x);
  const signed=new Date(Date.now()+1000), due=new Date(+signed+7*86400000);
  const waybill='JD-SIGNED-SEVEN';
  await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'京东快递',trackingNumber:waybill});
  const watch=new JdGiftReceiptWatch(pool,config,async parcel=>parcel.trackingNumber===waybill
    ?{status:'available',events:[{time:signed.toISOString(),label:'已签收',message:''}]}:{status:'unavailable',events:[]});
  await watch.runCycle(new Date(+due-1));
  expect(await rewards.detail(x.p.memberId,r.id)).toMatchObject({state:'shipped',signedAt:signed.toISOString(),autoReceiptAt:due.toISOString(),couponId:null});
  await Promise.all([watch.runCycle(due),watch.runCycle(due)]);
  expect(await rewards.detail(x.p.memberId,r.id)).toMatchObject({state:'received',autoReceiptAt:null,receivedAt:due.toISOString()});
  expect((await pool.query('SELECT id FROM member_purchase_coupon WHERE source_claim_id=$1',[r.id])).rowCount).toBe(1);
  expect((await pool.query("SELECT id FROM audit_log WHERE object_id=$1 AND principal_id='system:jd-gift-receipt'",[r.id])).rowCount).toBe(1);
 });
 it('discards late signed delivery when the gift starts aftersales during the carrier request',async()=>{
  const x=await ready(),r=await claim(x), waybill='JD-RETURN-GIFT-TEST';
  await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'京东快递',trackingNumber:waybill});
  const signed=new Date(Date.now()+2000),due=new Date(+signed+7*86400000);
  const watch=new JdGiftReceiptWatch(pool,config,async parcel=>{
   expect(parcel.trackingNumber).toBe(waybill);
   await rewards.operate(x.p.memberId,r.id,key(),'request_return',{expectedVersion:2,reason:'隔离测试申请售后'});
   return {status:'available',events:[{time:signed.toISOString(),label:'已签收',message:''}]};
  });
  await watch.runCycle(due);
  expect(await rewards.detail(x.p.memberId,r.id)).toMatchObject({state:'aftersale_requested',signedAt:null,couponId:null});
 });
 it('returns only the current owner’s gift tracking without changing fulfillment or issuing a coupon',async()=>{
  const x=await ready(),r=await claim(x);
  const trackingUrl=(version:number)=>`/v1/me/rewards/claims/${r.id}/tracking?version=${version}`;
  await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'京东快递',trackingNumber:'JD-FIXTURE-GIFT01'});
  expect((await rewards.detail(x.p.memberId,r.id)).carrierCode).toBe('JD');
  await pool.query('UPDATE activity_reward_claim SET carrier_code=NULL WHERE id=$1',[r.id]);
  const unconfigured=await app.inject({url:trackingUrl(2),headers:auth(x.p)});
  expect(unconfigured.statusCode,unconfigured.body).toBe(200);
  expect(unconfigured.headers['cache-control']).toBe('private, no-store');
  expect(unconfigured.json()).toEqual({status:'unavailable',events:[]});
  expect((await app.inject({url:trackingUrl(2),headers:auth(operator)})).statusCode).toBe(404);
  expect((await app.inject({url:trackingUrl(1),headers:auth(x.p)})).statusCode).toBe(409);

  let answer!:(value:ParcelTracking)=>void;
  let queried!:()=>void;
  const projection=new Promise<ParcelTracking>(resolve=>answer=resolve);
  const started=new Promise<void>(resolve=>queried=resolve);
  let delay=false,calls=0;
  const available:ParcelTracking={status:'available',events:[{time:'2026-12-01T01:30:00.000Z',label:'已签收',message:'隔离签收节点'}]};
  const tracked=new ActivityRewardService(pool,config,new AuthorityService(pool,'test'),new DeliveryAddressService(pool,config),async parcel=>{
   calls++;
   expect(parcel).toEqual({carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JD-FIXTURE-GIFT01'});
   if(delay){queried();return projection;}
   return available;
  });
  await expect(tracked.tracking(operator.memberId,r.id,'2')).rejects.toMatchObject({code:'REWARD_NOT_FOUND'});
  expect(calls).toBe(0);
  expect(await tracked.tracking(x.p.memberId,r.id,'2')).toEqual(available);
  expect(await rewards.detail(x.p.memberId,r.id)).toMatchObject({state:'shipped',receivedAt:null,couponId:null});
  delay=true;
  const prior=expect(tracked.tracking(x.p.memberId,r.id,'2')).rejects.toMatchObject({code:'REWARD_CHANGED'});
  await started;
  await rewards.operate(operator.memberId,r.id,key(),'correct_shipment',{expectedVersion:2,carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JD-FIXTURE-GIFT02',reason:'隔离更正凭证'});
  answer(available);
  await prior;
 });
 it('keeps the original shipment and blocks corrections after gift aftersales start',async()=>{
  const x=await ready(),r=await claim(x),before=await rewards.detail(x.p.memberId,r.id);
  expect(Date.parse(before.dispatchDueAt!)-Date.parse(before.createdAt)).toBe(72*3600000);
  const send=(actor:any,action:string,body:object,operation=key())=>app.inject({
   method:'POST',url:`/v1/management/rewards/claims/${r.id}/${action}`,headers:{...auth(actor),'idempotency-key':operation},payload:body});
  const first=await send(operator,'ship',{expectedVersion:1,carrierCode:'SF',carrierName:'顺丰速运',trackingNumber:'GIFT-FIRST-789'});
  expect(first.statusCode,first.body).toBe(200);
  const original=(await pool.query('SELECT shipment_encrypted,shipped_at FROM activity_reward_claim WHERE id=$1',[r.id])).rows[0];
  const fix={expectedVersion:2,carrierCode:'YTO',carrierName:'圆通速递',trackingNumber:'GIFT-SECOND-789',reason:'已核对交寄凭证'};
  expect((await send(x.p,'correct_shipment',fix)).statusCode).toBe(403);
  const operation=key();
  const [one,replayed]=await Promise.all([send(operator,'correct_shipment',fix,operation),send(operator,'correct_shipment',fix,operation)]);
  expect(one.statusCode,one.body).toBe(200);expect(replayed.json()).toEqual(one.json());
  const detail=await rewards.detail(x.p.memberId,r.id);
  expect(Date.parse(detail.shippedAt!)).toBe(original.shipped_at.getTime());
  expect(detail).toMatchObject({version:3,carrierCode:'YTO',carrierName:'圆通速递',trackingNumber:fix.trackingNumber});
  const audit=(await pool.query('SELECT previous_carrier_code,previous_shipment_encrypted,reason FROM activity_reward_shipment_revision WHERE claim_id=$1',[r.id])).rows;
  expect(audit).toEqual([{previous_carrier_code:'SF',previous_shipment_encrypted:original.shipment_encrypted,reason:fix.reason}]);
  await rewards.operate(x.p.memberId,r.id,key(),'request_return',{expectedVersion:3,reason:'合成运输损坏反馈'});
  expect((await send(operator,'correct_shipment',{...fix,expectedVersion:4})).statusCode).toBe(409);
  const stock=await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code');
  expect((await send(operator,'resolve_return',{expectedVersion:4,reason:'已核对退回礼品'})).statusCode).toBe(200);
  expect((await pool.query('SELECT code,stock_on_hand FROM reward_component_inventory ORDER BY code')).rows).toEqual(stock.rows);
  expect(await rewards.detail(x.p.memberId,r.id)).toMatchObject({state:'closed',trackingNumber:fix.trackingNumber});
  await expect(pool.query('DELETE FROM activity_reward_shipment_revision WHERE claim_id=$1',[r.id])).rejects.toThrow();
 });
 it('exports bounded, text-only workbook rows under both member and product authority',async()=>{
  const result=await rewards.export(operator.memberId,activity.id,'issued');expect(result.count).toBeGreaterThan(0);expect(result.workbook.subarray(0,2).toString()).toBe('PK');
  const p=await person();await expect(rewards.export(p.memberId,activity.id,'issued')).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
 });
 it('restores the same expired award on cancellation without extending eligibility',async()=>{
  const x=await ready(),r=await claim(x);await pool.query("UPDATE reward_voucher SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[x.v]);await rewards.operate(x.p.memberId,r.id,key(),'cancel',{expectedVersion:1});expect((await rewards.mine(x.p.memberId)).vouchers[0]?.state).toBe('expired');
 });
 it('applies signed coupon payments once and restores only after cumulative verified full cash refunds',async()=>{
  const x=await ready(),r=await claim(x);await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'隔离承运商',trackingNumber:'SIGNED123456'});await rewards.operate(x.p.memberId,r.id,key(),'receive',{expectedVersion:2});
  const coupon=(await rewards.mine(x.p.memberId)).coupons[0]!;
  const qr=await app.inject({method:'POST',url:'/v1/me/commerce/quotes',headers:{...auth(x.p),'idempotency-key':key()},payload:{skuId:product.variants[0].id,quantity:1,addressId:x.a.id,addressVersion:x.a.version,couponId:coupon.id}});expect(qr.statusCode,qr.body).toBe(200);
  // Isolated signed-channel fixture: a verified order/attempt bound to the actual coupon quote.
  const id=randomUUID(),number='CM20261113'+id.replaceAll('-','').slice(0,12).toUpperCase(),created=new Date(),expires=new Date(created.getTime()+900000),appId='wx4eac2d4fb11d299b',merchantId='1234567890',payer='synthetic-award-buyer';
  await transaction(pool,async c=>{
   await c.query(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,subtotal_cents,member_discount_cents,shipping_cents,total_cents,pricing_rule_version,expires_at,created_at,updated_at,transaction_source_kind,coupon_id,coupon_discount_cents) VALUES($1,$2,$3,$4,'pending_payment','CNY',19800,2000,0,17800,'activity-coupon-v1',$5,$6,$6,'verified_commerce',$7,2000)`,[id,number,x.p.memberId,qr.json().id,expires,created,coupon.id]);
   await c.query("UPDATE member_purchase_coupon SET state='locked',order_id=$2,version=version+1 WHERE id=$1",[coupon.id,id]);
   await c.query(`INSERT INTO commerce_payment_attempt(order_id,out_trade_no,member_id,payer_openid,app_id,merchant_id,amount_cents,currency,quote_id,pricing_rule_version,quote_price_version,expires_at) SELECT $1,$2,$3,$4,$5,$6,17800,'CNY',id,pricing_rule_version,price_version,$7 FROM commerce_checkout_quote WHERE id=$8`,[id,number,x.p.memberId,payer,appId,merchantId,expires,qr.json().id]);
   await c.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,sku_label,quantity,unit_price_cents,line_subtotal_cents,line_discount_cents,line_total_cents) VALUES($1,1,$2,$3,'synthetic-reward-fullsize','隔离正装','SYNTH_REWARD_198','隔离规格',1,19800,19800,2000,17800)`,[id,product.productId,product.variants[0].id]);
   await c.query('INSERT INTO commerce_inventory_reservation(order_id,sku_id,quantity,expires_at) VALUES($1,$2,1,$3)',[id,product.variants[0].id,expires]);await c.query('UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity+1 WHERE sku_id=$1',[product.variants[0].id]);
  });
  const platform=generateKeyPairSync('rsa',{modulusLength:2048}),apiV3Key=randomBytes(16).toString('hex'),publicPem=platform.publicKey.export({type:'spki',format:'pem'}).toString(),serial='PUB_KEY_ID_3000000001';
  function notice(type:string,payload:any){const nonce='0123456789ab',associated=type==='TRANSACTION.SUCCESS'?'transaction':'refund',cipher=createCipheriv('aes-256-gcm',Buffer.from(apiV3Key),Buffer.from(nonce));cipher.setAAD(Buffer.from(associated));const ciphertext=Buffer.concat([cipher.update(JSON.stringify(payload)),cipher.final(),cipher.getAuthTag()]).toString('base64');const rawBody=Buffer.from(JSON.stringify({id:key(),event_type:type,resource_type:'encrypt-resource',resource:{algorithm:'AEAD_AES_256_GCM',ciphertext,associated_data:associated,nonce,original_type:associated}}));const timestamp=Math.floor(Date.now()/1000).toString(),requestNonce=randomBytes(16).toString('hex'),signature=sign('RSA-SHA256',Buffer.concat([Buffer.from(`${timestamp}\n${requestNonce}\n`),rawBody,Buffer.from('\n')]),platform.privateKey).toString('base64');return{rawBody,headers:{'Wechatpay-Serial':serial,'Wechatpay-Timestamp':timestamp,'Wechatpay-Nonce':requestNonce,'Wechatpay-Signature':signature}};}
  const payments=new VerifiedPaymentInbox(pool,{appId,merchantId,apiV3Key,platformKeys:new Map([[serial,publicPem]])}),refunds=new VerifiedRefundInbox(pool,{merchantId,apiV3Key,platformKeys:new Map([[serial,publicPem]])}),transactionId='420000000000000000000777';
  const payment=notice('TRANSACTION.SUCCESS',{appid:appId,mchid:merchantId,out_trade_no:number,transaction_id:transactionId,trade_type:'JSAPI',trade_state:'SUCCESS',success_time:new Date().toISOString(),amount:{total:17800,payer_total:17800,currency:'CNY',payer_currency:'CNY'},payer:{openid:payer}}),receipt=await payments.receive(payment.rawBody,payment.headers);
  expect(await payments.processOne(receipt.inboxId)).toBe('applied');expect((await payments.receive(payment.rawBody,payment.headers)).inboxId).toBe(receipt.inboxId);expect((await rewards.mine(x.p.memberId)).coupons[0]?.state).toBe('used');
  const line=(await pool.query('SELECT id FROM commerce_order_line WHERE order_id=$1',[id])).rows[0];
  for(const [index,amount] of [8000,9800].entries()){
   const outRefundNo='RF'+randomUUID().replaceAll('-','').slice(0,24).toUpperCase();await pool.query(`INSERT INTO commission_refund_intent(order_id,payment_inbox_id,out_refund_no,refund_cents,payer_refund_cents,eligible_merchandise_refund_cents,other_merchandise_refund_cents,shipping_cash_refund_cents,line_allocation,allocation_policy_version,created_by) VALUES($1,$2,$3,$4,$4,0,$4,0,$5,'fixture-allocation-v1','isolated-reward-test')`,[id,receipt.inboxId,outRefundNo,amount,JSON.stringify([{lineId:line.id,eligibleCashRefundCents:0,otherCashRefundCents:amount}])]);
   const event=notice('REFUND.SUCCESS',{mchid:merchantId,out_trade_no:number,transaction_id:transactionId,out_refund_no:outRefundNo,refund_id:'503'+randomUUID().replaceAll('-','').slice(0,20),refund_status:'SUCCESS',success_time:new Date().toISOString(),amount:{total:17800,refund:amount,payer_total:17800,payer_refund:amount}}),refund=await refunds.receive(event.rawBody,event.headers);expect(await refunds.processOne(refund.inboxId)).toBe('applied');expect((await rewards.mine(x.p.memberId)).coupons[0]?.state).toBe(index===0?'used':'available');expect((await refunds.receive(event.rawBody,event.headers)).inboxId).toBe(refund.inboxId);
  }
  expect((await rewards.mine(x.p.memberId)).coupons[0]?.expiresAt).toBe(coupon.expiresAt);
 });

 it('exports only the owner reward facts and decrypts recipient data without exporting ciphertext or command hashes',async()=>{
  const x=await ready(),r=await claim(x),other=await ready(),foreign=await claim(other);
  const data=await transaction(pool,c=>collectRewardPortableData(c,config,new DeliveryAddressService(pool,config),x.p.memberId),'REPEATABLE READ');
  const text=JSON.stringify(data);expect(text).toContain(r.id);expect(text).not.toContain(foreign.id);expect(text).toContain('13800000001');for(const secret of ['encrypted_address','shipment_encrypted','address_hmac','request_sha256'])expect(text).not.toContain(secret);
 });

});

it('filters member reward sources and still resolves a cancelled historical claim after its voucher pointer is released',async()=>{const a=await ready(),b=await ready();const found=await rewards.management(operator.memberId,{memberId:a.p.memberId,voucherId:a.v});expect(found.vouchers.map(v=>v.member_id)).toEqual([a.p.memberId]);await expect(rewards.management(operator.memberId,{memberId:b.p.memberId,voucherId:a.v})).rejects.toMatchObject({code:'REWARD_NOT_FOUND'});const old=(await pool.query("SELECT id,member_id FROM activity_reward_claim WHERE state='cancelled' ORDER BY created_at LIMIT 1")).rows[0];expect(old).toBeTruthy();const historical=await rewards.management(operator.memberId,{memberId:old.member_id,claimId:old.id});expect(historical.claims.map(c=>c.id)).toEqual([old.id]);});

it('reconciles available coupons, consumed travel awards and owned source links in member administration',async()=>{
 await pool.query("INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,'member.profile.read','fixture','member reward reconciliation','test','integration_fixture')",[operator.memberId]);
 const x=await ready(),claimed=await claim(x);await rewards.operate(operator.memberId,claimed.id,key(),'ship',{expectedVersion:1,carrierName:'隔离承运商',trackingNumber:'MEMBERTEST1234'});await rewards.operate(x.p.memberId,claimed.id,key(),'receive',{expectedVersion:2});
 const admin=new MemberAdministration(pool,config),own=await rewards.mine(x.p.memberId),member=await admin.overview(operator.memberId,x.p.memberId);
 expect(member.member.rewards).toEqual({availableCoupons:1,unclaimedRewards:0});
 const records:any=await admin.section(operator.memberId,x.p.memberId,'vouchers');
 expect(records.items.find((r:any)=>r.kind==='purchase_coupon')).toMatchObject({id:own.coupons[0]!.id,state:'available',amount:2000,threshold:19800});
 expect(records.items.find((r:any)=>r.kind==='travel_claim')).toMatchObject({id:claimed.id,state:'received',source:{kind:'reward_claim',id:claimed.id}});
 expect(records.items.find((r:any)=>r.kind==='travel_voucher')).toMatchObject({id:x.v,state:'used',source:{kind:'reward_voucher',id:x.v}});
 const foreign=await person();expect((await admin.section(operator.memberId,foreign.memberId,'vouchers') as any).items).toHaveLength(0);
 const expired=await person();await issue(expired,new Date(Date.now()-31*86400000));
 expect((await admin.overview(operator.memberId,expired.memberId)).member.rewards).toEqual({availableCoupons:0,unclaimedRewards:0});
 expect((await admin.section(operator.memberId,expired.memberId,'vouchers') as any).items[0].state).toBe('expired');
});

it('exports the exact filtered gift fulfillment with frozen recipient data, both user identifiers and cancelled history',async()=>{
 const receiver=(await pool.query(`SELECT c.*,m.display_name FROM activity_reward_claim c JOIN member m ON m.id=c.member_id WHERE c.state='placed' ORDER BY c.created_at LIMIT 1`)).rows[0];expect(receiver).toBeTruthy();
 const day=new Date(receiver.created_at.getTime()+8*3600000).toISOString().slice(0,10),fulfiller=await person();await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,'commerce.fulfillment.manage','fixture','isolated shipping export','test','integration_fixture')`,[fulfiller.memberId]);
 const address=(await rewards.detail(fulfiller.memberId,receiver.id,true)).address;
 const result=await rewards.export(fulfiller.memberId,activity.id,'pending_dispatch',undefined,{from:day,through:day,state:'placed'});expect(result.count).toBeGreaterThan(0);const xml=result.workbook.toString('utf8');
 for(const text of ['收件人','手机号','详细地址','用户编号','会员卡编号',receiver.claim_number,address.recipientName,address.phone,address.detail])expect(xml).toContain(text);
 expect((await rewards.export(fulfiller.memberId,activity.id,'claimed',undefined,{state:'cancelled'})).count).toBeGreaterThan(0);
 await expect(rewards.export(fulfiller.memberId,activity.id,'issued')).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
 await expect(rewards.management(fulfiller.memberId,{activityId:activity.id,from:'2026-02-30'})).rejects.toMatchObject({code:'MANAGEMENT_DATE_INVALID'});
 const impossible=await rewards.management(fulfiller.memberId,{activityId:activity.id,from:'2000-01-01',through:'2000-01-01'});expect(impossible.claims).toHaveLength(0);
});

// Last in this disposable fixture: drive both real component ledgers to their
// final units, without changing any live environment or other test file.
it('previews real gift shipment rows and registers a confirmed workbook atomically with exact replay',async()=>{
 const a=await ready(),b=await ready(),ca=await claim(a),cb=await claim(b),ra=await rewards.detail(operator.memberId,ca.id,true),rb=await rewards.detail(operator.memberId,cb.id,true);
 const recent=await rewards.management(operator.memberId,{activityId:activity.id,claimCursor:'start'});expect(recent.claims.slice(0,2).map(c=>c.id)).toEqual([cb.id,ca.id]);await expect(rewards.management(operator.memberId,{activityId:activity.id,claimCursor:'invalid'})).rejects.toMatchObject({code:'PAGE_CURSOR_INVALID'});
 const url=`/v1/management/rewards/activities/${activity.id}/shipments`,xlsx=fulfillmentWorkbook([['领取单号','承运商','物流单号'],[ra.claimNumber,'京东快递','SYNBULK00001'],[rb.claimNumber,'合成承运商','SYNBULK00002']]);
 const payload={filename:'合成礼品发货.xlsx',contentBase64:xlsx.toString('base64')};
 expect((await app.inject({method:'POST',url:url+'/preview',headers:auth(a.p),payload})).statusCode).toBe(403);
 const mixedPayload={...payload,contentBase64:fulfillmentWorkbook([
  ['领取单号','承运商','物流单号'],
  [ra.claimNumber,'京东快递','SYNBULK00001'],['','',''],[rb.claimNumber,'合成承运商','']
 ]).toString('base64')};
 const review=(override:Record<string,unknown>)=>app.inject({method:'POST',url:url+'/preview',headers:auth(operator),payload:override});
 expect((await review(mixedPayload)).statusCode).toBe(422);
 const mixed=await review({...mixedPayload,skipIncomplete:true});
 expect(mixed.statusCode,mixed.body).toBe(200);
 expect(mixed.json()).toMatchObject({readyCount:1,errorCount:0,skippedRows:0,entries:[{row:2,id:ca.id,state:'ready'}],
  incompleteRows:[{row:4,cell:'C4',missing:'tracking',problem:null}]});
 const blank=await review({...payload,skipIncomplete:true,contentBase64:fulfillmentWorkbook([
  ['领取单号','承运商','物流单号'],[ra.claimNumber,'',''],[rb.claimNumber,'','']
 ]).toString('base64')});
 expect(blank.statusCode,blank.body).toBe(200);
 expect(blank.json()).toMatchObject({readyCount:0,registeredCount:0,errorCount:0,skippedRows:2,incompleteRows:[]});
 const duplicate=await review({...payload,skipIncomplete:true,contentBase64:fulfillmentWorkbook([
  ['领取单号','承运商','物流单号'],[ra.claimNumber,'合成承运商','SYNBULK00001'],['','',''],[rb.claimNumber,'合成承运商','SYNBULK00001']
 ]).toString('base64')});
 expect(duplicate.statusCode,duplicate.body).toBe(200);
 expect(duplicate.json().entries[1]).toMatchObject({row:4,state:'invalid',problem:'物流单号重复'});
 const preview=await app.inject({method:'POST',url:url+'/preview',headers:auth(operator),payload});expect(preview.statusCode,preview.body).toBe(200);expect(preview.json()).toMatchObject({readyCount:2,errorCount:0,registeredCount:0});expect((await rewards.detail(a.p.memberId,ca.id)).state).toBe('placed');
 const entries=preview.json().entries.map((x:any)=>({id:x.id,expectedVersion:x.expectedVersion,carrierName:x.carrierName,trackingNumber:x.trackingNumber}));
 const changed=entries.map((x:any,i:number)=>i===1?{...x,expectedVersion:x.expectedVersion+1}:x);
 const rejected=await app.inject({method:'POST',url:url+'/import',headers:{...auth(operator),'idempotency-key':key()},payload:{entries:changed}});expect(rejected.statusCode,rejected.body).toBe(409);expect((await rewards.detail(a.p.memberId,ca.id)).state).toBe('placed');
 const confirmed=mixed.json().entries.map(({id,expectedVersion,carrierName,trackingNumber}:any)=>({id,expectedVersion,carrierName,trackingNumber}));
 const operation=key(),submit=()=>app.inject({method:'POST',url:url+'/import',headers:{...auth(operator),'idempotency-key':operation},payload:{entries:confirmed}});
 const result=await submit();expect(result.statusCode,result.body).toBe(200);expect(result.json()).toMatchObject({state:'shipped',count:1});expect((await submit()).json()).toEqual(result.json());
 expect(await rewards.detail(a.p.memberId,ca.id)).toMatchObject({state:'shipped',carrierCode:'JD',trackingNumber:'SYNBULK00001',version:2});
 expect(await rewards.detail(b.p.memberId,cb.id)).toMatchObject({state:'placed',version:1});
 const receipt={status:'found',action:'reward.shipment.import',record:{id:activity.id,state:'shipped',count:1}};
 expect(await rewards.commandReceipt(operator.memberId,operation)).toMatchObject(receipt);
 expect(await rewards.abandonCommand(operator.memberId,operation)).toMatchObject(receipt);
 expect(await rewards.commandReceipt(a.p.memberId,operation)).toMatchObject({status:'not_found'});
 const again=await review({...payload,skipIncomplete:true});expect(again.json()).toMatchObject({readyCount:1,registeredCount:1,errorCount:0});
 const corrected=await app.inject({method:'POST',url:url+'/import',headers:{...auth(operator),'idempotency-key':key()},payload:{entries:entries.slice(1)}});
 expect(corrected.statusCode,corrected.body).toBe(200);
 expect((await review({...payload,skipIncomplete:true})).json()).toMatchObject({readyCount:0,registeredCount:2,errorCount:0});
 const raw=(await pool.query('SELECT details FROM reward_event WHERE actor_member_id=$1 AND operation_id=$2',[operator.memberId,operation])).rows[0];expect(JSON.stringify(raw)).not.toContain('SYNBULK00001');
 const wrong=await rewards.previewShipments(operator.memberId,activity.id,ra.claimNumber+'\t合成承运商\tSYNBULKWRONG','synthetic-hash');expect(wrong.errorCount).toBe(1);
});

it.each([
 {legacy:'aigerong-moisture-shampoo-280',oldPrice:19800,kit:'04',price:19800,delayed:false},
 {legacy:'aigerong-scalp-repair-essence-100',oldPrice:29800,kit:'05',price:32800,delayed:true}
])('TRV-08: honours only the mapped kit for $legacy without reissuing a voucher or changing its original terms',async({legacy,oldPrice,kit,price,delayed})=>{
 const post=(actor:any,url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers:{...auth(actor),'idempotency-key':key()},payload});
 async function catalog(path:string,payload:Record<string,unknown>){
  const response=await post(operator,'/v1/management/catalog/'+path,payload);
  expect(response.statusCode,response.body).toBe(200);
  return response.json();
 }
 async function publish(code:string,skuCode:string,priceCents:number){
  // Checkout validates the exact mixed duo edition before accepting the old voucher.
  const label=skuCode==='AIGERONG_V4_04'?'洗护各 280 mL':'隔离规格';
  const initial=await catalog('products',{code,name:'隔离套组',sourceKind:'synthetic_test',sku:{code:skuCode,priceCents,label}});
  const prefix='products/'+initial.productId;
  const approved=await catalog(prefix+'/qualification',{status:'eligible',expectedVersion:initial.version,reason:'隔离资格验证',evidenceRef:'fixture://reward/'+code});
  return catalog(prefix+'/publication',{action:'publish',expectedVersion:approved.version,reason:'隔离测试上架'});
 }
 const original=await publish(legacy,'SYNTH_LEGACY_'+kit,oldPrice);
 const oldActivity=await rewards.configure(operator.memberId,key(),{code:'old-travel-'+kit,title:'隔离历史礼遇',expectedVersion:0,action:'publish',
  terms:{maxAwardsPerMember:1,voucherValidityDays:30,shippingCents:0,dispatchHours:72,restoreGraceDays:0,stockoutPolicy:'retain_until_expiry',eligibleProductIds:[original.productId]}});
 const p=await person(),a=await address(p),s=await survey(p);
 const award=await rewards.issue(operator.memberId,oldActivity.id,key(),{batchId:'isolated-batch',awards:[{sourceRecordId:key(),memberId:p.memberId}]});
 const receive=async()=>{
  const r=await claim({p,a,s,v:award.items[0]!.voucherId});
  await rewards.operate(operator.memberId,r.id,key(),'ship',{expectedVersion:1,carrierName:'隔离快递',trackingNumber:'V4COUPONTEST'+kit});
  await rewards.operate(p.memberId,r.id,key(),'receive',{expectedVersion:2});
 };
 if(!delayed)await receive();
 const first=await rewards.mine(p.memberId);
 expect(first.coupons).toHaveLength(delayed?0:1);
 await catalog('products/'+original.productId+'/publication',{action:'unpublish',expectedVersion:original.version,reason:'旧套组停止新售'});
 const current=await publish('aigerong-v4-'+kit,'AIGERONG_V4_'+kit,price),sku=current.variants[0];
 await catalog('skus/'+sku.id+'/inventory-adjustments',{expectedVersion:sku.inventoryVersion,delta:3,reason:'隔离测试库存'});
 const editor=await rewards.management(operator.memberId,{activityId:oldActivity.id});
 expect(editor.activities.find(a=>a.id===oldActivity.id).terms.eligibleProductIds).toEqual([current.productId]);
 expect((await pool.query('SELECT terms FROM reward_activity WHERE id=$1',[oldActivity.id])).rows[0].terms.eligibleProductIds).toEqual([original.productId]);
 if(delayed)await receive();
 const wallet=async()=> (await rewards.mine(p.memberId)).coupons;
 const [coupon]=await wallet();
 expect(coupon).toMatchObject({thresholdCents:19800,discountCents:2000,state:'available',
  products:[{id:current.productId,code:current.code,priceCents:price,image:'https://staging-api.cisme.cn/v1/catalog/aigerong-v4/'+kit+'/cover.jpg'}]});
 if(!delayed)expect(coupon!.id).toBe(first.coupons[0]!.id);
 const unchanged={id:coupon!.id,issuedAt:coupon!.issuedAt,expiresAt:coupon!.expiresAt,state:'available'};
 expect((await rewards.eligibleCoupons(p.memberId,sku.id,1)).items).toMatchObject([{id:coupon!.id}]);
 expect((await rewards.eligibleCoupons(p.memberId,product.variants[0].id,1)).items).toHaveLength(0);
 expect((await rewards.eligibleCoupons(operator.memberId,sku.id,1)).items).toHaveLength(0);
 const checkout=(skuId:string)=>post(p,'/v1/me/commerce/quotes',{skuId,quantity:1,addressId:a.id,addressVersion:a.version,couponId:coupon!.id});
 expect((await checkout(product.variants[0].id)).json().code).toBe('COUPON_NOT_ELIGIBLE');
 const orderQuote=await checkout(sku.id);
 expect(orderQuote.statusCode,orderQuote.body).toBe(200);
 expect(orderQuote.json()).toMatchObject({subtotalCents:price,couponDiscountCents:2000,totalCents:price-2000});
 const order=await post(p,'/v1/me/orders',{quoteId:orderQuote.json().id});
 expect(order.statusCode,order.body).toBe(200);
 expect((await wallet())[0]!.state).toBe('locked');
 expect((await rewards.eligibleCoupons(p.memberId,sku.id,1)).items).toHaveLength(0);
 const cancel=await post(p,'/v1/me/orders/'+order.json().id+'/cancel',{expectedVersion:order.json().version,reason:'隔离测试取消'});
 expect(cancel.statusCode,cancel.body).toBe(200);
 expect(await wallet()).toMatchObject([unchanged]);
 expect((await rewards.eligibleCoupons(p.memberId,sku.id,1)).items).toMatchObject([{id:coupon!.id}]);
 expect((await pool.query('SELECT eligible_product_ids FROM member_purchase_coupon WHERE member_id=$1',[p.memberId])).rows)
  .toEqual([{eligible_product_ids:[original.productId]}]);
});

it('awards the last set once under contention and leaves only the other bundle selectable',async()=>{
 const a=await ready(),b=await ready(),share=await rewards.prepareShare(operator.memberId,activity.id,key());
 await pool.query("UPDATE reward_component_inventory SET stock_on_hand=CASE WHEN code='conditioner100' THEN 2 ELSE 1 END,reserved_quantity=0,confirmed=true,version=version+1");
 const quotes=await Promise.all([quote(a),quote(b)]),operations=[key(),key()];
 const results=await Promise.allSettled([rewards.claim(a.p.memberId,operations[0]!,{quoteId:quotes[0]!.id}),rewards.claim(b.p.memberId,operations[1]!,{quoteId:quotes[1]!.id})]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 const rejected=results.findIndex(r=>r.status==='rejected');expect((results[rejected] as PromiseRejectedResult).reason).toMatchObject({code:'REWARD_SOLD_OUT'});
 const remaining=rejected===0?a:b,selection=await rewards.selection(remaining.p.memberId,remaining.v);
 expect(selection.voucher.state).toBe('unused');expect(selection.bundles.map(r=>[r.code,r.availableQuantity])).toEqual([['moisture',0],['dandruff',1]]);
 const next=await quote(remaining,'dandruff');await rewards.claim(remaining.p.memberId,key(),{quoteId:next.id});
 expect((await rewards.selection(remaining.p.memberId,remaining.v)).bundles.every(r=>r.availableQuantity===0)).toBe(true);
 const newcomer=await person();await survey(newcomer);
 await expect(rewards.acceptInvitation(newcomer.memberId,share.token,key())).rejects.toMatchObject({code:'REWARD_ALL_SOLD_OUT'});
 expect((await rewards.mine(newcomer.memberId)).vouchers).toHaveLength(0);
 expect((await rewards.acceptInvitation(remaining.p.memberId,share.token,key())).voucher.state).toBe('used');
 expect((await pool.query('SELECT stock_on_hand,reserved_quantity FROM reward_component_inventory')).rows.every(r=>r.stock_on_hand===0&&r.reserved_quantity===0)).toBe(true);
});
