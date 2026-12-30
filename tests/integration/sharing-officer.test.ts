import {issueSessionToken} from '../../services/api/src/auth';
import {OfficerTransferInbox,stageHistoricalTransfers,supplementFingerprintSql} from '../../services/api/src/sharingOfficerTransferChannel';
import {verifySupplementDispatch} from '../../services/api/src/formalPaymentProtocol';
import {officerTransferBody,type OfficerTransferResult,type OfficerTransferBinding,type WechatOfficerTransferClient} from '../../services/api/src/wechatOfficerTransferProtocol';
import {SharingProfitBills} from '../../services/api/src/sharingProfitBill';
import {SharingProfitWorker} from '../../services/api/src/sharingProfit';
import {sharingProfitAgreement} from '../../services/api/src/sharingOfficer';
import type {ProfitSharingBinding,WechatProfitSharingClient} from '../../services/api/src/wechatProfitSharingProtocol';
import {DomainError} from '@cisme/domain';
import {readFile} from 'node:fs/promises';
import {createCipheriv,createHash,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {loadConfig} from '@cisme/config';
import {testPool,resetDatabase,TEST_DATABASE_URL} from '@cisme/testkit';
import {createApp} from '../../services/api/src/server';
import {createApiGatewayStorage} from '../../services/api/src/storage';
import {AuthorityService} from '../../services/api/src/authority';
import {sharingWalletTotals,SharingOfficerService,officerShareLink,snapshotSharingOfficer,releaseSharingCommissions,sharingQualification} from '../../services/api/src/sharingOfficer';
import {SharingOfficerFinance} from '../../services/api/src/sharingOfficerFinance';
import {hasSharingOrderAttributionGap} from '../../services/api/src/sharingOfficerOrderAttribution';
import {assessSharingV2Performance,performanceDeadlineSql,sharingPerformanceSql,reconcilePaidCustomers,sharingV2Cutoff,sharingV2PaymentWindow,sharingV2Period} from '../../services/api/src/sharingOfficerV2';
import {VerifiedPaymentInbox} from '../../services/api/src/verifiedPaymentInbox';
import {WechatPayV3Client} from '../../services/api/src/wechatPayV3';
import {VerifiedRefundInbox} from '../../services/api/src/verifiedRefundInbox';
import {SharingOfficerAssets} from '../../services/api/src/sharingOfficerAssets';
import {collectSharingPortableData} from '../../services/api/src/sharingOfficerPrivacy';
import {MemberAdministration} from '../../services/api/src/memberAdministration';
import type {FastifyInstance} from 'fastify';
const pool=testPool(),appId='wxSHARINGtest00001',merchantId='1900000765',apiV3Key=randomBytes(16).toString('hex');
const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'sharing-test-session',ADMIN_API_TOKEN:'sharing-test-admin',UPLOAD_TOKEN_SECRET:'sharing-test-upload',OBJECT_STORAGE_DRIVER:'api_gateway',CONTACT_ENCRYPTION_KEY:randomBytes(32).toString('hex')});
const authority=new AuthorityService(pool,'test'),service=new SharingOfficerService(pool,authority,config),finance=new SharingOfficerFinance(service);
const platform=generateKeyPairSync('rsa',{modulusLength:2048}),binding={appId,merchantId,apiV3Key,platformKeys:new Map([['PUB_KEY_ID_3000000001',platform.publicKey.export({type:'spki',format:'pem'}).toString()]])};
const payments=new VerifiedPaymentInbox(pool,binding),refunds=new VerifiedRefundInbox(pool,binding);
let app:FastifyInstance,transferApp:FastifyInstance,manager:any,a:any,b:any,buyer:any,other:any,product:string,sku:string,address:string,shareA:string,shareB:string,codeA:string,codeB:string,policyVersion:number;
let first:any,second:any,monthBatch:string,line:any;let n=0;
let historical:any,period:string,qualProduct:string,qualSku:string;
const auth=(p:any)=>({authorization:'Bearer '+p.sessionToken});
const command=async(p:any,action:string,input:Record<string,unknown>,management=false,key=`sharing-test-${++n}`)=>{
 const server=action==='transfer_customer'?transferApp:app;
 const r=await server.inject({method:'POST',url:`/v1/${management?'management':'me'}/sharing-officer/commands`,headers:{...auth(p),'idempotency-key':key},payload:{action,input}});return r;
};
const expectOk=async(p:Promise<any>)=>{const r=await p;expect(r.statusCode,r.body).toBe(200);return r.json();};
const walletMetrics=async(person:any)=>(await expectOk(app.inject({method:'GET',url:'/v1/me/sharing-officer',headers:auth(person)}))).metrics;
function signedFact(payload:any,eventType:string,eventId:string,originalType:string){
 const nonce=randomBytes(6).toString('hex'),aad=originalType,cipher=createCipheriv('aes-256-gcm',Buffer.from(apiV3Key),Buffer.from(nonce));cipher.setAAD(Buffer.from(aad));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify(payload)),cipher.final(),cipher.getAuthTag()]).toString('base64');
 const rawBody=Buffer.from(JSON.stringify({id:eventId,event_type:eventType,resource_type:'encrypt-resource',resource:{algorithm:'AEAD_AES_256_GCM',ciphertext,associated_data:aad,nonce,original_type:originalType}}));
 const timestamp=Math.floor(Date.now()/1000).toString(),requestNonce=randomBytes(16).toString('hex');
 const signature=sign('RSA-SHA256',Buffer.concat([Buffer.from(`${timestamp}\n${requestNonce}\n`),rawBody,Buffer.from('\n')]),platform.privateKey).toString('base64');
 return {rawBody,headers:{'Wechatpay-Serial':'PUB_KEY_ID_3000000001','Wechatpay-Timestamp':timestamp,'Wechatpay-Nonce':requestNonce,'Wechatpay-Signature':signature}};
}
async function seedOrder(owner:any,historical=false,qualified=false,sharingSource?:{shareId:string;visitKey:string},withSnapshot=true,monthsBack=1,ageMs=5000){
 const orderProduct=qualified?qualProduct:product,orderSku=qualified?qualSku:sku,unit=qualified?29800:10000,discount=qualified?0:1200,shipping=qualified?0:500,net=unit-discount,total=net+shipping;
 const orderId=randomUUID(),quote=randomUUID(),number='CM20261113'+randomBytes(6).toString('hex').toUpperCase();
 const now=new Date(),at=historical?new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-monthsBack,5,2)):new Date(now.getTime()-ageMs),expires=new Date(at.getTime()+3600_000);
 await pool.query(`INSERT INTO commerce_checkout_quote(id,member_id,product_id,sku_id,address_id,address_version,quantity,currency,unit_price_cents,subtotal_cents,member_discount_cents,shipping_cents,total_cents,pricing_rule_version,product_version,sku_version,price_version,status,idempotency_key,request_hash,expires_at,consumed_at,created_at,sharing_source)
  VALUES($1,$2,$3,$4,$5,1,1,'CNY',${unit},${unit},${discount},${shipping},${total},'sharing-synthetic-v1',1,1,1,'consumed',$6,$7,$8,$9,$9,$10)`,[quote,owner.memberId,orderProduct,orderSku,address,'sharing-quote-'+quote,'a'.repeat(64),expires,at,sharingSource??null]);
 await pool.query(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,subtotal_cents,member_discount_cents,shipping_cents,total_cents,pricing_rule_version,expires_at,created_at,updated_at,transaction_source_kind)
  VALUES($1,$2,$3,$4,'pending_payment','CNY',${unit},${discount},${shipping},${total},'sharing-synthetic-v1',$5,$6,$6,'verified_commerce')`,[orderId,number,owner.memberId,quote,expires,at]);
 await pool.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,sku_label,quantity,unit_price_cents,line_subtotal_cents,line_discount_cents,line_total_cents)
  VALUES($1,1,$2,$3,'${qualified?'aigerong-scalp-repair-essence-100':'sharing-test-product'}','合成分享商品','SHARING_SKU','One',1,${unit},${unit},${discount},${net})`,[orderId,orderProduct,orderSku]);
 await pool.query(`INSERT INTO commerce_payment_attempt(order_id,out_trade_no,member_id,payer_openid,app_id,merchant_id,amount_cents,currency,quote_id,pricing_rule_version,quote_price_version,expires_at)
  VALUES($1,$2,$3,$4,$5,$6,${total},'CNY',$7,'sharing-synthetic-v1',1,$8)`,[orderId,number,owner.memberId,'payer-'+owner.memberId,appId,merchantId,quote,expires]);
 await pool.query('INSERT INTO commerce_inventory_reservation(order_id,sku_id,quantity,expires_at) VALUES($1,$2,1,$3)',[orderId,orderSku,expires]);
 await pool.query('UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity+1 WHERE sku_id=$1',[orderSku]);
 const client=await pool.connect();try{
  if(historical){
   // Historical synthetic source fixtures exercise month cutoff/carryover. No production clock or immutable fact is modified.
   await client.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,basis_points,cash_merchandise_cents,source_kind,program,sharing_policy_id,sharing_visit_id,sharing_relation_event_id,created_at)
    SELECT $1,r.buyer_id,r.officer_id,p.basis_points,8800,'verified_commerce','sharing_officer',p.id,r.visit_id,e.id,$3
    FROM sharing_customer_relation r JOIN sharing_relation_event e ON e.buyer_id=r.buyer_id AND e.version=r.version CROSS JOIN LATERAL(SELECT id,basis_points FROM sharing_policy ORDER BY version DESC LIMIT 1)p WHERE r.buyer_id=$2`,[orderId,owner.memberId,at]);
  }else if(withSnapshot)await snapshotSharingOfficer(client,orderId,owner.memberId,'verified_commerce',net);
 }finally{client.release();}
 return {id:orderId,number,owner,at,total,transactionId:'TX'+randomBytes(12).toString('hex')};
}
async function pay(order:any,beforePosting?:()=>Promise<void>,discount=0){
 const fact=signedFact({appid:appId,mchid:merchantId,out_trade_no:order.number,transaction_id:order.transactionId,trade_type:'JSAPI',trade_state:'SUCCESS',success_time:new Date(order.at.getTime()+1000).toISOString(),amount:{total:order.total,payer_total:order.total-discount,currency:'CNY',payer_currency:'CNY'},
  ...(discount?{promotion_detail:[{coupon_id:'synthetic-discount',scope:'GLOBAL',amount:discount}]}:{}),payer:{openid:'payer-'+order.owner.memberId}},'TRANSACTION.SUCCESS','pay-'+order.id,'transaction');
 const received=await payments.receive(fact.rawBody,fact.headers);await beforePosting?.();expect(await payments.processOne(received.inboxId)).toBe('applied');expect(await payments.processOne(received.inboxId)).toBe('applied');return received.inboxId;
}
async function refund(order:any,amount:number,paymentId:string,options:{paid?:number;returned?:number;beforeApply?:()=>Promise<void>}={}){
 const ref='RF'+randomBytes(12).toString('hex'),lineId=(await pool.query('SELECT id FROM commerce_order_line WHERE order_id=$1',[order.id])).rows[0].id;
 await pool.query(`INSERT INTO commission_refund_intent(order_id,payment_inbox_id,out_refund_no,refund_cents,payer_refund_cents,eligible_merchandise_refund_cents,other_merchandise_refund_cents,shipping_cash_refund_cents,line_allocation,allocation_policy_version,created_by)
  VALUES($1,$2,$3,$4,$4,$4,0,0,$5,'sharing-synthetic-v1','isolated-test')`,[order.id,paymentId,ref,amount,JSON.stringify([{lineId,eligibleCashRefundCents:amount,otherCashRefundCents:0}])]);
 const fact=signedFact({mchid:merchantId,out_trade_no:order.number,transaction_id:order.transactionId,out_refund_no:ref,refund_id:'PR'+randomBytes(10).toString('hex'),refund_status:'SUCCESS',success_time:new Date().toISOString(),amount:{total:order.total,refund:amount,payer_total:options.paid??order.total,payer_refund:options.returned??amount}},'REFUND.SUCCESS','refund-'+ref,'refund');
 const received=await refunds.receive(fact.rawBody,fact.headers);
 await options.beforeApply?.();
 expect(await refunds.processOne(received.inboxId)).toBe('applied');
 expect(await refunds.processOne(received.inboxId)).toBe('applied');expect((await refunds.receive(fact.rawBody,fact.headers)).inboxId).toBe(received.inboxId);return received;
}
async function ship(order:any,sameDay=false,receive=true){
 const sync=(await pool.query(`INSERT INTO commerce_shipping_sync(order_id,created_by_member_id,request_key,request_hmac,encrypted_parcel,key_version,evidence_reference)
  VALUES($1,$2,$3,$4,'synthetic-only','v1','synthetic-fixture') RETURNING id`,[order.id,manager.memberId,'shipping-'+order.id,'a'.repeat(64)])).rows[0].id;
 const shipmentDelay=sameDay?2000:86400_000,receipt=new Date(order.at.getTime()+2*shipmentDelay);
 await pool.query(`INSERT INTO commerce_shipment(order_id,shipping_sync_id,carrier_name,shipped_at,receipt_confirmed_at,created_by_member_id)
  VALUES($1,$2,'合成承运商',$3,$4,$5)`,[order.id,sync,new Date(order.at.getTime()+shipmentDelay),receive?receipt:null,manager.memberId]);
}
beforeAll(async()=>{
 await resetDatabase(pool);app=await createApp({config,pool,storage:createApiGatewayStorage(config)});
 // Keep the transfer scenarios in a separate HTTP rate-limit window. Both
 // servers use the same synthetic database, sessions and production limits.
 transferApp=await createApp({config,pool,storage:createApiGatewayStorage(config)});
 const identity=async(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 // Assign the configured administrator first, independent of concurrent sign-in order.
 manager=await identity('sharing-manager');
 expect((await pool.query('SELECT number::int FROM member_card_number WHERE member_id=$1',[manager.memberId])).rows).toEqual([{number:1}]);
 config.memberAdministrationRootId=manager.memberId;
 [a,b,buyer,other]=await Promise.all(['sharing-a','sharing-b','sharing-buyer','sharing-other'].map(identity));
 for(const cap of ['member.manage','commission.rate.manage','commission.read','commission.settlement.approve'])await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,$2,'fixture','sharing synthetic test','test','integration_fixture')`,[manager.memberId,cap]);
 product=(await pool.query(`INSERT INTO catalog_product(code,name,source_kind,qualification_status,publication_status,created_by,updated_by,published_at) VALUES('sharing-test-product','合成分享商品','admin','eligible','published','fixture','fixture',now()) RETURNING id`)).rows[0].id;
 sku=(await pool.query(`INSERT INTO catalog_sku(product_id,code,label,created_by,updated_by) VALUES($1,'SHARING_SKU','One','fixture','fixture') RETURNING id`,[product])).rows[0].id;
 await pool.query("INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by) VALUES($1,100,'fixture')",[sku]);
 qualProduct=(await pool.query(`INSERT INTO catalog_product(code,name,source_kind,qualification_status,publication_status,created_by,updated_by,published_at) VALUES('aigerong-scalp-repair-essence-100','合成精华套组','synthetic_test','eligible','published','fixture','fixture',now()) RETURNING id`)).rows[0].id;
 qualSku=(await pool.query(`INSERT INTO catalog_sku(product_id,code,label,created_by,updated_by) VALUES($1,'QUALIFYING_ESSENCE','100mL','fixture','fixture') RETURNING id`,[qualProduct])).rows[0].id;
 await pool.query("INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by) VALUES($1,320,'fixture')",[qualSku]);
 address=randomUUID();await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,key_version,label,client_request_key) VALUES($1,$2,'synthetic-only',$3,'fixture','home','sharing-fixture-address')`,[address,buyer.memberId,'a'.repeat(64)]);
});
afterAll(async()=>{await transferApp?.close();await app?.close();await pool.end();});

it('keeps paid legacy eligibility and switches the live offer by exact SKU, never by a reused price',async()=>{
 const c=await pool.connect(),member=randomUUID(),legacy='aigerong-scalp-repair-essence-100';
 try{
  await c.query('BEGIN');
  // Exercise the real qualification query against isolated rows without rewriting an immutable paid order.
  for(const table of ['commerce_order','commerce_order_line','commission_payment_inbox','commerce_aftersale_case',
    'commission_refund_intent','commerce_refund_request','catalog_product','catalog_sku','catalog_price'])
   await c.query(`CREATE TEMP TABLE ${table} ON COMMIT DROP AS SELECT * FROM public.${table} WITH NO DATA`);
  const offer=async(code:string,sku:string,price:number,status:string)=>{
   const id=randomUUID(),skuId=randomUUID();
   await c.query("INSERT INTO catalog_product(id,code,source_kind,publication_status,qualification_status) VALUES($1,$2,'admin',$3,'eligible')",[id,code,status]);
   await c.query('INSERT INTO catalog_sku(id,product_id,code,active) VALUES($1,$2,$3,true)',[skuId,id,sku]);
   await c.query('INSERT INTO catalog_price(sku_id,amount_cents) VALUES($1,$2)',[skuId,price]);
  };
  const line=async(code:string,sku:string,price:number,paid=true)=>{
   const order=randomUUID(),id=randomUUID();
   await c.query("INSERT INTO commerce_order(id,member_id,status,transaction_source_kind,created_at) VALUES($1,$2,'paid','verified_commerce',clock_timestamp())",[order,member]);
   await c.query('INSERT INTO commerce_order_line(id,order_id,product_code,sku_code,unit_price_cents,quantity) VALUES($1,$2,$3,$4,$5,1)',[id,order,code,sku,price]);
   if(paid)await c.query("INSERT INTO commission_payment_inbox(order_id,state) VALUES($1,'applied')",[order]);
   return {id,order};
  };
  await offer(legacy,'AIGERONG_SCALP_ESSENCE_100',29800,'published');
  await offer('aigerong-v4-05','AIGERONG_V4_05',32800,'draft');
  await offer('aigerong-v4-06','AIGERONG_V4_06',29800,'published');
  const check=()=>sharingQualification(c,member);
  expect(await check()).toMatchObject({met:false,productCode:legacy,priceCents:29800});
  await c.query("UPDATE catalog_product SET publication_status='published' WHERE code='aigerong-v4-05'");
  await line('aigerong-v4-06','AIGERONG_V4_06',29800);
  await line('aigerong-v4-05','AIGERONG_V4_06',32800);
  await line('aigerong-v4-05','AIGERONG_V4_05',32800,false);
  expect(await check()).toMatchObject({met:false,productCode:'aigerong-v4-05',priceCents:32800});
  await c.query("UPDATE catalog_product SET publication_status='unpublished' WHERE code=$1",[legacy]);
  const old=await line(legacy,'AIGERONG_SCALP_ESSENCE_100',29800);
  expect(await check()).toMatchObject({met:true,productCode:legacy});
  await c.query("INSERT INTO commission_refund_intent(order_id,state) VALUES($1,'succeeded')",[old.order]);
  expect((await check()).met).toBe(false);
  const current=await line('aigerong-v4-05','AIGERONG_V4_05',32800);
  await c.query("UPDATE catalog_product SET publication_status='unpublished'");
  expect(await check()).toMatchObject({met:true,productCode:'aigerong-v4-05',priceCents:32800});
  await c.query("INSERT INTO commerce_aftersale_case(order_id,state,lines) VALUES($1,'requested',$2)",[current.order,JSON.stringify([{lineId:current.id,quantity:1}])]);
  expect(await check()).toMatchObject({met:false,productCode:null,priceCents:null});
  await c.query("UPDATE commerce_aftersale_case SET state='cancelled'");
  expect((await check()).met).toBe(true);
 }finally{await c.query('ROLLBACK');c.release();}
});

it('requires a paid essence set before applications, isolates review authority and preserves idempotent decisions',async()=>{
 expect((await app.inject({method:'GET',url:'/v1/me/sharing-officer'})).statusCode).toBe(401);
 const status=await service.mine(a.memberId);expect(status).toMatchObject({canApply:false,qualification:{met:false},applicationAgreement:{version:'V2.0.3',effectiveOn:null},policy:{attributionDays:null,priority:'first',selfPurchase:false,basisPoints:1000,releaseDays:7}});policyVersion=status.policy!.version;
 expect((await command(a,'apply',{})).json().code).toBe('SHARING_PURCHASE_REQUIRED');
 for(const member of [a,b])await pay(await seedOrder(member,false,true));
 expect((await service.mine(a.memberId)).canApply).toBe(true);
 const applyKey='sharing-application-replay';const applied=await expectOk(command(a,'apply',{note:'合成申请'},false,applyKey));expect(applied).toMatchObject({state:'pending',version:1});codeA=applied.referralCode;
 expect((await expectOk(command(a,'apply',{note:'合成申请'},false,applyKey))).referralCode).toBe(codeA);
 expect((await command(a,'apply',{note:'不同内容'},false,applyKey)).statusCode).toBe(409);
 expect((await command(a,'officer_state',{memberId:a.memberId,state:'active',expectedVersion:1,reason:'无权自审'},true)).statusCode).toBe(403);
 const detail=await expectOk(app.inject({method:'GET',headers:auth(manager),url:`/v1/management/sharing-officer?section=officer-detail&memberId=${a.memberId}&version=1`}));
 expect(detail.detail).toMatchObject({accountState:'active',qualification:{met:true},member:null});
 expect((await app.inject({method:'GET',headers:auth(manager),url:`/v1/management/sharing-officer?section=customers&memberId=${a.memberId}`})).statusCode).toBe(403);
 for(const target of [a,b]){const application=target===a?applied:await expectOk(command(target,'apply',{}));if(target===b)codeB=application.referralCode;
  await expectOk(command(manager,'officer_state',{memberId:target.memberId,state:'active',expectedVersion:1,reason:'合成审核通过'},true));}
 expect((await service.mine(a.memberId)).canShare).toBe(true);expect((await pool.query('SELECT user_code FROM member_card_number WHERE member_id=$1',[a.memberId])).rows[0].user_code).toBe(codeA);const owned=await finance.management(manager.memberId,{memberId:a.memberId});expect('items'in owned&&owned.items.map((r:any)=>r.memberId)).toEqual([a.memberId]);expect((await pool.query('SELECT count(*)::int AS n FROM commercial_membership')).rows[0].n).toBe(0);
});
it('issues one non-product referral for community content and care while the qualifying product is offline',async()=>{
 await pool.query("UPDATE catalog_product SET publication_status='unpublished' WHERE id=$1",[qualProduct]);
 try{
  const issue=(user:any,targetType:string,targetRef:string,sequence:string)=>expectOk(app.inject({
   method:'POST',url:'/v1/shares',headers:{...auth(user),'idempotency-key':'sharing-entry-'+sequence},payload:{targetType,targetRef}
  }));
  const invite=await issue(a,'invite','home','officer');
  const post=await issue(a,'post',randomUUID(),'article');
  expect(invite.officerShareId).toMatch(/^[0-9a-f]{32}$/);
  expect(post.officerShareId).toBe(invite.officerShareId);
  expect((await issue(other,'invite','home','ordinary')).officerShareId).toBeNull();
  expect(await service.visit(invite.officerShareId,'synthetic-public-entry-0001')).toMatchObject({productCode:null,visitToken:expect.any(String)});
 }finally{await pool.query("UPDATE catalog_product SET publication_status='published' WHERE id=$1",[qualProduct]);}
});
it('uses the resharer’s own link and requires a buyer choice before a legacy referral affects orders',async()=>{
 shareA=(await expectOk(command(a,'share',{productCode:'sharing-test-product'}))).shareId;shareB=(await expectOk(command(b,'share',{productCode:'sharing-test-product'}))).shareId;
 const generic=await expectOk(app.inject({method:'POST',url:'/v1/shares',headers:{...auth(a),'idempotency-key':'sharing-generic-product'},payload:{targetType:'product',targetRef:'sharing-test-product'}}));expect(generic.officerShareId).toBe(shareA);
 const reshared=await expectOk(app.inject({method:'POST',url:'/v1/shares',headers:{...auth(b),'idempotency-key':'sharing-reshared-product'},payload:{targetType:'product',targetRef:'sharing-test-product'}}));
 expect(reshared.officerShareId).toBe(shareB);
 expect(reshared.officerShareId).not.toBe(generic.officerShareId);
 const firstVisit=await expectOk(app.inject({method:'POST',url:`/v1/officer-shares/${shareA}/visits`,payload:{visitKey:'synthetic-first-visit-0001'}}));
 const lastVisit=await service.visit(shareB,'synthetic-second-visit-0002');
 // Both visits happened within one JavaScript millisecond. Bind the later
 // visit first and verify that database precision identifies the first hint.
 await pool.query(`WITH visit_time AS (SELECT date_trunc('milliseconds',min(visited_at))-interval '1 millisecond' AS at
  FROM sharing_visit WHERE visit_key IN ('synthetic-first-visit-0001','synthetic-second-visit-0002'))
  UPDATE sharing_visit SET visited_at=visit_time.at+CASE WHEN visit_key='synthetic-first-visit-0001' THEN interval '1 microsecond' ELSE interval '2 microseconds' END
  FROM visit_time WHERE visit_key IN ('synthetic-first-visit-0001','synthetic-second-visit-0002')`);
 const returning=buyer,oldVisit=await service.visit(shareA,'synthetic-existing-member-0001');await expectOk(command(returning,'bind_visit',{visitToken:oldVisit.visitToken}));expect((await service.mine(returning.memberId)).relation).toBeNull();
 buyer=await expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:'sharing-new-after-link',displayName:'合成受邀新会员',consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 address=randomUUID();await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,key_version,label,client_request_key) VALUES($1,$2,'synthetic-only',$3,'fixture','home','sharing-new-buyer-address')`,[address,buyer.memberId,'a'.repeat(64)]);

 await expectOk(command(buyer,'bind_visit',{visitToken:lastVisit.visitToken}));await expectOk(command(buyer,'bind_visit',{visitToken:firstVisit.visitToken}));
 expect(await service.mine(buyer.memberId)).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:{code:codeA}});
 const sourceReader=await expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:'sharing-source-reader',displayName:'合成来源查看员',
  consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
  SELECT $1,k,'fixture','sharing source visibility','test','integration_fixture' FROM unnest(ARRAY['member.manage','member.profile.read']) k`,[sourceReader.memberId]);
 const memberSharing=async(id:string)=>(await expectOk(app.inject({url:`/v1/management/users?view=sharing&q=${id}`,headers:auth(sourceReader)}))).items[0].sharing;
 const firstChoice=await service.previewReferrer(buyer.memberId,codeA);
 expect(await memberSharing(buyer.memberId)).toMatchObject({assignedReferrerName:null,linkSourceName:firstChoice.label});
 const genericVisit={visitKey:'synthetic-generic-only-visit'};
 await expectOk(app.inject({method:'POST',url:`/v1/shares/${generic.shareId}/visits`,payload:genericVisit}));
 await expectOk(app.inject({method:'POST',url:`/v1/shares/${generic.shareId}/attributions/identity`,headers:auth(sourceReader),payload:genericVisit}));
 expect(await memberSharing(sourceReader.memberId)).toMatchObject({assignedReferrerName:null,linkSourceName:firstChoice.label});
 const noChoiceOrder=await seedOrder(buyer);
 expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[noChoiceOrder.id])).rowCount).toBe(0);
 expect(firstChoice).toMatchObject({eligible:true,current:null});
 await expectOk(command(buyer,'change_referrer',{code:codeA,confirmed:true,expectedVersion:0}));
 expect((await service.mine(buyer.memberId)).relation).toMatchObject({code:codeA,expiresAt:null,source:'member_choice'});
 first=await seedOrder(buyer);expect((await pool.query('SELECT referrer_member_id,basis_points FROM commission_order_snapshot WHERE order_id=$1',[first.id])).rows[0]).toEqual({referrer_member_id:a.memberId,basis_points:1000});
 const preview=await service.previewReferrer(buyer.memberId,codeB);await expectOk(command(buyer,'change_referrer',{code:codeB,confirmed:true,expectedVersion:preview.current!.version}));
 await expectOk(command(buyer,'bind_visit',{visitToken:firstVisit.visitToken}));expect((await service.mine(buyer.memberId)).relation!.code).toBe(codeB);
 expect(await memberSharing(buyer.memberId)).toMatchObject({assignedReferrerName:preview.label,linkSourceName:firstChoice.label});
 expect((await command(buyer,'change_referrer',{code:codeA,confirmed:false,expectedVersion:3})).statusCode).toBe(422);
 const own=await service.visit(shareA,'synthetic-self-visit-0003');await expectOk(command(a,'bind_visit',{visitToken:own.visitToken}));
 expect(await service.mine(a.memberId)).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:null});
 expect((await app.inject({method:'GET',url:'/v1/me/sharing-officer/referrer-preview?code='+codeA,headers:auth(a)})).statusCode).toBe(422);
 await expectOk(command(returning,'change_referrer',{code:codeA,confirmed:true,expectedVersion:0}));
 await pool.query(`UPDATE sharing_customer_relation SET effective_at=now()-interval '2 days',expires_at=now()-interval '1 day'
  WHERE buyer_id=$1`,[returning.memberId]);
 expect((await service.mine(returning.memberId)).relation).toBeNull();
 await expectOk(command(returning,'change_referrer',{code:codeB,confirmed:true,expectedVersion:0}));
 expect((await service.mine(returning.memberId)).relation).toMatchObject({code:codeB,version:2});
});
it('locks future rates separately and uses only verified merchandise cash for actual accrual',async()=>{
 await expectOk(command(manager,'policy',{enabled:true,attributionDays:null,priority:'first',selfPurchase:false,basisPoints:2000,releaseDays:7,reason:'合成调整新订单佣金',expectedVersion:policyVersion},true));
 second=await seedOrder(buyer,true);first.paymentId=await pay(first);second.paymentId=await pay(second);
 const rows=(await pool.query('SELECT order_id,referrer_member_id,basis_points FROM commission_order_snapshot ORDER BY order_id')).rows;
 expect(rows).toEqual(expect.arrayContaining([{order_id:first.id,referrer_member_id:a.memberId,basis_points:1000},{order_id:second.id,referrer_member_id:b.memberId,basis_points:2000}]));
 expect((await service.orders(a.memberId,{id:first.id})).items[0]).toMatchObject({cashMerchandiseCents:8800,pendingCents:880,paidAt:expect.any(Date)});
 expect((await service.orders(b.memberId,{id:second.id})).items[0]).toMatchObject({pendingCents:1760});
 expect((await service.orders(other.memberId,{id:first.id})).items).toHaveLength(0);
 const privatePayload=JSON.stringify(await service.orders(a.memberId));for(const value of ['buyer_member_id','payer_openid','recipientName','phone','address'])expect(privatePayload).not.toContain(value);
});
it('preserves partial-refund history and prevents immature/manual-forged release',async()=>{
 await refund(first,4400,first.paymentId);const before=(await service.orders(a.memberId,{id:first.id})).items[0];expect(before).toMatchObject({pendingCents:440,refundedMerchandiseCents:4400});
 await expect(pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
  SELECT order_id,referrer_member_id,'sharing-forged-release','release',440,sharing_policy_id,'fixture' FROM commission_order_snapshot WHERE order_id=$1`,[first.id])).rejects.toThrow('SHARING_RELEASE_NOT_ELIGIBLE');
 await ship(second);expect(await releaseSharingCommissions(pool)).toBe(1);expect(await releaseSharingCommissions(pool)).toBe(0);
 expect(await walletMetrics(a)).toMatchObject({pendingCents:440,availableCents:0,settledNetCents:0});
 expect(await walletMetrics(b)).toMatchObject({pendingCents:0,availableCents:1760,settledNetCents:0});
 await pool.query(`INSERT INTO commerce_wechat_receipt_observation(order_id,shipment_id,payment_inbox_id,query_id,query_started_at,
   platform_order_state,in_complaint,observed_at,version)
   SELECT order_id,id,$2,gen_random_uuid(),now(),3,true,now(),1 FROM commerce_shipment WHERE order_id=$1`,[second.id,second.paymentId]);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:1760,availableCents:0,settledNetCents:0});
 expect((await service.orders(b.memberId,{id:second.id})).items[0]).toMatchObject({disputed:true,pendingCents:1760,availableCents:0});
 await pool.query(`UPDATE commerce_wechat_receipt_observation SET in_complaint=false,observed_at=now(),version=version+1 WHERE order_id=$1`,[second.id]);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:0,availableCents:1760,settledNetCents:0});
 const selfOrder=await seedOrder(a);expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[selfOrder.id])).rowCount).toBe(0);
});
it('prevents legacy automatic payout/credit allocation of manual-only sources',async()=>{
 const snapshot=(await pool.query('SELECT * FROM commission_order_snapshot WHERE order_id=$1',[second.id])).rows[0];
 await expect(pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
  VALUES($1,$2,'sharing-forged-payment','settlement',100,$3,'fixture')`,[second.id,snapshot.referrer_member_id,randomUUID()])).rejects.toThrow('SHARING_RECORDED_PAYMENT_REQUIRED');
 expect((await new (await import('../../services/api/src/commercialMembership')).CommercialMembershipService(pool,authority,'test').myStatus(b.memberId)).commission.availableCents).toBe(0);
});
it('records encrypted payee data and rejects ordinary users reading company finance data',async()=>{
 await expectOk(command(b,'payee',{legalName:'合成收款人',channel:'合成银行',account:'SYNTHETIC-ACCOUNT-ONLY',expectedVersion:0}));
 const db=(await pool.query('SELECT encrypted_payload FROM sharing_payee WHERE member_id=$1',[b.memberId])).rows[0];expect(db.encrypted_payload).not.toContain('SYNTHETIC');
 expect((await app.inject({method:'POST',url:'/v1/management/sharing-officer/payee/'+b.memberId,headers:auth(other)})).statusCode).toBe(403);
 await expect(service.readPayee(manager.memberId,b.memberId)).rejects.toThrow('请从付款明细');
 expect((await pool.query("SELECT response::text FROM sharing_command WHERE actor_id=$1",[b.memberId])).rows.every(r=>!r.response.includes('SYNTHETIC-ACCOUNT'))).toBe(true);
});
it('recovers ambiguous commands without permitting a delayed abandoned request to execute',async()=>{
 const key='sharing-abandoned-command-0001';expect(await service.commandStatus(a.memberId,key,true)).toEqual({state:'abandoned'});
 expect((await command(a,'payee',{legalName:'合成',channel:'合成',account:'0000',expectedVersion:0},false,key)).statusCode).toBe(409);
 expect(await service.commandStatus(a.memberId,key)).toMatchObject({state:'abandoned'});
});
it('generates monthly held sources, rechecks changed payee/refunds and records reviewed tax and manual payment exactly once',async()=>{
 const preview=await service.previewReferrer(other.memberId,codeB);await expectOk(command(other,'change_referrer',{code:codeB,confirmed:true,expectedVersion:preview.current?.version??0}));
 historical=await seedOrder(other,true);historical.paymentId=await pay(historical);await ship(historical);
 await pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id,occurred_at)
  SELECT order_id,referrer_member_id,$2,'release',1760,sharing_policy_id,'synthetic-history-fixture',$3 FROM commission_order_snapshot WHERE order_id=$1`,
  [historical.id,'sharing-history-release-'+historical.id,new Date(historical.at.getTime()+15*86400_000)]);
 period=historical.at.toISOString().slice(0,7);const prepared=await expectOk(command(manager,'prepare_month',{period},true));monthBatch=prepared.batchId;expect(prepared.created).toBe(1);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:1760,availableCents:1760,paymentHeldCents:1760,settledNetCents:0});
 let lines=await finance.management(manager.memberId,{section:'lines',batchId:monthBatch});expect('items'in lines&&lines.items).toHaveLength(1);line=('items'in lines?lines.items:[])[0];expect(line.grossCents).toBe(1760);const wrong=await finance.management(manager.memberId,{section:'lines',batchId:monthBatch,memberId:a.memberId,lineId:line.id});expect('items'in wrong&&wrong.items).toHaveLength(0);const exact=await finance.management(manager.memberId,{section:'lines',batchId:monthBatch,memberId:b.memberId,lineId:line.id});expect('items'in exact&&exact.items).toHaveLength(1);
 expect((await command(manager,'review_line',{lineId:line.id,expectedVersion:line.version,taxCents:1761,taxNote:'合成超额扣税'},true)).statusCode).toBe(422);
 const reviewed=await expectOk(command(manager,'review_line',{lineId:line.id,expectedVersion:line.version,taxCents:176,taxNote:'合成财务审核；不代表真实税率'},true));
 expect(await walletMetrics(b)).toMatchObject({pendingCents:1760,availableCents:1760,settledNetCents:0});
 const scopedPayee=(memberId:string,expectedVersion:number)=>app.inject({method:'POST',
  url:'/v1/management/sharing-officer/payee/'+memberId,headers:auth(manager),payload:{lineId:line.id,expectedVersion}});
 const lockedPayee=await scopedPayee(b.memberId,reviewed.version);
 expect(lockedPayee.statusCode).toBe(409);
 expect(lockedPayee.json().code).toBe('SHARING_PAYMENT_NOT_STARTED');
 expect((await scopedPayee(a.memberId,reviewed.version)).statusCode).toBe(409);
 await expectOk(command(b,'payee',{legalName:'合成收款人更新',channel:'合成银行',account:'SYNTHETIC-ACCOUNT-UPDATED',expectedVersion:1}));
 const withheldDetails=await scopedPayee(b.memberId,reviewed.version);
 expect(withheldDetails.statusCode).toBe(409);
 expect(withheldDetails.json()).toMatchObject({code:'SHARING_PAYMENT_NOT_STARTED'});
 expect(withheldDetails.body).not.toContain('SYNTHETIC-ACCOUNT');
 const sourceClock=async()=>(await pool.query('SELECT clock_timestamp() AS at')).rows[0].at.toISOString();
 const payInput={lineId:line.id,expectedVersion:reviewed.version,paidConfirmed:true,paymentReference:'SYNTHETIC-PAYEE-CHANGED',paymentNote:'合成记录',paidAt:await sourceClock()};
 const changed=await command(manager,'record_payment',payInput,true);expect(changed.statusCode).toBe(409);expect(changed.json().code).toBe('SHARING_PAYMENT_NOT_STARTED');
 const start={lineId:line.id,expectedVersion:reviewed.version,netCents:reviewed.netCents,confirmed:true};
 expect((await command(manager,'begin_payment',start,true)).json().code).toBe('SHARING_PAYEE_CHANGED');
 await refund(historical,880,historical.paymentId);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:1584,availableCents:1760,settledNetCents:0});
 const disputed=await command(manager,'review_line',{lineId:line.id,expectedVersion:reviewed.version,taxCents:176,taxNote:'合成退款重审'},true);expect(disputed.statusCode).toBe(409);expect(disputed.json().code).toBe('SHARING_SETTLEMENT_SOURCE_CHANGED');
 await expectOk(command(manager,'void_line',{lineId:line.id,expectedVersion:reviewed.version,reason:'合成退款后重新生成'},true));
 const again=await expectOk(command(manager,'prepare_month',{period},true));expect(again.created).toBe(1);
 lines=await finance.management(manager.memberId,{section:'lines',batchId:monthBatch});line=('items'in lines?lines.items:[]).find((r:any)=>r.state==='prepared');expect(line.grossCents).toBe(1584);
 const checked=await expectOk(command(manager,'review_line',{lineId:line.id,expectedVersion:line.version,taxCents:84,taxNote:'合成财务核定金额；不代表真实税率'},true));
 const reserved=await expectOk(command(manager,'begin_payment',{lineId:line.id,expectedVersion:checked.version,netCents:1500,confirmed:true},true));
 expect((await scopedPayee(b.memberId,reserved.version)).json()).toMatchObject({version:2,account:'SYNTHETIC-ACCOUNT-UPDATED'});
 const paused=new SharingOfficerService(pool,authority,{...config,wechatProfitSharingEffectiveOn:'2026-12-26',wechatProfitSharingEnabled:false});
 const retired=new SharingOfficerFinance(paused);
 await expect(paused.readPayee(manager.memberId,b.memberId,{lineId:line.id,expectedVersion:reserved.version})).rejects.toMatchObject({code:'SHARING_BANK_RETIRED'});
 expect((await retired.orderDetail(b.memberId,historical.id)).order).not.toHaveProperty('legacyWechatPending');
 for(const action of ['prepare_month','review_line','begin_payment']){
  await expect(retired.command(manager.memberId,randomUUID(),action,{lineId:line.id,expectedVersion:reserved.version,period})).rejects.toMatchObject({code:'SHARING_BANK_RETIRED'});
 }
 await new Promise(resolve=>setTimeout(resolve,5));const input={lineId:line.id,expectedVersion:reserved.version,netCents:1500,paidConfirmed:true,paymentReference:'SYNTHETIC-PAID-'+line.id,paymentNote:'隔离测试人工付款结果，不发生任何真实转账',paidAt:await sourceClock()},key='sharing-payment-exact-replay';
 const paid=JSON.parse(JSON.stringify(await retired.command(manager.memberId,key,'record_payment',input)));
 expect((await retired.orderDetail(b.memberId,historical.id)).order).not.toHaveProperty('legacyWechatPending');
 expect(paid).toMatchObject({state:'paid',grossCents:1584,taxCents:84,netCents:1500});
 await expectOk(command(b,'payee',{legalName:'合成收款人再更新',channel:'合成银行',account:'SYNTHETIC-ACCOUNT-NEW',expectedVersion:2}));
 expect((await scopedPayee(b.memberId,paid.version)).json()).toMatchObject({version:2,account:'SYNTHETIC-ACCOUNT-UPDATED'});
 expect(await walletMetrics(b)).toMatchObject({pendingCents:0,availableCents:1760,paymentHeldCents:0,settledCents:1584,settledTaxCents:84,settledNetCents:1500});
 expect(await expectOk(command(manager,'record_payment',input,true,key))).toEqual(paid);
 expect((await command(manager,'record_payment',input,true)).statusCode).toBe(409);
 expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[historical.id])).rows[0].n).toBe(1);
 expect((await finance.settlements(b.memberId)).items.some(r=>r.id===line.id&&r.netCents===1500&&r.taxCents===84)).toBe(true);
 const exported=await finance.exportBatch(manager.memberId,monthBatch);expect(exported.csv).toContain('15.00');expect(exported.csv).not.toContain('SYNTHETIC-ACCOUNT');
 expect((await app.inject({method:'GET',url:`/v1/management/sharing-officer/batches/${monthBatch}/export`,headers:auth(other)})).statusCode).toBe(403);
});
it('keeps paid history immutable after a later full merchandise refund and records reconciled recovery separately',async()=>{
 await refund(historical,7920,historical.paymentId);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:0,availableCents:1760,outstandingRecoveryCents:1584,settledNetCents:1500});
 const order=(await service.orders(b.memberId,{id:historical.id})).items[0]!;expect(order).toMatchObject({settledCents:1584,recoveryCents:1584,outstandingRecoveryCents:1584,pendingCents:0,availableCents:0});
 const settled=(await finance.settlements(b.memberId,{id:line.id})).items[0];expect(settled).toMatchObject({grossCents:1584,taxCents:84,netCents:1500,state:'paid'});
 await expect(pool.query("UPDATE sharing_settlement_line SET tax_cents=0,version=version+1 WHERE id=$1",[line.id])).rejects.toThrow('SHARING_SETTLEMENT_IMMUTABLE');
 expect((await command(manager,'record_recovery',{orderId:historical.id,amountCents:1584,receivedCents:1500,taxAdjustmentCents:0,reference:'SYNTHETIC-RECOVERY-BAD',note:'合成财务核对',receivedConfirmed:true},true)).statusCode).toBe(422);
 await expectOk(command(manager,'record_recovery',{orderId:historical.id,amountCents:1584,receivedCents:1500,taxAdjustmentCents:84,reference:'SYNTHETIC-RECOVERY-'+historical.id,note:'合成财务审核税务调整及实际回收；不代表真实税率',receivedConfirmed:true},true));
 expect((await service.orders(b.memberId,{id:historical.id})).items[0]!.outstandingRecoveryCents).toBe(0);
 expect(await walletMetrics(b)).toMatchObject({pendingCents:0,availableCents:1760,outstandingRecoveryCents:0,settledNetCents:1500});
 const detail=await finance.orderDetail(b.memberId,historical.id);expect(detail.items.some((p:any)=>p.kind==='payment_record'&&p.reference==='SYNTHETIC-PAID-'+line.id)).toBe(true);expect(detail.items.filter((p:any)=>p.kind==='refund_record')).toHaveLength(2);expect(detail.items.find((p:any)=>p.kind==='recovery_record')).toMatchObject({amountCents:1584,receivedCents:1500,taxAdjustmentCents:84});
 expect((await app.inject({method:'GET',url:'/v1/me/sharing-officer/orders/'+historical.id,headers:auth(a)})).statusCode).toBe(404);
});
it('generates official API assets, refreshes an expired token once, caches assets and rechecks paused qualifications',async()=>{
 const requests:Array<{url:string;body:any}>=[];let qrCalls=0;
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU1sAAAAASUVORK5CYII=','base64');
 const fetcher=(async(url:any,options:any)=>{requests.push({url:String(url),body:JSON.parse(options.body)});
  if(String(url).includes('stable_token'))return Response.json({access_token:'synthetic-provider-token-'+requests.length,expires_in:7200});
  if(String(url).includes('getwxacodeunlimit'))return ++qrCalls===1?Response.json({errcode:40001}):new Response(png,{headers:{'content-type':'image/png'}});
  return Response.json({errcode:0,url_link:'https://wxaurl.cn/SyntheticSharingOnly'});
 }) as typeof fetch;
 const assets=new SharingOfficerAssets(service,{appId,appSecret:'isolated-synthetic-only',environment:'trial'},fetcher);
 const result=await assets.assets(a.memberId,shareA);expect(result).toMatchObject({urlAvailable:true,qrPngBase64:png.toString('base64')});
 expect(requests.filter(r=>r.url.includes('stable_token'))).toHaveLength(2);expect(qrCalls).toBe(2);
 expect(requests.find(r=>r.url.includes('getwxacodeunlimit'))!.body).toMatchObject({scene:shareA,page:'pages/product/index',check_path:false,env_version:'trial'});
 expect(await assets.assets(a.memberId,shareA)).toMatchObject({qrPngBase64:result.qrPngBase64});expect(requests).toHaveLength(5);
 await expectOk(command(manager,'officer_state',{memberId:a.memberId,state:'suspended',expectedVersion:2,reason:'合成暂停资格验证'},true));
 await expect(assets.assets(a.memberId,shareA)).rejects.toThrow('当前不可使用');
 await expectOk(command(manager,'officer_state',{memberId:a.memberId,state:'active',expectedVersion:3,reason:'合成恢复资格验证'},true));
});
it('exports only owner sharing/settlement records with decrypted owner payee details and no referred customer identity',async()=>{
 const client=await pool.connect();try{const exported=await collectSharingPortableData(client,config,b.memberId);
  expect(exported.payee).toMatchObject({legalName:'合成收款人再更新',account:'SYNTHETIC-ACCOUNT-NEW'});
  const safe=JSON.stringify(exported);expect(safe).not.toContain(buyer.memberId);expect(safe).not.toContain(other.memberId);expect(safe).not.toContain('encrypted_payload');expect(safe).not.toContain('token_hash');
 }finally{client.release();}
});
it('redacts a former finance operator’s command receipt and refuses replay after permission is revoked',async()=>{
 await pool.query("UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture',revoke_reason='合成撤权测试' WHERE member_id=$1 AND capability='commission.settlement.approve'",[manager.memberId]);
 expect(await service.commandStatus(manager.memberId,'sharing-payment-exact-replay')).toEqual({state:'completed',redacted:true});
 const denied=await command(manager,'record_payment',{},true,'sharing-payment-exact-replay');expect(denied.statusCode).toBe(403);
});

it('shows the same verified payment, refund, coupon-free order and paid sharing history in member administration',async()=>{
 for(const cap of ['member.profile.read','commerce.order.read','commerce.money.reconcile'])await pool.query("INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,$2,'fixture','member source reconciliation','test','integration_fixture')",[manager.memberId,cap]);
 const admin=new MemberAdministration(pool,config),member=await admin.overview(manager.memberId,other.memberId);
 expect(member.member.commerce).toMatchObject({orderCount:1,paidOrderCount:1,paidCents:9300,refundedCents:8800,netCents:500});
 const orders:any=await admin.section(manager.memberId,other.memberId,'orders');
 expect(orders.items).toHaveLength(1);
 expect(orders.items[0]).toMatchObject({verifiedPayment:true,lines:[{productCode:'sharing-test-product',productName:'合成分享商品',skuLabel:'One',quantity:1}]});
 expect(orders.items[0]).toMatchObject({id:historical.id,paidCents:9300,refundedCents:8800,source:{kind:'order',id:historical.id}});
 const sharing:any=await admin.section(manager.memberId,b.memberId,'sharing');
 expect(sharing.data.commission).toMatchObject({settledCents:1584,taxCents:84,netCents:1500,outstandingRecoveryCents:0});
 const promoted:any=await admin.section(manager.memberId,b.memberId,'sharing-orders');
 expect(promoted.items.find((r:any)=>r.id===historical.id)).toMatchObject({lines:orders.items[0].lines,settledCents:1584,outstandingRecoveryCents:0,
  source:{kind:'order',id:historical.id},promotionSource:{kind:'sharing_order',id:historical.id}});
 const commissionReader=await expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{
  externalUserId:'sharing-commission-only-source',displayName:'合成推广查阅人',consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 for(const cap of ['member.profile.read','commission.read'])await pool.query("INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,$2,'fixture','promotion-only order source','test','integration_fixture')",[commissionReader.memberId,cap]);
 const commissionOrders:any=await admin.section(commissionReader.memberId,b.memberId,'sharing-orders');
 expect(commissionOrders.items.find((r:any)=>r.id===historical.id)).toMatchObject({source:null,promotionSource:{kind:'sharing_order',id:historical.id}});
 const exactOrder=await finance.management(manager.memberId,{section:'orders',memberId:b.memberId,orderId:historical.id});
 expect('items' in exactOrder&&exactOrder.items.map((r:any)=>r.id)).toEqual([historical.id]);
 const wrongOwner=await finance.management(manager.memberId,{section:'orders',memberId:a.memberId,orderId:historical.id});
 expect('items' in wrongOwner&&wrongOwner.items).toEqual([]);
 expect(sharing.data.commission).toMatchObject(await walletMetrics(b));
 const settlements:any=await admin.section(manager.memberId,b.memberId,'settlements');
 expect(settlements.items.find((r:any)=>r.id===line.id)).toMatchObject({grossCents:1584,taxCents:84,netCents:1500,state:'paid',source:null});
 expect(JSON.stringify(settlements)).not.toContain('SYNTHETIC-PAID-');
});

it('nets confirmed cash once across months and reconciles uncertain transfers without reopening paid orders',async()=>{
 const staff=async(name:string)=>{
  const user=await expectOk(app.inject({remoteAddress:'192.0.2.11',method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
  await pool.query("INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,'commission.settlement.approve','fixture','offset test','test','integration_fixture')",[user.memberId]);
  return user;
 };
 const op=await staff('offset-operator'),checker=await staff('offset-checker');
 const cycle=async(months:number,returned=0)=>{
  const order=await seedOrder(other,true,false,undefined,true,months),pid=await pay(order);
  await ship(order);
  await pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id,occurred_at)
    SELECT order_id,referrer_member_id,$2,'release',1760,sharing_policy_id,'synthetic-history-fixture',$3 FROM commission_order_snapshot WHERE order_id=$1`,
    [order.id,'offset-release-'+order.id,new Date(order.at.getTime()+15*86400_000)]);
  if(returned)await refund(order,returned,pid);
  const period=order.at.toISOString().slice(0,7);
  const prepare=async()=>{
   const batch=await expectOk(command(op,'prepare_month',{period},true));
   const rows:any=await finance.management(op.memberId,{section:'lines',batchId:batch.batchId});
   return rows.items.find((v:any)=>v.state==='prepared'&&v.memberId===b.memberId);
  };
  return {order,pid,prepare,period};
 };
 const base=(l:any)=>({lineId:l.id,expectedVersion:l.version,netCents:l.netCents});
 const review=(l:any,taxCents=0)=>expectOk(command(op,'review_line',{...base(l),taxCents,taxNote:'隔离核算'},true));
 const begin=(l:any,key?:string)=>command(op,'begin_payment',{...base(l),confirmed:true},true,key);
 const wire=async(l:any,ref:string)=>({...base(l),paymentReference:ref,paidConfirmed:true,paymentNote:'隔离交易',paidAt:(await pool.query('SELECT clock_timestamp() AS at')).rows[0].at.toISOString()});
 const source=await cycle(6);
 const reviewed=await review(await source.prepare(),160);
 const locked=await expectOk(begin(reviewed));
 expect(locked).toMatchObject({state:'paying',netCents:1600});
 expect((await begin(reviewed)).statusCode).toBe(409);
 expect((await command(op,'void_line',{...base(locked),reason:'禁止重发'},true)).statusCode).toBe(409);
 const input=await wire(locked,'OFFSET-WIRE-001');
 await refund(source.order,4400,source.pid,{beforeApply:async()=>{
  await expect(service.readPayee(op.memberId,b.memberId,{lineId:locked.id,expectedVersion:locked.version})).rejects.toThrow('核对银行结果');
  const recorded=await expectOk(command(op,'record_payment',input,true,'offset-payment-001'));
  expect(recorded.netCents).toBe(1600);
 }});
 const paid=await expectOk(command(op,'record_payment',input,true,'offset-payment-001'));
 expect(paid).toMatchObject({state:'paid',netCents:1600});
 expect(await expectOk(command(op,'record_payment',input,true,'offset-payment-001'))).toEqual(paid);
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:800,recoveryTaxCents:80});
 const rec={orderId:source.order.id,amountCents:100,receivedCents:100,taxAdjustmentCents:0,reference:'OFFSET-CASH-1',note:'合成回款',receivedConfirmed:true};
 expect((await command(op,'record_recovery',{...rec,receivedCents:0,taxAdjustmentCents:100},true)).statusCode).toBe(422);
 const small=await cycle(5,6800);
 const stale=await review(await small.prepare());
 await expectOk(command(op,'record_recovery',rec,true));
 expect((await command(op,'record_recovery',{...rec,reference:'offset-cash-1'},true)).statusCode).toBe(409);
 expect((await begin(stale)).json().code).toBe('SHARING_OFFSET_CHANGED');
 const cashless=await review(stale);
 expect(cashless).toMatchObject({offsetCents:400,netCents:0,carryCents:300});
 const done=await expectOk(begin(cashless,'offset-cashless'));
 expect(done).toMatchObject({state:'paid',netCents:0,paymentReference:null});
 expect(await expectOk(begin(cashless,'offset-cashless'))).toEqual(done);
 expect((await begin(cashless)).statusCode).toBe(409);
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:300,recoveryTaxCents:80});
 await refund(source.order,4400,source.pid);
 await refund(small.order,2000,small.pid);
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:1500,recoveryTaxCents:160});
 const large=await cycle(4);
 const next=await review(await large.prepare(),60);
 expect(next).toMatchObject({netCents:200,offsetCents:1500,carryCents:0});
 expect(next.offsets).toHaveLength(2);
 const first=await expectOk(begin(next));
 expect((await command(op,'record_recovery',{...rec,reference:'OTHER-WIRE'},true)).statusCode).toBe(409);
 const unknown=await expectOk(command(op,'mark_unknown',{...base(first),confirmed:true},true));
 expect(unknown.state).toBe('unknown');
 const proof={...base(unknown),reason:'合成银行失败凭证',unpaidConfirmed:true};
 expect((await command(op,'confirm_failure',proof,true)).statusCode).toBe(403);
 await expectOk(command(checker,'confirm_failure',proof,true));
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:1500});
 const retry=await expectOk(begin(await review(await large.prepare(),60)));
 const same=await wire(retry,'offset-wire-001');
 expect((await command(op,'record_payment',same,true)).json().code).toBe('SHARING_PAYMENT_REFERENCE_DUPLICATE');
 await expectOk(command(op,'record_payment',{...same,paymentReference:'OFFSET-WIRE-002'},true));
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:0,recoveryTaxCents:160,outstandingRecoveryCents:160});
 const adjustment={...rec,amountCents:160,receivedCents:0,taxAdjustmentCents:160,reference:'OFFSET-TAX-1'};
 expect((await command(op,'record_recovery',adjustment,true)).statusCode).toBe(403);
 await expectOk(command(checker,'record_recovery',adjustment,true));
 expect(await walletMetrics(b)).toMatchObject({outstandingRecoveryCents:0});
 expect((await pool.query('SELECT sum(offset_cents)::int AS n,count(*)::int AS c FROM sharing_recovery WHERE offset_line_id IS NOT NULL')).rows[0]).toEqual({n:1900,c:3});
 const detail=await finance.orderDetail(b.memberId,source.order.id);
 expect(detail.items.filter((v:any)=>v.kind==='offset_record')).toHaveLength(2);
 const one=await cycle(3);
 const last=await expectOk(begin(await review(await one.prepare())));
 await expectOk(command(op,'record_payment',await wire(last,'OFFSET-WIRE-003'),true));
 await refund(large.order,8800,large.pid);
 await refund(one.order,8800,one.pid);
 const grouped={...rec,orderId:one.order.id,combine:true,reference:'OFFSET-GROUPED-01',receivedCents:4000,amountCents:4000};
 expect((await command(op,'record_recovery',grouped,true)).statusCode).toBe(422);
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:3460});
 const success={...grouped,amountCents:1900,receivedCents:1900};
 await expectOk(command(op,'record_recovery',success,true,'grouped-recovery-key'));
 await expectOk(command(op,'record_recovery',success,true,'grouped-recovery-key'));
 expect(await walletMetrics(b)).toMatchObject({recoveryCashCents:1560});
 expect((await finance.orderDetail(b.memberId,large.order.id)).items.some((v:any)=>v.reference===success.reference&&v.amountCents===140)).toBe(true);
});

it('allows only the configured highest administrator to promote and open V2 without a qualifying purchase',async()=>{
 const identity=(key:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:key,displayName:'合成最高管理员',
  consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const root=await identity('sharing-root-exception'),lookalike=await identity('sharing-root-lookalike');
 config.memberAdministrationRootId=root.memberId;
 config.sharingAgreementV2EffectiveOn='2026-01-01';
 try{
  const code=(await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state) SELECT member_id,user_code,'promotion_only'
    FROM member_card_number WHERE member_id=$1 RETURNING referral_code`,[root.memberId])).rows[0].referral_code;
  for(const who of [root,lookalike])await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    SELECT $1,k,'fixture','synthetic root exception','test','integration_fixture' FROM unnest($2::text[]) k`,[who.memberId,who===root?['member.manage']:['member.manage','member.profile.read']]);
  expect(await service.mine(root.memberId)).toMatchObject({canApply:false,canShare:false,qualification:{met:false}});
  expect((await command(root,'share',{productCode:'sharing-test-product'})).statusCode).toBe(403);
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'member.profile.read','fixture','synthetic root exception','test','integration_fixture')`,[root.memberId]);
  const before=await service.mine(root.memberId);
  expect(before).toMatchObject({canApply:true,canShare:true,rootException:true,qualification:{met:false},officer:{state:'promotion_only'}});
  const directory=await expectOk(app.inject({url:'/v1/management/users?view=sharing&officer=promotion_only',headers:auth(root)}));
  expect(directory).toMatchObject({total:1,items:[{id:root.memberId,sharing:{state:'promotion_only'}}]});
  const queue=await expectOk(app.inject({url:'/v1/management/sharing-officer?section=officers&filter=promotion_only',headers:auth(root)}));
  expect(queue.items).toEqual([expect.objectContaining({memberId:root.memberId,state:'promotion_only',applicationAt:null,reviewedAt:null,promotionAt:expect.any(String)})]);
  expect(await service.mine(lookalike.memberId)).toMatchObject({canApply:false,canShare:false});
  expect((await command(lookalike,'apply',{})).json().code).toBe('SHARING_PURCHASE_REQUIRED');
  const promotion=await expectOk(command(root,'share',{productCode:'sharing-test-product'}));
  const rootVisit=await service.visit(promotion.shareId,'synthetic-root-before-agreement');
  expect(rootVisit.visitToken).toEqual(expect.any(String));
  await expectOk(command(lookalike,'bind_visit',{visitToken:rootVisit.visitToken}));
  const visitor=await expectOk(app.inject({url:`/v1/management/users?view=sharing&q=${lookalike.memberId}`,headers:auth(root)}));
  expect(visitor.items[0]?.sharing).toMatchObject({assignedReferrerName:null,linkSourceName:'合成最高管理员'});
  expect(await service.mine(lookalike.memberId)).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:null});
  expect(await service.previewReferrer(lookalike.memberId,code)).toMatchObject({eligible:false});
  expect((await command(root,'payee',{})).json().code).toBe('SHARING_AGREEMENT_REQUIRED');
  expect((await command(root,'apply',{})).json().code).toBe('SHARING_AGREEMENT_REQUIRED');
  expect((await pool.query('SELECT 1 FROM sharing_v2_application WHERE member_id=$1',[root.memberId])).rowCount).toBe(0);
  const {version,effectiveOn,digest}=before.applicationAgreement!;
  const input={agreement:{accepted:true,version,effectiveOn,digest}};
  const key='sharing-root-exception-v2-apply';
  const opened=await expectOk(command(root,'apply',input,false,key));
  expect(opened).toMatchObject({state:'active',version:3,rootException:true,agreement:{version,effectiveOn,digest}});
  expect(await expectOk(command(root,'apply',input,false,key))).toEqual(opened);
  expect(await service.previewReferrer(lookalike.memberId,code)).toMatchObject({eligible:true,onFirstValidOrder:true});
  expect((await pool.query(`SELECT e.root_exception,sharing_v2_approval_at(a.member_id,a.application_version)=e.occurred_at AS approved,
    a.verified_by IS NULL AS no_separate_reviewer FROM sharing_v2_application a JOIN sharing_officer_event e
    ON e.member_id=a.member_id AND e.version=a.application_version+1 WHERE a.member_id=$1`,[root.memberId])).rows)
    .toEqual([{root_exception:true,approved:true,no_separate_reviewer:true}]);
  expect((await pool.query('SELECT after_state FROM audit_log WHERE trace_id=$1',[key])).rows[0].after_state)
    .toMatchObject({applicationVersion:2,approvalVersion:3,rootException:true,agreement:{version,effectiveOn,digest}});
  expect((await pool.query('SELECT 1 FROM commerce_order WHERE member_id=$1',[root.memberId])).rowCount).toBe(0);
 }finally{config.memberAdministrationRootId=manager.memberId;config.sharingAgreementV2EffectiveOn=null;}
});

it('records simple approval, protects the first paid order, and clears expired V2 relations',async()=>{
 const identity=(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,displayName:name,
  consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const [officer,next,customer]=await Promise.all(['sharing-v2-officer','sharing-v2-next','sharing-v2-customer'].map(identity));
 for(const applicant of [officer,next])await pay(await seedOrder(applicant,false,true));
 expect((await service.mine(officer.memberId)).applicationAgreement).toMatchObject({version:'V2.0.3',effectiveOn:null});
 expect((await command(officer,'apply',{agreement:{accepted:true}})).json().code).toBe('SHARING_AGREEMENT_NOT_EFFECTIVE');
 config.sharingAgreementV2EffectiveOn='2026-01-01';
 try{
  const codes:string[]=[];
  for(const applicant of [officer,next]){
   const document=(await service.mine(applicant.memberId)).applicationAgreement!;
   const agreement={accepted:true,version:document.version,effectiveOn:document.effectiveOn,digest:document.digest};
   expect((await command(applicant,'apply',{})).json().code).toBe('SHARING_AGREEMENT_REQUIRED');
   expect((await command(applicant,'apply',{agreement:{...agreement,digest:'0'.repeat(64)}})).json().code).toBe('SHARING_AGREEMENT_CHANGED');
   const key='sharing-v2-consent-'+applicant.memberId;
   const application=await expectOk(command(applicant,'apply',{agreement},false,key));
   expect(application).toMatchObject({state:'pending',version:1,agreement:{version:'V2.0.3',effectiveOn:'2026-12-15',digest:document.digest,acceptedAt:expect.any(String)}});
   expect(await expectOk(command(applicant,'apply',{agreement},false,key))).toEqual(application);
   const queueUrl='/v1/management/sharing-officer?section=officers&filter=pending&memberId='+applicant.memberId;
   expect((await app.inject({method:'GET',url:queueUrl,headers:auth(applicant)})).statusCode).toBe(403);
   const readQueue=()=>expectOk(app.inject({method:'GET',url:queueUrl,headers:auth(manager)}));
   expect((await readQueue()).items).toEqual([expect.objectContaining({memberId:applicant.memberId,state:'pending',version:1,agreementVersion:'V2.0.3',
    applicationAt:application.agreement.acceptedAt,availablePoints:expect.any(Number)})]);
   const readDetail=(version:number)=>app.inject({method:'GET',headers:auth(manager),
    url:`/v1/management/sharing-officer?section=officer-detail&memberId=${applicant.memberId}&version=${version}`});
   const pendingDetail=await expectOk(readDetail(1));
   expect(pendingDetail.detail).toMatchObject({qualification:{met:true},agreement:{acceptedAt:application.agreement.acceptedAt,version:'V2.0.3'},
    member:{registeredAt:expect.any(String),publicPosts:0,commerce:{paidOrderCount:1,orders:[{paidCents:29800}]}}});
   expect((await command(manager,'officer_state',{memberId:applicant.memberId,expectedVersion:1,state:'rejected'},true)).statusCode).toBe(422);
   const reason=codes.length?'已达到申请条件':undefined;
   const approval={memberId:applicant.memberId,expectedVersion:1,state:'active',...(reason?{reason}:{})};
   const approvalKey='sharing-approval-'+applicant.memberId;
   const approved=await expectOk(command(manager,'officer_state',approval,true,approvalKey));
   expect(await expectOk(command(manager,'officer_state',approval,true,approvalKey))).toEqual(approved);
   expect((await readQueue()).items).toEqual([]);
   expect((await readDetail(1)).statusCode).toBe(409);
   const reviewed=await expectOk(readDetail(2));
   expect(reviewed.detail).toMatchObject({review:{result:'active',occurredAt:expect.any(String),reviewer:'sharing-manager',reason:reason??''}});
   expect(reviewed.detail.agreement).toEqual({acceptedAt:application.agreement.acceptedAt,version:'V2.0.3'});
   expect((await service.mine(applicant.memberId)).policy).toMatchObject({basisPoints:3000});
   const evidence=await pool.query(`SELECT agreement_digest,verified_at,verification_reference,
    sharing_v2_approval_at(member_id,application_version) AS approval FROM sharing_v2_application WHERE member_id=$1`,[applicant.memberId]);
   expect(evidence.rows).toEqual([{agreement_digest:document.digest,verified_at:null,verification_reference:null,approval:new Date(reviewed.detail.review.occurredAt)}]);
   const {digest,...body}=document;
   const client=await pool.connect();
   try{
    const portable=await collectSharingPortableData(client,config,applicant.memberId);
    expect(portable.agreementConfirmations).toEqual([expect.objectContaining({agreement_digest:digest,document:body})]);
   }finally{client.release();}
   codes.push(application.referralCode);
  }
  expect((await pool.query('SELECT * FROM sharing_v2_agreement_document')).rowCount).toBe(1);
  const policy=(await service.mine(manager.memberId)).policy!;
  await expectOk(command(manager,'policy',{enabled:true,attributionDays:null,priority:'first',selfPurchase:false,
   basisPoints:policy.basisPoints,releaseDays:0,reason:'合成当日有效订单',expectedVersion:policy.version},true));
  const {shareId}=await expectOk(command(officer,'share',{productCode:'sharing-test-product'}));
  const {visitToken}=await expectOk(app.inject({method:'POST',url:'/v1/officer-shares/'+shareId+'/visits',payload:{visitKey:'sharing-v2-customer-visit'}}));
  await expectOk(command(customer,'bind_visit',{visitToken}));
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:{code:codes[0]}});

  // Reproduce an order already frozen under the former link-only policy.
  const oldIntent=(await pool.query(`INSERT INTO sharing_v2_referral_intent(buyer_id,officer_id,visit_id,source)
   SELECT $1,$2,id,'first_touch' FROM sharing_visit WHERE visitor_id=$1 AND visit_key='sharing-v2-customer-visit' RETURNING id`,
  [customer.memberId,officer.memberId])).rows[0].id;
  const legacyOrder=await seedOrder(customer);
  expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[legacyOrder.id])).rowCount).toBe(0);
  await pool.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,basis_points,
    cash_merchandise_cents,source_kind,program,sharing_policy_id,sharing_visit_id,sharing_v2_application_version,sharing_v2_intent_id)
   SELECT $1,i.buyer_id,i.officer_id,3000,8800,'verified_commerce','sharing_officer',p.id,i.visit_id,o.v2_application_version,i.id
   FROM sharing_v2_referral_intent i JOIN sharing_officer o ON o.member_id=i.officer_id
   CROSS JOIN LATERAL (SELECT id FROM sharing_policy ORDER BY version DESC LIMIT 1) p WHERE i.id=$2`,[legacyOrder.id,oldIntent]);
  await pay(legacyOrder);await ship(legacyOrder,true);
  await releaseSharingCommissions(pool);
  expect((await service.orders(officer.memberId,{id:legacyOrder.id})).items[0]).toMatchObject({availableCents:2640});
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:null});
  const customerDetail=()=>expectOk(app.inject({url:`/v1/management/users/${customer.memberId}/sections/sharing`,headers:auth(manager)}));
  const visited=(await customerDetail()).data;
  expect(visited).toMatchObject({relation:null,pendingReferrer:null,assignedReferrerName:null,linkSourceName:expect.any(String)});
  await expectOk(command(customer,'change_referrer',{code:codes[0],confirmed:true,expectedVersion:0}));
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:{code:codes[0],eligible:true},linkReferrer:null});
  const confirmed=(await customerDetail()).data;
  expect(confirmed).toMatchObject({relation:null,pendingReferrer:{code:codes[0],label:expect.any(String),eligible:true},
   assignedReferrerName:visited.linkSourceName,linkSourceName:visited.linkSourceName});
  const directory=await expectOk(app.inject({url:`/v1/management/users?view=sharing&q=${customer.memberId}`,headers:auth(manager)}));
  expect(directory.items[0]?.sharing).toMatchObject({referrerName:null,assignedReferrerName:visited.linkSourceName,linkSourceName:visited.linkSourceName});
  expect((await pool.query('SELECT state FROM sharing_v2_referral_intent WHERE id=$1',[oldIntent])).rows[0]).toEqual({state:'superseded'});
  expect((await pool.query('SELECT sharing_v2_intent_id FROM commission_order_snapshot WHERE order_id=$1',[legacyOrder.id])).rows[0]).toEqual({sharing_v2_intent_id:oldIntent});
  const pendingList=await expectOk(app.inject({method:'GET',headers:auth(manager),
   url:`/v1/management/sharing-officer?section=customers&memberId=${officer.memberId}&customerFilter=pending`}));
  expect(pendingList.items).toEqual([expect.objectContaining({id:customer.memberId,pending:true})]);
  const firstV2=await seedOrder(customer);
  await pay(firstV2);
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{code:codes[0]},pendingReferrer:null});
  await ship(firstV2,true);
  await releaseSharingCommissions(pool);
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{version:1,code:codes[0],agreementVersion:'V2.0.3'},pendingReferrer:null});
  expect((await service.orders(officer.memberId,{id:firstV2.id})).items[0]).toMatchObject({availableCents:2640,cashMerchandiseCents:8800,agreementVersion:'V2.0.3'});

  const customerPage=(filter:string,viewer=manager)=>expectOk(app.inject({method:'GET',headers:auth(viewer),
   url:`/v1/management/sharing-officer?section=customers&memberId=${officer.memberId}&customerFilter=${filter}&limit=1`}));
  const changeState=(state:string,expectedVersion:number)=>expectOk(command(manager,'officer_state',
   {memberId:officer.memberId,state,expectedVersion,reason:'合成资格调整'},true));
  async function expectSnapshot(expected:string|null){
   const order=await seedOrder(customer);
   const result=await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[order.id]);
   expect(result.rows[0]?.referrer_member_id??null).toBe(expected);
   return order.id;
  }
  const reviewedPage=()=>expectOk(app.inject({method:'GET',headers:auth(manager),
   url:`/v1/management/sharing-officer?section=officers&filter=reviewed&memberId=${officer.memberId}`}));
  const decisionAt=(await reviewedPage()).items[0].reviewedAt;
  await changeState('suspended',2);
  expect((await reviewedPage()).items[0]).toMatchObject({state:'suspended',reviewedAt:decisionAt});
  const pausedOrder=await expectSnapshot(null);
  expect((await customerPage('retained')).items).toEqual([expect.objectContaining({id:customer.memberId,version:1,controlVersion:1,
   cardNumber:expect.stringMatching(/^No\. \d{5,}$/),displayIdentity:'member',avatar:null,availablePoints:expect.any(Number)})]);
  const profileOnly=await identity('sharing-v2-profile-only-admin');
  for(const cap of ['member.manage','member.profile.read'])await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
   VALUES($1,$2,'fixture','sharing read scope','test','integration_fixture')`,[profileOnly.memberId,cap]);
  expect((await customerPage('retained',profileOnly)).items[0]).not.toHaveProperty('availablePoints');
  await changeState('active',3);
  await expectSnapshot(officer.memberId);

  const commandInput={memberId:officer.memberId,buyerId:customer.memberId,expectedVersion:1,expectedControlVersion:1,
   expectedOfficerVersion:4,reason:'合成归属调整',remove:true,confirmed:true};
  expect((await command(manager,'customer_relation',{...commandInput,confirmed:false},true)).json().code).toBe('SHARING_CUSTOMER_CONFIRM_REQUIRED');
  expect((await command(officer,'customer_relation',commandInput,true)).statusCode).toBe(403);
  expect((await command(profileOnly,'customer_relation',commandInput,true)).statusCode).toBe(403);
  config.memberAdministrationRootId=profileOnly.memberId;
  try{
   // A root ID alone is insufficient, and holding card No. 1 alone is insufficient.
   for(const actor of [profileOnly,manager])expect((await command(actor,'customer_relation',commandInput,true)).statusCode).toBe(403);
  }finally{config.memberAdministrationRootId=manager.memberId;}
  const removeKey='sharing-customer-remove-exact';
  const removed=await expectOk(command(manager,'customer_relation',commandInput,true,removeKey));
  expect(removed).toEqual({controlVersion:2,removed:true});
  expect(await expectOk(command(manager,'customer_relation',commandInput,true,removeKey))).toEqual(removed);
  expect((await customerPage('retained')).items).toEqual([]);
  expect((await customerPage('removed')).items).toEqual([expect.objectContaining({id:customer.memberId,controlVersion:2,restorable:true})]);
  expect((await service.mine(customer.memberId)).relation).toBeNull();
  await expectSnapshot(null);
  const newVisit=await expectOk(app.inject({method:'POST',url:'/v1/officer-shares/'+shareId+'/visits',payload:{visitKey:'sharing-v2-removed-second-visit'}}));
  await expectOk(command(customer,'bind_visit',{visitToken:newVisit.visitToken}));
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:null,linkReferrer:null});
  await changeState('suspended',4);
  await changeState('active',5);
  await expectSnapshot(null);
  const restore={...commandInput,expectedOfficerVersion:6,expectedControlVersion:2,remove:false};
  expect((await command(manager,'customer_relation',{...restore,expectedControlVersion:1},true)).json().code).toBe('VERSION_CONFLICT');
  expect((await command(profileOnly,'customer_relation',restore,true)).statusCode).toBe(403);
  expect(await expectOk(command(manager,'customer_relation',restore,true))).toEqual({controlVersion:3,removed:false});
  await expectSnapshot(officer.memberId);
  expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[pausedOrder])).rowCount).toBe(0);
  expect((await pool.query('SELECT action FROM audit_log WHERE object_id=$1 AND action IN ($2,$3)',[customer.memberId,'sharing.customer.remove','sharing.customer.restore'])).rowCount).toBe(2);
  expect((await service.orders(officer.memberId,{id:firstV2.id})).items[0]?.availableCents).toBe(2640);

  await expectOk(command(customer,'change_referrer',{code:codes[1],confirmed:true,expectedVersion:1}));
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{code:codes[0]},pendingReferrer:{code:codes[1]}});
  await expectOk(command(manager,'officer_state',{memberId:next.memberId,state:'suspended',expectedVersion:2,reason:'合成暂停待生效分享官'},true));
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{code:codes[0]},pendingReferrer:{code:codes[1],eligible:false}});
  await expectSnapshot(null);
  await expectOk(command(manager,'officer_state',{memberId:next.memberId,state:'active',expectedVersion:3,reason:'合成恢复待生效分享官'},true));
  const refunded=await seedOrder(customer);
  await refund(refunded,8800,await pay(refunded));
  await ship(refunded,true);
  await releaseSharingCommissions(pool);
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{code:codes[0]},pendingReferrer:{code:codes[1]}});
  const changed=await seedOrder(customer);
  await pay(changed);
  await ship(changed,true);
  await releaseSharingCommissions(pool);
  expect(await service.mine(customer.memberId)).toMatchObject({relation:{version:2,code:codes[1]},pendingReferrer:null});
  expect((await service.orders(next.memberId,{id:changed.id})).items[0]).toMatchObject({availableCents:2640});
  const latest={...commandInput,memberId:next.memberId,expectedOfficerVersion:4,expectedVersion:2,expectedControlVersion:3};
  await expectOk(command(manager,'customer_relation',latest,true));
  await expectOk(command(customer,'change_referrer',{code:codes[0],confirmed:true,expectedVersion:0}));
  expect((await command(manager,'customer_relation',{...latest,expectedControlVersion:4,remove:false},true)).json().code)
   .toBe('SHARING_CUSTOMER_REPLACEMENT_PENDING');
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:{code:codes[0]}});

  expect(sharingV2Period(new Date('2026-12-30T15:59:59Z'))).toBe('2026-12');
  expect(sharingV2Period(new Date('2026-12-30T16:00:00Z'))).toBe('2027-01');
  expect(sharingV2Cutoff('2027-02').toISOString()).toBe('2027-02-28T16:00:00.000Z');
  expect(sharingV2PaymentWindow('2026-12')).toEqual({start:'2027-01-10',end:'2027-01-15'});
  const loyal=await identity('returning-customer'),changedOwner=await identity('customer-new-choice');
  for(const person of [loyal,changedOwner]){
   await expectOk(command(person,'change_referrer',{code:codes[1],confirmed:true,expectedVersion:0}));
   const paidOrder=await seedOrder(person);await pay(paidOrder);await ship(paidOrder,true);await releaseSharingCommissions(pool);
   expect((await service.mine(person.memberId)).relation?.code).toBe(codes[1]);
  }
  // C's product link cannot eclipse an existing relationship to A.
  const competingKey='competitor-product-visit-01';
  const competing=await service.visit(shareId,competingKey);
  await expectOk(command(loyal,'bind_visit',{visitToken:competing.visitToken}));
  const linked=await seedOrder(loyal,false,false,{shareId,visitKey:competingKey});
  expect((await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[linked.id])).rows[0].referrer_member_id).toBe(next.memberId);
  const walletBefore=await walletMetrics(next);
  const previousFirst=(await service.customers(next.memberId,{limit:1})).items[0]!;
  expect(previousFirst.lastOrderedAt!.getTime()).toBeLessThan(linked.at.getTime());
  await pay(linked);
  const newest=await service.customers(next.memberId,{limit:1});
  expect(newest.items[0]).toMatchObject({quantity:2,lastOrderedAt:linked.at});
  const following=await service.customers(next.memberId,{limit:1,cursor:newest.nextCursor});
  expect(following.items[0]?.id).toBe(previousFirst.id);
  expect(following.items[0]?.id).not.toBe(newest.items[0]?.id);
  expect((await walletMetrics(next)).pendingCents).toBe(walletBefore.pendingCents+2640);
  const farFuture=new Date(Date.now()+150*86400000);
  const performance=async()=> (await pool.query(`SELECT *,due_at>anchor_at AS later FROM (${sharingPerformanceSql}) d WHERE member_id=$1`,[next.memberId])).rows[0];
  expect(await performance()).toMatchObject({pending_orders:'1',later:true});
  // The merchant can take longer than three months without costing this officer their qualification.
  await assessSharingV2Performance(pool,25,farFuture);
  expect((await service.mine(next.memberId)).officer?.state).toBe('active');
  await ship(linked,true);await releaseSharingCommissions(pool);
  const after=await performance();
  expect(after.pending_orders).toBe('0');
  expect(after.anchor_at).toEqual((await pool.query("SELECT occurred_at FROM commission_ledger_entry WHERE order_id=$1 AND kind='release'",[linked.id])).rows[0].occurred_at);
  await assessSharingV2Performance(pool,25,new Date(after.due_at.getTime()-1));
  expect((await service.mine(next.memberId)).officer?.state).toBe('active');
  expect(await assessSharingV2Performance(pool,25,new Date(after.due_at.getTime()+1))).toBe(1);
  expect(await assessSharingV2Performance(pool,25,farFuture)).toBe(0);
  expect(await service.mine(customer.memberId)).toMatchObject({relation:null,pendingReferrer:null});
  expect((await service.mine(next.memberId)).officer).toMatchObject({state:'terminated',reviewReason:'连续三个月有效推荐业绩为零'});
  expect((await service.orders(next.memberId,{id:changed.id})).items[0]).toMatchObject({availableCents:2640});
  expect((await service.mine(loyal.memberId)).relation).toBeNull();
  const gapOrder=await seedOrder(loyal);
  expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[gapOrder.id])).rowCount).toBe(0);
  async function reapprove(person:any){
   const document=(await service.mine(person.memberId)).applicationAgreement!;
   const application=await expectOk(command(person,'apply',{agreement:{accepted:true,version:document.version,digest:document.digest,effectiveOn:document.effectiveOn}}));
   const review=await expectOk(app.inject({headers:auth(manager),url:'/v1/management/sharing-officer?section=officer-detail&memberId='+person.memberId+'&version='+application.version}));
   expect(review.detail.previousTermination).toMatchObject({automatic:true,reason:'连续三个月有效推荐业绩为零'});
   const approval={memberId:person.memberId,state:'active',expectedVersion:application.version};
   const key='approve-renewal-'+person.memberId;
   await expectOk(command(manager,'officer_state',approval,true,key));
   await expectOk(command(manager,'officer_state',approval,true,key));
  }
  await reapprove(officer);
  await expectOk(command(changedOwner,'change_referrer',{code:codes[0],confirmed:true,expectedVersion:0}));
  await reapprove(next);
  expect((await service.mine(loyal.memberId)).relation).toMatchObject({code:codes[1],version:2});
  expect(await service.mine(changedOwner.memberId)).toMatchObject({relation:null,pendingReferrer:{code:codes[0]}});
  expect((await service.mine(customer.memberId)).relation).toBeNull();
  const renewed=await seedOrder(loyal);
  expect((await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[renewed.id])).rows[0].referrer_member_id).toBe(next.memberId);
  expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[gapOrder.id])).rowCount).toBe(0);
 }finally{config.sharingAgreementV2EffectiveOn=null;}
});

it('approves a pending V2.0 application using its original agreement and without a reference',async()=>{
 const applicant=await expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:'sharing-pending-old-agreement',displayName:'合成旧版申请',
  consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 await pay(await seedOrder(applicant,false,true));
 const application=await expectOk(command(applicant,'apply',{}));
 const {rows:[doc]}=await pool.query(`INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
  SELECT 'V2.0',encode(digest(body,'sha256'),'hex'),'2026-11-27',body::json
  FROM (SELECT '{"version":"V2.0","effectiveOn":"2026-11-27","title":"Prior synthetic consent"}' AS body) fixture RETURNING agreement_digest`);
 await pool.query(`INSERT INTO sharing_v2_application(member_id,application_version,agreement_version,agreement_digest,effective_on,accepted_at)
  SELECT member_id,version,'V2.0',$2,'2026-11-27',updated_at FROM sharing_officer WHERE member_id=$1`,[applicant.memberId,doc.agreement_digest]);
 await pool.query('UPDATE sharing_officer SET v2_application_version=version WHERE member_id=$1',[applicant.memberId]);
 await expectOk(command(manager,'officer_state',{memberId:applicant.memberId,expectedVersion:application.version,state:'active'},true));
 expect(await service.mine(applicant.memberId)).toMatchObject({canShare:true,officer:{state:'active',agreementVersion:'V2.0'}});
 expect((await pool.query(`SELECT agreement_digest,verification_reference,sharing_v2_approval_at(member_id,application_version) AS approval
  FROM sharing_v2_application WHERE member_id=$1`,[applicant.memberId])).rows).toEqual([{agreement_digest:doc.agreement_digest,verification_reference:null,approval:expect.any(Date)}]);
});


it('protects a paid matching product before shipment, even across another officer link and replay',async()=>{
 const identity=(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const [seller,resharer,customer,unrelated]=await Promise.all(['sharing-auto-owner','sharing-auto-resharer','sharing-auto-buyer','sharing-auto-other'].map(identity));
 for(const officer of [seller,resharer]){
  await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
 }
 const policy=(await service.mine(seller.memberId)).policy!;
 await expectOk(command(manager,'policy',{enabled:true,attributionDays:null,priority:'first',selfPurchase:false,
  basisPoints:1000,releaseDays:0,reason:'自动归属隔离验收',expectedVersion:policy.version},true));
 const original=(await expectOk(command(seller,'share',{productCode:'sharing-test-product'}))).shareId;
 const own=(await expectOk(command(resharer,'share',{productCode:'sharing-test-product'}))).shareId;
 expect(own).not.toBe(original);
 const bind=async(shareId:string,visitKey:string)=>{
  const {visitToken}=await service.visit(shareId,visitKey);
  await expectOk(command(customer,'bind_visit',{visitToken}));
  return {shareId,visitKey};
 };
 const picked=await bind(original,'synthetic-auto-original-0001');
 const otherLink=await bind(own,'synthetic-auto-reshare-0001');
 const generic=await expectOk(app.inject({method:'POST',url:'/v1/shares',headers:{...auth(seller),'idempotency-key':'auto-generic-share'},payload:{targetType:'invite',targetRef:'home'}}));
 const noTarget=await bind(generic.officerShareId,'synthetic-auto-generic-0001');
 const snapshot=async(order:any)=>(await pool.query(`SELECT referrer_member_id,sharing_visit_id,sharing_relation_event_id
   FROM commission_order_snapshot WHERE order_id=$1`,[order.id])).rows[0];
 expect(await snapshot(await seedOrder(customer))).toBeUndefined();
 expect(await snapshot(await seedOrder(customer,false,false,noTarget))).toBeUndefined();
 expect(await snapshot(await seedOrder(customer,false,true,picked))).toBeUndefined();
 expect(await snapshot(await seedOrder(unrelated,false,false,picked))).toBeUndefined();
 const order=await seedOrder(customer,false,false,picked);
 expect(await snapshot(order)).toMatchObject({referrer_member_id:seller.memberId,sharing_visit_id:expect.any(String),sharing_relation_event_id:null});
 expect((await service.mine(customer.memberId)).relation).toBeNull();
 expect((await service.orders(seller.memberId,{id:order.id})).items).toHaveLength(0);
 expect((await app.inject({method:'GET',url:'/v1/me/sharing-officer/orders/'+order.id,headers:auth(seller)})).statusCode).toBe(404);
 await pay(order);
 expect((await service.orders(seller.memberId,{id:order.id})).items[0]).toMatchObject({productName:'合成分享商品',skuLabel:'One',fulfillmentState:'unshipped',pendingCents:880,availableCents:0});
 expect((await service.orders(resharer.memberId,{id:order.id})).items).toHaveLength(0);
 expect((await service.mine(customer.memberId)).relation).toMatchObject({source:'product_checkout'});
 expect(await snapshot(await seedOrder(customer,false,false,otherLink))).toMatchObject({referrer_member_id:seller.memberId,sharing_relation_event_id:expect.any(String)});
 expect(await snapshot(await seedOrder(customer))).toMatchObject({referrer_member_id:seller.memberId});
 await reconcilePaidCustomers(pool);
 await ship(order,true,false);
 expect((await service.orders(seller.memberId,{id:order.id})).items[0]).toMatchObject({fulfillmentState:'shipped',availableCents:0});
 await releaseSharingCommissions(pool);
 expect((await service.mine(customer.memberId)).relation).toMatchObject({source:'product_checkout'});
 await pool.query('UPDATE commerce_shipment SET receipt_confirmed_at=$2,version=version+1 WHERE order_id=$1',[order.id,new Date(order.at.getTime()+4000)]);
 await releaseSharingCommissions(pool);
 await releaseSharingCommissions(pool);
 expect((await service.orders(seller.memberId,{id:order.id})).items[0]).toMatchObject({fulfillmentState:'received',availableCents:880});
 expect((await service.mine(customer.memberId)).relation).toMatchObject({source:'product_checkout'});
 expect((await pool.query("SELECT count(*)::int AS n FROM sharing_relation_event WHERE buyer_id=$1 AND source='product_checkout'",[customer.memberId])).rows[0].n).toBe(1);
 expect(await snapshot(await seedOrder(customer,false,false,otherLink))).toMatchObject({referrer_member_id:seller.memberId,sharing_relation_event_id:expect.any(String)});
});

it('locks a sourced checkout without the visit request or background bind, preserving identity and payment replay',async()=>{
 const checkoutConfig=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'sharing-test-session',
  ADMIN_API_TOKEN:'sharing-test-admin',UPLOAD_TOKEN_SECRET:'sharing-test-upload',OBJECT_STORAGE_DRIVER:'api_gateway',
  CONTACT_ENCRYPTION_KEY:'11'.repeat(32),CONTACT_HASH_KEY:'22'.repeat(32),CONTACT_KEY_VERSION:'sharing-checkout',
  WECHAT_APP_ID:appId,COMMERCE_ORDER_FLOW_ENABLED:'true',COMMERCE_SIMULATED_PAYMENT_ENABLED:'true',
  COMMERCE_SIMULATED_CHANNEL_URL:'http://127.0.0.1:39123',COMMERCE_SIMULATED_MERCHANT_ID:merchantId});
 const channel=new WechatPayV3Client(merchantId,'ISOLATED_CERTIFICATE',platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
  binding.platformKeys,async()=>{throw Error('Unexpected payment channel call');},'http://127.0.0.1:39123');
 const checkoutApp=await createApp({config:checkoutConfig,pool,storage:createApiGatewayStorage(checkoutConfig),
  paymentProtocol:{channel,inbox:payments,refundInbox:refunds,paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
 try{
  const login=(name:string)=>expectOk(checkoutApp.inject({method:'POST',url:'/v1/identity/dev',
   payload:{externalUserId:name,displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
  const [officer,shopper,otherShopper]=await Promise.all(['offline-officer','offline-buyer','offline-other'].map(login));
  await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
    SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
  for(const person of [officer,shopper,otherShopper]){
   await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
     VALUES($1,'wechat_miniprogram',$2,$3,'wechat')`,[person.memberId,appId,'payer-'+person.memberId]);
  }
  await pool.query(`INSERT INTO catalog_price(sku_id,amount_cents,created_by,updated_by) VALUES($1,29800,'fixture','fixture')`,[qualSku]);
  const orderedImage='/assets/commerce/product2-glass-v4b.jpg';
  await pool.query('UPDATE catalog_product SET image_path=$2 WHERE id=$1',[qualProduct,orderedImage]);
  const shareId=(await expectOk(command(officer,'share',{productCode:'aigerong-scalp-repair-essence-100'}))).shareId;
  const generic=(await expectOk(checkoutApp.inject({method:'POST',url:'/v1/shares',
   headers:{...auth(officer),'idempotency-key':'sharing-new-generic'},payload:{targetType:'invite',targetRef:'home'}}))).officerShareId;
  const unrelated=(await expectOk(command(officer,'share',{productCode:'sharing-test-product'}))).shareId;
  const addAddress=(person:any,suffix:string)=>expectOk(checkoutApp.inject({method:'POST',url:'/v1/me/addresses',
   headers:{...auth(person),'idempotency-key':'sharing-new-address-'+suffix},payload:{recipientName:'合成地址',
    phone:'138000010'+suffix,province:'上海市',city:'上海市',district:'浦东新区',detail:'合成测试路 1 号',
    postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115',label:'home',isDefault:true}}));
  const [target,otherTarget,officerTarget]=await Promise.all([addAddress(shopper,'01'),addAddress(otherShopper,'02'),addAddress(officer,'03')]);
  const source={shareId,visitKey:'checkout-visit-no-background-sync'};
  const quote=(person:any,delivery:any,attribution:unknown,key:string)=>checkoutApp.inject({method:'POST',url:'/v1/me/commerce/quotes',
   headers:{...auth(person),'idempotency-key':'sharing-quote-'+key},payload:{skuId:qualSku,quantity:1,addressId:delivery.id,
    addressVersion:delivery.version,sharingSource:attribution}});
  const create=(person:any,quoteId:string,key:string)=>expectOk(checkoutApp.inject({method:'POST',url:'/v1/me/orders',
   headers:{...auth(person),'idempotency-key':'sharing-order-'+key},payload:{quoteId}}));
  expect((await quote(shopper,target,{shareId},'malformed')).json()).toMatchObject({code:'CHECKOUT_SHARING_SOURCE_INVALID'});
  const original=await expectOk(quote(shopper,target,source,'offline'));
  expect((await pool.query('SELECT id FROM sharing_visit WHERE share_id=$1 AND visit_key=$2',[source.shareId,source.visitKey])).rowCount).toBe(0);
  const [first,replay]=await Promise.all([create(shopper,original.id,'offline'),create(shopper,original.id,'offline')]);
  expect(first.id).toBe(replay.id);
  const owner=(await pool.query(`SELECT s.referrer_member_id,v.visitor_id,v.bound_at FROM commission_order_snapshot s
     JOIN sharing_visit v ON v.id=s.sharing_visit_id WHERE s.order_id=$1`,[first.id])).rows[0];
  expect(owner).toMatchObject({referrer_member_id:officer.memberId,visitor_id:shopper.memberId,bound_at:expect.any(Date)});
  expect((await service.orders(officer.memberId)).items).toHaveLength(0);
  await pool.query('UPDATE catalog_product SET image_path=NULL WHERE id=$1',[qualProduct]);
  await pay({id:first.id,number:first.orderNumber,owner:shopper,at:new Date(first.createdAt),total:first.totalCents,
   transactionId:'TX'+randomBytes(12).toString('hex')});
  const buyerList=await expectOk(checkoutApp.inject({url:'/v1/me/orders?limit=20',headers:auth(shopper)}));
  expect(buyerList.items[0]).toMatchObject({id:first.id,actualPaidCents:29800,payerRefundCents:0,address:null,lines:[{image:orderedImage}]});
  expect((await service.orders(officer.memberId)).items[0]).toMatchObject({id:first.id,productImage:orderedImage,fulfillmentState:'unshipped',pendingCents:2980,availableCents:0});
  expect(await hasSharingOrderAttributionGap(pool)).toBe(false);
  // A first login brought the receipt, but onboarding rebuilt the product page without its query.
  const newcomer=await login('registered-on-product');
  await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
   VALUES($1,'wechat_miniprogram',$2,$3,'wechat')`,[newcomer.memberId,appId,'payer-'+newcomer.memberId]);
  const freshAddress=await addAddress(newcomer,'04');
  const visitKey='checkout-registration-recovery';
  await service.visit(shareId,visitKey);
  await pool.query(`UPDATE sharing_visit v SET visitor_id=m.id,visited_at=m.created_at-interval '2 minutes',
   bound_at=m.created_at,capture_stream='registration-stream',capture_order=1
   FROM member m WHERE m.id=$1 AND v.visit_key=$2`,[newcomer.memberId,visitKey]);
  const restored=await expectOk(quote(newcomer,freshAddress,undefined,'without-query'));
  expect((await pool.query('SELECT sharing_source FROM commerce_checkout_quote WHERE id=$1',[restored.id])).rows[0].sharing_source).toEqual({shareId,visitKey});
  const pending=await create(newcomer,restored.id,'restored');
  const before=await walletMetrics(officer);
  expect(before).toMatchObject({orderCount:1,pendingCents:2980});
  expect((await service.orders(officer.memberId)).items.some(r=>r.id===pending.id)).toBe(false);
  await pay({id:pending.id,number:pending.orderNumber,owner:newcomer,at:new Date(pending.createdAt),total:pending.totalCents,transactionId:'TX'+randomBytes(12).toString('hex')});
  expect(await walletMetrics(officer)).toMatchObject({orderCount:2,pendingCents:5960});
  const later=await expectOk(quote(newcomer,freshAddress,undefined,'later-purchase'));
  expect((await pool.query('SELECT sharing_source FROM commerce_checkout_quote WHERE id=$1',[later.id])).rows[0].sharing_source).toBeNull();
  const otherQuote=await expectOk(quote(otherShopper,otherTarget,source,'foreign-visit'));
  const foreign=await create(otherShopper,otherQuote.id,'foreign-visit');
  const selfQuote=await expectOk(quote(officer,officerTarget,{shareId,visitKey:'checkout-self-purchase-0001'},'self'));
  const self=await create(officer,selfQuote.id,'self');
  const genericQuote=await expectOk(quote(otherShopper,otherTarget,{shareId:generic,visitKey:'checkout-general-link-0001'},'generic'));
  const genericOrder=await create(otherShopper,genericQuote.id,'generic');
  const unrelatedQuote=await expectOk(quote(otherShopper,otherTarget,{shareId:unrelated,visitKey:'checkout-wrong-product-0001'},'unrelated'));
  const unrelatedOrder=await create(otherShopper,unrelatedQuote.id,'unrelated');
  expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=ANY($1::uuid[])',
   [[foreign.id,self.id,genericOrder.id,unrelatedOrder.id]])).rowCount).toBe(0);
  expect((await pool.query('SELECT visitor_id FROM sharing_visit WHERE share_id=$1 AND visit_key=$2',[source.shareId,source.visitKey])).rows[0].visitor_id).toBe(shopper.memberId);
  // A restart/cutover cannot retrofit an old pending payment. New eligible
  // orders carry the immutable route all the way through the real intent API.
  const cutoverQuote=await expectOk(quote(shopper,target,{shareId,visitKey:'checkout-before-switch-0001'},'before-switch'));
  const beforeCutover=await create(shopper,cutoverQuote.id,'before-switch');
  // The exceptional cohort must never opt a newly-paid promotion into a transfer.
  const cohort=Array.from({length:33},()=>randomBytes(32).toString('hex')).sort();
  const profitConfig={...checkoutConfig,wechatProfitSharingEnabled:true,wechatProfitSharingEffectiveOn:'2026-01-01',
   wechatOfficerTransfer:{enabled:true,cutoff:'2026-01-01T00:00:00.000Z',effectiveOn:'2026-01-02',
    perBillCents:20000,perUserDailyCents:200000,dailyCents:5000000,cohortCount:33,cohort,
    cohortSha256:createHash('sha256').update(cohort.join('\n')).digest('hex')},
   wechatProfitSharing:{effectiveOn:'2026-01-01',maxBps:3000,relationType:'PARTNER' as const,freezeDays:30}};
  const calls:boolean[]=[];
  channel.createJsapiPrepay=async input=>{calls.push(input.profitSharing===true);
   return {prepayId:'fixture_'+input.outTradeNo,rawSha256:'f'.repeat(64)};};
  const active=await createApp({config:profitConfig,pool,storage:createApiGatewayStorage(profitConfig),
   paymentProtocol:{channel,inbox:payments,refundInbox:refunds,paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
  try{
   const routedQuote=await expectOk(quote(otherShopper,otherTarget,{shareId,visitKey:'checkout-profit-attribution-0001'},'routed'));
   const createNew=()=>active.inject({method:'POST',url:'/v1/me/orders',headers:{...auth(otherShopper),'idempotency-key':'sharing-new-route'},payload:{quoteId:routedQuote.id}});
   expect((await createNew()).json().code).toBe('SHARING_TERMS_UNAVAILABLE');
   await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
    VALUES(true,'first',false,3000,7,'合成微信分账规则','fixture')`);
   // Exercise deployed routing rules with only the isolated synthetic payment adapter.
   const priorConfig={...checkoutConfig,env:'staging' as const};
   const before=await createApp({config:priorConfig,pool,storage:createApiGatewayStorage(priorConfig),
    paymentProtocol:{channel,inbox:payments,refundInbox:refunds,paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
   try{
    const oldOrder=async(suffix:string)=>{
     const q=await expectOk(quote(shopper,target,{shareId,visitKey:'checkout-phase-'+suffix},'phase-'+suffix));
     return before.inject({method:'POST',url:'/v1/me/orders',headers:{...auth(shopper),'idempotency-key':'phase-order-'+suffix},payload:{quoteId:q.id}});
    };
    const oldPrepay=(id:string)=>before.inject({method:'POST',url:'/v1/me/orders/'+id+'/payment-intent',headers:auth(shopper)});
    expect((await oldPrepay(beforeCutover.id)).json().code).toBe('SHARING_CHECKOUT_CHANGED'); // prior 10% source
    expect((await oldOrder('waiting')).json().code).toBe('SHARING_TERMS_UNAVAILABLE');
    expect(calls).toEqual([]);
    // Only the isolated pre-upgrade fixture may create this old unmarked JSAPI intent.
    const cached=await expectOk(checkoutApp.inject({method:'POST',url:'/v1/me/orders/'+beforeCutover.id+'/payment-intent',headers:auth(shopper)}));
    expect(cached.state).toBe('prepay_ready');
    expect(calls.splice(0)).toEqual([false]);
    expect((await oldPrepay(beforeCutover.id)).json().code).toBe('SHARING_CHECKOUT_CHANGED');
    expect((await expectOk(before.inject({method:'GET',url:'/v1/me/sharing-officer',headers:auth(officer)}))).policy)
     .toMatchObject({bankPayoutRetired:true,wechatProfitSharing:false,wechatOfficerTransfer:false});
    const routed=await expectOk(createNew());
    expect((await pool.query('SELECT channel,agreement_version,transfer_cutoff FROM sharing_profit_order WHERE order_id=$1',[routed.id])).rows)
     .toEqual([{channel:'profit_sharing',agreement_version:'V2.0.4',transfer_cutoff:null}]);
    expect((await oldOrder('stale')).json().code).toBe('SHARING_TERMS_UNAVAILABLE');
    const prepay=(who:any,id:string)=>expectOk(active.inject({method:'POST',url:'/v1/me/orders/'+id+'/payment-intent',headers:auth(who)}));
    const stale=await active.inject({method:'POST',url:'/v1/me/orders/'+beforeCutover.id+'/payment-intent',headers:auth(shopper)});
    expect(stale.json().code).toBe('SHARING_CHECKOUT_CHANGED');
    const paused=()=>before.inject({method:'POST',url:'/v1/me/orders/'+routed.id+'/payment-intent',headers:auth(otherShopper)});
    expect((await paused()).json().code).toBe('SHARING_TERMS_UNAVAILABLE');
    expect((await pool.query('SELECT state,first_dispatch_started_at FROM commerce_payment_attempt WHERE order_id=$1',[routed.id])).rows[0])
      .toEqual({state:'prepared',first_dispatch_started_at:null});
    await prepay(otherShopper,foreign.id);
    await prepay(otherShopper,routed.id);
    // Revoking submission must invalidate the cached JSAPI path too.
    const suspended=await paused();
    expect(suspended.json().code).toBe('SHARING_TERMS_UNAVAILABLE');
    expect(suspended.json()).not.toHaveProperty('requestPayment');
    await prepay(otherShopper,routed.id);
    expect(calls).toEqual([false,true]);
    expect((await pool.query('SELECT order_id FROM sharing_profit_order WHERE order_id=ANY($1::uuid[])',[[foreign.id,routed.id]])).rows).toEqual([{order_id:routed.id}]);
   }finally{await before.close();}
  }finally{await active.close();}
 }finally{await checkoutApp.close();}
});

it('repairs a paid order once after a verified approval and keeps the buyer relationship independent',async()=>{
 const identity=(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,
  displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const [officer,shopper,reviewer]=await Promise.all(['repair-officer','repair-buyer','repair-reviewer'].map(identity));
 for(const person of [shopper,reviewer])await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
   VALUES($1,'commission.settlement.approve','fixture','isolated repair role','test','integration_fixture')`,[person.memberId]);
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,to_state,actor_id,reason,occurred_at)
   VALUES($1,1,'active',$2,'isolated-fixture',now()-interval '1 minute')`,[officer.memberId,manager.memberId]);
 await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal,created_at)
   VALUES(true,'first',false,1000,0,'合成历史佣金规则','fixture',now()-interval '15 seconds')`);
 const shareId=(await expectOk(command(officer,'share',{productCode:'sharing-test-product'}))).shareId;
 const visitKey='paid-repair-real-quote-source-fixture';
 const {visitToken}=await service.visit(shareId,visitKey);
 await expectOk(command(shopper,'bind_visit',{visitToken}));
 const unsupported=await seedOrder(shopper,false,false,undefined,false);
 await pay(unsupported);
 const missing=await command(reviewer,'approve_order_attribution',{orderId:unsupported.id,confirmed:true,reason:'现有访问未与原单绑定'},true);
 expect(missing.json()).toMatchObject({code:'SHARING_ORDER_ATTRIBUTION_PROOF_REQUIRED'});
 const exact=await seedOrder(shopper,false,false,{shareId,visitKey},false);
 const initialPayment=await pay(exact);
 const paidBefore=(await pool.query('SELECT paid_at,version FROM commerce_order WHERE id=$1',[exact.id])).rows[0];
 expect(await hasSharingOrderAttributionGap(pool)).toBe(true);
 await pool.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id)
    VALUES('fixture','commerce.order.create','commerce_order',$1,'{"sharingAttribution":"tracked"}','synthetic-gap')`,[exact.id]);
 expect(await hasSharingOrderAttributionGap(pool)).toBe(true);
 expect((await service.orders(officer.memberId)).items).toHaveLength(0);
 const approval={orderId:exact.id,confirmed:true,reason:'核验原结算绑定访问及真实付款'};
 expect((await command(officer,'approve_order_attribution',approval,true)).json()).toMatchObject({code:'CAPABILITY_REQUIRED'});
 expect((await command(shopper,'approve_order_attribution',approval,true)).json()).toMatchObject({code:'SHARING_BENEFICIARY_REVIEW_FORBIDDEN'});
 const approved=await expectOk(command(reviewer,'approve_order_attribution',approval,true,'sharing-repair-repeat-exact'));
 expect(approved).toEqual({orderId:exact.id,recorded:true});
 expect(await expectOk(command(reviewer,'approve_order_attribution',approval,true,'sharing-repair-repeat-exact'))).toEqual(approved);
 expect((await command(reviewer,'approve_order_attribution',approval,true)).statusCode).toBe(409);
 expect(await hasSharingOrderAttributionGap(pool)).toBe(false);
 const line=(await pool.query(`SELECT kind,amount_cents,source_fact_id,actor_principal_id FROM commission_ledger_entry WHERE order_id=$1`,[exact.id])).rows;
 expect(line).toEqual([{kind:'accrual',amount_cents:'880',source_fact_id:initialPayment,actor_principal_id:'member:'+reviewer.memberId}]);
 expect((await pool.query('SELECT paid_at,version FROM commerce_order WHERE id=$1',[exact.id])).rows[0]).toEqual(paidBefore);
 expect((await service.orders(officer.memberId)).items[0]).toMatchObject({id:exact.id,fulfillmentState:'unshipped',pendingCents:880,availableCents:0});
 await ship(exact,true);
 await releaseSharingCommissions(pool);
 expect((await service.orders(officer.memberId)).items[0]).toMatchObject({id:exact.id,fulfillmentState:'received',availableCents:880});
 expect((await service.mine(shopper.memberId)).relation).toBeNull();
});

it('shows a confirmed legacy purchase before independent approval and accrues only once afterward',async()=>{
 const identity=(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,
  displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const [officer,shopper,reviewer]=await Promise.all(['confirmed-officer','confirmed-buyer','confirmed-reviewer'].map(identity));
 for(const person of [officer,shopper,reviewer])await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
   VALUES($1,'commission.settlement.approve','fixture','isolated independent review','test','integration_fixture')`,[person.memberId]);
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,to_state,actor_id,reason,occurred_at)
   VALUES($1,1,'active',$2,'isolated-fixture',now()-interval '1 minute')`,[officer.memberId,manager.memberId]);
 await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal,created_at)
   VALUES(true,'first',false,3000,7,'合成旧单规则','fixture',now()-interval '30 seconds')`);
 const client=await pool.connect();
 let link:string;
 try{link=await officerShareLink(client,officer.memberId);}finally{client.release();}
 const {visitToken}=await service.visit(link,'confirmed-legacy-generic-visit');
 await expectOk(command(shopper,'bind_visit',{visitToken}));
 await pool.query(`UPDATE sharing_visit SET visited_at=clock_timestamp()-interval '12 seconds', bound_at=clock_timestamp()-interval '10 seconds'
   WHERE share_id=$1 AND visitor_id=$2`,[link,shopper.memberId]);
 const original=await seedOrder(shopper,false,true,undefined,false);
 const stage=(id:string)=>pool.query(`SELECT register_sharing_confirmed_order($1,$2,'合成运营核对原交易及归属') AS created`,[id,officer.memberId]);
 await expect(stage(original.id)).rejects.toThrow();
 expect((await service.mine(shopper.memberId)).relation).toBeNull();
 const payment=await pay(original);
 const readOriginal=async()=>(await pool.query('SELECT paid_at,version,source_quote_id FROM commerce_order WHERE id=$1',[original.id])).rows[0];
 const originalFacts=await readOriginal();
 const reviewCount=async()=> (await expectOk(app.inject({headers:auth(manager),
  url:`/v1/management/sharing-officer?section=officer-detail&memberId=${officer.memberId}&version=1`}))).detail.member.referrals.verifiedPaidOrders;
 expect(await reviewCount()).toBe(0);
 expect((await stage(original.id)).rows[0].created).toBe(true);
 expect((await stage(original.id)).rows[0].created).toBe(false);
 expect(await reviewCount()).toBe(1);
 expect((await service.mine(shopper.memberId)).relation).toMatchObject({source:'operations_confirmed'});
 const clientRead=async(person:any)=>expectOk(app.inject({url:'/v1/me/sharing-officer/orders',headers:auth(person)}));
 expect((await clientRead(officer)).items).toMatchObject([{id:original.id,attributionReviewPending:true,fulfillmentState:'unshipped',
   cashMerchandiseCents:29800,attributionReviewCents:8940,pendingCents:0,availableCents:0}]);
 expect(await walletMetrics(officer)).toMatchObject({attributionReviewCents:8940,pendingCents:0,availableCents:0});
 expect((await clientRead(shopper)).items).toHaveLength(0);
 const userDetails=await expectOk(app.inject({url:`/v1/management/users/${officer.memberId}/sections/sharing-orders`,headers:auth(manager)}));
 expect(userDetails.items).toMatchObject([{id:original.id,attributionReviewPending:true,promotionSource:{kind:'sharing_order',id:original.id}}]);
 const readDetail=(person:any,management:boolean)=>expectOk(app.inject({
   url:`/v1/${management?'management':'me'}/sharing-officer/orders/${original.id}`,headers:auth(person)}));
 const ownerDetail=await readDetail(officer,false);
 expect(ownerDetail.attributionReview).toBeUndefined();
 expect(ownerDetail.order).toMatchObject({attributionReviewPending:true,attributionReviewCents:8940,pendingCents:0});
 expect((await app.inject({url:'/v1/me/sharing-officer/orders/'+original.id,headers:auth(shopper)})).statusCode).toBe(404);
 expect((await readDetail(officer,true)).attributionReview).toBeUndefined();
 expect((await readDetail(reviewer,true)).attributionReview).toEqual({reason:'合成运营核对原交易及归属'});
 await pool.query("UPDATE member SET status='blocked' WHERE id=$1",[shopper.memberId]);
 try{
  expect(await walletMetrics(officer)).toMatchObject({attributionReviewCents:0,pendingCents:0});
  expect((await readDetail(officer,false)).order).toMatchObject({attributionReviewPending:true,attributionReviewCents:0});
 }finally{await pool.query("UPDATE member SET status='active' WHERE id=$1",[shopper.memberId]);}
 expect((await pool.query('SELECT 1 FROM commission_order_snapshot WHERE order_id=$1',[original.id])).rowCount).toBe(0);
 expect((await pool.query('SELECT 1 FROM commission_ledger_entry WHERE order_id=$1',[original.id])).rowCount).toBe(0);
 const stagedCustomer=(await service.customers(officer.memberId)).items[0]!;
 expect(stagedCustomer).toMatchObject({quantity:1,paidCents:29800,profile:{nickname:'confirmed-buyer'}});
 expect((await service.customerPurchases(officer.memberId,stagedCustomer.id)).items).toMatchObject([{id:original.id,paidCents:29800}]);
 const next=await seedOrder(shopper,false,true);
 expect(await reviewCount()).toBe(1);
 expect(await walletMetrics(officer)).toMatchObject({orderCount:1,pendingCents:0,attributionReviewCents:8940});
 expect((await service.customers(officer.memberId)).items[0]).toMatchObject({quantity:1,paidCents:29800});
 expect((await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[next.id])).rows[0].referrer_member_id).toBe(officer.memberId);
 const input={orderId:original.id,confirmed:true,reason:'独立核对原付款与后台确认资料'};
 expect((await command(officer,'approve_order_attribution',input,true)).json()).toMatchObject({code:'SHARING_BENEFICIARY_REVIEW_FORBIDDEN'});
 expect((await command(shopper,'approve_order_attribution',input,true)).json()).toMatchObject({code:'SHARING_BENEFICIARY_REVIEW_FORBIDDEN'});
 const approved=await expectOk(command(reviewer,'approve_order_attribution',input,true,'confirmed-sharing-approval'));
 expect(approved).toEqual({orderId:original.id,recorded:true});
 expect(await expectOk(command(reviewer,'approve_order_attribution',input,true,'confirmed-sharing-approval'))).toEqual(approved);
 expect((await command(reviewer,'approve_order_attribution',input,true)).statusCode).toBe(409);
 expect(await readOriginal()).toEqual(originalFacts);
 expect(await reviewCount()).toBe(1);
 expect((await pool.query('SELECT kind,amount_cents,source_fact_id FROM commission_ledger_entry WHERE order_id=$1',[original.id])).rows)
   .toEqual([{kind:'accrual',amount_cents:'8940',source_fact_id:payment}]);
 expect((await clientRead(officer)).items).toMatchObject([{id:original.id,fulfillmentState:'unshipped',pendingCents:8940,availableCents:0}]);
 expect(await walletMetrics(officer)).toMatchObject({attributionReviewCents:0,pendingCents:8940,availableCents:0});
 expect((await readDetail(reviewer,true)).attributionReview).toBeUndefined();
 expect((await readDetail(officer,false)).order.attributionReviewCents).toBeUndefined();
 const month=new Date(+original.at+8*3600_000).toISOString().slice(0,7);
 const timeline=`/v1/me/sharing-officer/orders?view=timeline&month=${month}&fulfillment=unshipped`;
 expect((await expectOk(app.inject({url:timeline,headers:auth(officer)}))).items).toMatchObject([
  {id:original.id,orderedAt:original.at.toISOString(),buyer:{nickname:'confirmed-buyer'}}
 ]);
 expect((await expectOk(app.inject({url:timeline,headers:auth(shopper)}))).items).toEqual([]);
 expect((await expectOk(app.inject({url:timeline.replace('unshipped','received'),headers:auth(officer)}))).items).toEqual([]);
 await pool.query("UPDATE member SET registration_completed_at=COALESCE(registration_completed_at,clock_timestamp()) WHERE id=$1",[shopper.memberId]);
 const customers='/v1/me/sharing-officer/customers';
 const page=await expectOk(app.inject({url:customers,headers:auth(officer)}));
 expect(page.items).toMatchObject([{profile:{nickname:'confirmed-buyer',cardNumber:expect.stringMatching(/^\d{5,}$/)},quantity:1,paidCents:29800,lastLoginAt:null}]);
 expect(page.items[0].id).not.toBe(shopper.memberId);
 expect((await expectOk(app.inject({url:'/v1/me/sharing-officer',headers:auth(officer)}))).customerCount).toBe(1);
 expect((await app.inject({url:customers,headers:auth(shopper)})).statusCode).toBe(403);
 const purchases=customers+'/'+page.items[0].id+'/purchases';
 const detail=await expectOk(app.inject({url:purchases,headers:auth(officer)}));
 expect(detail.items).toMatchObject([{id:original.id,orderedAt:original.at.toISOString(),quantity:1,paidCents:29800,refundCents:0,
  lines:[{lineNumber:1,quantity:1,productName:'合成分享商品',productCode:expect.any(String),unitPriceCents:expect.any(Number)}]}]);
 const code=detail.items[0].lines[0].productCode;
 await pool.query("UPDATE catalog_product SET publication_status='unpublished' WHERE code=$1",[code]);
 try{
  expect((await service.customerPurchases(officer.memberId,page.items[0].id)).items[0]).toMatchObject({paidCents:29800,lines:[{productCode:null,productName:'合成分享商品'}]});
 }finally{await pool.query("UPDATE catalog_product SET publication_status='published' WHERE code=$1",[code]);}
 expect((await service.customerPurchases(officer.memberId,page.items[0].id)).items[0]?.lines[0]?.productCode).toBe(code);
 for(const forbidden of [shopper.memberId,'phone','openid','address','recipientName','visitKey'])expect(JSON.stringify([page,detail])).not.toContain(forbidden);
 expect((await app.inject({url:purchases,headers:auth(a)})).statusCode).toBe(403);
 expect((await app.inject({url:purchases})).statusCode).toBe(401);
 await pool.query("UPDATE sharing_customer_relation SET removed_at=clock_timestamp(),control_version=control_version+1 WHERE buyer_id=$1",[shopper.memberId]);
 expect((await app.inject({url:purchases,headers:auth(officer)})).statusCode).toBe(403);
 expect((await service.customers(officer.memberId)).items).toHaveLength(0);
});

it('reads only the saved account of the authenticated owner and does not expose it in the status response or audit',async()=>{
 const member=await expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:'payee-view-member',
  displayName:'合成资料成员',consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[member.memberId]);
 const path='/v1/me/sharing-officer/payee/view';
 const read=(user:any,reveal:boolean)=>app.inject({method:'POST',url:path,headers:auth(user),payload:{reveal}});
 expect((await app.inject({method:'POST',url:path,payload:{reveal:true}})).statusCode).toBe(401);
 expect((await read(member,false)).json()).toEqual({payee:null});
 const registered={legalName:'合成收款人',channel:'银行转账',account:'synthetic-bank-account-2864',expectedVersion:0};
 await expectOk(command(member,'payee',registered));
 const status=await read(member,false);
 expect(status.headers['cache-control']).toContain('no-store');
 expect(status.json().payee).toEqual({version:1,updatedAt:expect.any(String)});
 expect((await read(member,true)).json().payee).toMatchObject({legalName:registered.legalName,channel:registered.channel,account:registered.account,version:1});
 expect((await app.inject({method:'POST',url:path,headers:auth(manager),payload:{reveal:true,memberId:member.memberId}})).statusCode).toBe(422);
 expect((await read(manager,true)).body).not.toContain(registered.account);
 const audit=await pool.query(`SELECT after_state FROM audit_log WHERE object_id=$1 AND action='sharing.payee_self_reveal'`,[member.memberId]);
 expect(audit.rows).toEqual([{after_state:null}]);
});

it('limits the profit tables and event sequence to the migration owner in a fresh database',async()=>{
 const rows=(await pool.query(`SELECT r.relname,r.relowner=(SELECT relowner FROM pg_class
   WHERE oid='public.sharing_officer'::regclass) AS same_owner,
   EXISTS(SELECT 1 FROM aclexplode(COALESCE(r.relacl,acldefault(CASE WHEN r.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,r.relowner)))
     WHERE grantee<>r.relowner) AS external_grant
  FROM pg_class r WHERE r.relnamespace='public'::regnamespace AND
    (r.relname IN ('sharing_profit_consent','sharing_profit_order','sharing_profit_event','sharing_profit_bill','sharing_officer_transfer_notice')
      OR r.oid=pg_get_serial_sequence('public.sharing_profit_event','id')::regclass)`)).rows;
 expect(rows).toHaveLength(6);
 for(const row of rows)expect(row,row.relname).toMatchObject({same_owner:true,external_grant:false});
});

it('binds new terms to the owner, rejects stale or substituted consent and retires bank capture without deleting existing records',async()=>{
 const {rows:[owner,applicant]}=await pool.query(`INSERT INTO member(display_name,registration_completed_at)
   VALUES('合成旧分享官',now()),('合成新申请人',now()) RETURNING id AS "memberId"`);
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[owner.memberId]);
 const bank={legalName:'合成账户',channel:'合成渠道',account:'SYNTHETIC-ORIGINAL',expectedVersion:0};
 await service.memberCommand(owner.memberId,randomUUID(),'payee',bank);
 const effectiveOn='2026-01-01';
 const switched={...config,wechatProfitSharingEnabled:true,wechatProfitSharingEffectiveOn:effectiveOn,
  wechatProfitSharing:{effectiveOn,relationType:'PARTNER' as const,maxBps:3000,freezeDays:30}};
 const current=new SharingOfficerService(pool,authority,switched);
 const original=await current.mine(owner.memberId);
 expect(original).toMatchObject({policy:{wechatProfitSharing:true},payee:null,canShare:true,
  profitConsentRequired:true,profitAgreement:{version:'V2.0.4',effectiveOn}});
 expect(JSON.stringify(original.profitAgreement)).toContain('本人');
 const agreement={accepted:true,version:original.profitAgreement!.version,effectiveOn,digest:original.profitAgreement!.digest};
 const confirm=(data:Record<string,unknown>,key=randomUUID())=>current.memberCommand(owner.memberId,key,'confirm_profit',data);
 await expect(confirm({agreement:{...agreement,accepted:false}})).rejects.toMatchObject({code:'SHARING_AGREEMENT_REQUIRED'});
 await expect(confirm({agreement:{...agreement,digest:'0'.repeat(64)}})).rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 await expect(confirm({agreement,memberId:applicant.memberId})).rejects.toMatchObject({code:'SHARING_INPUT_INVALID'});
 await expect(confirm({agreement:{...agreement,openid:'synthetic-override'}})).rejects.toMatchObject({code:'SHARING_INPUT_INVALID'});
 await expect(current.memberCommand(applicant.memberId,randomUUID(),'confirm_profit',{agreement})).rejects.toMatchObject({code:'SHARING_AGREEMENT_NOT_EFFECTIVE'});
 expect((await pool.query('SELECT 1 FROM sharing_profit_consent WHERE member_id=$1',[owner.memberId])).rowCount).toBe(0);
 const key=randomUUID(),receipt=await confirm({agreement},key);
 expect(receipt).toMatchObject({confirmed:true,agreement:{version:agreement.version,digest:agreement.digest,effectiveOn}});
 expect(await confirm({agreement},key)).toEqual(receipt);
 expect(await confirm({agreement})).toEqual(receipt);
 expect(await current.mine(owner.memberId)).toMatchObject({officer:original.officer,canShare:true,profitConsentRequired:false,profitAgreement:null});
 expect((await pool.query('SELECT 1 FROM sharing_profit_consent WHERE member_id=$1',[owner.memberId])).rowCount).toBe(1);
 await expect(pool.query('DELETE FROM sharing_profit_consent WHERE member_id=$1',[owner.memberId])).rejects.toThrow();
 for(const enabled of [true,false]){
  const instance=new SharingOfficerService(pool,authority,{...switched,wechatProfitSharingEnabled:enabled});
  await expect(instance.memberCommand(owner.memberId,randomUUID(),'payee',{...bank,expectedVersion:1}))
   .rejects.toMatchObject({code:'SHARING_PAYEE_RETIRED'});
  expect(await instance.readOwnPayee(owner.memberId,true)).toEqual({payee:null});
 }
 const c=await pool.connect();
 try{
  const portable=await collectSharingPortableData(c,switched,owner.memberId);
  expect(portable.payee).toMatchObject({account:bank.account,version:1});
  expect(portable.profitConfirmations).toEqual([expect.objectContaining({agreement_digest:agreement.digest,document:expect.objectContaining({version:'V2.0.4'})})]);
  expect(portable.agreementConfirmations).toEqual([]);
 }finally{c.release();}
 // Opening historical merchant transfers requires an affirmative new
 // agreement. The previously signed document and application stay intact.
 const transferConfig={...switched,wechatOfficerTransfer:{cutoff:'2026-01-01T00:00:00.000Z',enabled:true,
  perBillCents:20000,dailyCents:50000,perUserDailyCents:20000}};
 const unified=new SharingOfficerService(pool,authority,transferConfig);
 const updated=await unified.mine(owner.memberId);
 expect(updated).toMatchObject({profitConsentRequired:true,profitAgreement:{version:'V2.0.5',effectiveOn},
  policy:{wechatProfitSharing:true,wechatOfficerTransfer:true},awaitingTransferOrderId:null,officer:original.officer});
 const document=updated.profitAgreement!;
 expect(document.digest).not.toBe(agreement.digest);
 const text=JSON.stringify(document.sections);
 for(const phrase of ['历史未结订单','30%','3%','27%','商家转账','逐笔通过微信确认收款','退款'])expect(text).toContain(phrase);
 await expect(unified.memberCommand(owner.memberId,randomUUID(),'confirm_profit',{agreement}))
  .rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 const latest={accepted:true,version:document.version,effectiveOn,digest:document.digest};
 await expect(unified.memberCommand(owner.memberId,randomUUID(),'confirm_profit',{agreement:{...latest,digest:agreement.digest}}))
  .rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 const latestKey=randomUUID();
 const consent=await unified.memberCommand(owner.memberId,latestKey,'confirm_profit',{agreement:latest});
 expect(await unified.memberCommand(owner.memberId,latestKey,'confirm_profit',{agreement:latest})).toEqual(consent);
 expect(await unified.mine(owner.memberId)).toMatchObject({profitConsentRequired:false,profitAgreement:null,officer:original.officer});
 const signed=await pool.connect();
 try{
  const history=await collectSharingPortableData(signed,transferConfig,owner.memberId);
  expect(history.profitConfirmations).toEqual([
   expect.objectContaining({agreement_digest:agreement.digest,document:expect.objectContaining({version:'V2.0.4'})}),
   expect.objectContaining({agreement_digest:latest.digest,document:expect.objectContaining({version:'V2.0.5'})})]);
 }finally{signed.release();}
 const {rows:[fresh]}=await pool.query(`INSERT INTO member(display_name,registration_completed_at)
  VALUES('合成统一协议申请人',now()) RETURNING id AS "memberId"`);
 await pay(await seedOrder(fresh,false,true));
 expect(await unified.mine(fresh.memberId)).toMatchObject({canApply:true,applicationAgreement:{digest:latest.digest}});
 await expect(unified.memberCommand(fresh.memberId,randomUUID(),'apply',{agreement})).rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 expect(await unified.memberCommand(fresh.memberId,randomUUID(),'apply',{agreement:latest})).toMatchObject({state:'pending',agreement:{digest:latest.digest}});
 expect((await pool.query(`SELECT c.agreement_version FROM sharing_profit_consent c
  JOIN sharing_v2_application a USING(member_id,agreement_version,agreement_digest,effective_on)
  WHERE c.member_id=$1`,[fresh.memberId])).rows).toEqual([{agreement_version:'V2.0.5'}]);
 const policy={enabled:true,selfPurchase:false,attributionDays:null,priority:'first',releaseDays:7,reason:'合成新规则'};
 await expect(current.adminCommand(manager.memberId,randomUUID(),'policy',{...policy,basisPoints:2700}))
  .rejects.toMatchObject({code:'SHARING_PROFIT_RATE_LOCKED'});
 await expect(current.adminCommand(manager.memberId,randomUUID(),'policy',{...policy,basisPoints:3000,releaseDays:30}))
  .rejects.toMatchObject({code:'SHARING_PROFIT_RELEASE_INVALID'});
 const waiting=new SharingOfficerService(pool,authority,{...config,env:'production',sharingAgreementV2EffectiveOn:effectiveOn});
 await expect(waiting.adminCommand(manager.memberId,randomUUID(),'policy',{...policy,basisPoints:2700}))
  .rejects.toMatchObject({code:'SHARING_PROFIT_RATE_LOCKED'});
 expect(await waiting.mine(applicant.memberId)).toMatchObject({applicationOpen:false,canApply:false,
  qualification:{met:false},policy:{enabled:false,bankPayoutRetired:true}});
 await expect(waiting.memberCommand(applicant.memberId,randomUUID(),'apply',{}))
   .rejects.toMatchObject({code:'SHARING_AGREEMENT_NOT_EFFECTIVE'});
 await pay(await seedOrder(applicant,false,true));
 expect(await waiting.mine(applicant.memberId)).toMatchObject({applicationOpen:false,canApply:false,qualification:{met:true},
  policy:{enabled:false,bankPayoutRetired:true},applicationAgreement:{version:'V2.0.4',effectiveOn:null}});
 await expect(waiting.memberCommand(applicant.memberId,randomUUID(),'apply',{}))
   .rejects.toMatchObject({code:'SHARING_AGREEMENT_NOT_EFFECTIVE'});
 expect(await current.mine(applicant.memberId)).toMatchObject({applicationOpen:true,canApply:true,applicationAgreement:{digest:agreement.digest}});
 await expect(current.memberCommand(applicant.memberId,randomUUID(),'apply',{agreement:{...agreement,version:'V2.0.3'}}))
  .rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 expect(await current.memberCommand(applicant.memberId,randomUUID(),'apply',{agreement}))
  .toMatchObject({state:'pending',agreement:{version:agreement.version,digest:agreement.digest}});
 expect((await pool.query(`SELECT c.agreement_version,c.agreement_digest FROM sharing_profit_consent c
  JOIN sharing_v2_application a USING(member_id,agreement_version,agreement_digest,effective_on)
  WHERE c.member_id=$1`,[applicant.memberId])).rows).toEqual([{agreement_version:agreement.version,agreement_digest:agreement.digest}]);
});

it('uses exact Shanghai anniversaries across leap days, year ends and the 31st without a settlement rollover',async()=>{
 for(const [start,end] of [
   ['2026-11-20 10:24:17+08','2027-02-20 10:24:17+08'],
   ['2026-11-30 23:59:59+08','2027-02-28 23:59:59+08'],
   ['2027-11-30 00:00:00+08','2028-02-29 00:00:00+08'],
   ['2026-12-31 23:30:00+08','2027-03-31 23:30:00+08'],
   ['2027-01-31 09:30:00+08','2027-04-30 09:30:00+08']
 ]){
  const result=await pool.query(`SELECT (${performanceDeadlineSql})=$2::timestamptz AS correct FROM (SELECT $1::timestamptz AS anchor_at) x`,[start,end]);
  expect(result.rows[0].correct).toBe(true);
 }
});

it('recovers historical payments once, preserves a repeat purchase and releases only exhausted provisional protection',async()=>{
 const identity=(name:string)=>expectOk(app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:name,displayName:name,consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 const seller=await identity('paid-protection-seller'),customer=await identity('paid-protection-customer');
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[seller.memberId]);
 const shareId=(await expectOk(command(seller,'share',{productCode:'sharing-test-product'}))).shareId;
 const visitKey=randomUUID();
 const {visitToken}=await service.visit(shareId,visitKey);
 await expectOk(command(customer,'bind_visit',{visitToken}));
 const first=await seedOrder(customer,false,false,{shareId,visitKey});
 const second=await seedOrder(customer,false,false,{shareId,visitKey});
 expect((await service.mine(customer.memberId)).relation).toBeNull();
 const payment1=await pay(first,async()=>{
  expect((await service.mine(customer.memberId)).relation).toBeNull();
  const client=await pool.connect();
  try{
   await expect(snapshotSharingOfficer(client,second.id,customer.memberId,'verified_commerce',8800))
    .rejects.toMatchObject({code:'SHARING_PAYMENT_SYNCING'});
  }finally{client.release();}
 });
 const check=async()=> (await pool.query('SELECT paid_protection,officer_id FROM sharing_customer_relation WHERE buyer_id=$1',[customer.memberId])).rows;
 expect(await check()).toEqual([{paid_protection:true,officer_id:seller.memberId}]);
 const payment2=await pay(second);
 expect(await check()).toHaveLength(1);
 await refund(first,8800,payment1);
 expect(await check()).toHaveLength(1);
 await refund(second,4400,payment2);
 expect(await check()).toHaveLength(1);
 await refund(second,4400,payment2);
 expect(await check()).toHaveLength(0);
 await reconcilePaidCustomers(pool);
 expect(await check()).toHaveLength(0);
 const third=await seedOrder(customer,false,false,{shareId,visitKey});
 await pay(third);
 expect(await check()).toHaveLength(1);
 await pool.query("UPDATE sharing_customer_relation SET removed_at=clock_timestamp(),control_version=control_version+1 WHERE buyer_id=$1",[customer.memberId]);
 await reconcilePaidCustomers(pool);
 expect((await service.mine(customer.memberId)).relation).toBeNull();
});

it('posts only the specifically directed set once, without changing pending totals or granting a general approval path',async()=>{
 const identity=async(name:string)=>(await pool.query('INSERT INTO member(display_name,registration_completed_at) VALUES($1,now()) RETURNING id AS "memberId"',[name])).rows[0];
 const officer=await identity('directed-batch-officer');
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state)
   SELECT member_id,user_code,'active' FROM member_card_number WHERE member_id=$1`,[officer.memberId]);
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,to_state,actor_id,reason,occurred_at)
   VALUES($1,1,'active',$2,'isolated-fixture',now()-interval '1 minute')`,[officer.memberId,manager.memberId]);
 await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal,created_at)
   VALUES(true,'first',false,3000,7,'合成补登记验证','fixture',now()-interval '30 seconds')`);
 const c=await pool.connect();
 try{
  const link=await officerShareLink(c,officer.memberId);
  const orders:string[]=[];
  for(let n=0;n<4;n++){
   const shopper=await identity('directed-batch-customer-'+n);
   const key=randomUUID();
   await service.visit(link,key);
   await c.query(`UPDATE sharing_visit SET visited_at=now()-interval '12 seconds',bound_at=now()-interval '10 seconds',visitor_id=$3
    WHERE share_id=$1 AND visit_key=$2`,[link,key,shopper.memberId]);
   const order=await seedOrder(shopper,false,true,undefined,false);
   await pay(order);
   orders.push(order.id);
  }
  await c.query('BEGIN');
  for(const order of orders)await c.query("SELECT register_sharing_confirmed_order($1,$2,'合成历史确认')",[order,officer.memberId]);
  const wallet=async()=> (await sharingWalletTotals(c,officer.memberId)).metrics;
  const staged={orderCount:4,attributionReviewCents:35760,pendingCents:0,availableCents:0};
  expect(await wallet()).toMatchObject(staged);
  const [up,down]=(await readFile('db/migrations/202612140004_sharing_confirmed_accrual.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query('SAVEPOINT guard');
  await expect(c.query('UPDATE sharing_confirmed_order SET approved_at=now() WHERE order_id=$1',[orders[0]])).rejects.toThrow('SHARING_APPROVAL_ACTOR_REQUIRED');
  await c.query('ROLLBACK TO guard');
  await c.query(down);
  await c.query(up);
  expect(await wallet()).toMatchObject(staged);
  await c.query(down);
  // Replace only the pinned batch fingerprint with the disposable fixture's.
  const fingerprint=(await c.query(`SELECT encode(sha256(convert_to(string_agg(concat_ws('|',c.order_id,c.relation_event_id,c.policy_id,coalesce(c.application_version,0),e.buyer_id,e.to_officer_id,e.visit_id,c.basis_points,c.cash_merchandise_cents),'/' ORDER BY c.order_id),'UTF8')),'hex') AS digest
 FROM sharing_confirmed_order c JOIN sharing_relation_event e ON e.id=c.relation_event_id WHERE c.approved_at IS NULL`)).rows[0].digest;
  const fixture=up.replace(/[a-f0-9]{64}/,fingerprint);
  await c.query('SAVEPOINT changed');
  await c.query("UPDATE sharing_customer_relation SET removed_at=clock_timestamp() WHERE buyer_id=(SELECT member_id FROM commerce_order WHERE id=$1)",[orders[0]]);
  await expect(c.query(fixture)).rejects.toThrow('SHARING_CONFIRMED_BATCH_MISMATCH');
  await c.query('ROLLBACK TO changed');
  expect(await wallet()).toMatchObject(staged);
  await c.query(fixture);
  const replay=fixture.slice(fixture.indexOf('DO $post$'),fixture.lastIndexOf('END $post$;')+'END $post$;'.length);
  await c.query(replay);
  expect(await wallet()).toMatchObject({orderCount:4,attributionReviewCents:0,pendingCents:35760,availableCents:0});
  const facts=await c.query(`SELECT l.kind,l.amount_cents,f.order_id=l.order_id AS original,co.approved_by IS NULL AS owner_directed
   FROM commission_ledger_entry l JOIN commission_payment_inbox f ON f.id=l.source_fact_id
   JOIN sharing_confirmed_order co ON co.order_id=l.order_id WHERE l.order_id=ANY($1::uuid[])`,[orders]);
  expect(facts.rows).toEqual(Array(4).fill({kind:'accrual',amount_cents:'8940',original:true,owner_directed:true}));
  await expect(c.query(down)).rejects.toThrow('SHARING_ACCRUAL_REQUIRES_EVIDENCE_PRESERVATION');
 }finally{await c.query('ROLLBACK');c.release();}
});

async function paidReferralFixture(discount=0){
 const identity=async(name:string)=>(await pool.query('INSERT INTO member(display_name,registration_completed_at) VALUES($1,now()) RETURNING id AS "memberId"',[name])).rows[0];
 const seller=await identity('退款推荐人'),customer=await identity('退款客户');
 await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state,version)
  SELECT member_id,user_code,'active',2 FROM member_card_number WHERE member_id=$1`,[seller.memberId]);
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,occurred_at)
  VALUES($1,2,'pending','active',$2,'isolated-fixture',now()-interval '4 months')`,[seller.memberId,manager.memberId]);
 await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
  VALUES(true,'first',false,3000,0,'合成退款场景','fixture')`);
 const c=await pool.connect(),visitKey=randomUUID();
 let shareId:string;
 try{shareId=await officerShareLink(c,seller.memberId,'aigerong-scalp-repair-essence-100');}finally{c.release();}
 await service.visit(shareId,visitKey);
 await pool.query(`UPDATE sharing_visit SET visited_at=now()-interval '12 seconds',bound_at=now()-interval '10 seconds',visitor_id=$3
    WHERE share_id=$1 AND visit_key=$2`,[shareId,visitKey,customer.memberId]);
 const order=await seedOrder(customer,false,true,{shareId,visitKey}),payment=await pay(order,undefined,discount);
 const metrics=async()=> (await service.mine(seller.memberId)).metrics;
 const performance=async()=> (await pool.query(`SELECT *,due_at<=now() AND pending_orders=0 AS due
   FROM (${sharingPerformanceSql}) d WHERE member_id=$1`,[seller.memberId])).rows[0];
 const ownership=async()=> (await pool.query('SELECT officer_id,paid_protection FROM sharing_customer_relation WHERE buyer_id=$1 AND removed_at IS NULL',[customer.memberId])).rows[0];
 const history=async()=> (await finance.orderDetail(seller.memberId,order.id)).items.filter((row:any)=>row.kind==='refund_record');
 return {order,payment,seller,customer,metrics,performance,ownership,history};
}

it('keeps discounted cash protected until the actual remaining cents are refunded',async()=>{
 const {order,payment,metrics,ownership,history}=await paidReferralFixture(100);
 expect(await metrics()).toMatchObject({pendingCents:8910});
 await refund(order,29700,payment,{paid:29700,returned:29600});
 expect(await metrics()).toMatchObject({pendingCents:30,refundedMerchandiseCents:29600});
 expect(await ownership()).toMatchObject({paid_protection:true});
 expect(await history()).toMatchObject([{merchandiseCents:29600}]);
 await refund(order,100,payment,{paid:29700,returned:100});
 expect(await metrics()).toMatchObject({pendingCents:0,refundedMerchandiseCents:29700});
 expect(await ownership()).toBeUndefined();
});

it('holds a standalone refund before posting, rounds the cumulative balance and never double-debits a replay',async()=>{
 const {seller,order,payment,metrics,ownership,history}=await paidReferralFixture();
 await ship(order,true);
 await refund(order,1,payment,{beforeApply:async()=>{
  await releaseSharingCommissions(pool);
  expect(await metrics()).toMatchObject({pendingCents:8940,availableCents:0,refundedMerchandiseCents:0});
  expect(await ownership()).toMatchObject({paid_protection:true});
  expect(await history()).toEqual([]);
 }});
 await refund(order,1,payment);
 expect(await metrics()).toMatchObject({pendingCents:8939,refundedMerchandiseCents:2});
 await refund(order,29798,payment);
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:0,refundedMerchandiseCents:29800});
 expect(await ownership()).toBeUndefined();
 expect((await pool.query(`SELECT sum(amount_cents)::int AS net,count(*) FILTER(WHERE kind='refund_reversal')::int AS reversals
  FROM commission_ledger_entry WHERE order_id=$1 AND referrer_member_id=$2`,[order.id,seller.memberId])).rows[0]).toEqual({net:0,reversals:2});
});

it('restores protection when the already attributed repeat purchase is paid after a full first-order refund',async()=>{
 const {seller,customer,order,payment,ownership,metrics}=await paidReferralFixture();
 const repeat=await seedOrder(customer,false,true);
 await refund(order,29800,payment);
 expect(await ownership()).toBeUndefined();
 expect(await metrics()).toMatchObject({pendingCents:0});
 const repeatPayment=await pay(repeat);
 expect(await metrics()).toMatchObject({pendingCents:8940});
 expect(await ownership()).toMatchObject({officer_id:seller.memberId,paid_protection:true});
 await refund(repeat,29800,repeatPayment);
 expect(await ownership()).toBeUndefined();
});

it('keeps a partial sale pending, counts it once on release and rolls back only the fully refunded recommendation',async()=>{
 const {order,payment,metrics,ownership,performance}=await paidReferralFixture();
 const opening=await performance();
 expect(opening).toMatchObject({pending_orders:'1',due:false});
 await refund(order,10000,payment);
 expect(await performance()).toMatchObject({pending_orders:'1',due:false,anchor_at:opening.approved_at});
 expect(await metrics()).toMatchObject({pendingCents:5940,availableCents:0});
 await ship(order,true); await releaseSharingCommissions(pool);
 const released=await performance();
 expect(released).toMatchObject({pending_orders:'0',due:false});
 expect(+released.anchor_at).toBeGreaterThan(+opening.approved_at);
 expect(await ownership()).toMatchObject({paid_protection:false});
 await refund(order,5000,payment);
 expect(await performance()).toMatchObject({anchor_at:released.anchor_at,pending_orders:'0',due:false});
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:4440});
 await refund(order,14800,payment);
 expect(await performance()).toMatchObject({anchor_at:opening.approved_at,pending_orders:'0',due:true});
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:0});
 expect(await ownership()).toMatchObject({paid_protection:false});
});

it('blocks a return in progress, reverses nothing on cancellation and defers assessment while a released order is disputed',async()=>{
 const {order,customer,ownership,metrics,performance}=await paidReferralFixture();
 await ship(order,true);
 const open=async()=> (await pool.query(`INSERT INTO commerce_aftersale_case(order_id,member_id,kind,reason,lines,amount_cents,idempotency_key,request_hash)
   SELECT $1,$2,'return_refund','合成退货申请',jsonb_build_array(jsonb_build_object('lineId',id,'quantity',1)),29800,$3,$4
    FROM commerce_order_line WHERE order_id=$1 RETURNING id`,[order.id,customer.memberId,randomUUID(),'a'.repeat(64)])).rows[0].id;
 const first=await open();
 await releaseSharingCommissions(pool);
 expect(await metrics()).toMatchObject({pendingCents:8940,availableCents:0,refundedMerchandiseCents:0});
 expect(await performance()).toMatchObject({pending_orders:'1',due:false});
 expect(await ownership()).toMatchObject({paid_protection:true});
 await pool.query("UPDATE commerce_aftersale_case SET state='cancelled',version=version+1 WHERE id=$1",[first]);
 await releaseSharingCommissions(pool);
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:8940});
 const {anchor_at}=await performance();
 const next=await open();
 expect(await metrics()).toMatchObject({pendingCents:8940,availableCents:0});
 expect(await performance()).toMatchObject({pending_orders:'1',anchor_at});
 await pool.query("UPDATE commerce_aftersale_case SET state='rejected',version=version+1 WHERE id=$1",[next]);
 expect(await performance()).toMatchObject({pending_orders:'0',anchor_at});
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:8940});
 expect((await pool.query("SELECT kind FROM commission_ledger_entry WHERE order_id=$1 ORDER BY kind",[order.id])).rows)
  .toEqual([{kind:'accrual'},{kind:'release'}]);
});

it('does not replace a newer referrer when an order locked before a refund pays late',async()=>{
 const {order,payment,customer,ownership}=await paidReferralFixture();
 const unposted=await seedOrder(customer,false,true);
 await refund(order,29800,payment);
 const newer=await paidReferralFixture();
 const c=await pool.connect();
 try{
  const shareId=await officerShareLink(c,newer.seller.memberId,'aigerong-scalp-repair-essence-100'),visitKey=randomUUID();
  await service.visit(shareId,visitKey);
  await c.query('UPDATE sharing_visit SET bound_at=now(),visitor_id=$3 WHERE share_id=$1 AND visit_key=$2',[shareId,visitKey,customer.memberId]);
  await pay(await seedOrder(customer,false,true,{shareId,visitKey}));
 }finally{c.release();}
 await pay(unposted);
 expect(await ownership()).toMatchObject({officer_id:newer.seller.memberId});
});

it('counts a one-cent retained sale without creating a zero-value release or holding the customer provisionally forever',async()=>{
 const {order,payment,metrics,ownership,performance}=await paidReferralFixture();
 await refund(order,29799,payment);
 expect(await performance()).toMatchObject({pending_orders:'1',due:false});
 await ship(order,true);
 await releaseSharingCommissions(pool);
 await releaseSharingCommissions(pool);
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:0,refundedMerchandiseCents:29799});
 expect(await ownership()).toMatchObject({paid_protection:false});
 expect(await performance()).toMatchObject({pending_orders:'0',due:false});
 expect((await pool.query("SELECT 1 FROM commission_ledger_entry WHERE order_id=$1 AND kind='release'",[order.id])).rowCount).toBe(0);
});

it('keeps returned goods on hold through transit and inspection without treating physical return as a refund',async()=>{
 const {order,customer,metrics,performance,ownership,history}=await paidReferralFixture();
 await ship(order,true);
 const id=(await pool.query(`INSERT INTO commerce_aftersale_case(order_id,member_id,kind,state,reason,lines,amount_cents,idempotency_key,request_hash,return_destination)
   SELECT $1,$2,'return_refund','awaiting_return','合成售后退货',jsonb_build_array(jsonb_build_object('lineId',id,'quantity',1)),29800,$3,$4,'{"version":1}'
    FROM commerce_order_line WHERE order_id=$1 RETURNING id`,[order.id,customer.memberId,randomUUID(),'b'.repeat(64)])).rows[0].id;
 for(const state of ['return_in_transit','return_received','quality_checked']){
  await pool.query(`UPDATE commerce_aftersale_case SET state=$2,version=version+1,return_tracking='SYNTHETIC01',return_carrier='合成物流',
   quality_result=CASE WHEN $2='quality_checked' THEN 'sellable' END WHERE id=$1`,[id,state]);
  await releaseSharingCommissions(pool);
  expect(await metrics()).toMatchObject({pendingCents:8940,availableCents:0,refundedMerchandiseCents:0});
  expect(await performance()).toMatchObject({pending_orders:'1',due:false});
  expect(await ownership()).toMatchObject({paid_protection:true});
  expect(await history()).toEqual([]);
 }
});

it('falls back to the previous valid recommendation if the latest released purchase is returned in full',async()=>{
 const {order,customer,metrics,performance,ownership}=await paidReferralFixture();
 await ship(order,true);await releaseSharingCommissions(pool);
 const previous=await performance();
 const second=await seedOrder(customer,false,true);
 const secondPayment=await pay(second);await ship(second,true);await releaseSharingCommissions(pool);
 const latest=await performance();
 expect(+latest.anchor_at).toBeGreaterThan(+previous.anchor_at);
 await refund(second,29800,secondPayment);
 expect(await performance()).toMatchObject({anchor_at:previous.anchor_at,due_at:previous.due_at,pending_orders:'0'});
 expect(await metrics()).toMatchObject({pendingCents:0,availableCents:8940,refundedMerchandiseCents:29800});
 expect(await ownership()).toMatchObject({paid_protection:false});
});

it('moves an unreleased direct sale exactly once, keeps the recipient’s own referrer and posts later money only to the recipient',async()=>{
 const {seller,customer,order,payment,metrics,ownership}=await paidReferralFixture();
 const original=seller.memberId,buyerId=customer.memberId;
 const {rows:[recipient]}=await pool.query("INSERT INTO member(display_name,registration_completed_at) VALUES('更正后的直推分享官',now()-interval '2 days') RETURNING id");
 const parent=(await service.mine(original)).officer!.referralCode;
 await service.memberCommand(recipient.id,randomUUID(),'change_referrer',{code:parent,confirmed:true,expectedVersion:0});
 const before=(await service.mine(recipient.id)).relation;
 expect(before).toMatchObject({code:parent,version:1});
 const {rows:[officer]}=await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state,version)
  SELECT member_id,user_code,'active',2 FROM member_card_number WHERE member_id=$1 RETURNING referral_code`,[recipient.id]);
 await pool.query(`WITH doc AS (
   INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
   SELECT 'V2.0.3',encode(digest(body,'sha256'),'hex'),'2026-12-15',body::json
   FROM (SELECT '{"version":"V2.0.3","effectiveOn":"2026-12-15","title":"Synthetic direct assignment"}' AS body) fixture RETURNING *)
  INSERT INTO sharing_v2_application(member_id,application_version,agreement_version,agreement_digest,effective_on,accepted_at)
  SELECT $1,1,agreement_version,agreement_digest,effective_on,now()-interval '2 hours' FROM doc`,[recipient.id]);
 await pool.query('UPDATE sharing_officer SET v2_application_version=1 WHERE member_id=$1',[recipient.id]);
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,occurred_at)
  VALUES($1,2,'pending','active',$2,'isolated-fixture',now()-interval '1 hour')`,[recipient.id,manager.memberId]);
 const own=await seedOrder({memberId:recipient.id},false,true);
 await pay(own);
 await service.memberCommand(buyerId,randomUUID(),'change_referrer',{code:officer.referral_code,confirmed:true,expectedVersion:1});
 const pending=(await service.mine(buyerId)).pendingReferrer!;
 const originalFacts=async()=> (await pool.query(`SELECT s.*,a.id AS accrual,a.referrer_member_id AS owner,a.amount_cents,a.source_fact_id
  FROM commission_order_snapshot s JOIN commission_ledger_entry a ON a.order_id=s.order_id AND a.kind='accrual' WHERE s.order_id=$1`,[order.id])).rows[0];
 const frozen=await originalFacts();
 expect(frozen).toMatchObject({owner:original,referrer_member_id:original,amount_cents:'8940',source_fact_id:payment});
 expect(await metrics()).toMatchObject({orderCount:2,pendingCents:17880});
 const c=await pool.connect();
 try{
  await c.query(await readFile('scripts/reassign-sharing-order.sql','utf8'));
  await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  const {rows:[event]}=await c.query('SELECT id FROM sharing_relation_event WHERE buyer_id=$1 AND version=1',[buyerId]);
  const apply=(amount:number)=>c.query(`SELECT pg_temp.reassign_sharing_order($1,$2,$3,$4,$5,$6,$7,$8,'synthetic-approval') AS changed`,
   [order.id,buyerId,original,recipient.id,event.id,pending.id,frozen.accrual,amount]);
  await c.query('SAVEPOINT mismatch');
  await expect(apply(8939)).rejects.toMatchObject({code:'P0002'});
  await c.query('ROLLBACK TO mismatch');
  expect((await apply(8940)).rows).toEqual([{changed:true}]);
  expect((await apply(8940)).rows).toEqual([{changed:false}]);
  await c.query('COMMIT');
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
 expect(await payments.processOne(payment)).toBe('applied');
 await reconcilePaidCustomers(pool);
 expect(await originalFacts()).toEqual(frozen);
 expect(await service.mine(recipient.id)).toMatchObject({relation:before,customerCount:1,metrics:{orderCount:1,pendingCents:8940}});
 expect(await metrics()).toMatchObject({orderCount:1,pendingCents:8940});
 expect((await service.orders(original,{id:order.id})).items).toEqual([]);
 expect((await service.orders(original,{id:own.id})).items).toHaveLength(1);
 expect(await ownership()).toEqual({officer_id:recipient.id,paid_protection:true});
 expect((await pool.query('SELECT state FROM sharing_v2_referral_intent WHERE id=$1',[pending.id])).rows).toEqual([{state:'bound'}]);
 expect((await pool.query("SELECT 1 FROM audit_log WHERE object_id=$1 AND action='sharing.order_attribution.reassigned'",[order.id])).rowCount).toBe(1);
 const repeat=await seedOrder(customer);
 expect((await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[repeat.id])).rows).toEqual([{referrer_member_id:recipient.id}]);
 await refund(order,10000,payment);
 await ship(order,true);await releaseSharingCommissions(pool);
 expect(await ownership()).toEqual({officer_id:recipient.id,paid_protection:false});
 expect((await service.orders(recipient.id,{id:order.id})).items[0]).toMatchObject({availableCents:5940,refundedMerchandiseCents:10000});
 expect((await pool.query(`SELECT referrer_member_id,kind,amount_cents FROM effective_commission_ledger_entry
  WHERE order_id=$1 ORDER BY kind`,[order.id])).rows).toEqual([
  {referrer_member_id:recipient.id,kind:'accrual',amount_cents:'8940'},
  {referrer_member_id:recipient.id,kind:'refund_reversal',amount_cents:'-3000'},
  {referrer_member_id:recipient.id,kind:'release',amount_cents:'5940'}]);
 const {rows:[batch]}=await pool.query("INSERT INTO sharing_settlement_batch(period,cutoff_at,created_by) VALUES('2000-01',now(),$1) RETURNING id",[manager.memberId]);
 const allocate=(memberId:string)=>pool.query(`WITH line AS (
   INSERT INTO sharing_settlement_line(batch_id,member_id,gross_cents) VALUES($1,$2,5940) RETURNING id)
  INSERT INTO sharing_settlement_allocation(line_id,order_id,amount_cents) SELECT id,$3,5940 FROM line`,[batch.id,memberId,order.id]);
 await expect(allocate(original)).rejects.toThrow('SHARING_ALLOCATION_OWNER_MISMATCH');
 expect((await allocate(recipient.id)).rowCount).toBe(1);

 // After the reservation is voided, a later admin decision can move this
 // previously corrected order twice, including a return to a prior officer.
 await grantTransferAccess(manager.memberId);
 const lineId=(await pool.query('SELECT line_id FROM sharing_settlement_allocation WHERE order_id=$1',[order.id])).rows[0].line_id;
 await expectOk(command(manager,'void_line',{lineId,expectedVersion:1,reason:'合成月结撤回'},true));
 const third=await transferOfficer('再次转入');
 for(const [memberId,recipientId,version] of [[recipient.id,third.memberId,2],[third.memberId,recipient.id,3]] as const){
  const ids={memberId,buyerId,recipientId};
  const {preview}=await expectOk(customerOptions(manager,{section:'preview',...ids}));
  expect(preview).toMatchObject({transferCount:1,transferCents:5940});
  const result=await expectOk(command(manager,'transfer_customer',{...ids,expectedVersion:version,expectedControlVersion:version,
   expectedOfficerVersion:2,expectedRecipientVersion:2,previewToken:preview.token,reason:'合成再次调整',confirmed:true},true));
  expect(result).toMatchObject({transferCount:1,version:version+1});
  expect((await pool.query('SELECT DISTINCT referrer_member_id FROM effective_commission_ledger_entry WHERE order_id=$1',[order.id])).rows)
   .toEqual([{referrer_member_id:recipientId}]);
  expect((await service.orders(memberId,{id:order.id})).items).toHaveLength(0);
  expect((await service.orders(recipientId,{id:order.id})).items[0]).toMatchObject({availableCents:5940});
 }
 expect((await pool.query('SELECT 1 FROM sharing_order_transfer WHERE order_id=$1',[order.id])).rowCount).toBe(2);
 expect(await originalFacts()).toEqual(frozen);
 const auditSql=(await readFile('scripts/audit-sharing-order-attribution.sql','utf8')).replace('\\set ON_ERROR_STOP on','');
 const audit=await pool.query(auditSql);
 expect(Array.isArray(audit)&&audit.filter(r=>r.command==='SELECT').map(r=>r.rows)).toContainEqual([
  {transfers:'2',transferred_orders:'1',transfer_gaps:'0'}]);
 const [,down]=(await readFile('db/migrations/202612260002_sharing_transfer.sql','utf8')).split('-- migrate:down');
 const migration=await pool.connect();
 try{
  await migration.query('BEGIN');
  await expect(migration.query(down!)).rejects.toThrow('SHARING_TRANSFER_REQUIRES_EVIDENCE_PRESERVATION');
 }finally{await migration.query('ROLLBACK');migration.release();}
});

const customerOptions=(actor:any,payload:Record<string,unknown>)=>transferApp.inject({method:'POST',
 url:'/v1/management/sharing-officer/customer-options',headers:auth(actor),payload});
const grantTransferAccess=(memberId:string)=>pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
 SELECT $1,cap,'fixture','synthetic customer transfer','test','integration_fixture'
 FROM unnest(ARRAY['member.manage','member.profile.read','commission.settlement.approve']) cap ON CONFLICT DO NOTHING`,[memberId]);

async function transferOfficer(name:string,existingId?:string,v2=false){
 const memberId=existingId??(await pool.query(`INSERT INTO member(display_name,registration_completed_at)
  VALUES($1,now()-interval '4 months') RETURNING id`,[name])).rows[0].id;
 const {rows:[row]}=await pool.query(`INSERT INTO sharing_officer(member_id,referral_code,state,version)
  SELECT member_id,user_code,'active',2 FROM member_card_number WHERE member_id=$1 RETURNING referral_code`,[memberId]);
 if(v2){
  await pool.query(`WITH doc AS (
    INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
    SELECT 'V2.0.3',encode(digest(body,'sha256'),'hex'),'2026-12-15',body::json
    FROM (SELECT json_build_object('version','V2.0.3','effectiveOn','2026-12-15','title',$2::text)::text AS body) fixture RETURNING *)
   INSERT INTO sharing_v2_application(member_id,application_version,agreement_version,agreement_digest,effective_on,accepted_at)
   SELECT $1,1,agreement_version,agreement_digest,effective_on,now()-interval '2 hours' FROM doc`,[memberId,randomUUID()]);
  await pool.query('UPDATE sharing_officer SET v2_application_version=1 WHERE member_id=$1',[memberId]);
 }
 await pool.query(`INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,occurred_at)
  VALUES($1,2,'pending','active',$2,'isolated-transfer',now()-interval '1 hour')`,[memberId,manager.memberId]);
 return {memberId,code:row.referral_code};
}
async function transferFixture(){
 await grantTransferAccess(manager.memberId);
 const sale=await paidReferralFixture(),recipient=await transferOfficer('直推接收人',undefined,true);
 const ids={memberId:sale.seller.memberId,buyerId:sale.customer.memberId,recipientId:recipient.memberId};
 const preview=async()=> (await expectOk(customerOptions(manager,{section:'preview',...ids}))).preview;
 const input=(p:{token:string})=>({...ids,expectedVersion:1,expectedControlVersion:1,expectedOfficerVersion:2,
  expectedRecipientVersion:2,previewToken:p.token,reason:'合成直接归属纠正',confirmed:true});
 const apply=(p:{token:string},key?:string)=>command(manager,'transfer_customer',input(p),true,key);
 return {...sale,recipient,ids,preview,input,apply};
}

it('excludes a platform refund awaiting reconciliation from a fresh and a previously approved transfer preview',async()=>{
 const {order,preview,apply}=await transferFixture();
 const original=await preview();
 expect(original.transferCount).toBe(1);
 await pool.query(`INSERT INTO wechat_trade_notice(notice_key,app_id,event_type,event_created_at,payload,order_id,state,observation,processed_at)
   VALUES($1,$2,'trade_manage_order_settlement',now(),'{}',$3,'observed','{"platformOrderState":5,"inComplaint":false}',now())`,
   [randomBytes(32).toString('hex'),appId,order.id]);
 expect(await preview()).toMatchObject({transferCount:0,transferCents:0,blockedReason:expect.stringContaining('退款')});
 expect((await apply(original)).json().code).toBe('SHARING_TRANSFER_BLOCKED');
});

it('restricts adjustment to the configured first card, scopes searches and rechecks financial authority on submit',async()=>{
 const {seller,customer,ids,preview,input,apply,ownership}=await transferFixture();
 const staff=await expectOk(app.inject({method:'POST',remoteAddress:'192.0.2.55',url:'/v1/identity/dev',payload:{
  externalUserId:'customer-control-staff',displayName:'sharing-manager',consents:[{documentType:'privacy',version:'test'},{documentType:'terms',version:'test'}]}}));
 await grantTransferAccess(staff.memberId);
 const list={section:'customers',memberId:seller.memberId,customerFilter:'retained'};
 expect((await transferApp.inject({method:'POST',url:'/v1/management/sharing-officer/customer-options',payload:list})).statusCode).toBe(401);
 const response=await customerOptions(staff,list);
 expect(response.headers['cache-control']).toContain('no-store');
 const read=await expectOk(Promise.resolve(response));
 expect(read).toMatchObject({memberId:staff.memberId,scope:{customers:true,adjustCustomers:false,finance:true},items:[{id:customer.memberId}]});
 const card=read.items[0].cardNumber;
 expect(card).toMatch(/^No\. \d{5,}$/);
 for(const search of [card,'退款客户'])expect((await expectOk(customerOptions(manager,{...list,search}))).items.map((r:any)=>r.id)).toEqual([customer.memberId]);
 expect((await expectOk(customerOptions(manager,{...list,search:'没有这个客户'}))).items).toEqual([]);
 const current=await expectOk(customerOptions(manager,{section:'current',buyerId:customer.memberId}));
 expect(current).toMatchObject({scope:{adjustCustomers:true},officer:{id:seller.memberId,version:2},customer:{id:customer.memberId,version:1,controlVersion:1}});
 const query={section:'targets',memberId:seller.memberId,buyerId:customer.memberId,search:'直推接收人'};
 expect((await expectOk(customerOptions(manager,query))).items.some((r:any)=>r.id===ids.recipientId)).toBe(true);
 expect((await customerOptions(staff,query)).statusCode).toBe(403);
 const second=await transferOfficer('直推接收人乙');
 const targets=await expectOk(customerOptions(manager,{...query,limit:1}));
 expect(targets.hasMore).toBe(true);
 const next=await expectOk(customerOptions(manager,{...query,limit:1,cursor:targets.nextCursor}));
 expect([targets.items[0].id,next.items[0].id].sort()).toEqual([ids.recipientId,second.memberId].sort());
 expect((await customerOptions(manager,{...query,search:'不同筛选',cursor:targets.nextCursor})).statusCode).toBe(422);
 const valid=await preview();
 expect(valid).toMatchObject({transferCount:1,transferCents:8940,paidCount:0,token:expect.any(String)});
 const submit=(actor:any,changes:Record<string,unknown>)=>command(actor,'transfer_customer',{...input(valid),...changes},true);
 expect((await submit(staff,{})).statusCode).toBe(403);
 expect((await submit(manager,{confirmed:false})).statusCode).toBe(422);
 expect((await submit(manager,{transferCents:1})).statusCode).toBe(422);
 expect((await submit(manager,{orderIds:[]})).statusCode).toBe(422);
 expect((await submit(manager,{reason:' '})).statusCode).toBe(422);
 for(const key of ['memberId','buyerId','recipientId']){
  expect((await submit(manager,{[key]:manager.memberId})).json().code).toBe('SHARING_SELF_REVIEW_FORBIDDEN');
 }
 for(const key of ['expectedVersion','expectedControlVersion','expectedOfficerVersion','expectedRecipientVersion']){
  expect((await submit(manager,{[key]:7})).json().code).toBe('VERSION_CONFLICT');
 }
 await pool.query(`UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture',revoke_reason='合成提交前撤权'
   WHERE member_id=$1 AND capability='commission.settlement.approve' AND revoked_at IS NULL`,[manager.memberId]);
 try{
  const limited=await preview();
  expect(limited.blockedReason).toBeTruthy();
  expect(limited).toMatchObject({transferCount:0,transferCents:0,paidCount:0});
  expect((await apply(valid)).statusCode).toBe(403);
 }finally{await grantTransferAccess(manager.memberId);}
 expect(await ownership()).toMatchObject({officer_id:seller.memberId});
 expect((await pool.query('SELECT 1 FROM sharing_order_transfer WHERE order_id IN (SELECT id FROM commerce_order WHERE member_id=$1)',[ids.buyerId])).rowCount).toBe(0);
});

it('transfers every net unpaid direct sale once and preserves the recipient’s own parent, immutable ledger and subsequent refund path',async()=>{
 const {customer,order,payment,seller,recipient,ids,preview,input,apply,ownership,metrics}=await transferFixture();
 const parent=(await service.mine(seller.memberId)).officer!.referralCode;
 await service.memberCommand(recipient.memberId,randomUUID(),'change_referrer',{code:parent,confirmed:true,expectedVersion:0});
 const parentRelation=(await service.mine(recipient.memberId)).relation;
 expect(parentRelation).toMatchObject({code:parent});
 const ownPurchase=await seedOrder(recipient,false,true);await pay(ownPurchase);
 const firstPreview=await preview();
 expect(firstPreview).toMatchObject({transferCount:1,transferCents:8940});
 const repeat=await seedOrder(customer),repeatPayment=await pay(repeat);
 await refund(repeat,1000,repeatPayment);
 await ship(repeat,true);await releaseSharingCommissions(pool);
 expect((await apply(firstPreview)).json().code).toBe('VERSION_CONFLICT');
 expect(await ownership()).toMatchObject({officer_id:seller.memberId});
 const frozen=async()=> (await pool.query(`SELECT s.*,l.id,l.kind,l.referrer_member_id AS payee,l.amount_cents,l.source_fact_id
  FROM commission_order_snapshot s JOIN commission_ledger_entry l USING(order_id)
  WHERE s.order_id=ANY($1::uuid[]) ORDER BY l.id`,[[order.id,repeat.id,ownPurchase.id]])).rows;
 const before=await frozen();
 const current=await preview();
 expect(current).toMatchObject({transferCount:2,transferCents:11280,paidCount:0});
 const key=randomUUID();
 const [moved,concurrent]=await Promise.all([expectOk(apply(current,key)),expectOk(apply(current,key))]);
 expect(concurrent).toEqual(moved);
 expect(moved).toMatchObject({transferred:true,version:2,controlVersion:2,transferCount:2,transferCents:11280,paidCount:0});
 expect(await expectOk(apply(current,key))).toEqual(moved);
 expect(await service.commandStatus(manager.memberId,key)).toEqual({state:'completed',result:moved});
 await pool.query(`UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture',revoke_reason='合成调整后撤权'
   WHERE member_id=$1 AND capability='commission.settlement.approve' AND revoked_at IS NULL`,[manager.memberId]);
 try{
  expect(await service.commandStatus(manager.memberId,key)).toEqual({state:'completed',redacted:true});
  expect((await apply(current,key)).statusCode).toBe(403);
 }finally{await grantTransferAccess(manager.memberId);}
 expect((await command(manager,'transfer_customer',{...input(current),reason:'重复请求内容不同'},true,key)).json().code).toBe('IDEMPOTENCY_CONFLICT');
 expect((await apply(current)).json().code).toBe('VERSION_CONFLICT');
 expect(await frozen()).toEqual(before);
 const maintenance=await pool.connect();
 try{
  await maintenance.query(await readFile('scripts/reassign-sharing-order.sql','utf8'));
  await maintenance.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  await expect(maintenance.query(`SELECT pg_temp.reassign_sharing_order($1,$2,$3,$4,gen_random_uuid(),NULL,gen_random_uuid(),8940,'synthetic')`,
   [order.id,customer.memberId,seller.memberId,recipient.memberId])).rejects.toThrow('SHARING_ORDER_ALREADY_TRANSFERRED');
 }finally{await maintenance.query('ROLLBACK');maintenance.release();}
 expect((await pool.query('SELECT order_id FROM sharing_order_transfer WHERE actor_id=$1 AND from_officer_id=$2 AND to_officer_id=$3',
  [manager.memberId,seller.memberId,recipient.memberId])).rows.map(r=>r.order_id).sort()).toEqual([order.id,repeat.id].sort());
 expect((await pool.query('SELECT DISTINCT referrer_member_id FROM effective_commission_ledger_entry WHERE order_id=ANY($1::uuid[])',
  [[order.id,repeat.id]])).rows).toEqual([{referrer_member_id:recipient.memberId}]);
 expect(await service.mine(recipient.memberId)).toMatchObject({relation:parentRelation,customerCount:1,metrics:{orderCount:2,pendingCents:8940,availableCents:2340}});
 expect((await pool.query(`SELECT p.pending_orders,p.anchor_at=l.occurred_at AS anchored FROM (${sharingPerformanceSql}) p
  JOIN effective_commission_ledger_entry l ON l.referrer_member_id=p.member_id AND l.order_id=$2 AND l.kind='release'
  WHERE p.member_id=$1`,[recipient.memberId,repeat.id])).rows).toEqual([{pending_orders:'1',anchored:true}]);
 expect(await metrics()).toMatchObject({orderCount:1,pendingCents:8940});
 expect((await service.orders(seller.memberId,{id:order.id})).items).toEqual([]);
 expect((await service.orders(seller.memberId,{id:ownPurchase.id})).items).toHaveLength(1);
 const inspected=await expectOk(app.inject({url:'/v1/management/users/'+ids.buyerId+'/sections/sharing',headers:auth(manager)}));
 expect(inspected.data).toMatchObject({relation:{referral_code:recipient.code},assignedReferrerName:'直推接收人',linkSourceName:'退款推荐人'});
 expect(await payments.processOne(payment)).toBe('applied');
 await reconcilePaidCustomers(pool);
 const future=await seedOrder(customer,false,true);await pay(future);
 expect((await pool.query('SELECT referrer_member_id FROM commission_order_snapshot WHERE order_id=$1',[future.id])).rows).toEqual([{referrer_member_id:recipient.memberId}]);
 await refund(order,10000,payment);await ship(order,true);await releaseSharingCommissions(pool);
 expect((await pool.query(`SELECT referrer_member_id,kind,amount_cents FROM effective_commission_ledger_entry WHERE order_id=$1 ORDER BY kind`,[order.id])).rows)
  .toEqual([{referrer_member_id:recipient.memberId,kind:'accrual',amount_cents:'8940'},
    {referrer_member_id:recipient.memberId,kind:'refund_reversal',amount_cents:'-3000'},
    {referrer_member_id:recipient.memberId,kind:'release',amount_cents:'5940'}]);
 expect(await ownership()).toMatchObject({officer_id:recipient.memberId});
 expect(await metrics()).toMatchObject({orderCount:1,pendingCents:8940});
 expect((await service.mine(recipient.memberId)).metrics).toMatchObject({orderCount:3,pendingCents:8940,availableCents:8280});
});

it('refuses disputed, reserved and in-flight sources atomically and leaves settled and fully reversed orders with their original payee',async()=>{
 const {customer,seller,recipient,ids,order,payment,preview,apply,ownership}=await transferFixture();
 const stillOpen=await seedOrder(customer);await pay(stillOpen);
 const returned=await seedOrder(customer,false,true);
 await refund(returned,29800,await pay(returned));
 expect(await preview()).toMatchObject({transferCount:2,transferCents:11580,paidCount:0});
 const blocked=async(reason:string)=>{
  const p=await preview();
  expect(p.blockedReason).toBeTruthy();
  expect((await apply(p)).json().code).toBe('SHARING_TRANSFER_BLOCKED');
  expect((await pool.query('SELECT state,blocked_reason FROM sharing_transfer_order_status WHERE order_id=$1',[order.id])).rows)
   .toEqual([{state:'blocked',blocked_reason:reason}]);
  expect(await ownership()).toMatchObject({officer_id:seller.memberId});
  expect((await pool.query('SELECT 1 FROM sharing_order_transfer WHERE order_id=ANY($1::uuid[])',[[order.id,stillOpen.id]])).rowCount).toBe(0);
 };
 await refund(order,1000,payment,{beforeApply:()=>blocked('dispute')});
 await ship(order,true);await releaseSharingCommissions(pool);
 await service.memberCommand(seller.memberId,randomUUID(),'payee',{legalName:'合成推荐人',channel:'合成渠道',account:'SYNTHETIC-TRANSFER',expectedVersion:0});
 const batch=(await pool.query("INSERT INTO sharing_settlement_batch(period,cutoff_at,created_by) VALUES('2001-01',now(),$1) RETURNING id",[manager.memberId])).rows[0];
 const entry=(await pool.query(`WITH line AS (
   INSERT INTO sharing_settlement_line(batch_id,member_id,gross_cents) VALUES($1,$2,8640) RETURNING id)
  INSERT INTO sharing_settlement_allocation(line_id,order_id,amount_cents) SELECT id,$3,8640 FROM line RETURNING line_id`,[batch.id,ids.memberId,order.id])).rows[0];
 await blocked('reserved');
 const lineId=entry.line_id;
 const reviewed=await expectOk(command(manager,'review_line',{lineId,expectedVersion:1,taxCents:0,taxNote:'合成审核'},true));
 const locked=await expectOk(command(manager,'begin_payment',{lineId,expectedVersion:reviewed.version,netCents:8640,confirmed:true},true));
 await blocked('reserved');
 const paidAt=(await pool.query('SELECT clock_timestamp() AS at')).rows[0].at.toISOString();
 await expectOk(command(manager,'record_payment',{lineId,expectedVersion:locked.version,netCents:8640,paidConfirmed:true,
  paymentNote:'合成月结登记',paymentReference:'SYNTHETIC-TRANSFER-'+lineId,paidAt},true));
 const p=await preview();
 expect(p).toMatchObject({transferCount:1,transferCents:2640,paidCount:1});
 expect(await expectOk(apply(p))).toMatchObject({transferred:true,transferCount:1,paidCount:1,transferCents:2640});
 expect((await pool.query(`SELECT state,officer_id FROM sharing_transfer_order_status WHERE buyer_id=$1 ORDER BY state`,[ids.buyerId])).rows)
  .toEqual([{state:'paid',officer_id:ids.memberId},{state:'refunded',officer_id:ids.memberId},{state:'transferable',officer_id:recipient.memberId}]);
 expect((await service.mine(seller.memberId)).metrics).toMatchObject({settledCents:8640,pendingCents:0});
 expect((await service.mine(recipient.memberId)).metrics).toMatchObject({orderCount:1,pendingCents:2640});
 await refund(order,1000,payment);
 expect((await service.mine(seller.memberId)).metrics).toMatchObject({outstandingRecoveryCents:300});
 expect((await service.mine(recipient.memberId)).metrics).toMatchObject({outstandingRecoveryCents:0,pendingCents:2640});
});

it('protects a pending choice and prevents a cycle through a customer who is also an officer',async()=>{
 const {ids,recipient,customer,seller,preview,apply,ownership}=await transferFixture();
 const alternative=await transferOfficer('本人新选择',undefined,true);
 const old=await preview();
 await service.memberCommand(customer.memberId,randomUUID(),'change_referrer',{code:alternative.code,confirmed:true,expectedVersion:1});
 expect((await customerOptions(manager,{section:'preview',...ids})).json().code).toBe('SHARING_CUSTOMER_REPLACEMENT_PENDING');
 expect((await apply(old)).json().code).toBe('SHARING_CUSTOMER_REPLACEMENT_PENDING');
 const prior=await service.mine(customer.memberId);
 expect(prior.pendingReferrer?.code).toBe(alternative.code);
 await service.memberCommand(customer.memberId,randomUUID(),'change_referrer',{code:prior.relation!.code,confirmed:true,
  expectedVersion:1,expectedPendingId:prior.pendingReferrer!.id});
 const open=await preview();
 const buyerOfficer=await transferOfficer('客户兼分享官',customer.memberId);
 await service.memberCommand(recipient.memberId,randomUUID(),'change_referrer',{code:buyerOfficer.code,confirmed:true,expectedVersion:0});
 expect((await customerOptions(manager,{section:'preview',...ids})).json().code).toBe('SHARING_REFERRAL_CYCLE');
 expect((await apply(open)).json().code).toBe('SHARING_REFERRAL_CYCLE');
 expect(await ownership()).toMatchObject({officer_id:seller.memberId});
 expect((await service.mine(recipient.memberId)).relation).toMatchObject({code:buyerOfficer.code});
});

it('lets the root align a no-order customer with their pending choice without a finance grant or synthetic earnings',async()=>{
 const {seller,recipient}=await transferFixture();
 const {rows:[client]}=await pool.query("INSERT INTO member(display_name,registration_completed_at) VALUES('未购客户',now()) RETURNING id");
 const source=(await service.mine(seller.memberId)).officer!;
 await service.memberCommand(client.id,randomUUID(),'change_referrer',{code:source.referralCode,confirmed:true,expectedVersion:0});
 await service.memberCommand(client.id,randomUUID(),'change_referrer',{code:recipient.code,confirmed:true,expectedVersion:1});
 const pending=(await service.mine(client.id)).pendingReferrer!;
 const ids={memberId:seller.memberId,buyerId:client.id,recipientId:recipient.memberId};
 const targets=await expectOk(customerOptions(manager,{section:'targets',memberId:ids.memberId,buyerId:ids.buyerId}));
 expect(targets.items.map((r:any)=>r.id)).toEqual([recipient.memberId]);
 await pool.query(`UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture',revoke_reason='合成无佣金转归'
   WHERE member_id=$1 AND capability='commission.settlement.approve' AND revoked_at IS NULL`,[manager.memberId]);
 try{
  const {preview,scope}=await expectOk(customerOptions(manager,{section:'preview',...ids}));
  expect(scope).toMatchObject({adjustCustomers:true,finance:false});
  expect(preview).toMatchObject({transferCount:0,transferCents:0,paidCount:0,blockedReason:''});
  const input={...ids,expectedVersion:1,expectedControlVersion:1,expectedOfficerVersion:source.version,
   expectedRecipientVersion:2,previewToken:preview.token,reason:'合成未购客户转归',confirmed:true};
  const requests=await Promise.all([command(manager,'transfer_customer',input,true),command(manager,'transfer_customer',input,true)]);
  expect(requests.map(r=>r.statusCode).sort()).toEqual([200,409]);
  expect(requests.find(r=>r.statusCode===409)?.json().code).toBe('VERSION_CONFLICT');
  expect(await service.mine(client.id)).toMatchObject({relation:{code:recipient.code,version:2},pendingReferrer:null});
  expect((await pool.query('SELECT state FROM sharing_v2_referral_intent WHERE id=$1',[pending.id])).rows).toEqual([{state:'bound'}]);
  expect((await pool.query('SELECT 1 FROM sharing_order_transfer WHERE to_officer_id=$1',[recipient.memberId])).rowCount).toBe(0);
  expect((await service.mine(recipient.memberId)).metrics).toMatchObject({pendingCents:0,orderCount:0});
 }finally{await grantTransferAccess(manager.memberId);}
});

it('allows a direct chain and refuses member choices that would close an active or pending loop',async()=>{
 const parent=await transferOfficer('上级推荐人'),child=await transferOfficer('中间推荐人'),leaf=await transferOfficer('下级推荐人');
 const pending=await transferOfficer('待生效推荐人',undefined,true);
 const choose=(buyerId:string,code:string)=>service.memberCommand(buyerId,randomUUID(),'change_referrer',{code,confirmed:true,expectedVersion:0});
 await choose(child.memberId,parent.code);
 await choose(leaf.memberId,child.code);
 await expect(service.previewReferrer(parent.memberId,leaf.code)).rejects.toMatchObject({code:'SHARING_REFERRAL_CYCLE'});
 await expect(choose(parent.memberId,leaf.code)).rejects.toMatchObject({code:'SHARING_REFERRAL_CYCLE'});
 await choose(parent.memberId,pending.code);
 await expect(choose(pending.memberId,leaf.code)).rejects.toMatchObject({code:'SHARING_REFERRAL_CYCLE'});
 expect(await service.mine(parent.memberId)).toMatchObject({relation:null,pendingReferrer:{code:pending.code}});
 expect(await service.mine(child.memberId)).toMatchObject({relation:{code:parent.code}});
 expect(await service.mine(leaf.memberId)).toMatchObject({relation:{code:child.code}});
 const x=await transferOfficer('互选甲'),y=await transferOfficer('互选乙');
 const outcomes=await Promise.allSettled([choose(x.memberId,y.code),choose(y.memberId,x.code)]);
 expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(outcomes.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'SHARING_REFERRAL_CYCLE'}});
});

async function profitFixture(){
 const base=await paidReferralFixture();
 await ship(base.order,true);await releaseSharingCommissions(pool);
 const terms={effectiveOn:'2026-01-01',relationType:'PARTNER' as const,maxBps:3000,freezeDays:30};
 const options={...config,wechatProfitSharingEnabled:true,wechatProfitSharingEffectiveOn:terms.effectiveOn,wechatProfitSharing:terms,
  wechat:{...config.wechat,appId},commerce:{...config.commerce,simulatedPayment:{appId,merchantId,channelUrl:'http://127.0.0.1:39123'}}};
 const service=new SharingOfficerService(pool,authority,options,()=>{}),finance=new SharingOfficerFinance(service);
 const member=base.seller.memberId,openid='profit-'+randomUUID();
 const bind=()=>pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
  VALUES($1,'wechat_miniprogram',$2,$3,'wechat')`,[member,appId,openid]);
 const document=sharingProfitAgreement(terms.effectiveOn);
 const accept=()=>service.memberCommand(member,randomUUID(),'confirm_profit',{agreement:{
  version:document.version,digest:document.digest,effectiveOn:document.effectiveOn,accepted:true}});
 const next=async(discount=0,ageMs=90000)=>{
  const order=await seedOrder(base.customer,false,true,undefined,true,1,ageMs);
  await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[order.id,terms.effectiveOn]);
  const payment=await pay(order,undefined,discount);
  await ship(order,true);await releaseSharingCommissions(pool);
  const read=async()=> (await pool.query('SELECT * FROM sharing_profit_order WHERE order_id=$1',[order.id])).rows[0];
  const ready=()=>pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '1 hour' WHERE order_id=$1",[order.id]);
  const principal=async()=> 'wechat_miniprogram:'+(await pool.query(`SELECT id FROM wechat_identity
    WHERE member_id=$1 AND app_id=$2 AND adapter='wechat' AND provider='wechat_miniprogram'`,[member,appId])).rows[0]?.id;
  const detail=async()=>finance.orderDetail(member,order.id,false,{},await principal());
  const request=async()=>service.memberCommand(member,randomUUID(),'request_profit',{orderId:order.id},await principal());
  return {order,payment,read,ready,detail,request};
 };
 const submitted:ProfitSharingBinding[]=[],queried:ProfitSharingBinding[]=[];
 const digest='d'.repeat(64);
 const channel:WechatProfitSharingClient={
  addProfitSharingReceiver:async r=>{expect(r).toEqual({appId,merchantId,receiverOpenid:openid,relationType:'PARTNER'});return {rawSha256:digest};},
  queryProfitSharingAmount:async()=>({unsplitCents:29000,rawSha256:digest}),
  createProfitSharing:async b=>{submitted.push(b);return {state:'PROCESSING',providerOrderId:'wx'+b.outOrderNo,detailId:null,finishedAt:null,failReason:null,rawSha256:digest};},
  queryProfitSharing:async b=>{queried.push(b);return {state:'SUCCESS',providerOrderId:'wx'+b.outOrderNo,detailId:'detail'+b.outOrderNo,finishedAt:new Date().toISOString(),failReason:null,rawSha256:digest};}
 };
 const worker=new SharingProfitWorker(pool,options,{appId,merchantId},channel);
 return {base,terms,options,service,finance,member,openid,bind,accept,next,submitted,queried,channel,worker};
}
it('retains the effective unpaid entitlement without a bank wire or a fabricated profit-sharing transaction',async()=>{
 const f=await profitFixture();
 const orderId=f.base.order.id;
 for(const settings of [f.options,{...config,wechatProfitSharingEffectiveOn:'2026-01-01'}, {...config,env:'production' as const}]){
  const retired=new SharingOfficerService(pool,authority,settings),managerView=new SharingOfficerFinance(retired);
  expect((await retired.mine(f.member)).policy).toMatchObject({bankPayoutRetired:true});
  const expected={profitSharing:null,legacyWechatPending:true,legacyUnpaidGrossCents:8940,availableCents:0,pendingCents:8940};
  expect((await managerView.orderDetail(f.member,orderId)).order).toMatchObject(expected);
  expect((await managerView.orderDetail(manager.memberId,orderId,true)).order).toMatchObject(expected);
  expect((await retired.orders(f.member,{id:orderId})).items[0]).toMatchObject(expected);
  await expect(managerView.command(manager.memberId,randomUUID(),'prepare_month',{period})).rejects.toMatchObject({code:'SHARING_BANK_RETIRED'});
 }
 await refund(f.base.order,10000,f.base.payment);
 expect((await f.finance.orderDetail(f.member,orderId)).order).toMatchObject({legacyUnpaidGrossCents:5940});
 await refund(f.base.order,19800,f.base.payment);
 expect((await f.finance.orderDetail(f.member,orderId)).order).not.toHaveProperty('legacyWechatPending');
 expect((await pool.query('SELECT 1 FROM sharing_profit_order WHERE order_id=$1',[orderId])).rowCount).toBe(0);
});
it('profit sharing verifies the next-day file against the actual signed receipt, local ledger and sealed payee',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const sale=await f.next();await sale.request();
 const when=new Date(Date.now()+28800000).toISOString().slice(0,10),tomorrow=new Date(when+'T12:00:00Z');
 tomorrow.setUTCDate(tomorrow.getUTCDate()+1);
 const query=f.channel.queryProfitSharing;
 f.channel.queryProfitSharing=async b=>({...await query(b),finishedAt:new Date(Date.now()-86400000).toISOString()});
 await sale.ready();await f.worker.runOne();await sale.ready();
 await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
 expect((await sale.read()).paid_at).toBeNull();
 f.channel.queryProfitSharing=query;await sale.ready();await f.worker.runOne();
 const row=await sale.read();
 expect((await pool.query("SELECT event FROM sharing_profit_event WHERE order_id=$1 AND event LIKE 'UNSPLIT_CENTS:%'",[sale.order.id])).rows)
  .toEqual([{event:'UNSPLIT_CENTS:29000'}]);
 let release='209.55';
 const bill=new SharingProfitBills(pool,f.options,merchantId,{downloadProfitSharingBill:async day=>{
  expect(day).toBe(when);
  return {sourceSha256:'f'.repeat(64),sourceSha1:'b'.repeat(40),bytes:Buffer.from([
   '分账时间,分账发起方,分账方,微信订单号,微信分账/回退单号,分账明细单号,商户分账/回退单号,订单金额,分账接收方,金额,业务类型,处理状态,分账描述,备注',
   [when+' 12:00:00',merchantId,merchantId,sale.order.transactionId,row.provider_order_id,row.detail_id,row.out_order_no,'298.00',f.openid,'80.46','分出','成功','分享官推广收益',''].join(','),
   [when+' 12:00:00',merchantId,merchantId,sale.order.transactionId,row.provider_order_id,'anotherDetail',row.out_order_no,'298.00',merchantId,release,'解冻','成功','解冻给分账方',''].join(','),
   '总条数,分账成功出资金,分账失败已转回分账方,解冻资金给分账方,分账回退资金','2,80.46,0,'+release+',0'].join('\n'))};
 }});
 expect(await bill.runOne(tomorrow)).toBe(true);
 expect((await pool.query('SELECT * FROM sharing_profit_bill WHERE bill_date=$1',[when])).rows[0])
  .toMatchObject({state:'mismatch',local_count:1,provider_count:1,mismatches:1});
 expect(f.submitted).toHaveLength(1);
 release='209.54';
 await pool.query("UPDATE sharing_profit_bill SET next_at=clock_timestamp()-interval '1 second' WHERE bill_date=$1",[when]);
 expect(await bill.runOne(tomorrow)).toBe(true);
 expect((await pool.query('SELECT * FROM sharing_profit_bill WHERE bill_date=$1',[when])).rows[0])
  .toMatchObject({state:'matched',local_count:1,provider_count:1,mismatches:0});
 expect(await bill.runOne(tomorrow)).toBe(false);
});
it('checks a full seven-day receipt wait and one signed personal payout after a coupon',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
   VALUES(true,'first',false,3000,7,'合成七天等待期','fixture')`);
 const day=86400000;
 const recent=await f.next(0,6*day);
 expect((await recent.detail()).order).toMatchObject({releaseDays:7,profitSharing:{requested:false,canRequest:false}});
 await expect(recent.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect((await recent.detail()).order.profitSharing).toMatchObject({requested:false,canRequest:false});
 await recent.ready();await f.worker.runOne();
 expect(await recent.read()).toMatchObject({issue:'AWAITING_RELEASE',submissions:0});
 expect(f.submitted).toHaveLength(0);
 // A separate fixture already beyond the waiting period. Never age live receipts.
 const sale=await f.next(100,8*day);await sale.request();
 const transaction_id=sale.order.transactionId,order_id='synthetic_'+randomBytes(8).toString('hex');
 const actions:string[]=[];
 let out_order_no='';
 const channel=new WechatPayV3Client(merchantId,'MERCHANT_TEST',platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
  binding.platformKeys,async(url,init)=>{
   const path=new URL(String(url)).pathname.slice('/v3/profitsharing/'.length);
   const request=init?.body?JSON.parse(String(init.body)):{};
   const action=init?.method+' '+path;actions.push(action);
   let response;
   if(action==='GET transactions/'+transaction_id+'/amounts'){
    response={transaction_id,unsplit_amount:29000};
   }else if(action==='POST receivers/add'){
    expect(request).toMatchObject({appid:appId,type:'PERSONAL_OPENID',account:f.openid,relation_type:'PARTNER'});
    response=request;
   }else{
    if(action==='POST orders'){
     expect(request).toMatchObject({transaction_id,appid:appId,unfreeze_unsplit:true,
      receivers:[{type:'PERSONAL_OPENID',account:f.openid,amount:8019}]});
     expect(out_order_no).toBe('');
     out_order_no=request.out_order_no;
    }else expect(action).toBe('GET orders/'+out_order_no);
    // Even a signed FINISHED POST cannot be counted as a wallet receipt.
    const finish_time=new Date().toISOString();
    response={transaction_id,out_order_no,order_id,state:'FINISHED',receivers:[
     {type:'PERSONAL_OPENID',account:f.openid,amount:8019,detail_id:'P1',result:'SUCCESS',finish_time},
     {type:'MERCHANT_ID',account:merchantId,amount:20981,detail_id:'U1',result:'SUCCESS',finish_time}]};
   }
   const raw=JSON.stringify(response),ts=String(Math.floor(Date.now()/1000)),nonce=randomBytes(12).toString('hex');
   const signature=sign('RSA-SHA256',Buffer.from([ts,nonce,raw,''].join('\n')),platform.privateKey).toString('base64');
   return new Response(raw,{headers:{'Wechatpay-Serial':'PUB_KEY_ID_3000000001','Wechatpay-Timestamp':ts,'Wechatpay-Nonce':nonce,'Wechatpay-Signature':signature}});
  },'http://127.0.0.1:39123');
 const worker=new SharingProfitWorker(pool,f.options,{appId,merchantId},channel);
 await sale.ready();await worker.runOne();
 expect((await sale.detail()).order.profitSharing).toMatchObject({state:'processing',paidAt:null,netCents:8019});
 expect((await f.service.mine(f.member)).metrics.settledNetCents).toBe(0);
 await sale.ready();await Promise.all([worker.runOne(),worker.runOne()]);
 expect(actions).toEqual(['GET transactions/'+transaction_id+'/amounts','POST receivers/add','POST orders','GET orders/'+out_order_no]);
 expect((await sale.detail()).order.profitSharing).toMatchObject({state:'paid',grossCents:8910,taxCents:891,netCents:8019});
 expect((await f.service.mine(f.member)).metrics.settledNetCents).toBe(8019);
 expect((await pool.query("SELECT 1 FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[sale.order.id])).rowCount).toBe(1);
 expect(JSON.stringify(await sale.detail())).not.toContain(f.openid);
});
it('does not substitute a retired agreement with the same effective date for the order consent',async()=>{
 const f=await profitFixture();
 const retired=new SharingOfficerService(pool,authority,{...f.options,wechatOfficerTransfer:{
  cutoff:new Date().toISOString(),enabled:true,perBillCents:20000,dailyCents:50000,perUserDailyCents:20000}});
 const d=sharingProfitAgreement(f.terms.effectiveOn,'V2.0.5');
 await retired.memberCommand(f.member,randomUUID(),'confirm_profit',{agreement:{
  version:d.version,digest:d.digest,effectiveOn:d.effectiveOn,accepted:true}});
 await f.bind();
 const sale=await f.next();
 expect((await f.service.mine(f.member)).profitAgreement?.version).toBe('V2.0.4');
 await f.worker.runOne();
 expect((await sale.read()).issue).toBe('AWAITING_CONSENT');
 expect(f.submitted).toHaveLength(0);
 await f.accept();await sale.request();await sale.ready();await f.worker.runOne();
 expect(f.submitted).toHaveLength(1);
});
it('holds a released order on a late complaint until a later verified observation clears it',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const sale=await f.next();await sale.request();
 const notice=(seconds:number,observation:object)=>pool.query(`INSERT INTO wechat_trade_notice(
   notice_key,app_id,event_type,event_created_at,payload,order_id,state,observation,processed_at)
   VALUES($1,$2,'trade_manage_order_settlement',now(),'{}',$3,'observed',$4,now()-$5*interval '1 second')`,
   [randomBytes(32).toString('hex'),appId,sale.order.id,observation,seconds]);
 await pool.query(`INSERT INTO commerce_wechat_receipt_observation(order_id,shipment_id,payment_inbox_id,query_id,query_started_at,
  platform_order_state,in_complaint,observed_at,version,watch_state,watch_next_attempt_at)
  SELECT order_id,id,$2,gen_random_uuid(),now()-interval '5 seconds',4,false,now()-interval '5 seconds',1,'complete',null
  FROM commerce_shipment WHERE order_id=$1`,[sale.order.id,sale.payment]);
 await notice(4,{platformOrderState:4,inComplaint:true});
 await notice(3,{platformOrderState:4,superseded:true,supersededInComplaint:false});
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({issue:'ON_HOLD',submissions:0});
 expect((await sale.detail()).order.disputed).toBe(true);
 expect(f.submitted).toHaveLength(0);
 await notice(1,{platformOrderState:4,inComplaint:false});
 expect((await sale.detail()).order.disputed).toBe(false);
 await sale.ready();await f.worker.runOne();
 expect(f.submitted).toHaveLength(1);
 await sale.ready();await f.worker.runOne();
 expect((await sale.detail()).order.profitSharing).toMatchObject({state:'paid',netCents:8046});
});
it('profit sharing locks the actual officer, requires consent, separates 30/3/27 and books a single verified receipt',async()=>{
 const f=await profitFixture(),sale=await f.next(100);
 await f.worker.runOne();expect((await sale.read()).issue).toBe('AWAITING_CONSENT');
 await f.accept();await sale.ready();await f.worker.runOne();expect((await sale.read()).issue).toBe('IDENTITY_REQUIRED');
 await f.bind();await sale.request();await sale.ready();
 await Promise.all([f.worker.runOne(),f.worker.runOne()]);
 expect(f.submitted).toHaveLength(1);
 expect(f.submitted[0]).toMatchObject({receiverOpenid:f.openid,transactionId:sale.order.transactionId,amountCents:8019});
 expect((await sale.detail()).order).toMatchObject({paymentHeldCents:8910,settledCents:0,
  profitSharing:{state:'processing',grossCents:8910,taxCents:891,netCents:8019,paidAt:null}});
 expect(JSON.stringify(await sale.detail())).not.toContain(f.openid);
 await pool.query('UPDATE sharing_profit_order SET query_only=true WHERE order_id=$1',[sale.order.id]);
 expect((await sale.detail()).order).toMatchObject({paymentHeldCents:8910,settledCents:0,
  profitSharing:{state:'review',paidAt:null}});
 await expect(pool.query('UPDATE sharing_profit_order SET net_cents=42 WHERE order_id=$1',[sale.order.id])).rejects.toThrow('SHARING_PROFIT_LOCKED');
 await expect(pool.query('INSERT INTO sharing_settlement_allocation(line_id,order_id,amount_cents) VALUES(gen_random_uuid(),$1,8910)',[sale.order.id])).rejects.toThrow('SHARING_PROFIT_CONFLICT');
 await sale.ready();await Promise.all([f.worker.runOne(),f.worker.runOne()]);
 expect(f.queried).toHaveLength(1);
 expect((await sale.detail()).order).toMatchObject({settledCents:8910,profitSharing:{state:'paid',paidAt:expect.any(Date)}});
 expect((await f.service.mine(f.member)).metrics).toMatchObject({settledTaxCents:891,settledNetCents:8019});
 const c=await pool.connect();
 try{
  const owner=await collectSharingPortableData(c,f.options,f.member);
  const buyerExport=await collectSharingPortableData(c,f.options,f.base.customer.memberId);
  expect(owner.profitOrders).toEqual([expect.objectContaining({order_id:sale.order.id,state:'paid',gross_cents:'8910',tax_cents:'891',net_cents:'8019'})]);
  expect(buyerExport.profitOrders).toEqual([]);
  expect(buyerExport.profitConfirmations).toEqual([]);
  const receipt=await sale.read();
  for(const secret of [f.openid,f.base.customer.memberId,receipt.id,receipt.receiver_sealed,receipt.provider_order_id,receipt.out_order_no,receipt.detail_id])
   expect(JSON.stringify(owner.profitOrders)).not.toContain(secret);
 }finally{c.release();}
 await expect(pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[f.base.order.id,f.terms.effectiveOn])).rejects.toThrow('SHARING_ROUTE_INVALID');
});
it('profit sharing reconciles a lost response even across a refund, offsets only the cash and unfreezes a zero payout',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const sale=await f.next(),submit=f.channel.createProfitSharing;await sale.request();
 f.channel.createProfitSharing=async b=>{await submit(b);throw Error('lost');};
 await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect((await sale.read()).state).toBe('processing');
 await refund(sale.order,29800,sale.payment,{beforeApply:async()=>{
  await sale.ready();await f.worker.runOne();
  expect((await sale.read()).state).toBe('paid');
 }});
 expect((await sale.detail()).order).toMatchObject({recoveryCashCents:8046,recoveryTaxCents:894});
 f.channel.createProfitSharing=submit;
 const second=await f.next();
 await f.worker.runOne();expect(f.submitted[1]).toMatchObject({amountCents:0,receiverOpenid:null,outOrderNo:expect.stringMatching(/^UF/)});
 await second.ready();await f.worker.runOne();
 expect((await second.detail()).order).toMatchObject({profitSharing:{state:'closed',offsetCents:8046,netCents:0,paidAt:null}});
 const closed=await second.read();
 const closedDay=new Date(Date.now()+8*3600_000).toISOString().slice(0,10);
 expect((await pool.query("SELECT event FROM sharing_profit_event WHERE order_id=$1 AND event=$2 AND evidence_sha256=$3",
   [second.order.id,'UNFREEZE_DAY:'+closedDay,closed.result_sha256])).rowCount).toBe(1);
 expect((await sale.detail()).order).toMatchObject({recoveryCashCents:0,recoveryTaxCents:894,recoveredCents:8046});
 expect((await sale.detail()).items.some((i:any)=>i.kind==='offset_record')).toBe(true);
 expect((await pool.query('SELECT * FROM sharing_recovery WHERE order_id=$1',[sale.order.id])).rowCount).toBe(1);
});
it('profit sharing blocks low balances, reprices after refunds before dispatch and reuses the original number only after verified absence',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const sale=await f.next();await sale.request();
 const balance=f.channel.queryProfitSharingAmount;
 f.channel.queryProfitSharingAmount=async()=>({unsplitCents:100,rawSha256:'a'.repeat(64)});
 await f.worker.runOne();expect((await sale.read()).issue).toBe('INSUFFICIENT_UNSPLIT');
 f.channel.queryProfitSharingAmount=async b=>{await refund(sale.order,10000,sale.payment);return balance(b);};
 await sale.ready();await f.worker.runOne();expect(f.submitted).toHaveLength(0);
 f.channel.queryProfitSharingAmount=balance;
 const create=f.channel.createProfitSharing;
 f.channel.createProfitSharing=async b=>{await create(b);throw Error('timeout');};
 await sale.ready();await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect(f.submitted[0]?.amountCents).toBe(5346);
 f.channel.createProfitSharing=create;
 const query=f.channel.queryProfitSharing;
 f.channel.queryProfitSharing=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_NOT_FOUND','not found',404);};
 await sale.ready();await f.worker.runOne();expect(f.submitted).toHaveLength(1);
 await sale.ready();await f.worker.runOne();expect(f.submitted[1]).toEqual(f.submitted[0]);
 f.channel.queryProfitSharing=async b=>({...await query(b),state:'CLOSED',failReason:'NO_RELATION'});
 await sale.ready();await f.worker.runOne();
 expect((await sale.detail()).order).toMatchObject({settledCents:0,profitSharing:{state:'review',paidAt:null}});
});
it('profit sharing closes a fully reversed empty source without inventing a provider receipt and escalates expired or rejected orders',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const sale=await f.next();
 // A shipping observation is a hold, never a replacement for a verified refund.
 await pool.query(`INSERT INTO commerce_wechat_receipt_observation(order_id,shipment_id,payment_inbox_id,query_id,query_started_at,
   platform_order_state,in_complaint,observed_at,version)
   SELECT order_id,id,$2,gen_random_uuid(),now(),5,false,now(),1 FROM commerce_shipment WHERE order_id=$1`,[sale.order.id,sale.payment]);
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'ON_HOLD',submissions:0});
 expect((await sale.detail()).order).toMatchObject({disputed:true,refundedMerchandiseCents:0});
 // A completed watch can still receive a later, separately verified trade observation.
 await pool.query('UPDATE commerce_wechat_receipt_observation SET platform_order_state=4,version=version+1 WHERE order_id=$1',[sale.order.id]);
 expect((await sale.detail()).order.disputed).toBe(false);
 await pool.query(`INSERT INTO wechat_trade_notice(notice_key,app_id,event_type,event_created_at,payload,order_id,state,observation,processed_at)
   VALUES($1,$2,'trade_manage_order_settlement',now(),'{}',$3,'observed','{"platformOrderState":5,"inComplaint":false}',now())`,
   [randomBytes(32).toString('hex'),appId,sale.order.id]);
 expect((await sale.detail()).order.disputed).toBe(true);
 await refund(sale.order,10000,sale.payment);
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'ON_HOLD',submissions:0});
 await refund(sale.order,19800,sale.payment);
 await sale.ready();
 f.channel.queryProfitSharingAmount=async()=>({unsplitCents:0,rawSha256:'a'.repeat(64)});
 await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'closed',provider_order_id:null,paid_at:null,submissions:0});
 expect(f.submitted).toEqual([]);
 const expired=await f.next(0,31*86400000);
 await expired.ready();await f.worker.runOne();
 expect(await expired.read()).toMatchObject({state:'expired',issue:'WINDOW_EXPIRED',submissions:0});
 const rejected=await f.next();await rejected.request();
 f.channel.queryProfitSharingAmount=async()=>({unsplitCents:28000,rawSha256:'a'.repeat(64)});
 f.channel.addProfitSharingReceiver=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_REJECTED','invalid',409);};
 await rejected.ready();await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
 expect(await rejected.read()).toMatchObject({state:'review',submissions:0});
 expect(f.submitted).toEqual([]);
 expect((await f.finance.orderDetail(manager.memberId,rejected.order.id,true)).order.profitSharing).toMatchObject({canRetry:true});
 expect((await rejected.detail()).order.profitSharing).not.toHaveProperty('canRetry');
 const input={orderId:rejected.order.id,confirmed:true};
 await expect(f.finance.command(f.member,randomUUID(),'retry_profit',input)).rejects.toThrow();
 const key=randomUUID();
 await f.finance.command(manager.memberId,key,'retry_profit',input);
 await f.finance.command(manager.memberId,key,'retry_profit',input);
 expect(await rejected.read()).toMatchObject({state:'waiting',submissions:0});
 await expect(f.finance.command(manager.memberId,randomUUID(),'retry_profit',input)).rejects.toThrow();
 await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
 expect((await rejected.read()).state).toBe('review');

});
it('profit sharing retains the original consent date and reconciles successive sub-yuan refunds to the 27% entitlement',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();const sale=await f.next();await sale.request();
 f.options.wechatProfitSharing.effectiveOn='2026-02-01';
 await sale.ready();await f.worker.runOne();await sale.ready();await f.worker.runOne();
 expect((await sale.read()).state).toBe('paid');
 await refund(sale.order,9,sale.payment);
 expect((await sale.detail()).order).toMatchObject({recoveryCashCents:2,recoveryTaxCents:1,outstandingRecoveryCents:3});
 await refund(sale.order,1,sale.payment);
 expect((await sale.detail()).order).toMatchObject({recoveryCashCents:3,recoveryTaxCents:0,outstandingRecoveryCents:3});
});
it('profit sharing isolates uncertain offsets across subsequent orders, queried receipts and independent finance commands',async()=>{
 const f=await profitFixture();await f.bind();await f.accept();
 const first=await f.next();await first.request();await first.ready();await f.worker.runOne();await first.ready();await f.worker.runOne();
 await refund(first.order,10000,first.payment);
 const second=await f.next();await second.request();await second.ready();await f.worker.runOne();
 expect(await second.read()).toMatchObject({state:'processing',net_cents:'5346',offset_cents:'2700'});
 const query=f.channel.queryProfitSharing;
 f.channel.queryProfitSharing=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_INVALID','mismatch',422);};
 await second.ready();await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
 expect(await second.read()).toMatchObject({state:'processing',query_only:true});
 await expect(f.finance.command(manager.memberId,randomUUID(),'record_recovery',{orderId:first.order.id,amountCents:2700,
   receivedCents:2700,taxAdjustmentCents:0,receivedConfirmed:true,note:'合成外部已收',reference:randomUUID()})).rejects.toMatchObject({code:'SHARING_WIRE_ACTIVE'});
 const third=await f.next();await third.request();await third.ready();await f.worker.runOne();
 expect(await third.read()).toMatchObject({state:'processing',net_cents:'8046',offset_cents:'0'});
 f.channel.queryProfitSharing=query;
 await second.ready();await f.worker.runOne();await third.ready();await f.worker.runOne();
 expect((await first.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:2700,recoveryTaxCents:300});
 const sql=(await readFile('scripts/audit-sharing-profit.sql','utf8')).replace(/^\\set ON_ERROR_STOP on$/m,'');
 const result=await pool.query(sql);
 expect(Array.isArray(result)&&result.filter(r=>r.command==='SELECT').map(r=>r.rows)).toContainEqual([{discrepancies:'0'}]);
 const recovery=Array.isArray(result)&&result.flatMap(r=>r.rows as Record<string,unknown>[]).find(r=>r.recovery_route==='wechat_profit');
 expect(recovery&&Number(recovery.outstanding_tax_cents)).toBeGreaterThanOrEqual(300);
 expect(recovery).toMatchObject({recovery_gaps:'0'});
});

it('audits historical cutover in cents without treating queued, disputed or reserved sources as new payouts',async()=>{
 const sql=(await readFile('scripts/audit-sharing-profit.sql','utf8')).replace(/^\\set ON_ERROR_STOP on$/m,'');
 expect(sql).toContain('REPEATABLE READ READ ONLY');
 async function audit(){
  const result=await pool.query(sql);
  if(!Array.isArray(result))throw new Error('Expected read-only reports');
  const rows=result.filter(r=>r.command==='SELECT').flatMap(r=>r.rows as Record<string,unknown>[]);
  const historical=rows.filter(r=>r.historical_stage);
  expect(historical.some(r=>r.historical_stage==='all_historical')).toBe(true);
  for(const row of historical){
   expect(Number(row.simulated_beneficiaries)).toBeLessThanOrEqual(Number(row.simulated_orders));
   expect(Number(row.largest_simulated_order_cents)).toBeLessThanOrEqual(Number(row.largest_simulated_beneficiary_cents));
   expect(Number(row.largest_simulated_beneficiary_cents)).toBeLessThanOrEqual(Number(row.simulated_net_before_offsets_cents));
   if(row.historical_stage!=='released'&&row.historical_stage!=='all_historical')expect(Number(row.matured_unrouted_orders)).toBe(0);
   expect(Number(row.unpaid_gross_cents)).toBe(Number(row.unreleased_gross_cents)+Number(row.reserved_gross_cents)+Number(row.released_unreserved_gross_cents));
   expect(Number(row.simulated_gross_cents)).toBe(Number(row.simulated_net_before_offsets_cents)+Number(row.simulated_reserve_cents));
  }
  return {rows,amount:(key:string,stage='all_historical')=>Number(historical.find(r=>r.historical_stage===stage)?.[key]??0)};
 }
 const before=await audit();
 const one=await paidReferralFixture(50),two=await paidReferralFixture(50);
 const pending=await seedOrder(one.customer,false,true);
 const report=await audit();
 expect(report.amount('pending_checkout_cents')-before.amount('pending_checkout_cents')).toBe(29800);
 expect(report.amount('unpaid_gross_cents')-before.amount('unpaid_gross_cents')).toBe(17850);
 expect(report.amount('identity_review_gross_cents')-before.amount('identity_review_gross_cents')).toBe(17850);
 expect(report.amount('unreleased_gross_cents')-before.amount('unreleased_gross_cents')).toBe(17850);
 // Each order rounds 29750 * 27% to 8033. Rounding the combined basis would lose a cent.
 expect(report.amount('simulated_net_before_offsets_cents','awaiting_shipment')-
  before.amount('simulated_net_before_offsets_cents','awaiting_shipment')).toBe(16066);
 expect(report.amount('simulated_reserve_cents')-before.amount('simulated_reserve_cents')).toBe(1784);
 expect(report.amount('simulated_beneficiaries')-before.amount('simulated_beneficiaries')).toBe(2);
 expect(report.amount('largest_simulated_order_cents')).toBeGreaterThanOrEqual(8033);
 expect(report.amount('matured_unrouted_orders')).toBe(before.amount('matured_unrouted_orders'));
 const openid='audit-'+randomUUID();
 await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
  VALUES($1,'wechat_miniprogram',$2,$3,'wechat')`,[one.seller.memberId,appId,openid]);
 await refund(one.order,1000,one.payment,{paid:29750,returned:1000,beforeApply:async()=>{
  const dispute=await audit();
  expect(dispute.amount('unpaid_gross_cents','disputed')-before.amount('unpaid_gross_cents','disputed')).toBe(8925);
  expect(dispute.amount('identity_review_gross_cents')-before.amount('identity_review_gross_cents')).toBe(8925);
  expect(dispute.amount('simulated_net_before_offsets_cents')-before.amount('simulated_net_before_offsets_cents')).toBe(8033);
 }});
 await ship(one.order,true,false);
 await ship(two.order,true);await releaseSharingCommissions(pool);
 await pool.query(`WITH batch AS (INSERT INTO sharing_settlement_batch(period,cutoff_at,created_by) VALUES('1998-08',now(),$1) RETURNING id),
   line AS (INSERT INTO sharing_settlement_line(batch_id,member_id,gross_cents) SELECT id,$2,8925 FROM batch RETURNING id)
  INSERT INTO sharing_settlement_allocation(line_id,order_id,amount_cents) SELECT id,$3,8925 FROM line`,
  [manager.memberId,two.seller.memberId,two.order.id]);
 const held=await audit();
 expect(held.amount('reserved_gross_cents')-before.amount('reserved_gross_cents')).toBe(8925);
 expect(held.amount('simulated_net_before_offsets_cents','monthly_reserved')).toBe(0);
 expect(held.amount('unpaid_gross_cents','awaiting_receipt')-before.amount('unpaid_gross_cents','awaiting_receipt')).toBe(8625);
 expect(held.amount('simulated_net_before_offsets_cents','awaiting_receipt')-before.amount('simulated_net_before_offsets_cents','awaiting_receipt')).toBe(7763);
 expect(held.amount('verified_unreserved_gross_cents')-before.amount('verified_unreserved_gross_cents')).toBe(8625);
 expect(held.rows.some(r=>r.legacy_line_state==='prepared')).toBe(true);
 expect(held.rows).toContainEqual({order_suffix:two.order.number.slice(-8),historical_unpaid_gross_cents:'8925',needs_separate_resolution:false});
 const current=await profitFixture();
 const oldOnly=await audit();
 const nearDeadline=await current.next(0,29*86400000);
 const due=await audit();
 expect(due.amount('unpaid_gross_cents')).toBe(oldOnly.amount('unpaid_gross_cents'));
 expect(due.rows.some(r=>r.state==='waiting'&&Number(r.due_soon)>=1)).toBe(true);
 expect(due.rows.some(r=>r.order_suffix===nearDeadline.order.number.slice(-8)&&r.deadline)).toBe(true);
 for(const value of [openid,one.seller.memberId,one.customer.memberId,one.order.number,two.order.number,pending.number,one.order.transactionId])
  expect(JSON.stringify(held.rows)).not.toContain(value);
});

// The synthetic prepay must actually have been dispatched before cutover.
// A plain order age, paid timestamp or merchant-provided order ID is insufficient.
async function walletFixture(){
 const f=await profitFixture();
 await f.bind();
 const identity=(await pool.query("SELECT id FROM wechat_identity WHERE member_id=$1 AND adapter='wechat'",[f.member])).rows[0];
 const principal='wechat_miniprogram:'+identity.id;
 const seed=async()=>{
  const order=await seedOrder(f.base.customer,false,true,undefined,true,1,95000);
  await pool.query(`UPDATE commerce_payment_attempt SET state='unknown',request_lease_token=gen_random_uuid(),
   first_dispatch_started_at=$2 WHERE order_id=$1`,[order.id,new Date(+order.at+500)]);
  await pool.query("UPDATE commerce_payment_attempt SET state='prepay_ready',prepay_id=$2 WHERE order_id=$1",[order.id,'simulated_'+order.id]);
  const payment=await pay(order);
  const ready=()=>pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '1 hour' WHERE order_id=$1",[order.id]);
  const read=async()=> (await pool.query('SELECT * FROM sharing_profit_order WHERE order_id=$1',[order.id])).rows[0];
  const release=async()=>{await ship(order,true);await releaseSharingCommissions(pool);};
  return {order,payment,ready,read,release};
 };
 const sale=await seed();
 const options={...f.options,wechat:{...f.options.wechat,appId},commerce:{...f.options.commerce,
   simulatedPayment:{appId,merchantId,channelUrl:'http://127.0.0.1:39123'}},
  wechatOfficerTransfer:{cutoff:new Date().toISOString(),enabled:true,perBillCents:20000,dailyCents:5000000,perUserDailyCents:200000}};
 const service=new SharingOfficerService(pool,authority,options);
 const accept=async()=>{
  const d=(await service.mine(f.member)).profitAgreement!;
  expect(d.version).toBe('V2.0.5');
  await service.memberCommand(f.member,randomUUID(),'confirm_profit',{agreement:{version:d.version,digest:d.digest,effectiveOn:d.effectiveOn,accepted:true}});
 };
 const submitted:OfficerTransferBinding[]=[],query:OfficerTransferBinding[]=[];
 const states=new Map<string,OfficerTransferResult>();
 const channel:WechatOfficerTransferClient={
  async createOfficerTransfer(b){
   submitted.push(b);
   const receipt=states.get(b.outBillNo)??{providerBillNo:'WX'+b.outBillNo,state:'WAIT_USER_CONFIRM',
    failReason:null,createdAt:new Date().toISOString(),updatedAt:null,rawSha256:'b'.repeat(64),packageInfo:null};
   states.set(b.outBillNo,receipt);return {...receipt,packageInfo:'only-the-payee-may-see-this'};
  },
  async queryOfficerTransfer(b){
   query.push(b);
   const r=states.get(b.outBillNo);
   if(!r)throw new DomainError('WECHAT_OFFICER_TRANSFER_NOT_FOUND','查无',404);
   return {...r,updatedAt:r.updatedAt??r.createdAt};
  }
 };
 const profile={appId,merchantId};
 const gateway={channel,notifyUrl:'https://synthetic.invalid/v1/payments/wechat/transfer-callback',authorize:()=>{}};
 const stage=()=>stageHistoricalTransfers(pool,options,profile,gateway);
 const worker=new SharingProfitWorker(pool,options,profile,f.channel,gateway);
 const inbox=new OfficerTransferInbox(pool,options,profile,channel,{apiV3Key,publicKeys:binding.platformKeys});
 const run=async(target=sale)=>{await target.ready();expect(await worker.runOne()).toBe(true);};
 const finish=(b:OfficerTransferBinding,state:'SUCCESS'|'CANCELLED'|'FAIL'='SUCCESS')=>{
  const result=states.get(b.outBillNo)!;
  result.state=state; result.updatedAt=new Date().toISOString();return result;
 };
 return {f,sale,seed,stage,options,worker,gateway,channel,submitted,query,inbox,service,accept,principal,finish,run};
}
it('routes only verified pre-cutover unpaid orders and waits for release, V2.0.5 and the actual recipient before booking a signed original',async()=>{
 const w=await walletFixture(),{f,sale,options,inbox}=w;
 await f.accept();
 const cutoff=options.wechatOfficerTransfer.cutoff;
 options.wechatOfficerTransfer.cutoff=new Date(+sale.order.at+250).toISOString();
 await w.stage();expect(await sale.read()).toBeUndefined();
 options.wechatOfficerTransfer.cutoff=cutoff;
 expect(await w.stage()).toBeGreaterThan(0);expect(await w.stage()).toBe(0);
 expect(await sale.read()).toMatchObject({state:'waiting',channel:'merchant_transfer',agreement_version:'V2.0.5',freeze_days:null});
 await expect(pool.query("UPDATE sharing_profit_order SET channel='profit_sharing' WHERE order_id=$1",[sale.order.id])).rejects.toThrow('SHARING_PROFIT_LOCKED');
 await w.run();expect((await sale.read()).issue).toBe('AWAITING_RELEASE');
 await sale.release();await w.run();expect((await sale.read()).issue).toBe('AWAITING_CONSENT');
 await w.accept();
 options.wechatOfficerTransfer.perBillCents=8045;
 await w.run();expect((await sale.read()).issue).toBe('LIMIT_EXCEEDED');
 expect((await new SharingOfficerFinance(w.service).orderDetail(f.member,sale.order.id)).order.profitSharing?.state).toBe('review');
 options.wechatOfficerTransfer.perBillCents=20000;
 await w.run();
 const row=await sale.read();
 expect(row).toMatchObject({state:'processing',transfer_state:'WAIT_USER_CONFIRM',gross_cents:'8940',tax_cents:'894',net_cents:'8046'});
 expect(row.package_sealed).not.toContain('only-the-payee');expect(row.receiver_sealed).not.toContain(f.openid);
 expect(w.submitted).toHaveLength(1);expect(w.submitted[0]).toMatchObject({payeeOpenid:f.openid,amountCents:8046,outBillNo:expect.stringMatching(/^OF[a-f0-9]{30}$/)});
 expect(f.submitted).toHaveLength(0);
 expect((await w.service.mine(f.member)).awaitingTransferOrderId).toBe(sale.order.id);
 const detail=await new SharingOfficerFinance(w.service).orderDetail(f.member,sale.order.id);
 expect(detail).toMatchObject({order:{profitSharing:{state:'awaiting_confirmation',canConfirm:true}}});
 const channel=new WechatPayV3Client(merchantId,'ISOLATED_CERTIFICATE',platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
  binding.platformKeys,async()=>{throw Error('Unexpected payment channel call');},'http://127.0.0.1:39123');
 const api=await createApp({pool,config:options,storage:createApiGatewayStorage(options),
  paymentProtocol:{channel,inbox:payments,refundInbox:refunds,officerTransferInbox:inbox,
    paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
 try{
  const sessionToken=issueSessionToken({memberId:f.member,principalId:w.principal,adapter:'wechat',provider:'wechat_miniprogram',appId},options.sessionSecret);
  const url='/v1/me/sharing-officer/orders/'+sale.order.id+'/transfer-confirmation';
  expect((await api.inject({method:'GET',url,headers:auth(manager)})).statusCode).toBe(409);
  await expect(inbox.confirmation(f.member,'wechat_miniprogram:'+randomUUID(),sale.order.id)).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
  const confirmation=await api.inject({method:'GET',url,headers:auth({sessionToken})});
  expect(confirmation.headers['cache-control']).toContain('no-store');
  expect(confirmation.json()).toEqual({appId,mchId:merchantId,package:'only-the-payee-may-see-this'});
  const b=w.submitted[0]!,fact=w.finish(b);
  const message={mch_id:merchantId,out_bill_no:b.outBillNo,transfer_bill_no:fact.providerBillNo,
   transfer_amount:8046,openid:f.openid,create_time:fact.createdAt,update_time:fact.updatedAt,state:'SUCCESS'};
  const notice=(payload:unknown,eventId:string)=>signedFact(payload,'MCHTRANSFER.BILL.FINISHED',eventId,'mch_payment');
  const deliver=(r:ReturnType<typeof signedFact>)=>api.inject({method:'POST',url:'/v1/payments/wechat/transfer-callback',
   headers:{...r.headers,'content-type':'application/json'},payload:r.rawBody});
  expect((await deliver(notice({...message,transfer_amount:8045},randomUUID()))).statusCode).toBe(422);
  const original=notice(message,randomUUID());
  expect((await deliver(original)).statusCode).toBe(204);
  expect((await deliver(original)).statusCode).toBe(204);
  expect((await sale.read()).state).toBe('processing');
  expect((await api.inject({method:'GET',url,headers:auth({sessionToken})})).statusCode).toBe(409);
  options.wechatOfficerTransfer.enabled=false;
  await w.run();
  expect(await sale.read()).toMatchObject({state:'paid',transfer_state:'SUCCESS',package_sealed:null});
  expect((await deliver(original)).statusCode).toBe(204);
  expect((await pool.query("SELECT amount_cents FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[sale.order.id])).rows).toEqual([{amount_cents:'8940'}]);
  expect(w.submitted).toHaveLength(1);
  await refund(sale.order,1000,sale.payment);
  expect(Number((await pool.query('SELECT cash_due FROM sharing_recovery_balance WHERE order_id=$1',[sale.order.id])).rows[0].cash_due)).toBe(270);
 }finally{await api.close();}
});

it('recovers missing confirmation data only from the exact signed original, caps repeats, and never books a cancellation',async()=>{
 const w=await walletFixture();
 await w.stage();await w.sale.release();await w.accept();
 const post=w.channel.createOfficerTransfer;
 w.channel.createOfficerTransfer=async b=>{await post(b);throw Error('lost POST');};
 await expect(w.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect(await w.sale.read()).toMatchObject({state:'processing',submissions:1,package_sealed:null});
 w.channel.createOfficerTransfer=post;
 await w.run();
 expect(w.submitted).toHaveLength(2);
 expect(w.submitted[1]).toMatchObject({...w.submitted[0],providerBillNo:'WX'+w.submitted[0]!.outBillNo});
 for(let i=0;i<14;i++)await w.run();
 expect(await w.sale.read()).toMatchObject({state:'processing',query_only:false,transfer_state:'WAIT_USER_CONFIRM',submissions:2});
 w.finish(w.submitted[0]!,'CANCELLED');
 await w.run();
 expect(await w.sale.read()).toMatchObject({state:'review',transfer_state:'CANCELLED',package_sealed:null,paid_at:null});
 expect((await pool.query("SELECT FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[w.sale.order.id])).rowCount).toBe(0);
 await expect(w.inbox.confirmation(w.f.member,w.principal,w.sale.order.id)).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
 expect(await w.stage()).toBe(0);
});
it('reserves personal quotas across pending confirmations, reconciles a late refund and closes a fully offset transfer without a wire',async()=>{
 const w=await walletFixture(),next=await w.seed(),third=await w.seed();
 await w.stage();await w.accept();
 for(const sale of [w.sale,next,third])await sale.release();
 w.options.wechatOfficerTransfer.perUserDailyCents=12000;
 await w.run();await w.run(next);
 expect(await next.read()).toMatchObject({issue:'DAILY_LIMIT',state:'waiting',submissions:0});
 w.options.wechatOfficerTransfer.perUserDailyCents=200000;
 await w.run(next);
 expect(w.submitted).toHaveLength(2);
 await refund(w.sale.order,29800,w.sale.payment);
 await expect(w.inbox.confirmation(w.f.member,w.principal,w.sale.order.id)).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
 w.finish(w.submitted[0]!);await w.run();
 w.finish(w.submitted[1]!);await w.run(next);
 await w.run(third);
 expect(await third.read()).toMatchObject({state:'closed',offset_cents:'8046',net_cents:'0',provider_order_id:null,submissions:0});
 expect(w.submitted).toHaveLength(2);
 expect((await pool.query("SELECT offset_cents FROM sharing_recovery WHERE order_id=$1",[w.sale.order.id])).rows).toEqual([{offset_cents:'8046'}]);
});
it('only retries signed absence using the original number and does not switch channels under lost authority or changed refunds',async()=>{
 const w=await walletFixture();
 await w.stage();await w.sale.release();await w.accept();
 const post=w.channel.createOfficerTransfer;
 w.channel.createOfficerTransfer=async b=>{w.submitted.push(b);throw Error('timeout');};
 await expect(w.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 await w.run();expect(w.submitted).toHaveLength(1);
 const authorize=w.gateway.authorize;
 w.gateway.authorize=()=>{throw Error('approval revoked');};
 await expect(w.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 w.gateway.authorize=authorize;
 await w.run();await expect(w.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect(w.submitted).toHaveLength(2);expect(w.submitted[1]).toEqual(w.submitted[0]);
 await refund(w.sale.order,1000,w.sale.payment);
 w.channel.createOfficerTransfer=post;
 await w.run();await w.run();
 expect(await w.sale.read()).toMatchObject({issue:'ORIGINAL_CHANGED_QUERY_ONLY',query_only:true,state:'processing'});
 expect(w.submitted).toHaveLength(2);expect(w.f.submitted).toHaveLength(0);
});

it.each(['SUCCESS','CANCELLED'] as const)('audits conflicting late notices after %s and only rechecks the original transfer',async initial=>{
 const w=await walletFixture();
 await w.stage();await w.sale.release();await w.accept();await w.run();
 const b=w.submitted[0]!,fact=w.finish(b,initial);
 await w.run();
 const terminal=await w.sale.read();
 expect(terminal.state).toBe(initial==='SUCCESS'?'paid':'review');
 w.options.wechatOfficerTransfer.enabled=false;
 w.gateway.authorize=()=>{throw Error('No submission permission');};
 const opposite=initial==='SUCCESS'?'FAIL':'SUCCESS';
 const message={mch_id:merchantId,out_bill_no:b.outBillNo,transfer_bill_no:fact.providerBillNo,
  transfer_amount:b.amountCents,openid:w.f.openid,create_time:fact.createdAt,update_time:fact.updatedAt,state:opposite};
 const notice=(payload:unknown,id:string=randomUUID())=>signedFact(payload,'MCHTRANSFER.BILL.FINISHED',id,'mch_payment');
 const receive=({rawBody,headers}:ReturnType<typeof signedFact>)=>w.inbox.receive(rawBody,headers);
 await expect(receive(notice({...message,transfer_amount:1}))).rejects.toMatchObject({code:'WECHAT_OFFICER_TRANSFER_INVALID'});
 await receive(notice({...message,state:initial}));
 expect(await w.worker.recheckTransferConflict()).toBe(false);
 const eventId=randomUUID(),late=notice(message,eventId);
 await Promise.all([receive(late),receive(late),receive(notice(message))]);
 await expect(receive(notice({...message,state:initial},eventId))).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
 expect((await pool.query('SELECT FROM sharing_officer_transfer_notice WHERE order_id=$1 AND state=$2',[w.sale.order.id,opposite])).rowCount).toBe(2);
 const before=w.query.length;
 w.finish(b,opposite);
 const claims=await Promise.all([w.worker.recheckTransferConflict(),w.worker.recheckTransferConflict()]);
 expect(claims.filter(Boolean)).toHaveLength(1);
 expect(await w.worker.recheckTransferConflict()).toBe(false);
 expect(w.query.slice(before)).toEqual([{...b,providerBillNo:fact.providerBillNo}]);
 expect(w.submitted).toHaveLength(1);
 expect(await w.sale.read()).toEqual(terminal);
 const events=(await pool.query(`SELECT event,evidence_sha256 FROM sharing_profit_event
   WHERE order_id=$1 AND starts_with(event,'TRANSFER_') ORDER BY id`,[w.sale.order.id])).rows;
 expect(events.filter(e=>e.event==='TRANSFER_NOTICE_CONFLICT')).toEqual([{event:'TRANSFER_NOTICE_CONFLICT',evidence_sha256:expect.stringMatching(/^[a-f0-9]{64}$/)}]);
 expect(events.at(-1)).toEqual({event:'TRANSFER_CONFLICT_RESULT_'+opposite,evidence_sha256:fact.rawSha256});
 expect((await pool.query("SELECT FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[w.sale.order.id])).rowCount).toBe(initial==='SUCCESS'?1:0);
 const audit=await pool.query((await readFile('scripts/audit-sharing-profit.sql','utf8')).replace(/^\\set ON_ERROR_STOP on$/m,''));
 const row=Array.isArray(audit)&&audit.flatMap(r=>r.rows).find(r=>r.order_suffix===w.sale.order.number.slice(-8)&&r.conflicting_notices);
 expect(row).toMatchObject({transfer_state:initial,conflicting_notices:opposite,conflict_check:'TRANSFER_CONFLICT_RESULT_'+opposite,query_window_elapsed:false});
 for(const field of [b.outBillNo,b.payeeOpenid,fact.providerBillNo,w.sale.order.number,late.rawBody.toString()])expect(JSON.stringify(row)).not.toContain(field);
});

it('keeps a rejected original in review when a late success notice is followed by a failed query',async()=>{
 const w=await walletFixture();
 await w.stage();await w.sale.release();await w.accept();
 const post=w.channel.createOfficerTransfer;
 w.channel.createOfficerTransfer=async b=>{await post(b);throw new DomainError('WECHAT_OFFICER_TRANSFER_REJECTED','拒绝',409);};
 await w.run();
 const b=w.submitted[0]!,fact=w.finish(b);
 const terminal=await w.sale.read();
 expect(terminal).toMatchObject({state:'review',provider_order_id:null,transfer_state:null,submissions:1});
 const notice=signedFact({mch_id:merchantId,out_bill_no:b.outBillNo,transfer_bill_no:fact.providerBillNo,
  transfer_amount:b.amountCents,openid:w.f.openid,create_time:fact.createdAt,update_time:fact.updatedAt,state:'SUCCESS'},
  'MCHTRANSFER.BILL.FINISHED',randomUUID(),'mch_payment');
 await w.inbox.receive(notice.rawBody,notice.headers);
 w.channel.queryOfficerTransfer=async binding=>{w.query.push(binding);throw Error(binding.payeeOpenid);};
 await expect(w.worker.recheckTransferConflict()).rejects.toThrow(/^SHARING_TRANSFER_CONFLICT_UNAVAILABLE$/);
 await w.inbox.receive(notice.rawBody,notice.headers);
 expect(await w.worker.recheckTransferConflict()).toBe(false);
 expect(w.query).toEqual([{...b,providerBillNo:fact.providerBillNo}]);
 expect((await pool.query(`SELECT event,evidence_sha256 FROM sharing_profit_event WHERE order_id=$1
   ORDER BY id DESC LIMIT 1`,[w.sale.order.id])).rows).toEqual([{event:'TRANSFER_CONFLICT_UNAVAILABLE',evidence_sha256:null}]);
 expect(w.submitted).toHaveLength(1);
 expect(await w.sale.read()).toEqual(terminal);
 expect((await pool.query("SELECT FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[w.sale.order.id])).rowCount).toBe(0);
});

async function memberProfitFixture(){
 const f=await profitFixture();
 await f.bind();
 const identity=(await pool.query("SELECT id FROM wechat_identity WHERE member_id=$1 AND adapter='wechat'",[f.member])).rows[0];
 const principal='wechat_miniprogram:'+identity.id;
 const options={...f.options,wechat:{...f.options.wechat,appId},commerce:{...f.options.commerce,
  simulatedPayment:{appId,merchantId,channelUrl:'http://127.0.0.1:39123'}}};
 let approved=true;
 const service=new SharingOfficerService(pool,authority,options,()=>{if(!approved)throw new Error('revoked');});
 const finance=new SharingOfficerFinance(service);
 const request=(orderId:string,key:string=randomUUID())=>service.memberCommand(f.member,key,'request_profit',{orderId},principal);
 const detail=(orderId:string)=>finance.orderDetail(f.member,orderId,false,{},principal);
 return {f,options,service,finance,principal,request,detail,grant:(allowed:boolean)=>{approved=allowed;}};
}

it('only lets the signed-in beneficiary wake a released split once, without any approval, payout or stale replay',async()=>{
 const {f,principal,options,service}=await memberProfitFixture();
 const sale=await f.next(100),orderId=sale.order.id;
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'AWAITING_CONSENT',submissions:0});
 const channel=new WechatPayV3Client(merchantId,'ISOLATED_CERTIFICATE',platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
  binding.platformKeys,async()=>{throw Error('Unexpected payment channel call');},'http://127.0.0.1:39123');
 const api=await createApp({pool,config:options,storage:createApiGatewayStorage(options),
  paymentProtocol:{channel,inbox:payments,refundInbox:refunds,paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
 try{
  const owner={sessionToken:issueSessionToken({memberId:f.member,principalId:principal,adapter:'wechat',provider:'wechat_miniprogram',appId},options.sessionSecret)};
  const detail=(who=owner,scope='me')=>api.inject({method:'GET',url:'/v1/'+scope+'/sharing-officer/orders/'+orderId,headers:auth(who)});
  const send=(key:string=randomUUID(),input:Record<string,unknown>={orderId},who=owner,scope='me')=>
   api.inject({method:'POST',url:'/v1/'+scope+'/sharing-officer/commands',headers:{...auth(who),'idempotency-key':key},
    payload:{action:'request_profit',input}});
  expect((await expectOk(detail())).order.profitSharing.canRequest).toBe(false);
  expect((await send()).json().code).toBe('SHARING_PROFIT_REQUEST_UNAVAILABLE');
  await f.accept();
  const expectedDeadline=(await pool.query("SELECT verified_paid_at+interval '30 days'-interval '1 minute' AS deadline FROM commission_payment_inbox WHERE id=$1",[sale.payment])).rows[0].deadline.toISOString();
  expect((await expectOk(detail())).order.profitSharing).toMatchObject({canRequest:true,requested:false,requestDeadline:expectedDeadline});
  expect((await expectOk(detail(manager,'management'))).order.profitSharing).not.toHaveProperty('canRequest');
  expect((await detail(manager)).statusCode).toBe(404);
  expect((await send(randomUUID(),{orderId},manager,'management')).statusCode).toBe(403);
  expect((await send(randomUUID(),{orderId},manager)).statusCode).toBe(409);
  expect((await send(randomUUID(),{orderId:f.base.order.id})).statusCode).toBe(409);
  for(const input of [{orderId,amountCents:1},{orderId,payeeOpenid:'foreign'},{orderId,memberId:manager.memberId},{orderId,confirmed:true},{}])
   expect((await send(randomUUID(),input)).statusCode).toBe(422);
  await expect(service.memberCommand(f.member,randomUUID(),'request_profit',{orderId},'wechat_miniprogram:'+randomUUID()))
   .rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
  const before=await sale.read(),key=randomUUID();
  const result={orderId,requested:true};
  expect(await Promise.all([expectOk(send(key)),expectOk(send(key))])).toEqual([result,result]);
  const after=await sale.read();
  expect(+after.next_at).toBeLessThan(+before.next_at);
  expect(after).toEqual({...before,next_at:after.next_at});
  expect((await pool.query('SELECT next_at<=clock_timestamp() AS due FROM sharing_profit_order WHERE order_id=$1',[orderId])).rows[0].due).toBe(true);
  expect(f.submitted).toHaveLength(0);
  const requested=(await expectOk(detail())).order.profitSharing;
  expect(requested).toMatchObject({canRequest:false,requested:true});
  expect(requested).not.toHaveProperty('requestDeadline');
  const management=(await expectOk(detail(manager,'management'))).order.profitSharing;
  expect(management).toMatchObject({requested:true});
  expect(management).not.toHaveProperty('requestDeadline');
  const list=(await service.orders(f.member,{id:orderId})).items[0]?.profitSharing;
  expect(list).toMatchObject({requested:true});
  expect(list).not.toHaveProperty('canRequest');
  expect((await send()).statusCode).toBe(409);
  expect((await send(key,{orderId:f.base.order.id})).json().code).toBe('IDEMPOTENCY_CONFLICT');
  expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id=$1 AND event='MEMBER_REQUESTED'",[orderId])).rowCount).toBe(1);
  expect((await pool.query("SELECT FROM audit_log WHERE action='sharing.request_profit' AND trace_id=$1 AND after_state->>'orderId'=$2",[key,orderId])).rowCount).toBe(1);
  // Prior scenarios in this shared disposable database may have older due work.
  await sale.ready();await f.worker.runOne();
  expect(f.submitted).toHaveLength(1);
  expect(f.submitted[0]).toMatchObject({amountCents:8019,receiverOpenid:f.openid});
  expect((await send()).statusCode).toBe(409);
  await sale.ready();await f.worker.runOne();
  expect((await expectOk(detail())).order.profitSharing).toMatchObject({state:'paid',canRequest:false});
  expect(await expectOk(send(key))).toEqual(result);
  expect(f.submitted).toHaveLength(1);
 }finally{await api.close();}
});

it('rechecks live release, refund, lease, authority and channel holds before advancing a personal split',async()=>{
 const {f,options,request,detail,grant}=await memberProfitFixture();
 await f.accept();
 const sale=await f.next(),orderId=sale.order.id;
 const unavailable=async()=>{
  expect(await detail(orderId)).toMatchObject({order:{profitSharing:{canRequest:false}}});
  await expect(request(orderId)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 };
 const ready=async()=>expect(await detail(orderId)).toMatchObject({order:{profitSharing:{canRequest:true}}});
 await ready();
 grant(false);await unavailable();grant(true);
 options.wechatProfitSharingEnabled=false;await unavailable();options.wechatProfitSharingEnabled=true;
 await pool.query("UPDATE sharing_profit_order SET lease=gen_random_uuid(),next_at=now()+interval '2 minutes' WHERE order_id=$1",[orderId]);
 const locked=await sale.read();await unavailable();expect(await sale.read()).toEqual(locked);
 await pool.query('UPDATE sharing_profit_order SET lease=NULL WHERE order_id=$1',[orderId]);
 await refund(sale.order,1000,sale.payment,{beforeApply:unavailable});await ready();
 const outcomes=await Promise.allSettled([request(orderId),request(orderId)]);
 expect(outcomes.filter(item=>item.status==='fulfilled')).toHaveLength(1);
 expect(outcomes.find(item=>item.status==='rejected')).toMatchObject({reason:{code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'}});
 await unavailable();
 await sale.ready();await f.worker.runOne();await sale.ready();await f.worker.runOne();
 expect(f.submitted[0]?.amountCents).toBe(7776);
 await refund(sale.order,28800,sale.payment);
 const fullOffset=await f.next(1200);
 expect(await detail(fullOffset.order.id)).toMatchObject({order:{profitSharing:{canRequest:false}}});
 await expect(request(fullOffset.order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 await fullOffset.ready();await f.worker.runOne();
 expect(f.submitted[1]).toMatchObject({amountCents:0,receiverOpenid:null});
 await fullOffset.ready();await f.worker.runOne();
 const another=await f.next();await another.request();
 f.channel.queryProfitSharingAmount=async()=>({unsplitCents:2,rawSha256:'d'.repeat(64)});
 await another.ready();await f.worker.runOne();
 const held=await another.read();expect(held.issue).toBe('INSUFFICIENT_UNSPLIT');
 await expect(request(another.order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect(await another.read()).toEqual(held);
});

it('requires a real receipt and an unambiguous payment-app identity even for a one-cent member request',async()=>{
 const {f,principal,options,request,detail}=await memberProfitFixture();
 await f.accept();
 const order=await seedOrder(f.base.customer,false,true,undefined,true,1,95000);
 await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[order.id,f.terms.effectiveOn]);
 await pay(order,undefined,29798);
 const unavailable=async()=>{
  expect(await detail(order.id)).toMatchObject({order:{profitSharing:{canRequest:false}}});
  await expect(request(order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 };
 await unavailable();
 await ship(order,true);
 expect(await detail(order.id)).toMatchObject({order:{profitSharing:{canRequest:true,requested:false,netCents:1}}});
 await releaseSharingCommissions(pool);
 expect(await detail(order.id)).toMatchObject({order:{profitSharing:{canRequest:true,netCents:1}}});
 const invalid=new SharingOfficerService(pool,authority,options);
 await expect(invalid.memberCommand(f.member,randomUUID(),'request_profit',{orderId:order.id},principal))
  .rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 options.commerce.simulatedPayment.merchantId='1000000001';await unavailable();
 options.commerce.simulatedPayment.merchantId=merchantId;
 const expired=await f.next(0,31*86400_000);
 await expect(request(expired.order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 await expired.ready();await f.worker.runOne();
 expect(await expired.read()).toMatchObject({state:'expired',submissions:0});
 await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
   VALUES($1,'wechat_miniprogram',$2,$3,'wechat')`,[f.member,appId,'other-'+randomUUID()]);
 await unavailable();
 expect(f.submitted).toHaveLength(0);
});


it('accepts a verified same-day receipt before ledger release and promptly requeues after the real release',async()=>{
 const {f,request,detail}=await memberProfitFixture();
 await f.accept();
 const order=await seedOrder(f.base.customer,false,true,undefined,true,1,95000);
 await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[order.id,f.terms.effectiveOn]);
 const payment=await pay(order);
 const read=async()=>(await pool.query('SELECT *,next_at<=clock_timestamp() AS due FROM sharing_profit_order WHERE order_id=$1',[order.id])).rows[0];
 expect((await detail(order.id)).order.profitSharing).toMatchObject({canRequest:false,requested:false});
 await ship(order,true);
 f.terms.freezeDays=28;
 const deadline=(await pool.query("SELECT verified_paid_at+interval '28 days'-interval '1 minute' AS deadline FROM commission_payment_inbox WHERE id=$1",[payment])).rows[0].deadline;
 expect((await detail(order.id)).order.profitSharing).toMatchObject({canRequest:true,requested:false,requestDeadline:deadline.toISOString()});
 expect(await request(order.id)).toEqual({orderId:order.id,requested:true});
 await pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '2 hours' WHERE order_id=$1",[order.id]);
 await f.worker.runOne();
 expect(await read()).toMatchObject({state:'waiting',issue:'AWAITING_RELEASE',submissions:0,lease:null,due:false});
 expect(f.submitted).toHaveLength(0);
 await releaseSharingCommissions(pool);
 expect(await read()).toMatchObject({state:'waiting',due:true,lease:null});
 // Give this already-due row priority over other tests' shared queue entries.
 await pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '2 hours' WHERE order_id=$1 AND next_at<=clock_timestamp()",[order.id]);
 await f.worker.runOne();
 expect(f.submitted).toEqual([expect.objectContaining({amountCents:8046,receiverOpenid:f.openid})]);
});

it('parks positive orders without bound requests and rechecks a changed payment-app identity before reservation',async()=>{
 const {f,request,detail}=await memberProfitFixture();
 await f.accept();
 const sale=await f.next(),orderId=sale.order.id;
 let reads=0;
 const balance=f.channel.queryProfitSharingAmount;
 f.channel.queryProfitSharingAmount=async input=>{reads++;return balance(input);};
 // Legacy schedule-only taps never authorized a transfer.
 await pool.query("INSERT INTO sharing_profit_event(order_id,event) VALUES($1,'MEMBER_REQUESTED')",[orderId]);
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'AWAITING_REQUEST',submissions:0,lease:null});
 await sale.ready();
 const parked=await sale.read();
 await f.worker.runOne();
 expect(await sale.read()).toEqual(parked);
 expect(reads).toBe(0);
 expect((await detail(orderId)).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 await request(orderId);
 const changed='changed-'+randomUUID();
 const add=f.channel.addProfitSharingReceiver;
 f.channel.addProfitSharingReceiver=async input=>{
  await pool.query("UPDATE wechat_identity SET openid=$1 WHERE member_id=$2 AND openid=$3",[changed,f.member,f.openid]);
  return add(input);
 };
 await sale.ready();await f.worker.runOne();
 expect(f.submitted).toEqual([]);
 expect(await sale.read()).toMatchObject({state:'waiting',submissions:0,lease:null});
 expect((await detail(orderId)).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 await sale.ready();await f.worker.runOne();
 expect(reads).toBe(1);
 expect(f.submitted).toEqual([]);
 await request(orderId);
 f.channel.addProfitSharingReceiver=async input=>{
  expect(input.receiverOpenid).toBe(changed);
  return {rawSha256:'a'.repeat(64)};
 };
 await sale.ready();await f.worker.runOne();
 expect(f.submitted).toEqual([expect.objectContaining({receiverOpenid:changed,amountCents:8046})]);
});

it('unfreezes a parked order after a full refund without requesting or paying personal cash',async()=>{
 const {f,request,detail}=await memberProfitFixture();
 await f.accept();
 const sale=await f.next(),orderId=sale.order.id;
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'AWAITING_REQUEST',submissions:0});
 await refund(sale.order,29800,sale.payment);
 await expect(request(orderId)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect((await detail(orderId)).order.profitSharing).toMatchObject({canRequest:false,requested:false});
 f.channel.queryProfitSharingAmount=async()=>({unsplitCents:0,rawSha256:'e'.repeat(64)});
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'closed',provider_order_id:null,submissions:0,paid_at:null});
 expect(f.submitted).toHaveLength(0);
});

it.each(['none','balance','read_timeout','receiver_timeout','finance'])('requires a new personal request after an effective transfer even if the order returns to the original officer (prior failure %s)',async failure=>{
 const {f,request,detail,service}=await memberProfitFixture();
 await f.accept();await grantTransferAccess(manager.memberId);
 const sale=await f.next(),orderId=sale.order.id,originalKey=randomUUID();
 await request(orderId,originalKey);
 if(failure!=='none'){
  const read=f.channel.queryProfitSharingAmount,bind=f.channel.addProfitSharingReceiver;
  const timeout=async()=>{throw Error('preflight timeout');};
  if(failure==='balance')f.channel.queryProfitSharingAmount=async()=>({unsplitCents:1,rawSha256:'c'.repeat(64)});
  if(failure==='read_timeout')f.channel.queryProfitSharingAmount=timeout;
  if(failure==='receiver_timeout')f.channel.addProfitSharingReceiver=timeout;
  if(failure==='finance')f.channel.addProfitSharingReceiver=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_REJECTED','invalid',409);};
  await sale.ready();
  if(failure==='balance')await f.worker.runOne();
  else await expect(f.worker.runOne()).rejects.toThrow(failure==='finance'?'SHARING_PROFIT_QUERY_ONLY':'SHARING_PROFIT_UNKNOWN');
  expect(await sale.read()).toMatchObject({issue:failure==='balance'?'INSUFFICIENT_UNSPLIT':failure==='finance'?'QUERY_ONLY':'UNKNOWN',
   state:failure==='finance'?'review':'waiting',submissions:0,started_at:null,out_order_no:null});
  if(failure==='finance'){
   await expect(request(orderId)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
   await f.finance.command(manager.memberId,randomUUID(),'retry_profit',{orderId,confirmed:true});
  }
  f.channel.queryProfitSharingAmount=read;f.channel.addProfitSharingReceiver=bind;
 }
 const recipient=await transferOfficer('分账转归接收',undefined,true);
 const identity=(await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
  VALUES($1,'wechat_miniprogram',$2,$3,'wechat') RETURNING id`,[recipient.memberId,appId,'moved-'+randomUUID()])).rows[0];
 const document=sharingProfitAgreement(f.terms.effectiveOn);
 await service.memberCommand(recipient.memberId,randomUUID(),'confirm_profit',{agreement:{
  version:document.version,digest:document.digest,effectiveOn:document.effectiveOn,accepted:true}});
 const move=async(memberId:string,recipientId:string)=>{
  const ids={memberId,buyerId:f.base.customer.memberId,recipientId};
  const current=await expectOk(customerOptions(manager,{section:'current',buyerId:ids.buyerId}));
  const {preview}=await expectOk(customerOptions(manager,{section:'preview',...ids}));
  expect(preview.transferCount).toBe(2);
  await expectOk(command(manager,'transfer_customer',{...ids,expectedVersion:current.customer.version,
   expectedControlVersion:current.customer.controlVersion,expectedOfficerVersion:2,expectedRecipientVersion:2,
   previewToken:preview.token,reason:'合成分账归属纠正',confirmed:true},true));
 };
 await move(f.member,recipient.memberId);
 await expect(request(orderId)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 const principal='wechat_miniprogram:'+identity.id;
 const moved=()=>f.finance.orderDetail(recipient.memberId,orderId,false,{},principal);
 expect((await moved()).order.profitSharing).toMatchObject({requested:false,canRequest:failure==='none'});
 if(failure!=='none'){
  const before=await sale.read();
  await expect(service.memberCommand(recipient.memberId,randomUUID(),'request_profit',{orderId},principal))
   .rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
  expect(await service.memberCommand(recipient.memberId,randomUUID(),'request_all_profit',{},principal))
   .toEqual({requested:false,requestedCount:0});
  expect(await sale.read()).toEqual(before);
 }
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'AWAITING_REQUEST',submissions:0});
 expect((await moved()).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 expect(f.submitted).toHaveLength(0);
 await move(recipient.memberId,f.member);
 expect(await request(orderId,originalKey)).toEqual({orderId,requested:true});
 expect((await detail(orderId)).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 await sale.ready();await f.worker.runOne();
 expect(f.submitted).toEqual([]);
 await request(orderId);
 const evidence=(await pool.query("SELECT evidence_sha256 AS digest FROM sharing_profit_event WHERE order_id=$1 AND event='MEMBER_REQUESTED'",[orderId])).rows;
 expect(evidence).toHaveLength(2);
 expect(evidence[0].digest).toMatch(/^[a-f0-9]{64}$/);
 expect(evidence[0].digest).not.toBe(evidence[1].digest);
 const projection=JSON.stringify(await detail(orderId));
 for(const forbidden of [f.openid,f.member,identity.id,evidence[0].digest,evidence[1].digest])expect(projection).not.toContain(forbidden);
 await sale.ready();await f.worker.runOne();
 expect(f.submitted).toEqual([expect.objectContaining({amountCents:8046,receiverOpenid:f.openid})]);
});

it('requests all eligible personal splits across the entire wallet and replays even an empty tap without touching later orders',async()=>{
 const {f,principal,options,service}=await memberProfitFixture();
 const channel=new WechatPayV3Client(merchantId,'ISOLATED_CERTIFICATE',platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
  binding.platformKeys,async()=>{throw Error('Unexpected payment channel call');},'http://127.0.0.1:39123');
 const api=await createApp({pool,config:options,storage:createApiGatewayStorage(options),
  paymentProtocol:{channel,inbox:payments,refundInbox:refunds,paymentNotifyUrl:'https://synthetic.invalid/payment',refundNotifyUrl:'https://synthetic.invalid/refund'}});
 try{
  const owner={sessionToken:issueSessionToken({memberId:f.member,principalId:principal,adapter:'wechat',provider:'wechat_miniprogram',appId},options.sessionSecret)};
  const wallet=()=>expectOk(api.inject({method:'GET',url:'/v1/me/sharing-officer',headers:auth(owner)}));
  const tap=(key:string=randomUUID(),input:Record<string,unknown>={},who=owner,scope='me')=>
   api.inject({method:'POST',url:'/v1/'+scope+'/sharing-officer/commands',headers:{...auth(who),'idempotency-key':key},
    payload:{action:'request_all_profit',input}});
  const empty={requested:false,requestedCount:0},emptyKey=randomUUID();
  const older=await f.next(500,29*86400_000),recent=await f.next();
  expect((await wallet()).claimableCount).toBe(0);
  expect(await expectOk(tap(emptyKey))).toEqual(empty);
  await f.accept();
  const leased=await f.next();
  await pool.query("UPDATE sharing_profit_order SET lease=gen_random_uuid(),next_at=now()+interval '90 seconds' WHERE order_id=$1",[leased.order.id]);
  const excluded=await leased.read();
  const pending=await seedOrder(f.base.customer,false,true,undefined,true,1,95000);
  await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[pending.id,f.terms.effectiveOn]);
  await pay(pending);
  expect((await wallet()).claimableCount).toBe(2);
  const page=await service.orders(f.member,{limit:'1',view:'timeline',month:new Date(Date.now()+28800000).toISOString().slice(0,7)});
  expect(page.items).toHaveLength(1);
  expect(await expectOk(tap(emptyKey))).toEqual(empty);
  expect((await wallet()).claimableCount).toBe(2);
  for(const input of [{orderId:older.order.id},{orderIds:[recent.order.id]},{amountCents:1},{memberId:manager.memberId},{payeeOpenid:'foreign'},{month:'2026-12'}])
   expect((await tap(randomUUID(),input)).statusCode).toBe(422);
  expect((await tap(randomUUID(),{},manager,'management')).statusCode).toBe(403);
  expect(await expectOk(tap(randomUUID(),{},manager))).toEqual(empty);
  expect((await service.mine(f.member,'wechat_miniprogram:'+randomUUID())).claimableCount).toBe(0);
  const key=randomUUID(),success={requested:true,requestedCount:2};
  expect(await Promise.all([expectOk(tap(key)),expectOk(tap(key))])).toEqual([success,success]);
  expect(await expectOk(tap())).toEqual(empty);
  expect(await service.commandStatus(f.member,key)).toEqual({state:'completed',result:success});
  expect((await wallet()).claimableCount).toBe(0);
  for(const sale of [older,recent]){
   expect((await sale.detail()).order.profitSharing).toMatchObject({requested:true,canRequest:false});
   expect(await sale.read()).toMatchObject({state:'waiting',lease:null,member_id:null,submissions:0,out_order_no:null});
  }
  expect(await leased.read()).toEqual(excluded);
  expect((await leased.detail()).order.profitSharing).toMatchObject({requested:false,canRequest:false});
  expect(f.submitted).toHaveLength(0);
  const rows=(await pool.query(`SELECT e.order_id,e.evidence_sha256 FROM sharing_profit_event e
    JOIN effective_commission_order_snapshot s USING(order_id) WHERE s.referrer_member_id=$1 AND e.event='MEMBER_REQUESTED'`,[f.member])).rows;
  expect(rows.map(row=>row.order_id).sort()).toEqual([older.order.id,recent.order.id].sort());
  for(const row of rows)expect(row.evidence_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect((await pool.query("SELECT FROM audit_log WHERE action='sharing.request_all_profit' AND trace_id=$1 AND after_state->>'requestedCount'='2'",[key])).rowCount).toBe(1);
  await ship(pending,true);
  expect((await wallet()).claimableCount).toBe(1);
  expect(await expectOk(tap(key))).toEqual(success);
  expect(await expectOk(tap(emptyKey))).toEqual(empty);
  expect((await wallet()).claimableCount).toBe(1);
  expect(await service.memberCommand(f.member,randomUUID(),'request_profit',{orderId:pending.id},principal)).toEqual({orderId:pending.id,requested:true});
  expect((await wallet()).claimableCount).toBe(0);
 }finally{await api.close();}
});

it('allocates one recovery once across a batch and serializes the same payee without postponing every sibling',async()=>{
 const {f,principal,service,request}=await memberProfitFixture();
 await f.accept();
 const paid=await f.next();
 await request(paid.order.id);await paid.ready();await f.worker.runOne();await paid.ready();await f.worker.runOne();
 await refund(paid.order,29800,paid.payment);
 const zero=await f.next(1000),second=await f.next(),third=await f.next();
 for(const [index,sale] of [zero,second,third].entries())await pool.query(
   "UPDATE sharing_profit_order SET next_at=now()-interval '3 hours'+$2*interval '1 second' WHERE order_id=$1",[sale.order.id,index]);
 const wallet=()=>service.mine(f.member,principal);
 const tap=()=>service.memberCommand(f.member,randomUUID(),'request_all_profit',{},principal);
 expect((await wallet()).claimableCount).toBe(2);
 expect(await Promise.all([tap(),tap()])).toEqual(expect.arrayContaining([{requested:true,requestedCount:2},{requested:false,requestedCount:0}]));
 expect((await wallet()).claimableCount).toBe(0);
 expect((await zero.detail()).order.profitSharing).toMatchObject({requested:false,canRequest:false});
 expect((await second.detail()).order.profitSharing).toMatchObject({requested:true});
 expect((await third.detail()).order.profitSharing).toMatchObject({requested:true});
 await f.worker.runOne();
 expect(await zero.read()).toMatchObject({state:'processing',net_cents:'0',offset_cents:'7776'});
 const untouched=await second.read();
 await zero.ready();await f.worker.runOne();
 expect(await zero.read()).toMatchObject({state:'closed',paid_at:null});
 expect(await second.read()).toEqual(untouched);
 await f.worker.runOne();
 expect(await second.read()).toMatchObject({state:'processing',net_cents:'7776',offset_cents:'270'});
 const stillDue=await third.read();
 const fourth=await f.next();
 expect((await wallet()).claimableCount).toBe(1);
 expect(await tap()).toEqual({requested:true,requestedCount:1});
 await second.ready();await f.worker.runOne();
 expect(await second.read()).toMatchObject({state:'paid'});
 expect(await third.read()).toEqual(stillDue);
 await f.worker.runOne();
 expect(await third.read()).toMatchObject({state:'processing',net_cents:'8046',offset_cents:'0'});
 await third.ready();await f.worker.runOne();
 await fourth.ready();await f.worker.runOne();await fourth.ready();await f.worker.runOne();
 expect(await fourth.read()).toMatchObject({state:'paid',net_cents:'8046',offset_cents:'0'});
 expect(f.submitted.map(row=>row.amountCents)).toEqual([8046,0,7776,8046,8046]);
 expect((await paid.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:8046});
});

it.each(['request_all_profit','request_all_earnings'])('never expands a batch while awaiting the finance lock, and rejects overlapping single or batch claims (%s)',async action=>{
 const {f,principal,service,request,detail}=await memberProfitFixture();
 await f.accept();
 const ready=await f.next();
 const pending=await seedOrder(f.base.customer,false,true,undefined,true,1,95000);
 await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[pending.id,f.terms.effectiveOn]);
 await pay(pending);
 const blocker=await pool.connect();
 const tap=()=>service.memberCommand(f.member,randomUUID(),action,{},principal);
 expect(await service.mine(f.member,principal)).toMatchObject({earningsClaimableCount:1,claimableCount:1});
 try{
  await blocker.query('BEGIN');
  await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('sharing-finance',0))");
  const waiting=tap();
  await expect.poll(async()=>Boolean((await blocker.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted AND pid<>pg_backend_pid()")).rowCount),{interval:5,timeout:500}).toBe(true);
  await ship(pending,true);
  await blocker.query('COMMIT');
  expect(await waiting).toEqual({requested:true,requestedCount:1});
 }finally{await blocker.query('ROLLBACK');blocker.release();}
 expect((await ready.detail()).order.profitSharing).toMatchObject({requested:true,canRequest:false});
 expect((await detail(pending.id)).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 const outcomes=await Promise.allSettled([tap(),request(pending.id)]);
 expect(outcomes.filter(result=>result.status==='fulfilled'&&(result.value as {requested:boolean}).requested)).toHaveLength(1);
 expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id=$1 AND event='MEMBER_REQUESTED'",[pending.id])).rowCount).toBe(1);
});

it('preserves original checkout and only amends the named unshipped split under an equivalent cutover timing policy',async()=>{
 const {f,request,detail,service,principal}=await memberProfitFixture();
 const policy=async(days:number,rate=3000)=>(await pool.query(`INSERT INTO sharing_policy(
   enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
   VALUES(true,'first',false,$1,$2,'合成收货衔接规则','ops:isolated-timing') RETURNING id,version`,[rate,days])).rows[0];
 const original=await policy(7);
 const paid=async(mark:boolean)=>{
  const order=await seedOrder(f.base.customer,false,true,undefined,true,1,110000);
  if(mark)await pool.query('INSERT INTO sharing_profit_order(order_id,effective_on,freeze_days) VALUES($1,$2,30)',[order.id,f.terms.effectiveOn]);
  await pay(order);
  return order;
 };
 const named=await paid(true),other=await paid(true),unmarked=await paid(false);
 const amendment=(id:string,target:string)=>pool.query(`INSERT INTO sharing_receipt_policy_change
  (order_id,original_policy_id,receipt_policy_id,approval_reference,created_principal)
  VALUES($1,$2,$3,'synthetic-owner-approval','ops:isolated-timing')`,[id,original.id,target]);
 const wrongRate=await policy(0,2700);
 await expect(amendment(named.id,wrongRate.id)).rejects.toThrow('SHARING_RECEIPT_POLICY_NOT_ELIGIBLE');
 const target=await policy(0);
 await expect(amendment(unmarked.id,target.id)).rejects.toThrow('SHARING_RECEIPT_POLICY_NOT_ELIGIBLE');
 await ship(other,true);
 await expect(amendment(other.id,target.id)).rejects.toThrow('SHARING_RECEIPT_POLICY_NOT_ELIGIBLE');
 await amendment(named.id,target.id);
 expect((await pool.query('SELECT sharing_policy_id FROM commission_order_snapshot WHERE order_id=$1',[named.id])).rows[0].sharing_policy_id).toBe(original.id);
 expect((await pool.query('SELECT order_id FROM effective_commission_order_snapshot WHERE sharing_policy_id=$1',[target.id])).rows).toEqual([{order_id:named.id}]);
 await expect(pool.query('DELETE FROM sharing_receipt_policy_change WHERE order_id=$1',[named.id])).rejects.toThrow();
 await expect(request(named.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 await ship(named,true);
 await releaseSharingCommissions(pool);
 expect((await detail(named.id)).order).toMatchObject({policyVersion:target.version,releaseDays:0,availableCents:8940,profitSharing:{canRequest:false,requested:false}});
 expect((await detail(other.id)).order).toMatchObject({policyVersion:original.version,releaseDays:7,availableCents:0});
 await f.accept();
 const waiting=(await detail(other.id)).order;
 expect(waiting.profitSharing).toMatchObject({canRequest:false,requested:false});
 expect(Date.parse(waiting.eligibleAt!)-new Date(waiting.receiptAt).getTime()).toBe(7*86400_000);
 await expect(request(other.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect(await service.mine(f.member,principal)).toMatchObject({claimableCount:1,earningsClaimableCount:1});
 const ready=()=>pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '6 hours' WHERE order_id=$1",[named.id]);
 await ready();await f.worker.runOne();expect(f.submitted).toHaveLength(0);
 expect((await detail(named.id)).order.profitSharing).toMatchObject({canRequest:true});
 await request(named.id);
 for(const mode of ['request_all_earnings','request_all_profit'])
  expect(await service.memberCommand(f.member,randomUUID(),mode,{},principal)).toEqual({requested:false,requestedCount:0});
 expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id=$1 AND event='MEMBER_REQUESTED'",[other.id])).rowCount).toBe(0);
 await ready();await f.worker.runOne();
 expect(f.submitted).toEqual([expect.objectContaining({amountCents:8046,receiverOpenid:f.openid})]);
 const down=(await readFile('db/migrations/202612270002_sharing_receipt_policy.sql','utf8')).split('-- migrate:down')[1]!;
 await expect(pool.query(down)).rejects.toThrow('SHARING_RECEIPT_POLICY_EVIDENCE_REQUIRED');
});


async function offsetPriorityFixture(refundCents=29800){
 const member=await memberProfitFixture(),{f}=member;
 await f.accept();
 const paid=await f.next();
 await paid.request();await paid.ready();await f.worker.runOne();await paid.ready();await f.worker.runOne();
 await refund(paid.order,refundCents,paid.payment);
 const prior=await f.next(29800-refundCents),target=await f.next();
 await pool.query(`UPDATE sharing_profit_order SET next_at=CASE WHEN order_id=$1 THEN now()-interval '4 hours'
   ELSE now()-interval '3 hours' END WHERE order_id IN ($1,$2)`,[prior.order.id,target.order.id]);
 const wallet=()=>member.service.mine(f.member,member.principal);
 const all=()=>member.service.memberCommand(f.member,randomUUID(),'request_all_profit',{},member.principal);
 return {...member,prior,target,paid,wallet,all};
}

it('uses one offset plan for the wallet and individual claims and waits for the delayed fully offset predecessor',async()=>{
 const {f,prior,target,paid,wallet,request,all}=await offsetPriorityFixture();
 const orderId=target.order.id,key=randomUUID(),success={orderId,requested:true};
 expect((await wallet()).claimableCount).toBe(1);
 expect((await prior.detail()).order.profitSharing).toMatchObject({canRequest:false,requested:false});
 expect((await target.detail()).order.profitSharing).toMatchObject({canRequest:true,requested:false,requestDeadline:expect.any(String)});
 await expect(prior.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect(await Promise.all([request(orderId,key),request(orderId,key)])).toEqual([success,success]);
 expect(await all()).toEqual({requested:false,requestedCount:0});
 await expect(target.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect((await wallet()).claimableCount).toBe(0);
 // A lease simulates a slower read in a second worker. Its offset is not
 // reserved yet; submitting the target now would consume the wrong order.
 await pool.query(`UPDATE sharing_profit_order SET lease=gen_random_uuid(),next_at=now()+interval '1 minute'
   WHERE order_id=$1`,[prior.order.id]);
 await f.worker.runOne();
 expect(await target.read()).toMatchObject({state:'waiting',issue:'AWAITING_OFFSET',submissions:0,net_cents:null});
 expect(f.submitted).toHaveLength(1);
 await pool.query('UPDATE sharing_profit_order SET lease=NULL WHERE order_id=$1',[prior.order.id]);
 await prior.ready();await f.worker.runOne();
 expect(await prior.read()).toMatchObject({state:'processing',offset_cents:'8046',net_cents:'0'});
 await prior.ready();await f.worker.runOne();
 expect(await prior.read()).toMatchObject({state:'closed',paid_at:null});
 await target.ready();await f.worker.runOne();await target.ready();await f.worker.runOne();
 expect(await target.read()).toMatchObject({state:'paid',offset_cents:'0',net_cents:'8046'});
 expect(f.submitted.map(item=>item.amountCents)).toEqual([8046,0,8046]);
 expect((await paid.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:8046});
 expect((await pool.query(`SELECT order_id,event FROM sharing_profit_event WHERE order_id IN ($1,$2)
   AND event IN ('OFFSET_PRIORITY','MEMBER_REQUESTED') ORDER BY event`,[prior.order.id,orderId])).rows)
  .toEqual([{order_id:orderId,event:'MEMBER_REQUESTED'},{order_id:prior.order.id,event:'OFFSET_PRIORITY'}]);
});

it.each(['refunded','rejected'])('only authorizes a chosen positive split and recalculates when its predecessor is %s',async failure=>{
 const {f,prior,target,wallet}=await offsetPriorityFixture(10000);
 const other=await f.next(),untouched=await other.read();
 expect((await wallet()).claimableCount).toBe(2);
 await target.request();
 expect((await wallet()).claimableCount).toBe(1);
 expect(await other.read()).toEqual(untouched);
 expect((await other.detail()).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 if(failure==='refunded'){
  await refund(prior.order,29800,prior.payment,{paid:10000,returned:10000});
  await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '1 hour' WHERE order_id=$1",[prior.order.id]);
 }else{
  const read=f.channel.queryProfitSharingAmount;
  f.channel.queryProfitSharingAmount=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_REJECTED','invalid',409);};
  await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
  f.channel.queryProfitSharingAmount=read;
  expect(await prior.read()).toMatchObject({state:'review',submissions:0});
 }
 await f.worker.runOne();
 expect(await target.read()).toMatchObject({state:'processing',offset_cents:'2700',net_cents:'5346'});
 await target.ready();await f.worker.runOne();
 expect(await target.read()).toMatchObject({state:'paid'});
 expect(await other.read()).toEqual(untouched);
 expect(f.submitted.map(item=>item.amountCents)).toEqual([8046,5346]);
});


it.each([false,true])('never spends an unrequested positive sibling in a single claim, and honors batch order on reverse dispatch (first rejected %s)',async rejected=>{
 const {f,wallet,all,prior:small,target:large,paid}=await offsetPriorityFixture(10000);
 // 2700 due; the earlier positive split is 8046 and the later one is 2700.
 await pool.query("UPDATE sharing_profit_order SET next_at=now()-interval '5 hours' WHERE order_id=$1",[large.order.id]);
 expect((await wallet()).claimableCount).toBe(2);
 expect((await large.detail()).order.profitSharing).toMatchObject({canRequest:true,requested:false});
 expect((await small.detail()).order.profitSharing).toMatchObject({canRequest:false,requested:false});
 await expect(small.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id IN ($1,$2) AND event IN ('MEMBER_REQUESTED','OFFSET_PRIORITY')",[small.order.id,large.order.id])).rowCount).toBe(0);
 expect(await all()).toEqual({requested:true,requestedCount:2});
 expect(await all()).toEqual({requested:false,requestedCount:0});
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '1 minute' WHERE order_id=$1",[large.order.id]);
 await f.worker.runOne();
 expect(await small.read()).toMatchObject({state:'waiting',issue:'AWAITING_OFFSET',submissions:0});
 expect(f.submitted).toHaveLength(1);
 await large.ready();
 if(rejected){
  const read=f.channel.queryProfitSharingAmount;
  f.channel.queryProfitSharingAmount=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_REJECTED','invalid',409);};
  await expect(f.worker.runOne()).rejects.toThrow('SHARING_PROFIT_QUERY_ONLY');
  f.channel.queryProfitSharingAmount=read;
 }else{
  await f.worker.runOne();await large.ready();await f.worker.runOne();
  expect(await large.read()).toMatchObject({state:'paid',offset_cents:'2700',net_cents:'5346'});
 }
 await small.ready();await f.worker.runOne();await small.ready();await f.worker.runOne();
 expect(await small.read()).toMatchObject(rejected?{state:'closed',paid_at:null,offset_cents:'2700',net_cents:'0'}:
  {state:'paid',offset_cents:'0',net_cents:'2700'});
 expect(f.submitted.map(row=>row.amountCents)).toEqual(rejected?[8046,0]:[8046,5346,2700]);
 expect((await paid.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:2700});
});

it('never gives an immature seven-day request priority over current released earnings',async()=>{
 const {f}=await memberProfitFixture();await f.accept();
 const paid=await f.next();
 await paid.request();await paid.ready();await f.worker.runOne();await paid.ready();await f.worker.runOne();
 await refund(paid.order,10000,paid.payment);
 const policy=(days:number)=>pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
    VALUES(true,'first',false,3000,$1,'合成等待期边界','fixture')`,[days]);
 await policy(7);
 const old=await f.next(0,6*86400_000);
 await expect(old.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 // Simulate a legacy application already recorded before the waiting-period guard.
 const {profitRequestJoins}=await import('../../services/api/src/sharingProfitRequest');
 await pool.query(`INSERT INTO sharing_profit_event(order_id,event,evidence_sha256)
   SELECT w.order_id,'MEMBER_REQUESTED',request_binding.digest FROM sharing_profit_order w
   JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
   JOIN commission_payment_inbox payment ON payment.order_id=w.order_id AND payment.state='applied'
   ${profitRequestJoins('w')} WHERE w.order_id=$1`,[old.order.id]);
 expect((await old.detail()).order.profitSharing).toMatchObject({requested:true,canRequest:false});
 await policy(0);
 const fresh=await f.next();await fresh.request();
 await fresh.ready();await f.worker.runOne();
 expect(await fresh.read()).toMatchObject({state:'processing',offset_cents:'2700',net_cents:'5346'});
 expect(await old.read()).toMatchObject({state:'waiting',submissions:0});
 await fresh.ready();await f.worker.runOne();
});

it('reclaims an expired parked lease even when no available recovery or request remains',async()=>{
 const {f}=await memberProfitFixture();await f.accept();
 const sale=await f.next();
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({issue:'AWAITING_REQUEST',lease:null});
 await pool.query("UPDATE sharing_profit_order SET lease=gen_random_uuid(),next_at=now()-interval '2 hours' WHERE order_id=$1",[sale.order.id]);
 expect((await sale.detail()).order.profitSharing).toMatchObject({canRequest:false});
 await f.worker.runOne();
 expect(await sale.read()).toMatchObject({issue:'AWAITING_REQUEST',lease:null,submissions:0});
 expect((await sale.detail()).order.profitSharing).toMatchObject({canRequest:true});
 expect(f.submitted).toHaveLength(0);
});

it('never resubmits or reauthorizes an older positive reservation without personal evidence but can post its verified receipt',async()=>{
 const {f,request,service,principal}=await memberProfitFixture();await f.accept();
 const sale=await f.next(),orderId=sale.order.id,original=await sale.read();
 const sealed=service.seal({openid:f.openid},'profit:'+original.id);
 await pool.query(`UPDATE sharing_profit_order SET state='processing',member_id=$2,payment_id=$3,
    receiver_sealed=$4,out_order_no=$5,basis_cents=29800,gross_cents=8940,tax_cents=894,offset_cents=0,
    net_cents=8046,started_at=clock_timestamp(),submissions=1 WHERE order_id=$1`,
  [orderId,f.member,sale.payment,sealed,'PS'+original.id.replaceAll('-','')]);
 await pool.query("INSERT INTO sharing_profit_event(order_id,event) VALUES($1,'RESERVED'),($1,'UNKNOWN')",[orderId]);
 const query=f.channel.queryProfitSharing;
 f.channel.queryProfitSharing=async()=>{throw new DomainError('WECHAT_PROFIT_SHARING_NOT_FOUND','not found',404);};
 await sale.ready();await f.worker.runOne();await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'processing',query_only:true,issue:'ORIGINAL_CHANGED_QUERY_ONLY',submissions:1});
 expect(f.submitted).toHaveLength(0);
 await expect(request(orderId)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect(await service.memberCommand(f.member,randomUUID(),'request_all_profit',{},principal)).toEqual({requested:false,requestedCount:0});
 f.channel.queryProfitSharing=query;
 await sale.ready();await f.worker.runOne();
 expect(await sale.read()).toMatchObject({state:'paid',submissions:1});
 expect((await sale.detail()).order).toMatchObject({settledCents:8940});
 expect(f.submitted).toHaveLength(0);
});

it('drops historical full-offset priority after a cash recovery makes the later request positive',async()=>{
 const {f,paid,prior,target}=await offsetPriorityFixture();
 await target.request();
 expect((await prior.detail()).order.profitSharing).toMatchObject({canRequest:false,requested:false});
 await f.finance.command(manager.memberId,randomUUID(),'record_recovery',{orderId:paid.order.id,amountCents:2700,
  receivedCents:2700,taxAdjustmentCents:0,receivedConfirmed:true,note:'合成独立回款',reference:randomUUID()});
 expect((await prior.detail()).order.profitSharing).toMatchObject({canRequest:true,requested:false});
 await prior.request();
 expect((await pool.query("SELECT event FROM sharing_profit_event WHERE order_id=$1 AND event IN ('MEMBER_REQUESTED','OFFSET_PRIORITY') ORDER BY id",[prior.order.id])).rows)
  .toEqual([{event:'OFFSET_PRIORITY'},{event:'MEMBER_REQUESTED'}]);
 // The newer request is first in the scheduler but no longer fully offset.
 await f.worker.runOne();
 expect(await prior.read()).toMatchObject({issue:'AWAITING_OFFSET',submissions:0});
 await f.worker.runOne();
 expect(await target.read()).toMatchObject({state:'processing',offset_cents:'5346',net_cents:'2700'});
 await target.ready();await f.worker.runOne();
 await prior.ready();await f.worker.runOne();await prior.ready();await f.worker.runOne();
 expect(await prior.read()).toMatchObject({state:'paid',offset_cents:'0',net_cents:'8046'});
 expect(f.submitted.map(row=>row.amountCents)).toEqual([8046,2700,8046]);
});

it('refuses a fresh wait that follows an unreviewed query-only hold or reservation evidence',async()=>{
 const {f,service,principal}=await memberProfitFixture();await f.accept();
 for(const events of [['QUERY_ONLY','AWAITING_REQUEST'],['RESERVED','UNKNOWN','AWAITING_REQUEST']]){
  const sale=await f.next();
  await pool.query('INSERT INTO sharing_profit_event(order_id,event) SELECT $1,event FROM unnest($2::text[]) AS event',[sale.order.id,events]);
  expect((await sale.detail()).order.profitSharing).toMatchObject({canRequest:false,requested:false});
  await expect(sale.request()).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 }
 expect(await service.memberCommand(f.member,randomUUID(),'request_all_profit',{},principal)).toEqual({requested:false,requestedCount:0});
 expect(f.submitted).toHaveLength(0);
});

// The full 33-order cutover has a separate enrollment suite. Exercise the
// post-enrollment service against synthetic paid originals and their own
// fingerprints. No real credentials, network client or payee are used.
it('enrolls exactly the reviewed 33 originals once and checks the reserved recipient and payload at dispatch',async()=>{
 const s=await supplementFixture(33),extra=await s.seed();
 const {options,rules,gateway}=s,profile={appId,merchantId};
 const count=async()=>Number((await pool.query("SELECT count(*) FROM sharing_profit_order WHERE channel='merchant_transfer'")).rows[0].count);
 const before=await count();
 const stage=()=>stageHistoricalTransfers(pool,options,profile,gateway);
 const actual=rules.cohort,proof=rules.cohortSha256;
 rules.cutoff=new Date().toISOString();
 rules.enabled=false;expect(await stage()).toBe(0);
 rules.enabled=true;
 rules.cohort=[...actual.slice(0,-1),'f'.repeat(64)];
 await expect(stage()).rejects.toMatchObject({code:'SHARING_SUPPLEMENT_UNVERIFIED'});
 rules.cohortSha256=createHash('sha256').update(rules.cohort.join('\n')).digest('hex');
 await expect(stage()).rejects.toMatchObject({code:'SHARING_SUPPLEMENT_SCOPE_CHANGED'});
 expect(await count()).toBe(before);
 rules.cohort=actual;rules.cohortSha256=proof;
 expect((await Promise.all([stage(),stage()])).sort((a,b)=>a-b)).toEqual([0,33]);
 expect(await count()).toBe(before+33);
 const added=await pool.query(`SELECT ${supplementFingerprintSql} AS digest
  FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
  JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
  JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
  JOIN commerce_payment_attempt a ON a.order_id=o.id WHERE o.id=$1`,[extra.order.id]);
 rules.cohort=[...actual.slice(1),added.rows[0].digest].sort();
 rules.cohortSha256=createHash('sha256').update(rules.cohort.join('\n')).digest('hex');
 await expect(stage()).rejects.toMatchObject({code:'SHARING_SUPPLEMENT_SCOPE_CHANGED'});
 expect((await s.wallet()).supplement).toBeUndefined();
 rules.cohort=actual;rules.cohortSha256=proof;
 expect(await extra.read()).toBeUndefined();
 expect((await s.wallet()).supplement).toMatchObject({orderCount:33,consentRequired:true,claimableCount:0});
 await s.accept();await s.sale.release();await s.run();
 expect(s.submitted).toHaveLength(0);
 expect(await s.request()).toMatchObject({requestedCount:1});
 const channel=s.channel,send=channel.createOfficerTransfer.bind(channel);
 const dispatch={...options,commerce:{...options.commerce,formalProtocol:{...profile,transferNotifyUrl:gateway.notifyUrl}}} as unknown as Parameters<typeof verifySupplementDispatch>[1];
 let verified=false;
 channel.createOfficerTransfer=async binding=>{
  const check=(bill:string,body:string)=>verifySupplementDispatch(pool,dispatch,bill,body);
  const body=officerTransferBody(binding);
  expect(await check(binding.outBillNo,body)).toBe(true);
  expect(await check(binding.outBillNo,body.replace('"transfer_amount":8046','"transfer_amount":8047'))).toBe(false);
  expect(await check(binding.outBillNo,body.replace(binding.payeeOpenid,'changed-recipient'))).toBe(false);
  expect(await check('OF'+randomBytes(15).toString('hex'),body)).toBe(false);
  verified=true;
  return send(binding);
 };
 await s.run();
 expect(verified).toBe(true);
 expect(s.submitted).toHaveLength(1);
 expect((await s.sale.read()).transfer_state).toBe('WAIT_USER_CONFIRM');
 expect(await count()).toBe(before+33);
 expect(await extra.read()).toBeUndefined();
},30000);

async function supplementFixture(count=1,holdDays=0){
 const w=await walletFixture(),{f,principal}=w;
 const originals=[w.sale];
 if(holdDays)await pool.query(`INSERT INTO sharing_policy(enabled,priority,self_purchase,basis_points,release_days,reason,created_principal)
  VALUES(true,'first',false,3000,$1,'合成补发等待期','fixture')`,[holdDays]);
 for(let i=1;i<count;i++)originals.push(await w.seed());
 const proofs=await pool.query(`SELECT o.id,${supplementFingerprintSql} AS digest
   FROM effective_commission_order_snapshot s JOIN commerce_order o ON o.id=s.order_id
   JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
   JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
   JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.state='paid'
   WHERE o.id=ANY($1::uuid[])`,[originals.map(sale=>sale.order.id)]);
 expect(proofs.rowCount).toBe(count);
 const cohort=[...proofs.rows.map(row=>row.digest as string),...Array.from({length:33-count},()=>randomBytes(32).toString('hex'))].sort();
 const rules={...w.options.wechatOfficerTransfer,effectiveOn:new Date(Date.now()+8*3600_000).toISOString().slice(0,10),
  cohort,cohortCount:cohort.length,cohortSha256:createHash('sha256').update(cohort.join('\n')).digest('hex')};
 const options={...w.options,wechatOfficerTransfer:rules};
 const enroll=async()=>{
  for(const row of proofs.rows)await pool.query(`WITH registered AS (
    INSERT INTO sharing_profit_order(order_id,channel,agreement_version,effective_on,transfer_cutoff,transfer_notify_url)
     VALUES($1,'merchant_transfer','V2.0.5',$2,$3,$4) RETURNING order_id)
    INSERT INTO sharing_profit_event(order_id,event,evidence_sha256)
     SELECT order_id,'HISTORICAL_TRANSFER_ROUTED',$5 FROM registered
     UNION ALL SELECT order_id,'SUPPLEMENT_COHORT_PINNED',$6 FROM registered`,
    [row.id,rules.effectiveOn,rules.cutoff,w.gateway.notifyUrl,row.digest,rules.cohortSha256]);
 };
 let allowed=true;
 const authorize=()=>{if(!allowed)throw new DomainError('SHARING_TRANSFER_UNAVAILABLE','not authorized',503);};
 const service=new SharingOfficerService(pool,authority,options,()=>{},authorize),finance=new SharingOfficerFinance(service);
 const profile={appId,merchantId},worker=new SharingProfitWorker(pool,options,profile,f.channel,{...w.gateway,authorize});
 const inbox=new OfficerTransferInbox(pool,options,profile,w.channel,{apiV3Key,publicKeys:binding.platformKeys});
 const wallet=()=>service.mine(f.member,principal);
 const command=(action:string,input:Record<string,unknown>={},key:string=randomUUID())=>service.memberCommand(f.member,key,action,input,principal);
 const agree=(version:'V2.0.4'|'V2.0.5'='V2.0.5')=>{
  const doc=sharingProfitAgreement(version==='V2.0.5'?rules.effectiveOn:f.terms.effectiveOn,version);
  return {agreement:{version,digest:doc.digest,effectiveOn:doc.effectiveOn,accepted:true}};
 };
 const accept=()=>command('confirm_supplement',agree());
 const request=(key:string=randomUUID())=>command('request_supplement',{},key);
 const run=async(sale=w.sale)=>{await sale.ready();expect(await worker.runOne()).toBe(true);};
 return {...w,service,finance,rules,options,originals,wallet,command,accept,agree,request,run,worker,inbox,enroll,grant:(value:boolean)=>{allowed=value;}};
}

it('keeps supplement approval, original payment intent, identity and confirmations separate from V2.0.4',async()=>{
 const s=await supplementFixture(),{f,sale,wallet,service,principal,command,agree,request}=s;
 expect(await wallet()).not.toHaveProperty('supplement');
 expect((await wallet()).profitAgreement).toMatchObject({version:'V2.0.4'});
 expect((await service.mine(manager.memberId,principal)).applicationAgreement).toMatchObject({version:'V2.0.4'});
 await expect(s.accept()).rejects.toMatchObject({code:'SHARING_AGREEMENT_NOT_EFFECTIVE'});
 await s.enroll();
 expect(await wallet()).toMatchObject({profitConsentRequired:true,claimableCount:0,supplement:{
  orderCount:1,consentRequired:true,agreement:{version:'V2.0.5',effectiveOn:s.rules.effectiveOn},claimableCount:0,awaitingOrderId:null}});
 expect(await service.mine(f.member,'wechat_miniprogram:'+randomUUID())).not.toHaveProperty('supplement');
 await expect(service.memberCommand(f.member,randomUUID(),'confirm_supplement',agree(),'wechat_miniprogram:'+randomUUID()))
  .rejects.toMatchObject({code:'SHARING_AGREEMENT_NOT_EFFECTIVE'});
 await expect(command('confirm_profit',agree())).rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 await expect(command('confirm_supplement',agree('V2.0.4'))).rejects.toMatchObject({code:'SHARING_AGREEMENT_CHANGED'});
 for(const action of ['confirm_supplement','request_supplement'])
  await expect(s.finance.command(manager.memberId,randomUUID(),action,{})).rejects.toMatchObject({code:'SHARING_ACTION_INVALID'});
 for(const input of [{memberId:f.member},{amountCents:8046},{payeeOpenid:f.openid},{orderId:sale.order.id},{orderIds:[sale.order.id]}])
  await expect(command('request_supplement',input)).rejects.toMatchObject({code:'SHARING_INPUT_INVALID'});
 await command('confirm_profit',agree('V2.0.4'));
 expect(await wallet()).toMatchObject({profitConsentRequired:false,supplement:{consentRequired:true}});
 const emptyKey=randomUUID(),empty={requested:false,requestedCount:0};
 expect(await request(emptyKey)).toEqual(empty);
 await s.run();expect((await sale.read()).issue).toBe('AWAITING_RELEASE');
 await sale.release();await s.run();
 expect((await sale.read()).issue).toBe('AWAITING_CONSENT');
 expect(s.submitted).toHaveLength(0);
 await s.accept();
 const ordinary=await f.next();
 expect(await wallet()).toMatchObject({claimableCount:1,supplement:{claimableCount:1,consentRequired:false}});
 await s.run();expect((await sale.read()).issue).toBe('AWAITING_REQUEST');
 expect(s.submitted).toHaveLength(0);
 expect(await request(emptyKey)).toEqual(empty);
 await expect(command('request_profit',{orderId:sale.order.id})).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 expect(await command('request_all_profit')).toEqual({requested:true,requestedCount:1});
 expect(await wallet()).toMatchObject({claimableCount:0,supplement:{claimableCount:1}});
 expect((await ordinary.detail()).order.profitSharing).toMatchObject({requested:true});
 s.grant(false);expect((await wallet()).supplement?.claimableCount).toBe(0);
 expect(await request()).toEqual(empty);s.grant(true);
 const key=randomUUID(),accepted={requested:true,requestedCount:1};
 expect(await Promise.all([request(key),request(key)])).toEqual([accepted,accepted]);
 expect(await request()).toEqual(empty);
 expect(await s.service.commandStatus(f.member,key)).toEqual({state:'completed',result:accepted});
 expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id=$1 AND event='MEMBER_REQUESTED'",[sale.order.id])).rowCount).toBe(1);
 expect(await sale.read()).toMatchObject({submissions:0,started_at:null,out_order_no:null});
 expect(s.submitted).toHaveLength(0);
 await s.run();
 expect(s.submitted).toEqual([expect.objectContaining({payeeOpenid:f.openid,amountCents:8046})]);
 expect((await wallet()).supplement).toMatchObject({claimableCount:0,awaitingOrderId:sale.order.id});
 const detail=await s.finance.orderDetail(f.member,sale.order.id,false,{},principal);
 expect(detail.order.profitSharing).toMatchObject({channel:'merchant_transfer',requested:true,state:'awaiting_confirmation',canConfirm:true});
 expect((await s.finance.orderDetail(f.member,sale.order.id,false,{},'wechat_miniprogram:'+randomUUID())).order.profitSharing)
  .not.toHaveProperty('canConfirm');
 expect((await s.finance.orderDetail(manager.memberId,sale.order.id,true)).order.profitSharing).not.toHaveProperty('canConfirm');
 for(const raw of [f.openid,s.rules.cohortSha256,'only-the-payee-may-see-this',s.submitted[0]!.outBillNo])
  expect(JSON.stringify([await wallet(),detail])).not.toContain(raw);
 expect((await s.inbox.confirmation(f.member,principal,sale.order.id)).package).toBe('only-the-payee-may-see-this');
 expect((await sale.read()).paid_at).toBeNull();
 s.finish(s.submitted[0]!);s.rules.enabled=false;
 await s.run();
 expect(await sale.read()).toMatchObject({state:'paid',net_cents:'8046'});
 expect(s.submitted).toHaveLength(1);
 expect(await wallet()).not.toHaveProperty('supplement'); // No active supplement entry after the last receipt.
});

it('binds supplement grants to the enrolled original and exact receiver, with no fallback after identity or cohort drift',async()=>{
 const s=await supplementFixture(),{f,sale,rules,request,wallet}=s;
 await s.enroll();await sale.release();await s.accept();
 expect((await wallet()).supplement?.claimableCount).toBe(1);
 rules.enabled=false;
 await expect(request()).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
 expect((await wallet()).supplement?.claimableCount).toBe(0);
 rules.enabled=true;
 const results=await Promise.all([request(),request()]);
 expect(results).toEqual(expect.arrayContaining([{requested:true,requestedCount:1},{requested:false,requestedCount:0}]));
 const digest=rules.cohortSha256;
 rules.cohortSha256='f'.repeat(64);
 expect(await wallet()).not.toHaveProperty('supplement');
 await expect(request()).rejects.toMatchObject({code:'SHARING_TRANSFER_UNAVAILABLE'});
 rules.cohortSha256=digest;
 await pool.query('UPDATE wechat_identity SET openid=$1 WHERE member_id=$2 AND openid=$3',['changed-'+randomUUID(),f.member,f.openid]);
 expect(await wallet()).not.toHaveProperty('supplement');
 await s.run();
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'SOURCE_MISMATCH',submissions:0,out_order_no:null});
 expect(s.submitted).toHaveLength(0);
});

it('enforces supplement receipt, original wait, dispute and cash limits before collecting a fresh request',async()=>{
 const s=await supplementFixture(2,7),{sale,rules,request,wallet}=s;
 const waiting=s.originals[1]!;
 await s.enroll();await s.accept();await sale.release();await waiting.release();
 const held=(await s.finance.orderDetail(s.f.member,waiting.order.id,false,{},s.principal)).order;
 expect(held.releaseDays).toBe(7);
 expect((await wallet()).earningsClaimableCount).toBe(1);
 expect((await wallet()).supplement).toMatchObject({orderCount:2,claimableCount:1});
 await s.run(waiting);expect((await waiting.read()).issue).toBe('AWAITING_RELEASE');
 rules.perBillCents=8000;
 expect((await wallet()).supplement?.claimableCount).toBe(0);
 const empty={requested:false,requestedCount:0};
 expect(await request()).toEqual(empty);
 await refund(sale.order,1000,sale.payment,{beforeApply:async()=>{
  expect((await wallet()).supplement?.claimableCount).toBe(0);
  expect(await request()).toEqual(empty);
 }});
 rules.perUserDailyCents=7700;expect(await request()).toEqual(empty);
 rules.perUserDailyCents=8000;
 expect(await request()).toEqual({requested:true,requestedCount:1});
 rules.perUserDailyCents=7700;await s.run();
 expect(await sale.read()).toMatchObject({issue:'DAILY_LIMIT',submissions:0});
 rules.perUserDailyCents=8000;await s.run();
 expect(s.submitted).toEqual([expect.objectContaining({amountCents:7776})]);
 expect((await waiting.read()).submissions).toBe(0);
});

it('reserves a supplement offset once and recovers the same signed original after a missing transfer response',async()=>{
 const s=await supplementFixture(2),{f,sale,request}=s,second=s.originals[1]!;
 await s.enroll();await s.accept();
 // A real paid split in the isolated ledger is the recovery source. The
 // ordinary order is never re-routed or authorized by the supplement tap.
 await f.accept();
 const source=await f.next();
 await source.request();await source.ready();await f.worker.runOne();await source.ready();await f.worker.runOne();
 await refund(source.order,29800,source.payment);
 await sale.release();await second.release();
 await pool.query(`UPDATE sharing_profit_order SET next_at=CASE WHEN order_id=$1 THEN now()-interval '4 hours'
   ELSE now()-interval '3 hours' END WHERE order_id IN ($1,$2)`,[sale.order.id,second.order.id]);
 expect((await s.wallet()).supplement?.claimableCount).toBe(1);
 expect(await request()).toEqual({requested:true,requestedCount:1});
 expect((await pool.query("SELECT order_id FROM sharing_profit_event WHERE order_id IN ($1,$2) AND event='MEMBER_REQUESTED'",
  [sale.order.id,second.order.id])).rows).toEqual([{order_id:second.order.id}]);
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '5 minutes' WHERE order_id=$1",[sale.order.id]);
 await s.worker.runOne();
 expect(await second.read()).toMatchObject({issue:'AWAITING_OFFSET',submissions:0});
 await s.run(sale);
 expect(await sale.read()).toMatchObject({state:'closed',net_cents:'0',offset_cents:'8046',paid_at:null});
 expect(s.submitted).toHaveLength(0);
 const submit=s.channel.createOfficerTransfer;
 s.channel.createOfficerTransfer=async binding=>{await submit(binding);throw Error('lost reply');};
 await expect(s.run(second)).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect(await second.read()).toMatchObject({state:'processing',submissions:1,net_cents:'8046',offset_cents:'0'});
 expect(await request()).toEqual({requested:false,requestedCount:0});
 s.channel.createOfficerTransfer=submit;
 await s.run(second);
 expect(s.submitted).toHaveLength(2);
 expect(s.submitted[1]?.outBillNo).toBe(s.submitted[0]?.outBillNo);
 expect(s.submitted[1]?.payeeOpenid).toBe(f.openid);
 expect((await s.wallet()).supplement?.awaitingOrderId).toBe(second.order.id);
 s.finish(s.submitted[0]!);await s.run(second);
 expect(await second.read()).toMatchObject({state:'paid',net_cents:'8046'});
 expect((await source.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:8046});
 expect((await pool.query("SELECT FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[second.order.id])).rowCount).toBe(1);
});

it('rechecks supplement authority after the tap and never routes a stale identity through original retry',async()=>{
 const s=await supplementFixture(),{sale,f}=s;
 await s.enroll();await s.accept();await sale.release();
 expect(await s.request()).toEqual({requested:true,requestedCount:1});
 s.grant(false);
 await expect(s.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 expect(await sale.read()).toMatchObject({state:'waiting',submissions:0,started_at:null});
 expect(s.submitted).toHaveLength(0);
 s.grant(true);
 const create=s.channel.createOfficerTransfer;
 s.channel.createOfficerTransfer=async request=>{await create(request);throw Error('lost reply');};
 await expect(s.run()).rejects.toThrow('SHARING_PROFIT_UNKNOWN');
 s.channel.createOfficerTransfer=create;
 await pool.query('UPDATE wechat_identity SET openid=$1 WHERE member_id=$2 AND openid=$3',['moved-'+randomUUID(),f.member,f.openid]);
 await s.run();
 expect(await sale.read()).toMatchObject({state:'processing',query_only:true,issue:'ORIGINAL_CHANGED_QUERY_ONLY',submissions:1});
 expect(s.submitted).toHaveLength(1);
 s.finish(s.submitted[0]!);await s.run();
 expect(await sale.read()).toMatchObject({state:'paid',submissions:1,net_cents:'8046'});
 expect(s.submitted).toHaveLength(1);
});

it('records one unified earnings receipt for both signed agreements and replays only the original selection',async()=>{
 const s=await supplementFixture(),{f,sale,wallet,service,principal,command}=s;
 // Equal effective dates must not make either consent interchangeable.
 f.terms.effectiveOn=s.rules.effectiveOn;
 f.options.wechatProfitSharingEffectiveOn=s.rules.effectiveOn;
 s.options.wechatProfitSharingEffectiveOn=s.rules.effectiveOn;
 await s.enroll();await sale.release();
 const ordinary=await f.next(),emptyKey=randomUUID(),key=randomUUID();
 const action='request_all_earnings',tap=(id:string=randomUUID())=>command(action,{},id);
 const empty={requested:false,requestedCount:0},accepted={requested:true,requestedCount:2};
 expect((await wallet()).earningsClaimableCount).toBe(0);
 expect(await tap(emptyKey)).toEqual(empty);
 await command('confirm_profit',s.agree('V2.0.4'));
 expect(await wallet()).toMatchObject({claimableCount:1,earningsClaimableCount:1,supplement:{claimableCount:0,consentRequired:true}});
 await s.accept();
 expect(await wallet()).toMatchObject({claimableCount:1,earningsClaimableCount:2,supplement:{claimableCount:1,consentRequired:false}});
 expect(await tap(emptyKey)).toEqual(empty);
 expect((await service.mine(f.member,'wechat_miniprogram:'+randomUUID())).earningsClaimableCount).toBe(0);
 expect(await service.memberCommand(f.member,randomUUID(),action,{},'wechat_miniprogram:'+randomUUID())).toEqual(empty);
 for(const input of [{orderId:sale.order.id},{orderIds:[ordinary.order.id]},{memberId:f.member},{amountCents:1},{channel:'merchant_transfer'},{openid:f.openid}])
  await expect(command(action,input)).rejects.toMatchObject({code:'SHARING_INPUT_INVALID'});
 await expect(s.finance.command(manager.memberId,randomUUID(),action,{})).rejects.toMatchObject({code:'SHARING_ACTION_INVALID'});
 expect(await Promise.all([tap(key),tap(key)])).toEqual([accepted,accepted]);
 expect(await service.commandStatus(f.member,key)).toEqual({state:'completed',result:accepted});
 expect((await pool.query("SELECT FROM audit_log WHERE trace_id=$1 AND action='sharing.request_all_earnings' AND after_state->>'requestedCount'='2'",[key])).rowCount).toBe(1);
 await expect(command('request_all_profit',{},key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
 expect(await tap()).toEqual(empty);
 const rows=(await pool.query(`SELECT order_id,evidence_sha256 FROM sharing_profit_event
   WHERE order_id IN ($1,$2) AND event='MEMBER_REQUESTED'`,[sale.order.id,ordinary.order.id])).rows;
 expect(rows.map(r=>r.order_id).sort()).toEqual([sale.order.id,ordinary.order.id].sort());
 expect(new Set(rows.map(r=>r.evidence_sha256)).size).toBe(2);
 for(const row of rows)expect(row.evidence_sha256).toMatch(/^[0-9a-f]{64}$/);
 for(const item of [ordinary,sale])expect(await item.read()).toMatchObject({state:'waiting',submissions:0,started_at:null,out_order_no:null});
 expect(await wallet()).toMatchObject({claimableCount:0,earningsClaimableCount:0,supplement:{claimableCount:0}});
 const later=await f.next();
 expect(await tap(key)).toEqual(accepted);
 expect(await tap(emptyKey)).toEqual(empty);
 expect((await later.detail()).order.profitSharing).toMatchObject({requested:false,canRequest:true});
 expect((await wallet()).earningsClaimableCount).toBe(1);
 expect(f.submitted).toHaveLength(0);expect(s.submitted).toHaveLength(0);
 expect((await service.mine(f.member,principal)).earningsClaimableCount).toBe(1);
});

it('keeps unified earnings independently authorized, capped and separate from legacy split-only requests',async()=>{
 const s=await supplementFixture(2),{f,sale,wallet,service,command}=s;
 await s.enroll();await s.accept();
 for(const original of s.originals)await original.release();
 const ordinary=await f.next();
 // A missing V2.0.4 signature does not hide V2.0.5 originals.
 expect(await wallet()).toMatchObject({claimableCount:0,earningsClaimableCount:2});
 await f.accept();
 s.rules.perBillCents=8046;s.rules.perUserDailyCents=8046;
 expect(await wallet()).toMatchObject({claimableCount:1,earningsClaimableCount:2,supplement:{claimableCount:1}});
 expect(await command('request_all_profit')).toEqual({requested:true,requestedCount:1});
 expect((await ordinary.detail()).order.profitSharing).toMatchObject({requested:true});
 for(const original of s.originals)expect((await service.orders(f.member,{id:original.order.id})).items[0]?.profitSharing?.requested).toBe(false);
 s.grant(false);const another=await f.next();
 expect(await wallet()).toMatchObject({claimableCount:1,earningsClaimableCount:1,supplement:{claimableCount:0}});
 expect(await command('request_all_earnings')).toEqual({requested:true,requestedCount:1});
 expect((await another.detail()).order.profitSharing?.requested).toBe(true);
 expect((await sale.read()).submissions).toBe(0);
 s.grant(true);s.rules.enabled=false;
 expect((await wallet()).earningsClaimableCount).toBe(0);
 s.rules.enabled=true;
 const splitDenied=new SharingOfficerService(pool,authority,s.options,()=>{throw Error('not granted');},()=>{});
 const future=await f.next();
 expect((await splitDenied.mine(f.member,s.principal)).earningsClaimableCount).toBe(1);
 expect(await splitDenied.memberCommand(f.member,randomUUID(),'request_all_earnings',{},s.principal)).toEqual({requested:true,requestedCount:1});
 expect((await future.detail()).order.profitSharing?.requested).toBe(false);
 expect((await pool.query("SELECT FROM sharing_profit_event WHERE order_id=ANY($1::uuid[]) AND event='MEMBER_REQUESTED'",
  [s.originals.map(order=>order.order.id)])).rowCount).toBe(1);
});

async function mixedEarningsFixture(transferFirst:boolean,refundCents=29800,splitDiscount=0){
 const s=await supplementFixture(),{sale,f}=s;
 await f.accept();
 const source=await f.next();
 await source.request();await source.ready();await f.worker.runOne();await source.ready();await f.worker.runOne();
 await refund(source.order,refundCents,source.payment);
 await s.enroll();await s.accept();await sale.release();
 const split=await f.next(splitDiscount),first=transferFirst?sale:split,second=transferFirst?split:sale;
 await pool.query(`UPDATE sharing_profit_order SET next_at=CASE WHEN order_id=$1 THEN now()-interval '7 hours'
    ELSE now()-interval '6 hours' END WHERE order_id IN ($1,$2)`,[first.order.id,second.order.id]);
 const tap=()=>s.command('request_all_earnings');
 const run=async(item:typeof first)=>{await item.ready();expect(await s.worker.runOne()).toBe(true);};
 return {...s,split,source,first,second,tap,run};
}

it.each([true,false])('unified earnings consumes one recovery across channels even on reverse dispatch (supplement first %s)',async transferFirst=>{
 const s=await mixedEarningsFixture(transferFirst),{source,first,second,f,tap,run}=s;
 expect(await s.wallet()).toMatchObject({claimableCount:0,supplement:{claimableCount:0},earningsClaimableCount:1});
 expect(await Promise.all([tap(),tap()])).toEqual(expect.arrayContaining([{requested:true,requestedCount:1},{requested:false,requestedCount:0}]));
 expect((await pool.query(`SELECT order_id,event FROM sharing_profit_event WHERE order_id IN ($1,$2)
   AND event IN ('MEMBER_REQUESTED','OFFSET_PRIORITY') ORDER BY event`,[first.order.id,second.order.id])).rows)
  .toEqual([{order_id:second.order.id,event:'MEMBER_REQUESTED'},{order_id:first.order.id,event:'OFFSET_PRIORITY'}]);
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '5 minutes' WHERE order_id=$1",[first.order.id]);
 await s.worker.runOne();
 expect(await second.read()).toMatchObject({state:'waiting',issue:'AWAITING_OFFSET',submissions:0});
 await run(first);if(!transferFirst)await run(first);
 expect(await first.read()).toMatchObject({state:'closed',paid_at:null,offset_cents:'8046',net_cents:'0'});
 await run(second);
 if(!transferFirst)s.finish(s.submitted[0]!);
 await run(second);
 expect(await second.read()).toMatchObject({state:'paid',offset_cents:'0',net_cents:'8046'});
 expect((await source.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:8046});
 expect((await pool.query('SELECT FROM sharing_recovery WHERE order_id=$1',[source.order.id])).rowCount).toBe(1);
 expect([...s.submitted,...f.submitted.slice(1)].filter(item=>item.amountCents>0)).toHaveLength(1);
});

it('reserves a partial recovery once during a unified earnings transfer and lets the other split clear',async()=>{
 const s=await mixedEarningsFixture(true,10000),{source,first,second,run}=s;
 expect((await s.wallet()).earningsClaimableCount).toBe(2);
 expect(await s.tap()).toEqual({requested:true,requestedCount:2});
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '5 minutes' WHERE order_id=$1",[first.order.id]);
 await s.worker.runOne();
 expect((await second.read()).issue).toBe('AWAITING_OFFSET');
 await run(first);
 expect(await first.read()).toMatchObject({state:'processing',transfer_state:'WAIT_USER_CONFIRM',offset_cents:'2700',net_cents:'5346'});
 await run(second);await run(second);
 expect(await second.read()).toMatchObject({state:'paid',offset_cents:'0',net_cents:'8046'});
 s.finish(s.submitted[0]!);await run(first);
 expect((await source.detail()).order).toMatchObject({recoveryCashCents:0,recoveredCents:2700});
 expect((await pool.query('SELECT FROM sharing_recovery WHERE order_id=$1',[source.order.id])).rowCount).toBe(1);
});

it.each([true,false])('counts an earlier supplement in a single split without authorizing another positive (previously claimed %s)',async claimed=>{
 const s=await mixedEarningsFixture(true,claimed?10000:29800,claimed?19800:0);
 const {sale,split,finance,command,principal,f,run}=s;
 const detail=()=>finance.orderDetail(f.member,split.order.id,false,{},principal);
 const tap=(orderId:string)=>command('request_profit',{orderId});
 await expect(tap(sale.order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
 if(claimed){
  // 2700 due. A positive 8046 supplement cannot be counted before a real tap.
  expect((await detail()).order.profitSharing).toMatchObject({canRequest:false,requested:false});
  await expect(tap(split.order.id)).rejects.toMatchObject({code:'SHARING_PROFIT_REQUEST_UNAVAILABLE'});
  expect(await s.request()).toEqual({requested:true,requestedCount:1});
 }
 expect((await s.wallet()).earningsClaimableCount).toBe(1);
 expect((await detail()).order.profitSharing).toMatchObject({canRequest:true,requested:false,requestDeadline:expect.any(String)});
 expect(await tap(split.order.id)).toEqual({orderId:split.order.id,requested:true});
 expect((await pool.query(`SELECT event FROM sharing_profit_event WHERE order_id=$1
   AND event IN ('MEMBER_REQUESTED','OFFSET_PRIORITY')`,[sale.order.id])).rows)
  .toEqual([{event:claimed?'MEMBER_REQUESTED':'OFFSET_PRIORITY'}]);
 // The worker must follow the same ordering even if it first sees the split.
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '1 minute' WHERE order_id=$1",[sale.order.id]);
 await s.worker.runOne();
 expect(await split.read()).toMatchObject({issue:'AWAITING_OFFSET',submissions:0});
 await run(sale);
 if(claimed){
  expect(s.submitted).toEqual([expect.objectContaining({amountCents:5346})]);
  s.finish(s.submitted[0]!);await run(sale);
 }else{
  expect(s.submitted).toHaveLength(0);
  expect(await sale.read()).toMatchObject({state:'closed',net_cents:'0',paid_at:null});
 }
 await run(split);await run(split);
 expect(await split.read()).toMatchObject({state:'paid',net_cents:claimed?'2700':'8046',offset_cents:'0'});
});

it.each(['DAILY_LIMIT','LIMIT_EXCEEDED'])('restores a fully offset supplement before a unified earnings split despite stale %s',async issue=>{
 const s=await supplementFixture(),{sale,f,rules}=s;
 await f.accept();
 const source=await f.next();
 await source.request();await source.ready();await f.worker.runOne();await source.ready();await f.worker.runOne();
 await s.enroll();await s.accept();await sale.release();
 expect(await s.request()).toEqual({requested:true,requestedCount:1});
 if(issue==='DAILY_LIMIT')rules.perUserDailyCents=8000;
 else rules.perBillCents=8000;
 await s.run();
 expect(await sale.read()).toMatchObject({state:'waiting',issue,submissions:0});
 await refund(source.order,29800,source.payment);
 rules.perUserDailyCents=200000;rules.perBillCents=20000;
 const split=await f.next();
 // The previous daily or per-bill delay is still scheduled; a full offset
 // cannot consume merchant cash and is rechecked under the shared lock.
 expect(+(await sale.read()).next_at).toBeGreaterThan(Date.now());
 expect((await s.wallet()).earningsClaimableCount).toBe(1);
 expect(await s.command('request_all_earnings')).toEqual({requested:true,requestedCount:1});
 expect(await sale.read()).toMatchObject({state:'waiting',issue:'AWAITING_OFFSET',submissions:0});
 expect((await pool.query("SELECT event FROM sharing_profit_event WHERE order_id=$1 AND event IN ('MEMBER_REQUESTED','OFFSET_PRIORITY') ORDER BY id",[sale.order.id])).rows)
  .toEqual([{event:'MEMBER_REQUESTED'},{event:'OFFSET_PRIORITY'}]);
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '1 minute' WHERE order_id=$1",[sale.order.id]);
 await split.ready();await s.worker.runOne();
 expect(await split.read()).toMatchObject({issue:'AWAITING_OFFSET',submissions:0});
 await s.run();
 expect(await sale.read()).toMatchObject({state:'closed',net_cents:'0',offset_cents:'8046'});
 await split.ready();await s.worker.runOne();await split.ready();await s.worker.runOne();
 expect(await split.read()).toMatchObject({state:'paid',net_cents:'8046',offset_cents:'0'});
 expect(s.submitted).toHaveLength(0);
});

it.each(['limit','revoked'])('never lets an unavailable supplement block the remaining unified earnings split (%s)',async reason=>{
 const s=await mixedEarningsFixture(true,10000),{first,second,run,rules}=s;
 expect(await s.tap()).toEqual({requested:true,requestedCount:2});
 if(reason==='limit'){
  rules.perUserDailyCents=5000;
  await s.worker.runOne();
  expect((await first.read()).issue).toBe('DAILY_LIMIT');
 }else s.grant(false);
 await pool.query("UPDATE sharing_profit_order SET next_at=now()+interval '1 minute' WHERE order_id=$1",[first.order.id]);
 await run(second);await run(second);
 expect(await second.read()).toMatchObject({state:'paid',net_cents:'5346',offset_cents:'2700'});
 expect((await first.read()).submissions).toBe(0);
 expect(s.submitted).toHaveLength(0);
});

it('retries unavailable operations statements on idle days and matches a late return without paying again',async()=>{
 const {SharingOfficerTransferBills}=await import('../../services/api/src/sharingProfitBill');
 const s=await supplementFixture();
 await s.enroll();await s.sale.release();await s.accept();await s.request();await s.run();
 const bill=s.submitted[0]!,cancelled=s.finish(bill,'CANCELLED');
 await s.run();
 const original=await s.sale.read();
 expect(original).toMatchObject({state:'review',transfer_state:'CANCELLED',submissions:1,paid_at:null});
 // Keep this merchant's other scenarios (including unresolved payments) out
 // of the statement calendar. The transfer and its ledger stay in public.
 const db=testPool();
 try{
  await db.query('CREATE TEMP TABLE commission_payment_inbox AS SELECT * FROM public.commission_payment_inbox WHERE order_id=$1',[s.sale.order.id]);
  await db.query('CREATE TEMP TABLE sharing_profit_bill (LIKE public.sharing_profit_bill INCLUDING ALL)');
  const day=(n:number)=>new Date(+original.transfer_finished_at+28800000+n*86400000).toISOString().slice(0,10);
  const [debit,credit,idle]=[day(0),day(1),day(2)];
  const asOf=(n:number)=>new Date(day(n)+'T12:00:00Z');
  const downloads:string[]=[];
  s.rules.enabled=false; // Pausing new transfers must leave reconciliation running.
  const worker=new SharingOfficerTransferBills(db,s.options,merchantId,{async downloadOfficerTransferBill(date){
   downloads.push(date);
   if(date===idle||date===credit&&downloads.filter(d=>d===date).length===1)throw Error('statement not ready');
   const refund=date===credit,amount=(bill.amountCents/100).toFixed(2);
   const bytes=Buffer.from([
    '记账时间,微信支付业务单号,资金流水单号,业务名称,业务类型,收支类型,收支金额(元),业务凭证号',
    [date+' 10:00:00',cancelled.providerBillNo,cancelled.providerBillNo,'商家转账','运营账户',refund?'收入':'支出',amount,bill.outBillNo].join(','),
    '资金流水总笔数,收入笔数,收入金额,支出笔数,支出金额',refund?'1,1,'+amount+',0,0.00':'1,0,0.00,1,'+amount
   ].join('\r\n'));
   return {bytes,sourceSha256:createHash('sha256').update(bytes).digest('hex'),sourceSha1:createHash('sha1').update(bytes).digest('hex')};
  }});
  const read=async(date:string)=>(await db.query("SELECT state,attempts,mismatches,lease FROM sharing_profit_bill WHERE channel='merchant_transfer' AND bill_date=$1",[date])).rows[0];
  const due=(date:string)=>db.query("UPDATE sharing_profit_bill SET next_at=clock_timestamp() WHERE channel='merchant_transfer' AND bill_date=$1",[date]);
  expect(await worker.runOne(asOf(2))).toBe(true);
  expect(await read(debit)).toMatchObject({state:'mismatch',attempts:1});
  await expect(worker.runOne(asOf(2))).rejects.toThrow('OFFICER_TRANSFER_BILL_UNAVAILABLE');
  expect(await read(credit)).toMatchObject({state:'unavailable',lease:null,attempts:1});
  expect(await worker.runOne(asOf(2))).toBe(false);
  await due(credit);
  expect(await worker.runOne(asOf(2))).toBe(true);
  expect(await read(debit)).toMatchObject({state:'matched',attempts:1,mismatches:0});
  expect(await read(credit)).toMatchObject({state:'matched',attempts:2,mismatches:0});
  await due(credit);
  for(let n=1;n<=6;n++){
   await expect(worker.runOne(asOf(3))).rejects.toThrow('OFFICER_TRANSFER_BILL_UNAVAILABLE');
   expect(await read(idle)).toMatchObject({state:'unavailable',lease:null,attempts:n});
   await due(idle);
  }
  expect(await worker.runOne(asOf(3))).toBe(false);
  expect(downloads).toEqual([debit,credit,credit,...Array(6).fill(idle)]);
  const ordinary=new SharingProfitBills(db,s.options,merchantId,{async downloadProfitSharingBill(){throw Error('unexpected split bill');}});
  expect(await ordinary.runOne(asOf(3))).toBe(false);
  expect((await db.query("SELECT FROM sharing_profit_bill WHERE channel='profit_sharing'")).rowCount).toBe(0);
  expect(await s.sale.read()).toEqual(original);
  expect(s.submitted).toHaveLength(1);
  expect((await pool.query("SELECT FROM commission_ledger_entry WHERE order_id=$1 AND kind='settlement'",[s.sale.order.id])).rowCount).toBe(0);
 }finally{await db.end();}
},20000);

it('keeps local query denials outside the channel budget and audits only one exhausted-day recheck',async()=>{
 const {requestProfitBillRecheck}=await import('../../services/api/src/sharingProfitBill');
 const db=testPool();
 try{
  await db.query('CREATE TEMP TABLE sharing_profit_bill (LIKE public.sharing_profit_bill INCLUDING ALL)');
  await db.query('CREATE TEMP TABLE audit_log (LIKE public.audit_log INCLUDING ALL)');
  await db.query('CREATE TEMP TABLE commission_payment_inbox AS SELECT 1 AS id,$1::text AS merchant_id',[merchantId]);
  await db.query(`CREATE TEMP TABLE sharing_profit_order AS
   SELECT 1 AS payment_id,gen_random_uuid() AS order_id,'profit_sharing'::text AS channel,1 AS submissions,
   'paid'::text AS state,clock_timestamp()-interval '2 days' AS started_at,
   clock_timestamp()-interval '2 days' AS paid_at,NULL::timestamptz AS transfer_finished_at,NULL::text AS result_sha256`);
  await db.query('CREATE TEMP TABLE sharing_profit_event (LIKE public.sharing_profit_event)');
  const day=(await db.query("SELECT (started_at AT TIME ZONE 'Asia/Shanghai')::date::text AS d FROM sharing_profit_order")).rows[0].d;
  const read=async()=>(await db.query("SELECT * FROM sharing_profit_bill WHERE bill_date=$1",[day])).rows[0];
  const due=async()=>db.query("UPDATE sharing_profit_bill SET next_at=clock_timestamp() WHERE bill_date=$1",[day]);
  let denied=true,called=0;
  const b=new SharingProfitBills(db,config,merchantId,{async downloadProfitSharingBill(value){
   expect(value).toBe(day);
   if(denied)throw new DomainError('FORMAL_COMMERCE_NOT_AUTHORIZED','local',503);
   called++;throw Error('synthetic unavailable');
  }});
  for(let n=0;n<6;n++){
   await expect(b.runOne()).rejects.toMatchObject({code:'FORMAL_COMMERCE_NOT_AUTHORIZED'});
   expect(await read()).toMatchObject({attempts:0,state:'pending',checked_at:null,lease:null});
   await due();
  }
  denied=false;
  for(let n=0;n<6;n++){
   await expect(b.runOne()).rejects.toThrow('SHARING_BILL_UNAVAILABLE');
   await due();
  }
  expect(await b.runOne()).toBe(false);
  expect(called).toBe(6);
  const grant=()=>'sample-grant-reference';
  await expect(requestProfitBillRecheck(db,merchantId,day,6,()=>{throw Error('revoked');})).rejects.toThrow('revoked');
  expect(await requestProfitBillRecheck(db,'unrelated',day,6,grant)).toBe(false);
  expect(await requestProfitBillRecheck(db,merchantId,day,7,grant)).toBe(false);
  expect(await requestProfitBillRecheck(db,merchantId,day,6,grant)).toBe(true);
  expect(await requestProfitBillRecheck(db,merchantId,day,6,grant)).toBe(false);
  expect((await db.query("SELECT FROM audit_log WHERE action='sharing.profit_bill.recheck'")).rowCount).toBe(1);
  denied=true;
  await expect(b.runOne()).rejects.toMatchObject({code:'FORMAL_COMMERCE_NOT_AUTHORIZED'});
  expect(await read()).toMatchObject({attempts:6,state:'unavailable',lease:null,recheck_requested:true});
  denied=false;await due();
  await expect(b.runOne()).rejects.toThrow('SHARING_BILL_UNAVAILABLE');
  expect(await read()).toMatchObject({attempts:7,lease:null,recheck_requested:false});
  await due();expect(await b.runOne()).toBe(false);expect(called).toBe(7);
  expect(await requestProfitBillRecheck(db,merchantId,day,7,grant)).toBe(true);
  const future=new Date(Date.now()+91*86400000);
  await db.query("UPDATE sharing_profit_bill SET lease=gen_random_uuid(),next_at=clock_timestamp()+interval '10 minutes'");
  expect(await b.runOne(future)).toBe(false);
  expect((await read()).recheck_requested).toBe(true);
  await due();
  expect(await b.runOne(future)).toBe(false);
  expect(await read()).toMatchObject({attempts:7,state:'unavailable',lease:null,recheck_requested:false});
  expect(await b.runOne(future)).toBe(false);expect(called).toBe(7);
  expect((await db.query("SELECT FROM audit_log WHERE action='sharing.profit_bill.recheck_expired'")).rowCount).toBe(1);
 }finally{await db.end();}
});
