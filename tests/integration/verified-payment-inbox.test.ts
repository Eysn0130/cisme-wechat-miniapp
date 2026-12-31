import { createHash, createCipheriv, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { resetDatabase, testPool } from "@cisme/testkit";
import { VerifiedPaymentInbox } from "../../services/api/src/verifiedPaymentInbox";
import { VerifiedRefundInbox } from "../../services/api/src/verifiedRefundInbox";
import { expirePendingOrders } from "../../services/api/src/commerceOrders";
import { claimDueMoneyInbox, recordMoneyInboxFailure, redriveQuarantinedMoneyInbox } from "../../services/api/src/moneyInboxRetry";
import { SettlementCycleService } from "../../services/api/src/settlementCycle";
import { SettlementCommandService } from "../../services/api/src/settlementCommand";
import { ShoppingCreditService } from "../../services/api/src/shoppingCredit";
import { WechatPayV3Client } from "../../services/api/src/wechatPayV3";
import { AuthorityService } from "../../services/api/src/authority";
import {MoneyOperationsService} from '../../services/api/src/moneyOperations';
import {RefundCommandService} from '../../services/api/src/refundCommand';
import {listMemberRefundRequests} from '../../services/api/src/commerceHistory';
import {CommerceOrderService} from '../../services/api/src/commerceOrders';
import {PaymentAttemptService} from '../../services/api/src/paymentAttempt';
import {parseFulfillmentWorkbook} from '../../services/api/src/fulfillmentImport';
import {fulfillmentWorkbook} from '../../services/api/src/fulfillmentWorkbook';

const pool=testPool();
const platform=generateKeyPairSync("rsa",{modulusLength:2048});
const publicPem=platform.publicKey.export({type:"spki",format:"pem"}).toString();
const appId="wx4eac2d4fb11d299b",merchantId="1234567890",apiV3Key="0123456789abcdef0123456789abcdef";
const processor=new VerifiedPaymentInbox(pool,{appId,merchantId,apiV3Key,
  platformKeys:new Map([["PUB_KEY_ID_3000000001",publicPem]])});
const refunds=new VerifiedRefundInbox(pool,{merchantId,apiV3Key,
  platformKeys:new Map([["PUB_KEY_ID_3000000001",publicPem]])});
let buyer:string,referrer:string,sku:string,product:string,codeId:string,ruleId:string,addressId:string;

async function seedOrder(suffix:string,commissionBasis:number|null=10000,createdAt=new Date(),skuCode='VERIFIED_SKU',
  offer?:{productId:string;skuId:string;code:string;price:number}){
  const price=offer?.price??10000,discount=price-10000;
  const productId=offer?.productId??product,skuId=offer?.skuId??sku;
  const quoteId=randomUUID(),orderId=randomUUID(),number=`CM20260912${suffix.padStart(12,"0")}`;
  const now=createdAt,expires=new Date(now.getTime()+60*60_000);
  await pool.query(`INSERT INTO commerce_checkout_quote(id,member_id,product_id,sku_id,address_id,address_version,
    quantity,currency,unit_price_cents,subtotal_cents,member_discount_cents,shipping_cents,total_cents,
    pricing_rule_version,product_version,sku_version,price_version,status,idempotency_key,request_hash,
    expires_at,consumed_at,created_at) VALUES($1,$2,$3,$4,$5,1,1,'CNY',$11::int,$11::int,$12,0,10000,
    'fixture-r1',1,1,1,'consumed',$6,$7,$8,$9,$10)`,
    [quoteId,buyer,productId,skuId,addressId,`payment-quote-${suffix}`,"a".repeat(64),expires,now,now,price,discount]);
  await pool.query(`INSERT INTO commerce_order(id,order_number,member_id,source_quote_id,status,currency,
    subtotal_cents,member_discount_cents,shipping_cents,total_cents,pricing_rule_version,expires_at,
    created_at,updated_at,transaction_source_kind) VALUES($1,$2,$3,$4,'pending_payment','CNY',$7,$8,0,10000,
    'fixture-r1',$5,$6,$6,'verified_commerce')`,[orderId,number,buyer,quoteId,expires,now,price,discount]);
  await pool.query(`INSERT INTO commerce_payment_attempt(order_id,out_trade_no,member_id,payer_openid,
    app_id,merchant_id,amount_cents,currency,quote_id,pricing_rule_version,quote_price_version,expires_at)
    VALUES($1,$2,$3,'verified-buyer-openid',$4,$5,10000,'CNY',$6,'fixture-r1',1,$7)`,
    [orderId,number,buyer,appId,merchantId,quoteId,expires]);
  await pool.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,
    product_name,sku_code,sku_label,quantity,unit_price_cents,line_subtotal_cents,line_discount_cents,
    line_total_cents) VALUES($1,1,$2,$3,$5,'Verified fixture',$4,'One',1,$6::int,$6::int,$7,10000)`,
    [orderId,productId,skuId,skuCode,offer?.code??"verified-product",price,discount]);
  await pool.query(`INSERT INTO commerce_inventory_reservation(order_id,sku_id,quantity,expires_at)
    VALUES($1,$2,1,$3)`,[orderId,skuId,expires]);
  await pool.query(`UPDATE catalog_inventory_level SET reserved_quantity=reserved_quantity+1 WHERE sku_id=$1`,[skuId]);
  if(commissionBasis!==null)await pool.query(`INSERT INTO commission_order_snapshot(order_id,buyer_member_id,referrer_member_id,
    referral_code_id,rate_rule_id,basis_points,cash_merchandise_cents,source_kind,created_at)
    VALUES($1,$2,$3,$4,$5,2000,$6,'verified_commerce',$7)`,[orderId,buyer,referrer,codeId,ruleId,commissionBasis,now]);
  return {id:orderId,number,createdAt:now,expiresAt:expires};
}
function notification(orderNumber:string,transactionId:string,eventId:string,successTime:string,
  payerTotal=10000,promotionDetail?:unknown){
  const transaction={appid:appId,mchid:merchantId,out_trade_no:orderNumber,
    transaction_id:transactionId,trade_type:"JSAPI",trade_state:"SUCCESS",success_time:successTime,
    amount:{total:10000,payer_total:payerTotal,currency:"CNY",payer_currency:"CNY"},
    payer:{openid:"verified-buyer-openid"},
    ...(promotionDetail===undefined?{}:{promotion_detail:promotionDetail})};
  const nonce="0123456789ab",associated="transaction";
  const cipher=createCipheriv("aes-256-gcm",Buffer.from(apiV3Key),Buffer.from(nonce));
  cipher.setAAD(Buffer.from(associated));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(transaction)),cipher.final(),cipher.getAuthTag()]).toString("base64");
  const rawBody=Buffer.from(JSON.stringify({id:eventId,event_type:"TRANSACTION.SUCCESS",resource_type:"encrypt-resource",
    resource:{algorithm:"AEAD_AES_256_GCM",ciphertext,associated_data:associated,nonce,original_type:"transaction"}}));
  const timestamp=Math.floor(Date.now()/1000).toString(),requestNonce=randomBytes(16).toString("hex");
  const signature=sign("RSA-SHA256",Buffer.concat([Buffer.from(`${timestamp}\n${requestNonce}\n`),rawBody,Buffer.from("\n")]),
    platform.privateKey).toString("base64");
  return {rawBody,headers:{"Wechatpay-Serial":"PUB_KEY_ID_3000000001","Wechatpay-Timestamp":timestamp,
    "Wechatpay-Nonce":requestNonce,"Wechatpay-Signature":signature}};
}
function refundNotification(input:{orderNumber:string;transactionId:string;refundNumber:string;providerRefundId:string;
  eventId:string;refundCents:number;status:"SUCCESS"|"ABNORMAL"|"CLOSED";successTime?:string;payerTotal?:number;payerRefund?:number}){
  const payload={mchid:merchantId,out_trade_no:input.orderNumber,transaction_id:input.transactionId,
    out_refund_no:input.refundNumber,refund_id:input.providerRefundId,refund_status:input.status,
    ...(input.status==="SUCCESS"?{success_time:input.successTime}:{}),
    amount:{total:10000,refund:input.refundCents,payer_total:input.payerTotal??10000,payer_refund:input.payerRefund??input.refundCents}};
  const nonce="0123456789ab",associated="refund";
  const cipher=createCipheriv("aes-256-gcm",Buffer.from(apiV3Key),Buffer.from(nonce));
  cipher.setAAD(Buffer.from(associated));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(payload)),cipher.final(),cipher.getAuthTag()]).toString("base64");
  const rawBody=Buffer.from(JSON.stringify({id:input.eventId,event_type:`REFUND.${input.status}`,
    resource_type:"encrypt-resource",resource:{algorithm:"AEAD_AES_256_GCM",ciphertext,
      associated_data:associated,nonce,original_type:"refund"}}));
  const timestamp=Math.floor(Date.now()/1000).toString(),requestNonce=randomBytes(16).toString("hex");
  const signature=sign("RSA-SHA256",Buffer.concat([Buffer.from(`${timestamp}\n${requestNonce}\n`),rawBody,Buffer.from("\n")]),
    platform.privateKey).toString("base64");
  return {rawBody,headers:{"Wechatpay-Serial":"PUB_KEY_ID_3000000001","Wechatpay-Timestamp":timestamp,
    "Wechatpay-Nonce":requestNonce,"Wechatpay-Signature":signature}};
}
async function refundIntent(input:{orderId:string;paymentId:string;refundNumber:string;refundCents:number;
  eligibleCents?:number;shippingCents?:number}){
  const lineId=(await pool.query("SELECT id FROM commerce_order_line WHERE order_id=$1",[input.orderId])).rows[0].id;
  const eligible=input.eligibleCents??input.refundCents,shipping=input.shippingCents??0;
  const other=input.refundCents-eligible-shipping;
  return (await pool.query(`INSERT INTO commission_refund_intent(order_id,payment_inbox_id,out_refund_no,
    refund_cents,payer_refund_cents,eligible_merchandise_refund_cents,other_merchandise_refund_cents,
    shipping_cash_refund_cents,line_allocation,allocation_policy_version,created_by)
    VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8,'fixture-allocation-v1','isolated-test') RETURNING id`,
    [input.orderId,input.paymentId,input.refundNumber,input.refundCents,eligible,other,shipping,
      JSON.stringify(eligible+other?[{lineId,eligibleCashRefundCents:eligible,otherCashRefundCents:other}]:[])])).rows[0].id;
}
beforeAll(async()=>{
  await resetDatabase(pool);
  buyer=(await pool.query("INSERT INTO member(display_name) VALUES('Verified buyer') RETURNING id")).rows[0].id;
  referrer=(await pool.query("INSERT INTO member(display_name) VALUES('Verified referrer') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
    VALUES($1,'wechat_miniprogram',$2,'verified-buyer-openid','wechat')`,[buyer,appId]);
  product=(await pool.query(`INSERT INTO catalog_product(code,name,source_kind,qualification_status,
    publication_status,created_by,updated_by,published_at) VALUES('verified-product','Verified fixture',
    'admin','eligible','published','fixture','fixture',now()) RETURNING id`)).rows[0].id;
  sku=(await pool.query(`INSERT INTO catalog_sku(product_id,code,label,created_by,updated_by)
    VALUES($1,'VERIFIED_SKU','One','fixture','fixture') RETURNING id`,[product])).rows[0].id;
  await pool.query(`INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by)
    VALUES($1,10,'fixture')`,[sku]);
  addressId=randomUUID();
  await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,
    key_version,label,client_request_key) VALUES($1,$2,'fixture-encrypted',$3,'fixture','home','payment-address-fixture')`,
    [addressId,buyer,"a".repeat(64)]);
  await pool.query(`INSERT INTO commercial_membership(member_id,state,effective_at,expires_at,changed_by,change_reason)
    VALUES($1,'active',now()-interval '1 day',now()+interval '1 year','fixture','Verified payment fixture')`,[referrer]);
  codeId=(await pool.query(`INSERT INTO commercial_referral_code(member_id,code)
    VALUES($1,'CMABCDEFGHJK') RETURNING id`,[referrer])).rows[0].id;
  ruleId=(await pool.query(`SELECT id FROM commission_rate_rule WHERE member_id IS NULL AND state='active' LIMIT 1`)).rows[0].id;
});
afterAll(async()=>pool.end());

it("persists a signed payment, consumes stock and accrues once despite replay",async()=>{
  const order=await seedOrder("1");
  const event=notification(order.number,"420000000000000000000101","EV-20260912-0101",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const first=await processor.receive(event.rawBody,event.headers);
  expect(first).toMatchObject({persisted:true,state:"pending"});
  expect(await processor.processPending()).toContainEqual({id:first.inboxId,state:"applied"});
  const replay=await processor.receive(event.rawBody,event.headers);
  expect(replay).toMatchObject({inboxId:first.inboxId,state:"applied"});
  expect((await pool.query(`SELECT status,version,transaction_source_kind FROM commerce_order WHERE id=$1`,[order.id])).rows[0])
    .toMatchObject({status:"paid",version:2,transaction_source_kind:"verified_commerce"});
  expect((await pool.query(`SELECT kind,amount_cents FROM commission_ledger_entry WHERE order_id=$1`,[order.id])).rows)
    .toMatchObject([{kind:"accrual",amount_cents:"2000"}]);
  expect((await pool.query(`SELECT status FROM commerce_inventory_reservation WHERE order_id=$1`,[order.id])).rows[0].status)
    .toBe("consumed");
  expect((await pool.query(`SELECT stock_on_hand,reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1`,[sku])).rows[0])
    .toMatchObject({stock_on_hand:9,reserved_quantity:0});
  expect((await pool.query(`SELECT count(*)::int AS n FROM outbox_event WHERE aggregate_id=$1 AND event_type='commerce.order.paid.v1'`,[order.id])).rows[0].n)
    .toBe(1);
  await expect(pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,
    amount_cents,source_fact_id,actor_principal_id) VALUES($1,$2,'forged-accrual-0001','accrual',10,$3,'fixture')`,
    [order.id,referrer,randomUUID()])).rejects.toThrow();
});

it("keeps a signed late payment as an exception after cancellation, with no commission",async()=>{
  const order=await seedOrder("2");
  await pool.query(`UPDATE commerce_order SET status='cancelled',cancelled_at=now(),terminal_reason='TEST_CANCELLED',version=2 WHERE id=$1`,[order.id]);
  const event=notification(order.number,"420000000000000000000102","EV-20260912-0102",
    new Date(order.createdAt.getTime()+1000).toISOString());
  expect(await processor.receive(event.rawBody,event.headers)).toMatchObject({persisted:true,state:"pending"});
  expect(await processor.processPending()).toContainEqual(expect.objectContaining({state:"exception"}));
  expect((await pool.query(`SELECT exception_code FROM commission_payment_inbox WHERE order_id=$1`,[order.id])).rows[0].exception_code)
    .toBe("ORDER_ALREADY_TERMINAL");
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1`,[order.id])).rows[0].n).toBe(0);
  const tampered=Buffer.from(event.rawBody.toString().replace("TRANSACTION.SUCCESS","TRANSACTION.FAIL"));
  await expect(processor.receive(tampered,event.headers)).rejects.toThrow();
});

it("does not expire verified-commerce orders before payment reconciliation and rejects inflated commission basis",async()=>{
  const order=await seedOrder("3",20_000);
  expect(await expirePendingOrders(pool,new Date(order.expiresAt.getTime()+1000))).toBe(0);
  const event=notification(order.number,"420000000000000000000103","EV-20260912-0103",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const received=await processor.receive(event.rawBody,event.headers);
  expect(await processor.processOne(received.inboxId)).toBe("exception");
  expect((await pool.query("SELECT exception_code FROM commission_payment_inbox WHERE id=$1",[received.inboxId])).rows[0].exception_code)
    .toBe("COMMISSION_SNAPSHOT_MISMATCH");
  expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1",[order.id])).rows[0].n).toBe(0);
});

it("reverses signed partial refunds cumulatively and exactly once, without altering paid history",async()=>{
  const order=await seedOrder("4"),transactionId="420000000000000000000104";
  const paid=notification(order.number,transactionId,"EV-20260912-0104",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const payment=await processor.receive(paid.rawBody,paid.headers);
  expect(await processor.processOne(payment.inboxId)).toBe("applied");
  const firstNumber="RF2026091200000001";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber:firstNumber,refundCents:3333});
  const first=refundNotification({orderNumber:order.number,transactionId,refundNumber:firstNumber,
    providerRefundId:"500000000000000000000101",eventId:"EV-20260912-R101",refundCents:3333,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+2000).toISOString()});
  const received=await refunds.receive(first.rawBody,first.headers);
  expect(await refunds.processOne(received.inboxId)).toBe("applied");
  expect(await refunds.receive(first.rawBody,first.headers)).toMatchObject({inboxId:received.inboxId,state:"applied"});
  expect((await pool.query(`SELECT kind,amount_cents FROM commission_ledger_entry WHERE order_id=$1
    ORDER BY occurred_at,id`,[order.id])).rows.map(row=>[row.kind,row.amount_cents]))
    .toEqual([["accrual","2000"],["refund_reversal","-667"]]);

  const duplicateProviderNumber="RF2026091200000009";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,
    refundNumber:duplicateProviderNumber,refundCents:1});
  const duplicateProvider=refundNotification({orderNumber:order.number,transactionId,
    refundNumber:duplicateProviderNumber,providerRefundId:"500000000000000000000101",
    eventId:"EV-20260912-R109",refundCents:1,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+2500).toISOString()});
  const duplicateReceipt=await refunds.receive(duplicateProvider.rawBody,duplicateProvider.headers);
  expect(await refunds.processOne(duplicateReceipt.inboxId)).toBe("exception");
  expect((await pool.query(`SELECT exception_code FROM commission_refund_inbox WHERE id=$1`,[duplicateReceipt.inboxId])).rows[0].exception_code)
    .toBe("REFUND_PROVIDER_ID_CONFLICT");

  const secondNumber="RF2026091200000002";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber:secondNumber,refundCents:6667});
  const second=refundNotification({orderNumber:order.number,transactionId,refundNumber:secondNumber,
    providerRefundId:"500000000000000000000102",eventId:"EV-20260912-R102",refundCents:6667,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+3000).toISOString()});
  const secondReceipt=await refunds.receive(second.rawBody,second.headers);
  expect(await refunds.processOne(secondReceipt.inboxId)).toBe("applied");
  expect((await pool.query(`SELECT COALESCE(sum(amount_cents),0)::text AS total FROM commission_ledger_entry
    WHERE order_id=$1`,[order.id])).rows[0].total).toBe("0");
  expect((await pool.query(`SELECT status FROM commerce_order WHERE id=$1`,[order.id])).rows[0].status).toBe("paid");

  const extraNumber="RF2026091200000003";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber:extraNumber,refundCents:1});
  const extra=refundNotification({orderNumber:order.number,transactionId,refundNumber:extraNumber,
    providerRefundId:"500000000000000000000103",eventId:"EV-20260912-R103",refundCents:1,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+4000).toISOString()});
  const extraReceipt=await refunds.receive(extra.rawBody,extra.headers);
  expect(await refunds.processOne(extraReceipt.inboxId)).toBe("exception");
  expect((await pool.query(`SELECT exception_code FROM commission_refund_inbox WHERE id=$1`,[extraReceipt.inboxId])).rows[0].exception_code)
    .toBe("REFUND_CUMULATIVE_OVERDRAW");
  await expect(pool.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,
    amount_cents,reverse_of,source_fact_id,actor_principal_id)
    SELECT $1,$2,'forged-refund-reversal-0001','refund_reversal',-1,id,$3,'isolated-test'
    FROM commission_ledger_entry WHERE order_id=$1 AND kind='accrual'`,
    [order.id,referrer,randomUUID()])).rejects.toThrow();
});

it("holds an abnormal refund without reversal and accepts only a later signed success",async()=>{
  const order=await seedOrder("5"),transactionId="420000000000000000000105";
  const paid=notification(order.number,transactionId,"EV-20260912-0105",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const payment=await processor.receive(paid.rawBody,paid.headers);
  expect(await processor.processOne(payment.inboxId)).toBe("applied");
  const refundNumber="RF2026091200000005";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber,refundCents:5000});
  const abnormal=refundNotification({orderNumber:order.number,transactionId,refundNumber,
    providerRefundId:"500000000000000000000105",eventId:"EV-20260912-R105A",refundCents:5000,status:"ABNORMAL"});
  const initial=await refunds.receive(abnormal.rawBody,abnormal.headers);
  expect(await refunds.processOne(initial.inboxId)).toBe("applied");
  expect((await pool.query(`SELECT state FROM commission_refund_intent WHERE out_refund_no=$1`,[refundNumber])).rows[0].state)
    .toBe("abnormal");
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1 AND kind='refund_reversal'`,[order.id])).rows[0].n)
    .toBe(0);
  const success=refundNotification({orderNumber:order.number,transactionId,refundNumber,
    providerRefundId:"500000000000000000000105",eventId:"EV-20260912-R105S",refundCents:5000,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+3000).toISOString()});
  const later=await refunds.receive(success.rawBody,success.headers);
  expect(await refunds.processOne(later.inboxId)).toBe("applied");
  expect((await pool.query(`SELECT amount_cents FROM commission_ledger_entry WHERE order_id=$1 AND kind='refund_reversal'`,[order.id])).rows[0].amount_cents)
    .toBe("-1000");
  const tampered=Buffer.from(success.rawBody.toString().replace("REFUND.SUCCESS","REFUND.CLOSED"));
  await expect(refunds.receive(tampered,success.headers)).rejects.toThrow();
});

it("records an ordinary order refund without a commission ledger and rejects excess freight allocation",async()=>{
  const order=await seedOrder("6",null),transactionId="420000000000000000000106";
  const paid=notification(order.number,transactionId,"EV-20260912-0106",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const payment=await processor.receive(paid.rawBody,paid.headers);
  expect(await processor.processOne(payment.inboxId)).toBe("applied");
  const ordinaryNumber="RF2026091200000006";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber:ordinaryNumber,
    refundCents:5000,eligibleCents:0});
  const ordinary=refundNotification({orderNumber:order.number,transactionId,refundNumber:ordinaryNumber,
    providerRefundId:"500000000000000000000106",eventId:"EV-20260912-R106",refundCents:5000,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+2000).toISOString()});
  const ordinaryReceipt=await refunds.receive(ordinary.rawBody,ordinary.headers);
  expect(await refunds.processOne(ordinaryReceipt.inboxId)).toBe("applied");
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1`,[order.id])).rows[0].n).toBe(0);
  const freightNumber="RF2026091200000007";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber:freightNumber,
    refundCents:1,eligibleCents:0,shippingCents:1});
  const freight=refundNotification({orderNumber:order.number,transactionId,refundNumber:freightNumber,
    providerRefundId:"500000000000000000000107",eventId:"EV-20260912-R107",refundCents:1,status:"SUCCESS",
    successTime:new Date(order.createdAt.getTime()+3000).toISOString()});
  const freightReceipt=await refunds.receive(freight.rawBody,freight.headers);
  expect(await refunds.processOne(freightReceipt.inboxId)).toBe("exception");
  expect((await pool.query(`SELECT exception_code FROM commission_refund_inbox WHERE id=$1`,[freightReceipt.inboxId])).rows[0].exception_code)
    .toBe("REFUND_CUMULATIVE_OVERDRAW");
});

it("delays twenty failed payment facts so a later fact is processed, then isolates and safely redrives one",async()=>{
  const order=await seedOrder("7"),ids:string[]=[];
  for(let n=1;n<=21;n++){
    const event=notification(order.number,`42000000000000000007${String(n).padStart(4,"0")}`,
      `EV-PAGED-PAY-${String(n).padStart(4,"0")}`,new Date(order.createdAt.getTime()+1000).toISOString());
    ids.push((await processor.receive(event.rawBody,event.headers)).inboxId);
  }
  for(const id of ids.slice(0,20))expect(await recordMoneyInboxFailure(pool,"payment",id,new Error("synthetic transient"))).toBe("pending");
  const restarted=new VerifiedPaymentInbox(pool,{appId,merchantId,apiV3Key,
    platformKeys:new Map([["PUB_KEY_ID_3000000001",publicPem]])});
  expect(await restarted.processPending(20)).toEqual([{id:ids[20],state:"applied"}]);
  expect(await processor.processPending(20)).toEqual([]);
  expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1 AND kind='accrual'",[order.id])).rows[0].n).toBe(1);
  await pool.query("UPDATE commission_payment_inbox SET next_attempt_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",[ids.slice(0,20)]);
  const concurrent=await Promise.all([processor.processPending(20),restarted.processPending(20)]);
  expect(new Set(concurrent.flat().map(row=>row.id)).size).toBe(20);
  expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1 AND kind='accrual'",[order.id])).rows[0].n).toBe(1);

  const redriveOrder=await seedOrder("8");
  const signed=notification(redriveOrder.number,"420000000000000000000108","EV-RETRY-PAY-0108",
    new Date(redriveOrder.createdAt.getTime()+1000).toISOString());
  const received=await processor.receive(signed.rawBody,signed.headers);
  for(let n=0;n<8;n++)await recordMoneyInboxFailure(pool,"payment",received.inboxId,new Error("synthetic transient"));
  expect((await pool.query("SELECT state,attempt_count,exception_code FROM commission_payment_inbox WHERE id=$1",[received.inboxId])).rows[0])
    .toMatchObject({state:"exception",attempt_count:8,exception_code:"RETRY_EXHAUSTED"});
  expect(await redriveQuarantinedMoneyInbox(pool,"payment",received.inboxId,`member:${referrer}`,"核对通道恢复后重驱")).toMatchObject({state:"pending"});
  expect(await restarted.processPending(20)).toContainEqual({id:received.inboxId,state:"applied"});
  await expect(redriveQuarantinedMoneyInbox(pool,"payment",received.inboxId,`member:${referrer}`,"不能再次重驱已应用事实")).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1 AND kind='accrual'",[redriveOrder.id])).rows[0].n).toBe(1);
});

it("also skips twenty delayed refund facts and applies a later signed refund once",async()=>{
  const order=await seedOrder("9"),transactionId="420000000000000000000109";
  const paid=notification(order.number,transactionId,"EV-RETRY-PAY-0109",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const payment=await processor.receive(paid.rawBody,paid.headers);
  expect(await processor.processOne(payment.inboxId)).toBe("applied");
  const ids:string[]=[];
  for(let n=1;n<=21;n++){
    const refundNumber=`RF-PAGED-${String(n).padStart(4,"0")}`;
    await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber,refundCents:1});
    const event=refundNotification({orderNumber:order.number,transactionId,refundNumber,
      providerRefundId:`50000000000000000009${String(n).padStart(4,"0")}`,
      eventId:`EV-PAGED-REFUND-${String(n).padStart(4,"0")}`,refundCents:1,status:"SUCCESS",
      successTime:new Date(order.createdAt.getTime()+2000).toISOString()});
    ids.push((await refunds.receive(event.rawBody,event.headers)).inboxId);
  }
  for(const id of ids.slice(0,20))expect(await recordMoneyInboxFailure(pool,"refund",id,new Error("synthetic transient"))).toBe("pending");
  const restarted=new VerifiedRefundInbox(pool,{merchantId,apiV3Key,
    platformKeys:new Map([["PUB_KEY_ID_3000000001",publicPem]])});
  expect(await restarted.processPending(20)).toEqual([{id:ids[20],state:"applied"}]);
  expect(await refunds.processPending(20)).toEqual([]);
  expect((await pool.query("SELECT count(*)::int AS n FROM commission_refund_inbox WHERE refund_intent_id=(SELECT id FROM commission_refund_intent WHERE out_refund_no='RF-PAGED-0021') AND state='applied'")).rows[0].n).toBe(1);
});

it("fences stale payment and refund workers after a timed-out claim is replaced",async()=>{
  const order=await seedOrder("12"),transactionId="420000000000000000000112";
  const signed=notification(order.number,transactionId,"EV-CLAIM-FENCE-PAY-0112",
    new Date(order.createdAt.getTime()+1000).toISOString());
  const payment=await processor.receive(signed.rawBody,signed.headers);
  const oldPayment=(await claimDueMoneyInbox(pool,"payment",100)).find(row=>row.id===payment.inboxId)!;
  expect(oldPayment).toBeTruthy();
  await pool.query("UPDATE commission_payment_inbox SET lease_until=now()-interval '1 second' WHERE id=$1",
    [payment.inboxId]);
  const newPayment=(await claimDueMoneyInbox(pool,"payment",100)).find(row=>row.id===payment.inboxId)!;
  expect(newPayment.leaseToken).not.toBe(oldPayment.leaseToken);
  await expect(processor.processOne(payment.inboxId,oldPayment.leaseToken))
    .rejects.toMatchObject({code:"PAYMENT_INBOX_LEASE_LOST"});
  expect(await recordMoneyInboxFailure(pool,"payment",payment.inboxId,new Error("stale payment"),
    oldPayment.leaseToken)).toBe("pending");
  expect((await pool.query("SELECT attempt_count,lease_token FROM commission_payment_inbox WHERE id=$1",
    [payment.inboxId])).rows[0]).toMatchObject({attempt_count:0,lease_token:newPayment.leaseToken});
  expect(await processor.processOne(payment.inboxId,newPayment.leaseToken)).toBe("applied");

  const refundNumber="RF-CLAIM-FENCE-0112";
  await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber,refundCents:100});
  const refundSigned=refundNotification({orderNumber:order.number,transactionId,refundNumber,
    providerRefundId:"500000000000000000000112",eventId:"EV-CLAIM-FENCE-REF-0112",
    refundCents:100,status:"SUCCESS",successTime:new Date(order.createdAt.getTime()+2000).toISOString()});
  const refund=await refunds.receive(refundSigned.rawBody,refundSigned.headers);
  const oldRefund=(await claimDueMoneyInbox(pool,"refund",100)).find(row=>row.id===refund.inboxId)!;
  expect(oldRefund).toBeTruthy();
  await pool.query("UPDATE commission_refund_inbox SET lease_until=now()-interval '1 second' WHERE id=$1",
    [refund.inboxId]);
  const newRefund=(await claimDueMoneyInbox(pool,"refund",100)).find(row=>row.id===refund.inboxId)!;
  expect(newRefund.leaseToken).not.toBe(oldRefund.leaseToken);
  await expect(refunds.processOne(refund.inboxId,oldRefund.leaseToken))
    .rejects.toMatchObject({code:"REFUND_INBOX_LEASE_LOST"});
  expect(await recordMoneyInboxFailure(pool,"refund",refund.inboxId,new Error("stale refund"),
    oldRefund.leaseToken)).toBe("pending");
  expect((await pool.query("SELECT attempt_count,lease_token FROM commission_refund_inbox WHERE id=$1",
    [refund.inboxId])).rows[0]).toMatchObject({attempt_count:0,lease_token:newRefund.leaseToken});
  expect(await refunds.processOne(refund.inboxId,newRefund.leaseToken)).toBe("applied");
});

it("carries sub-threshold released sources into a later non-payable monthly candidate",async()=>{
  const dates=(await pool.query<{earlier:string;later:string;created:Date;early_release:Date;late_release:Date}>(`SELECT
    (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')-interval '2 months 1 day')::date::text AS earlier,
    (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')-interval '1 month 1 day')::date::text AS later,
    (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')-interval '4 months') AT TIME ZONE 'Asia/Shanghai' AS created,
    (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')-interval '3 months'+interval '15 days') AT TIME ZONE 'Asia/Shanghai' AS early_release,
    (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')-interval '2 months'+interval '15 days') AT TIME ZONE 'Asia/Shanghai' AS late_release`)).rows[0]!;
  const operator=(await pool.query("INSERT INTO member(display_name) VALUES('Cycle reviewer fixture') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commission.settlement.approve','fixture','Cycle snapshot fixture','test','integration_fixture')`,[operator]);
  await pool.query(`UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+10 WHERE sku_id=$1`,[sku]);
  const cycles=new SettlementCycleService(pool,new AuthorityService(pool,"test"),"test");
  for(let index=0;index<5;index++){
    const order=await seedOrder(String(100+index),10000,dates.created);
    const event=notification(order.number,`cycle-transaction-${index}-00001`,
      `cycle-notification-${index}-00001`,new Date(order.createdAt.getTime()+1000).toISOString());
    const received=await processor.receive(event.rawBody,event.headers);
    expect(await processor.processOne(received.inboxId)).toBe("applied");
    const releasedAt=index===4?dates.late_release:dates.early_release;
    const attestation=(await pool.query<{id:string}>(`INSERT INTO commerce_fulfillment_attestation
      (order_id,source_kind,source_reference,evidence_sha256,request_key,request_hash,delivered_at,
        release_policy_version,proposed_by_member_id,reviewed_by_member_id,decision_key,decision_hash,
        decision_reason,state,version,decided_at)
      VALUES($1,'isolated_manual_fixture',$2,$3,$4,$5,$6,'isolated-delivery-v1',
        $7,$8,$9,$10,'合成履约复核','verified',2,$11) RETURNING id`,
      [order.id,`cycle-delivery-${index}-001`,"a".repeat(64),`cycle-release-${index}-001`,
        "b".repeat(64),new Date(releasedAt.getTime()-8*86_400_000),operator,buyer,
        `cycle-decision-${index}-001`,"c".repeat(64),releasedAt])).rows[0]!.id;
    await pool.query(`INSERT INTO commission_ledger_entry
      (order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id,occurred_at)
      VALUES($1,$2,$3,'release',2000,$4,'fixture:verified-release',$5)`,
      [order.id,referrer,`cycle-release-ledger-${index}-001`,attestation,releasedAt]);
  }
  const earlier=await cycles.prepare(operator,dates.earlier);
  expect(earlier.members).toEqual([]);
  const later=await cycles.prepare(operator,dates.later);
  expect(later).toMatchObject({payable:false,state:"blocked_tax_and_payout_policy",
    members:[{memberId:referrer,grossCents:10000,orderCount:5,withholdingCents:null,netCents:null}]});
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_settlement_cycle_candidate
    WHERE cycle_id=$1`,[later.id])).rows[0].n).toBe(5);
  await expect(pool.query(`UPDATE commission_settlement_cycle_candidate SET gross_cents=1 WHERE cycle_id=$1`,
    [later.id])).rejects.toMatchObject({code:"55000"});
  const checker=(await pool.query("INSERT INTO member(display_name) VALUES('Cycle independent checker') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commission.settlement.approve','fixture','Cycle independent decision','test','integration_fixture')`,[checker]);
  await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
    VALUES($1,'wechat_miniprogram',$2,'cycle-payee-openid','wechat')`,[referrer,appId]);
  const commands=new SettlementCommandService(pool,new AuthorityService(pool,"test"),
    {} as WechatPayV3Client,"test",{appId,merchantId,sceneId:"ISOLATED_CYCLE",
      notifyUrl:"https://fixture.invalid/v1/payments/wechat/transfer-callback"});
  const intent=await commands.request(referrer,"cycle-intent-0001",
    {amountCents:10000,reason:"合成会员申请仅作意向"});
  await expect(commands.decide(checker,intent.id,"cycle-direct-approval-0001",
    {decision:"approve",expectedVersion:1,reason:"直接申请不得绕过周期批次"}))
    .rejects.toMatchObject({code:"SETTLEMENT_CYCLE_REQUIRED"});
  await expect(commands.approveCycleMember(operator,later.id,"cycle-self-check-0001",
    {memberId:referrer,taxPolicyVersion:"isolated-synthetic-zero-withholding-v1",reason:"同人不得复核周期"}))
    .rejects.toMatchObject({code:"SETTLEMENT_CYCLE_SELF_APPROVAL_FORBIDDEN"});
  await expect(commands.approveCycleMember(checker,later.id,"cycle-bad-tax-0001",
    {memberId:referrer,taxPolicyVersion:"real-zero-tax",reason:"未经批准税务口径"}))
    .rejects.toMatchObject({code:"SETTLEMENT_TAX_POLICY_NOT_APPROVED"});
  const payload={memberId:referrer,taxPolicyVersion:"isolated-synthetic-zero-withholding-v1",
    reason:"独立复核五笔历史来源与合成税务"};
  const approved=await commands.approveCycleMember(checker,later.id,"cycle-approved-0001",payload);
  expect(approved).toMatchObject({cycleId:later.id,amountCents:10000,grossCents:10000,
    withholdingCents:0,taxPolicyVersion:payload.taxPolicyVersion,state:"reserved",replay:false});
  expect(await commands.approveCycleMember(checker,later.id,"cycle-approved-0001",payload))
    .toMatchObject({id:approved.id,replay:true});
  expect(await cycles.prepare(operator,dates.later)).toMatchObject({replay:true,
    members:[{memberId:referrer,requestId:approved.id,requestState:"reserved",
      grossCents:10000,withholdingCents:0,netCents:10000}]});
  expect((await pool.query(`SELECT count(*)::int AS n,sum(amount_cents)::text AS gross
    FROM commission_settlement_allocation WHERE request_id=$1`,[approved.id])).rows[0])
    .toMatchObject({n:5,gross:"10000"});
  await expect(pool.query(`UPDATE commission_settlement_request SET gross_cents=10001 WHERE id=$1`,
    [approved.id])).rejects.toMatchObject({code:"55000"});
  // This independent fixture owns its reservation and closes it before the
  // following test's source-allocation race; it never sends a channel request.
  await pool.query(`UPDATE commission_settlement_request SET state='cancelled',
    finalized_at=clock_timestamp() WHERE id=$1`,[approved.id]);
  const historical=new SettlementCommandService(pool,new AuthorityService(pool,"test"),
    {} as WechatPayV3Client,"test",{appId,merchantId,sceneId:"ISOLATED_CYCLE",
      notifyUrl:"https://fixture.invalid/v1/payments/wechat/transfer-callback",
      legacyDirectFixture:true});
  const oldIntent=await historical.request(referrer,"cycle-old-fixture-intent-001",
    {amountCents:100,reason:"旧版转账协议仅供回归测试"});
  const oldReserved=await historical.decide(checker,oldIntent.id,"cycle-old-fixture-approve-001",
    {decision:"approve",expectedVersion:1,reason:"测试旧版意向不会在默认 worker 发款"});
  expect(oldReserved.state).toBe("reserved");
  expect(await commands.processDue()).toEqual([]);
  expect((await pool.query("SELECT state,cycle_id FROM commission_settlement_request WHERE id=$1",
    [oldReserved.id])).rows[0]).toMatchObject({state:"reserved",cycle_id:null});
  await pool.query(`UPDATE commission_settlement_request SET state='cancelled',
    finalized_at=clock_timestamp() WHERE id=$1`,[oldReserved.id]);
});

it("preserves discounted signed channel payment without posting unsupported cash commission",async()=>{
  const order=await seedOrder("105"),transactionId="420000000000000000000150";
  const paidAt=new Date(order.createdAt.getTime()+1000).toISOString();
  const discounted=notification(order.number,transactionId,"EV-20260912-COUPON-0150",paidAt,9000);
  const received=await processor.receive(discounted.rawBody,discounted.headers);
  expect(received).toMatchObject({persisted:true,state:"pending"});
  expect(await processor.processOne(received.inboxId)).toBe("exception");
  expect((await pool.query(`SELECT amount_cents,payer_total_cents,composition_status,exception_code
    FROM commission_payment_inbox WHERE id=$1`,[received.inboxId])).rows[0]).toMatchObject({
    amount_cents:"10000",payer_total_cents:"9000",composition_status:"unknown_or_discounted",
    exception_code:"PAYMENT_COMPOSITION_UNSUPPORTED"});
  expect((await pool.query(`SELECT status FROM commerce_order WHERE id=$1`,[order.id])).rows[0].status)
    .toBe("pending_payment");
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1`,
    [order.id])).rows[0].n).toBe(0);
  // A later differently-composed signed observation remains immutable and
  // explicitly requires finance reconciliation; it cannot auto-clear the hold.
  const followUp=notification(order.number,transactionId,"EV-20260912-QUERY-0150",paidAt);
  expect(await processor.receive(followUp.rawBody,followUp.headers))
    .toMatchObject({persisted:true,inboxId:received.inboxId,state:"exception"});
  expect((await pool.query(`SELECT composition_status,payer_total_cents FROM
    commission_payment_composition_observation WHERE order_id=$1`,[order.id])).rows[0])
    .toMatchObject({composition_status:"full_cash",payer_total_cents:"10000"});
  expect((await pool.query(`SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1`,
    [order.id])).rows[0].n).toBe(0);
});

it("converts only released source lots 1:1, arbitrates cash reservation, and restores unused credit without rewriting history",async()=>{
  const credit=new ShoppingCreditService(pool,"test");
  const fixture={amountCents:8000,confirmed:true,taxPolicyVersion:"isolated-synthetic-zero-withholding-v1"};
  await expect(new ShoppingCreditService(pool,"staging").convert(referrer,"stage-denied",fixture))
    .rejects.toMatchObject({code:"SHOPPING_CREDIT_LIVE_DISABLED"});
  await expect(credit.convert(referrer,"consent-missing",{...fixture,confirmed:false}))
    .rejects.toMatchObject({code:"CREDIT_CONSENT_AND_TAX_FIXTURE_REQUIRED"});
  const first=await credit.convert(referrer,"credit-source-0001",fixture);
  expect(first).toMatchObject({amountCents:8000,grossCents:8000,withholdingCents:0,
    state:"available",taxPolicyVersion:fixture.taxPolicyVersion});
  expect(await credit.convert(referrer,"credit-source-0001",fixture)).toMatchObject({id:first.id});
  await expect(credit.convert(referrer,"credit-source-0001",{...fixture,amountCents:7000}))
    .rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  const sources=(await pool.query<{amount_cents:string;order_id:string}>(`SELECT order_id,amount_cents
    FROM commission_credit_source WHERE conversion_id=$1 ORDER BY order_id`,[first.id])).rows;
  expect(sources).toHaveLength(4);
  expect(sources.reduce((sum,row)=>sum+Number(row.amount_cents),0)).toBe(8000);
  const movements=(await pool.query<{kind:string;amount_cents:string}>(`SELECT kind,amount_cents
    FROM commission_ledger_entry WHERE source_fact_id=$1 ORDER BY kind`,[first.id])).rows;
  expect(movements).toHaveLength(4);
  expect(movements.every(row=>row.kind==="credit_conversion"&&Number(row.amount_cents)===2000)).toBe(true);
  await expect(credit.cancel(buyer,first.id,"other-owner-cancel"))
    .rejects.toMatchObject({code:"CREDIT_CONVERSION_NOT_FOUND"});
  await pool.query(`INSERT INTO wechat_identity(member_id,provider,app_id,openid,adapter)
    VALUES($1,'wechat_miniprogram',$2,'verified-referrer-credit-openid','wechat')`,[referrer,appId]);
  const operator=(await pool.query("INSERT INTO member(display_name) VALUES('Credit checkout reviewer') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commission.settlement.approve','fixture','Credit race fixture','test','integration_fixture')`,[operator]);
  // Use the real authority service, but no channel request is made by request/decide.
  const reviewerSettlement=new SettlementCommandService(pool,new AuthorityService(pool,"test"),
    {} as WechatPayV3Client,"test",{appId,merchantId,sceneId:"ISOLATED_CREDIT_TEST",
      notifyUrl:"https://fixture.invalid/v1/payments/wechat/transfer-callback",legacyDirectFixture:true});
  const request=await reviewerSettlement.request(referrer,"credit-race-settle",{amountCents:2000,reason:"测试并发现金预占"});
  const outcomes=await Promise.allSettled([
    reviewerSettlement.decide(operator,request.id,"credit-race-approve",{decision:"approve",expectedVersion:1,
      reason:"并发锁校验来源"}),
    credit.convert(referrer,"credit-race-convert",{...fixture,amountCents:2000})
  ]);
  expect(outcomes.filter(outcome=>outcome.status==="fulfilled")).toHaveLength(1);
  expect(outcomes.filter(outcome=>outcome.status==="rejected")).toHaveLength(1);
  await expect(credit.convert(referrer,"credit-overdraw-1",{...fixture,amountCents:1}))
    .rejects.toMatchObject({code:"CREDIT_SOURCE_INSUFFICIENT"});
  const reversed=await credit.cancel(referrer,first.id,"credit-cancel-0001");
  expect(reversed.state).toBe("cancelled");
  expect((await credit.cancel(referrer,first.id,"credit-cancel-0001")).state).toBe("cancelled");
  await expect(credit.cancel(referrer,first.id,"credit-cancel-0002"))
    .rejects.toMatchObject({code:"CREDIT_CONVERSION_ALREADY_CANCELLED"});
  expect((await pool.query(`SELECT COALESCE(sum(amount_cents),0)::text AS total
    FROM commission_ledger_entry WHERE source_fact_id=$1`,[first.id])).rows[0].total).toBe("0");
  expect((await pool.query(`SELECT COALESCE(sum(e.amount_cents),0)::text AS total
    FROM commission_credit_entry e JOIN commission_credit_source s ON s.id=e.source_id
    WHERE s.conversion_id=$1`,[first.id])).rows[0].total).toBe("0");
  const later=await credit.convert(referrer,"credit-later-0001",{...fixture,amountCents:1});
  const page=await credit.listMine(referrer,{limit:"1"});
  expect(page).toMatchObject({totalCount:expect.any(Number),spendable:true,availableCents:1,
    redemptionStatus:"ISOLATED_TEST_ONLY",items:[{id:later.id,availableCents:1}]});
  expect(page.nextCursor).toBeTruthy();
  const continued=await credit.listMine(referrer,{limit:"1",cursor:page.nextCursor!});
  expect(continued.items[0]?.id).not.toBe(later.id);
  expect((await credit.listMine(buyer)).totalCount).toBe(0);
  const affected=(await pool.query<{order_id:string;order_number:string;provider_transaction_id:string;created_at:Date}>(`
    SELECT s.order_id,o.order_number,p.provider_transaction_id,o.created_at
    FROM commission_credit_source s JOIN commerce_order o ON o.id=s.order_id
    JOIN commission_payment_inbox p ON p.order_id=o.id AND p.state='applied'
    WHERE s.conversion_id=$1`,[later.id])).rows[0]!;
  const paidId=(await pool.query<{id:string}>(`SELECT id FROM commission_payment_inbox
    WHERE order_id=$1 AND state='applied'`,[affected.order_id])).rows[0]!.id;
  const refundNumber="RF20260912CREDIT0001";
  await refundIntent({orderId:affected.order_id,paymentId:paidId,refundNumber,refundCents:10000});
  const signed=refundNotification({orderNumber:affected.order_number,
    transactionId:affected.provider_transaction_id,refundNumber,
    providerRefundId:"500000000000000000000151",eventId:"EV-20260912-CREDIT-R151",
    refundCents:10000,status:"SUCCESS",successTime:new Date(Date.now()+1000).toISOString()});
  const refunded=await refunds.receive(signed.rawBody,signed.headers);
  expect(await refunds.processOne(refunded.inboxId)).toBe("applied");
  expect(await refunds.processOne(refunded.inboxId)).toBe("applied");
  const sourceBalance=(await pool.query<{balance:string;frozen:string}>(`SELECT
    sum(e.amount_cents)::text AS balance,
    COALESCE(-sum(e.amount_cents) FILTER(WHERE e.kind='freeze'),0)::text AS frozen
    FROM commission_credit_entry e JOIN commission_credit_source s ON s.id=e.source_id
    WHERE s.conversion_id=$1`,[later.id])).rows[0]!;
  expect(sourceBalance.balance).toBe("0");
  expect(sourceBalance.frozen).toBe("1");
  expect((await credit.listMine(referrer)).items.find(item=>item.id===later.id)?.availableCents).toBe(0);
  await expect(credit.cancel(referrer,later.id,"credit-frozen-cancel-0001"))
    .rejects.toMatchObject({code:"CREDIT_ALREADY_USED_OR_FROZEN"});
});

it('durably fences shipping dispatch, reconciles uncertain uploads and preserves independent order facts',async()=>{
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic shipping operator') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic shipping sync','test','integration_fixture')`,[actor]);
  const options={enabled:true,appId,merchantId,encryptionKey:'71'.repeat(32),hashKey:'82'.repeat(32),keyVersion:'shipping-test-v1'};
  const parcel={trackingNumber:'SYNTHETIC-SHIP-0001',carrierCode:'SF',description:'合成商品 × 1',receiverContactMasked:'****1234'};
  let uploaded=0,queries=0,seen=false;
  const channel={query:async()=>{queries++;return {decision:seen?'matched' as const:'not_uploaded' as const,platformOrderState:seen?2:1,inComplaint:false};},
    uploadOnce:async()=>{uploaded++;seen=true;throw new Error('Synthetic response lost after platform commit');}};
  const service=new ShippingSyncService(pool,new AuthorityService(pool,'test'),options,channel);
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+20 WHERE sku_id=$1',[sku]);
  const order=await seedOrder('SHIP01',null);
  await expect(service.prepare(actor,order.id,'shipping-before-paid-01',parcel,'carrier-proof-fixture'))
    .rejects.toMatchObject({code:'SHIPPING_SETTLED_ORDER_REQUIRED'});
  const paid=notification(order.number,'42000000000000000000SHIP01','EV-SHIPPING-000001',new Date().toISOString());
  const inbox=await processor.receive(paid.rawBody,paid.headers);expect(await processor.processOne(inbox.inboxId)).toBe('applied');
  await expect(service.prepare(buyer,order.id,'shipping-no-role-0001',parcel,'carrier-proof-fixture')).rejects.toThrow();
  const proposal=await service.prepare(actor,order.id,'shipping-idempotent-01',parcel,'carrier-proof-fixture');
  expect(await service.prepare(actor,order.id,'shipping-idempotent-01',parcel,'carrier-proof-fixture')).toEqual(proposal);
  await expect(service.prepare(actor,order.id,'shipping-idempotent-01',{...parcel,trackingNumber:'OTHER'},'carrier-proof-fixture'))
    .rejects.toMatchObject({code:'SHIPPING_PROPOSAL_CONFLICT'});
  const stored=(await pool.query('SELECT encrypted_parcel FROM commerce_shipping_sync WHERE id=$1',[proposal.id])).rows[0];
  expect(stored.encrypted_parcel).not.toContain(parcel.trackingNumber);expect(stored.encrypted_parcel).not.toContain('1234');
  const unavailable=new ShippingSyncService(pool,new AuthorityService(pool,'test'),options,
    {...channel,prepareUpload:async()=>{throw Error('Synthetic token unavailable before HTTP');}});
  expect(await unavailable.processOne(proposal.id)).toBe('prepared');expect(uploaded).toBe(0);
  expect((await pool.query('SELECT dispatched_at FROM commerce_shipping_sync WHERE id=$1',[proposal.id])).rows[0].dispatched_at).toBeNull();
  await pool.query("UPDATE commerce_shipping_sync SET next_attempt_at=now()-interval '1 second' WHERE id=$1",[proposal.id]);
  const concurrent=await Promise.all([service.processOne(proposal.id),service.processOne(proposal.id)]);
  expect(concurrent).toContain('verifying');expect(uploaded).toBe(1);
  await pool.query("UPDATE commerce_shipping_sync SET next_attempt_at=now()-interval '1 second' WHERE id=$1",[proposal.id]);
  expect(await service.processOne(proposal.id)).toBe('synced');expect(uploaded).toBe(1);expect(queries).toBe(3);
  expect(await service.processOne(proposal.id)).toBe('idle');
  await expect(pool.query("UPDATE commerce_shipping_sync SET state='prepared',dispatched_at=NULL WHERE id=$1",[proposal.id])).rejects.toThrow();
  expect((await pool.query('SELECT status FROM commerce_order WHERE id=$1',[order.id])).rows[0].status).toBe('paid');
  expect((await pool.query('SELECT count(*)::int n FROM commerce_fulfillment_attestation WHERE order_id=$1',[order.id])).rows[0].n).toBe(0);

  const crashed=await seedOrder('SHIP03',null);
  const crashEvent=notification(crashed.number,'42000000000000000000SHIP03','EV-SHIPPING-000003',new Date().toISOString());
  const crashPaid=await processor.receive(crashEvent.rawBody,crashEvent.headers);expect(await processor.processOne(crashPaid.inboxId)).toBe('applied');
  const crashJob=await service.prepare(actor,crashed.id,'shipping-crash-recovery-01',parcel,'carrier-proof-fixture');
  // The worker died after the durable dispatch fence. Even after five
  // queries, it can leave the read-only lane only on proof or expiry.
  await pool.query(`UPDATE commerce_shipping_sync SET state='dispatching',dispatched_at=now()-interval '25 hours',query_attempts=4,
    claim_token=gen_random_uuid(),lease_until=now()-interval '1 minute' WHERE id=$1`,[crashJob.id]);
  seen=false; // Even a lagging provider read must never authorize a second upload.
  expect(await service.processOne(crashJob.id)).toBe('manual_review');
  expect(await service.processOne(crashJob.id)).toBe('idle');
  expect(uploaded).toBe(1);

  await expect(service.reconcile(buyer,crashed.id,'manual-query-denied-01',{evidenceReference:'synthetic-case-001'})).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  const missing=await service.reconcile(actor,crashed.id,'manual-query-missing-01',{evidenceReference:'synthetic-case-001'});
  expect(missing).toMatchObject({state:'manual_review',queryOutcome:'not_uploaded',queryOnly:true});
  const beforeReplay=queries;
  expect(await service.reconcile(actor,crashed.id,'manual-query-missing-01',{evidenceReference:'synthetic-case-001'})).toEqual(missing);
  expect(queries).toBe(beforeReplay);
  await expect(service.reconcile(actor,crashed.id,'manual-query-missing-01',{evidenceReference:'synthetic-case-002'})).rejects.toMatchObject({code:'SHIPPING_RECOVERY_IDEMPOTENCY_CONFLICT'});
  await expect(pool.query("UPDATE commerce_shipping_sync SET query_attempts=0,state='prepared' WHERE id=$1",[crashJob.id])).rejects.toThrow('SHIPPING_SYNC_HISTORY_IMMUTABLE');
  await expect(pool.query("UPDATE commerce_shipping_sync SET last_code=NULL WHERE id=$1",[crashJob.id])).rejects.toThrow('SHIPPING_SYNC_HISTORY_IMMUTABLE');
  seen=true;
  // Provider calls execute with no authority locks held; revoke during response.
  const revokedQuery=new ShippingSyncService(pool,new AuthorityService(pool,'test'),options,{
    ...channel,query:async()=>{
      await pool.query("UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture' WHERE member_id=$1 AND capability='commerce.fulfillment.manage' AND revoked_at IS NULL",[actor]);
      return {decision:'matched' as const,platformOrderState:2,inComplaint:false};
    }
  });
  await expect(revokedQuery.reconcile(actor,crashed.id,'manual-query-revoked-01',{evidenceReference:'synthetic-case-003'})).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  expect((await pool.query('SELECT state FROM commerce_shipping_sync WHERE id=$1',[crashJob.id])).rows[0].state).toBe('manual_review');
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic regrant','test','integration_fixture')`,[actor]);
  expect(await service.reconcile(actor,crashed.id,'manual-query-matched-01',{evidenceReference:'synthetic-case-004'}))
    .toMatchObject({state:'synced',queryOutcome:'matched',queryOnly:true});
  expect(uploaded).toBe(1);
  expect((await pool.query('SELECT query_attempts,state FROM commerce_shipping_sync WHERE id=$1',[crashJob.id])).rows[0]).toEqual({query_attempts:5,state:'synced'});
  expect((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='commerce.shipping.reconcile' AND object_id=$1",[crashJob.id])).rows[0].n).toBe(2);

  const next=await seedOrder('SHIP02',null);
  const event=notification(next.number,'42000000000000000000SHIP02','EV-SHIPPING-000002',new Date().toISOString());
  const received=await processor.receive(event.rawBody,event.headers);expect(await processor.processOne(received.inboxId)).toBe('applied');
  const pending=await service.prepare(actor,next.id,'shipping-revoke-role-01',parcel,'carrier-proof-fixture');
  await pool.query("UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture',revoke_reason='Synthetic revocation' WHERE member_id=$1 AND capability='commerce.fulfillment.manage' AND revoked_at IS NULL",[actor]);
  expect(await service.processOne(pending.id)).toBe('manual_review');expect(uploaded).toBe(1);
});

it('waits for WeChat visibility without losing the first upload or resending a disputed parcel',async()=>{
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const {DomainError}=await import('@cisme/domain');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic visibility operator') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic visibility check','test','integration_fixture')`,[actor]);
  const options={enabled:true,appId,merchantId,encryptionKey:'71'.repeat(32),hashKey:'82'.repeat(32),keyVersion:'shipping-test-v1'};
  const parcel={trackingNumber:'SYNTHETIC-SHIP-0101',carrierCode:'YTO',description:'合成商品 × 1'};
  const pending={decision:'not_uploaded' as const,platformOrderState:1,inComplaint:false};
  const matched={decision:'matched' as const,platformOrderState:2,inComplaint:false};
  const missing=async()=>{throw new DomainError('WECHAT_SHIPPING_ORDER_NOT_FOUND','Synthetic missing order',409);};
  const query=vi.fn<() => Promise<typeof pending|typeof matched>>(missing);
  const uploadOnce=vi.fn(async()=>{throw new Error('Synthetic timeout after dispatch');});
  const service=new ShippingSyncService(pool,new AuthorityService(pool,'test'),options,{query,uploadOnce});
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+4 WHERE sku_id=$1',[sku]);
  const prepare=async(suffix:string)=>{
    const order=await seedOrder(suffix,null);
    const event=notification(order.number,'42000000000000000000'+suffix,'EV-SHIPPING-'+suffix,new Date().toISOString());
    const received=await processor.receive(event.rawBody,event.headers);
    expect(await processor.processOne(received.inboxId)).toBe('applied');
    return service.prepare(actor,order.id,'shipping-visibility-'+suffix,{...parcel,trackingNumber:'SYNTHETIC-'+suffix},'carrier-proof-fixture');
  };
  const due=(id:string)=>pool.query('UPDATE commerce_shipping_sync SET next_attempt_at=now() WHERE id=$1',[id]);
  const read=async(id:string)=>(await pool.query(`SELECT state,query_attempts,last_code,dispatched_at,
    extract(epoch FROM next_attempt_at-updated_at)::int AS delay FROM commerce_shipping_sync WHERE id=$1`,[id])).rows[0];
  const delayed=await prepare('VIS01');
  query.mockRejectedValueOnce(new Error('Synthetic connection lost'));
  for (let n=1;n<=6;n++){
    await due(delayed.id);
    expect(await service.processOne(delayed.id)).toBe('prepared');
    expect(await service.processOne(delayed.id)).toBe('idle');
    expect(await read(delayed.id)).toMatchObject({dispatched_at:null,query_attempts:Math.min(5,n),
      last_code:n===1?'QUERY_UNAVAILABLE':'WECHAT_SHIPPING_ORDER_NOT_FOUND',delay:n<5?5*2**n:300});
  }
  expect(query).toHaveBeenCalledTimes(6);expect(uploadOnce).not.toHaveBeenCalled();
  query.mockResolvedValueOnce(pending);
  await due(delayed.id);
  const race=await Promise.all([service.processOne(delayed.id),service.processOne(delayed.id)]);
  expect(race.sort()).toEqual(['idle','verifying']);
  expect(uploadOnce).toHaveBeenCalledOnce();
  const sent=await read(delayed.id);
  expect(sent).toMatchObject({query_attempts:5,dispatched_at:expect.any(Date),last_code:'UPLOAD_OUTCOME_UNKNOWN_QUERY_REQUIRED'});
  // Once dispatched, a missing order and then a lagging "not uploaded"
  // observation must both keep checking this exact parcel, even on restart.
  const resumed=new ShippingSyncService(pool,new AuthorityService(pool,'test'),options,{query,uploadOnce});
  for (const code of ['WECHAT_SHIPPING_ORDER_NOT_FOUND','NOT_UPLOADED']){
    if (code==='NOT_UPLOADED') query.mockResolvedValueOnce(pending);
    await due(delayed.id);expect(await resumed.processOne(delayed.id)).toBe('verifying');
    expect(await read(delayed.id)).toMatchObject({last_code:code,dispatched_at:sent.dispatched_at,query_attempts:5,delay:300});
  }
  query.mockResolvedValueOnce(matched);await due(delayed.id);
  expect(await resumed.processOne(delayed.id)).toBe('synced');
  expect(await read(delayed.id)).toMatchObject({last_code:'MATCHED',dispatched_at:sent.dispatched_at});

  const expired=await prepare('VIS02');
  await pool.query(`UPDATE commerce_shipping_sync SET state='dispatching',dispatched_at=now()-interval '25 hours',
    query_attempts=5,claim_token=gen_random_uuid(),lease_until=now()-interval '1 minute' WHERE id=$1`,[expired.id]);
  expect(await resumed.processOne(expired.id)).toBe('manual_review');
  expect(await read(expired.id)).toMatchObject({last_code:'WECHAT_SHIPPING_ORDER_NOT_FOUND'});
  expect(await resumed.processOne(expired.id)).toBe('idle');
  const wrong=await prepare('VIS03');
  query.mockRejectedValueOnce(new DomainError('WECHAT_SHIPPING_ORDER_BINDING_MISMATCH','Synthetic mismatch',502));
  expect(await resumed.processOne(wrong.id)).toBe('manual_review');
  expect(await read(wrong.id)).toMatchObject({last_code:'WECHAT_SHIPPING_ORDER_BINDING_MISMATCH',dispatched_at:null});
  const revoked=await prepare('VIS04');
  query.mockImplementationOnce(async()=>{
    await pool.query(`UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',revoke_reason='Synthetic withdrawal'
      WHERE member_id=$1 AND capability='commerce.fulfillment.manage' AND revoked_at IS NULL`,[actor]);
    return pending;
  });
  expect(await resumed.processOne(revoked.id)).toBe('manual_review');
  expect((await read(revoked.id)).dispatched_at).toBeNull();
  expect(uploadOnce).toHaveBeenCalledOnce();
});

it('commits local shipment and WeChat intent together without network I/O; receipt stays independent',async()=>{
  const {loadConfig}=await import('@cisme/config');
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const {OrderFulfillmentService}=await import('../../services/api/src/orderFulfillment.js');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic warehouse operator') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic local shipment','test','integration_fixture')`,[actor]);
  const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'local-shipping-fixture',
    UPLOAD_TOKEN_SECRET:'local-shipping-upload',CONTACT_ENCRYPTION_KEY:'31'.repeat(32),CONTACT_HASH_KEY:'32'.repeat(32)});
  const addresses=new DeliveryAddressService(pool,config),authority=new AuthorityService(pool,'test');
  let networkCalls=0;
  const sync=new ShippingSyncService(pool,authority,{enabled:true,appId,merchantId,encryptionKey:'41'.repeat(32),hashKey:'42'.repeat(32),keyVersion:'local-shipping-v1'},
    {query:async()=>{networkCalls++;throw Error('Synthetic offline');},uploadOnce:async()=>{networkCalls++;return {acknowledged:true as const};}});
  const {PaidParcelSource}=await import('../../services/api/src/paidParcel.js');
  const {LogisticsMessageService,logisticsMessageOperation}=await import('../../services/api/src/logisticsMessages.js');
  const messageOptions={encryptionKey:'61'.repeat(32),hashKey:'62'.repeat(32),keyVersion:'synthetic-message-v1'};
  const messageSource=new PaidParcelSource(addresses,sync,{appId,merchantId,imageUrl:()=>`https://staging-api.cisme.cn/v1/catalog/public-images/synthetic-test-only.jpg`});
  let messageCalls=0;
  const messages=new LogisticsMessageService(pool,messageSource,{assertReady:async()=>{},register:async input=>{
    messageCalls++;expect(input.binding.payerOpenid).toBe('verified-buyer-openid');expect(input.receiverPhone).toBe('13800000000');
    const check=await pool.connect();try{await check.query('BEGIN');await check.query('SELECT id FROM member WHERE id=$1 FOR UPDATE NOWAIT',[buyer]);await check.query('ROLLBACK');}finally{check.release();}
    return 'synthetic-message-waybill-token-12345';
  }},messageOptions);
  const service=new OrderFulfillmentService(pool,authority,addresses,sync,true,undefined,messages);
  const dbNow=async()=>new Date((await pool.query('SELECT clock_timestamp() AS time')).rows[0].time);
  const order=await seedOrder('LOCALSHIP01',null,await dbNow());
  const input={carrierCode:'SF',carrierName:'顺丰速运',trackingNumber:'SF123456789001',shippedAt:new Date().toISOString(),evidenceReference:'synthetic-handover-001',expectedOrderVersion:1};
  await expect(service.dispatch(actor,order.id,'local-shipment-0001',input)).rejects.toMatchObject({code:'SHIPMENT_PAID_ORDER_REQUIRED'});
  const paid=notification(order.number,'420000000000000LOCALSHIP01','EV-LOCAL-SHIPPING-01',(await dbNow()).toISOString());
  const received=await processor.receive(paid.rawBody,paid.headers);expect(await processor.processOne(received.inboxId)).toBe('applied');
  input.expectedOrderVersion=(await pool.query('SELECT version FROM commerce_order WHERE id=$1',[order.id])).rows[0].version;
  input.shippedAt=(await dbNow()).toISOString();
  const sealed=addresses.sealOrderSnapshot(buyer,order.id,{recipientName:'合成收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'测试地址1号',postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[order.id,sealed.encryptedPayload,sealed.payloadHmac,sealed.keyVersion,addressId]);
  await expect(service.dispatch(buyer,order.id,'local-shipment-0001',input)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  await expect(service.dispatch(actor,order.id,'local-shipment-invalid',{...input,trackingNumber:'=CMD()'})).rejects.toMatchObject({code:'SHIPMENT_INPUT_INVALID'});
  const {AftersaleService}=await import('../../services/api/src/aftersale.js');
  const cases=new AftersaleService(pool,authority);
  expect(await service.detailManagement(actor,order.id)).toMatchObject({logisticsState:'awaiting_dispatch'});
  const claim=await cases.request(buyer,order.id,'local-shipment-aftersale',{kind:'refund_only',reason:'合成发货竞争售后'});
  expect(await service.managementList(actor,{state:'awaiting_dispatch',orderNumber:order.number})).toMatchObject({items:[]});
  expect(await service.detailManagement(actor,order.id)).toMatchObject({logisticsState:'not_ready',holdReason:'aftersale'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({logisticsState:'not_ready',holdReason:'aftersale'});
  await expect(service.dispatch(actor,order.id,'local-case-held-dispatch',input)).rejects.toMatchObject({code:'SHIPMENT_AFTERSALE_REVIEW_REQUIRED'});
  await expect(service.dispatch(actor,order.id,'local-case-held-no-courier',{deliveryMethod:'pickup',
    evidenceReference:input.evidenceReference,expectedOrderVersion:input.expectedOrderVersion})).rejects.toMatchObject({code:'SHIPMENT_AFTERSALE_REVIEW_REQUIRED'});
  await expect(sync.prepare(actor,order.id,'local-case-held-sync',{carrierCode:'SF',trackingNumber:'SF123456789001',description:'合成包裹'},'synthetic-case-hold')).rejects.toMatchObject({code:'SHIPPING_AFTERSALE_REVIEW_REQUIRED'});
  await cases.act(buyer,claim.id,'local-shipment-case-cancel',{action:'cancel',expectedVersion:1,note:'合成案件撤回后允许重新核验'});
  expect(await service.managementList(actor,{state:'awaiting_dispatch',orderNumber:order.number})).toMatchObject({items:[{id:order.id}]});
  expect(await service.detailManagement(actor,order.id)).toMatchObject({logisticsState:'awaiting_dispatch'});

  const held=await seedOrder('LOCALHOLD01',null,await dbNow());
  const heldPaid=notification(held.number,'420000000000000LOCALHOLD01','EV-LOCAL-HOLD-01',(await dbNow()).toISOString());
  const heldEvent=await processor.receive(heldPaid.rawBody,heldPaid.headers);expect(await processor.processOne(heldEvent.inboxId)).toBe('applied');
  const heldVersion=(await pool.query('SELECT version FROM commerce_order WHERE id=$1',[held.id])).rows[0].version;
  const intent=await refundIntent({orderId:held.id,paymentId:heldEvent.inboxId,refundNumber:'LOCAL-HOLD-REFUND-01',refundCents:10000,eligibleCents:0});
  expect(await service.managementList(actor,{state:'awaiting_dispatch',orderNumber:held.number})).toMatchObject({items:[]});
  await expect(service.dispatch(actor,held.id,'local-held-dispatch-01',{...input,expectedOrderVersion:heldVersion})).rejects.toMatchObject({code:'SHIPMENT_REFUND_REVIEW_REQUIRED'});
  const refundEvent=refundNotification({orderNumber:held.number,transactionId:'420000000000000LOCALHOLD01',refundNumber:'LOCAL-HOLD-REFUND-01',providerRefundId:'500000000000LOCALHOLD01',eventId:'EV-LOCAL-HOLD-REFUND-01',refundCents:10000,status:'SUCCESS',successTime:(await dbNow()).toISOString()});
  const receivedRefund=await refunds.receive(refundEvent.rawBody,refundEvent.headers);expect(await refunds.processOne(receivedRefund.inboxId)).toBe('applied');
  expect((await pool.query('SELECT state FROM commission_refund_intent WHERE id=$1',[intent])).rows[0].state).toBe('succeeded');
  const refundedVersion=(await pool.query('SELECT version FROM commerce_order WHERE id=$1',[held.id])).rows[0].version;
  await expect(service.dispatch(actor,held.id,'local-held-dispatch-02',{...input,expectedOrderVersion:refundedVersion})).rejects.toMatchObject({code:'SHIPMENT_REFUND_REVIEW_REQUIRED'});
  expect(await service.managementList(actor,{state:'all',orderNumber:held.number})).toMatchObject({items:[]});
  const [one,two]=await Promise.all([service.dispatch(actor,order.id,'local-shipment-0001',input),service.dispatch(actor,order.id,'local-shipment-0001',input)]);
  expect(one).toEqual(two);expect(networkCalls).toBe(0);
  expect((await pool.query('SELECT count(*)::int n FROM commerce_shipment WHERE order_id=$1',[order.id])).rows[0].n).toBe(1);
  expect(messageCalls).toBe(0); // Dispatch commits local facts; no notification I/O in its transaction.
  expect((await pool.query('SELECT count(*)::int n FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',[logisticsMessageOperation,one.id])).rows[0].n).toBe(1);
  await Promise.all([messages.processOne(one.id),messages.processOne(one.id)]);expect(messageCalls).toBe(1);
  const messageRow=(await pool.query('SELECT response_body FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',[logisticsMessageOperation,one.id])).rows[0];
  expect(messageRow.response_body.state).toBe('registered');
  for(const clear of ['synthetic-message-waybill-token','13800000000','verified-buyer-openid','SF123456789001'])expect(JSON.stringify(messageRow)).not.toContain(clear);
  await messages.runCycle();expect(messageCalls).toBe(1);
  // Exact synthetic journal reset exercises restart/unknown/blocked-owner lanes;
  // no real account or production dataset is touched.
  const resetMessage=async()=>{await pool.query('DELETE FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',[logisticsMessageOperation,one.id]);const client=await pool.connect();try{await messages.enqueue(client,buyer,order.id,one.id);}finally{client.release();}};
  await resetMessage();let lostMessageCalls=0;
  const lostMessages=new LogisticsMessageService(pool,messageSource,{assertReady:async()=>{},register:async()=>{lostMessageCalls++;throw Error('synthetic response lost');}},messageOptions);
  expect(await lostMessages.processOne(one.id)).toBe('unknown');await lostMessages.processOne(one.id);await lostMessages.runCycle();expect(lostMessageCalls).toBe(1);
  await resetMessage();await pool.query("UPDATE member SET status='blocked' WHERE id=$1",[buyer]);await messages.processOne(one.id);
  expect((await pool.query('SELECT response_body FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',[logisticsMessageOperation,one.id])).rows[0].response_body.state).toBe('cancelled');expect(messageCalls).toBe(1);
  await pool.query("UPDATE member SET status='active' WHERE id=$1",[buyer]);
  await resetMessage();let preflightReady=false,retryMessageCalls=0;
  const {LogisticsRegistrationRejected:MessageRejected}=await import('../../services/api/src/wechatLogisticsQuery.js');
  const refusedMessages=new LogisticsMessageService(pool,messageSource,{assertReady:async()=>{},register:async()=>{
    throw new MessageRejected(9300561,'unclassified rid: private-reference');
  }},messageOptions);
  expect(await refusedMessages.processOne(one.id)).toBe('review');
  expect(await refusedMessages.processOne(one.id)).toBe('busy');
  const refused=(await pool.query('SELECT response_body FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',
    [logisticsMessageOperation,one.id])).rows[0].response_body;
  expect(refused).toMatchObject({providerCode:9300561,attempts:1,rejectedAt:expect.any(String)});
  expect(JSON.stringify(refused)).not.toMatch(/private-reference|unclassified|providerHint/);
  await resetMessage();
  const retriedMessages=new LogisticsMessageService(pool,messageSource,{assertReady:async()=>{if(!preflightReady)throw Error('synthetic permission pending');},register:async()=>{retryMessageCalls++;if(retryMessageCalls===1)throw new MessageRejected(-1);return 'synthetic-message-retry-token-12345';}},messageOptions);
  expect(await retriedMessages.processOne(one.id)).toBe('retry');expect(retryMessageCalls).toBe(0);
  const due=()=>pool.query(`UPDATE idempotency_operation SET response_body=jsonb_set(response_body,'{nextAttemptAt}','"2000-01-01T00:00:00Z"') WHERE operation=$1 AND idempotency_key=$2`,[logisticsMessageOperation,one.id]);
  await due();
  const expiredCredential=new LogisticsMessageService(pool,messageSource,{assertReady:async()=>{},register:async()=>{
    throw new MessageRejected(40014,'invalid access token rid: never-persist-this');
  }},messageOptions);
  expect(await expiredCredential.processOne(one.id)).toBe('retry');
  const pendingRetry=(await pool.query('SELECT response_body FROM idempotency_operation WHERE operation=$1 AND idempotency_key=$2',
    [logisticsMessageOperation,one.id])).rows[0].response_body;
  expect(pendingRetry).toMatchObject({providerCode:40014,attempts:2,bindingHash:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect(JSON.stringify(pendingRetry)).not.toContain('never-persist-this');
  preflightReady=true;await due();expect(await retriedMessages.processOne(one.id)).toBe('retry');expect(retryMessageCalls).toBe(1);
  await retriedMessages.processOne(one.id);expect(retryMessageCalls).toBe(1);await due();expect(await retriedMessages.processOne(one.id)).toBe('registered');expect(retryMessageCalls).toBe(2);
  expect((await pool.query('SELECT quantity FROM commerce_shipment_line WHERE shipment_id=$1',[one.id])).rows).toEqual([{quantity:1}]);
  await expect(service.dispatch(actor,order.id,'local-shipment-0001',{...input,trackingNumber:'SF123456789002'})).rejects.toMatchObject({code:'SHIPMENT_IDEMPOTENCY_CONFLICT'});
  await expect(service.detailMine(referrer,order.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({trackingNumber:input.trackingNumber,logisticsState:'shipped',wechatSyncState:'prepared',receiptConfirmedAt:null});
  await expect(cases.request(buyer,order.id,'local-shipped-refund-only',{kind:'refund_only',reason:'合成已发货仅退款申请'}))
    .rejects.toMatchObject({code:'AFTERSALE_RETURN_REQUIRED',status:409});
  expect(await cases.request(buyer,order.id,'local-shipped-return',{kind:'return_refund',reason:'合成已发货退货退款申请'}))
    .toMatchObject({kind:'return_refund',state:'requested'});
  let trackingCalls=0,blockDuringTracking=false;
  const tracked=new OrderFulfillmentService(pool,authority,addresses,sync,true,{
    query:async(binding,carrier,waybill)=>{
      trackingCalls++;expect(binding).toMatchObject({appId,merchantId,merchantOrderNumber:order.number,payerOpenid:"verified-buyer-openid"});
      expect(carrier).toBe('SF');expect(waybill).toBe(input.trackingNumber);
      // A different connection can lock the owner while the provider executes:
      // no database transaction is held over this external dependency.
      const check=await pool.connect();try{await check.query('BEGIN');await check.query('SELECT id FROM member WHERE id=$1 FOR UPDATE NOWAIT',[buyer]);await check.query('ROLLBACK');}finally{check.release();}
      if(blockDuringTracking)await pool.query("UPDATE member SET status='blocked' WHERE id=$1",[buyer]);
      const observedAt=new Date().toISOString();
      return {observedAt,events:[{time:observedAt,code:300003,state:'delivered' as const,message:'合成签收轨迹'}]};
    },capabilities:async()=>{
      return {observedAt:new Date().toISOString(),accounts:[{carrierCode:'SF',bindingStatusCode:0,quotaAvailable:true}],carriers:[{carrierCode:'SF',name:'顺丰速运',cashOrdersSupported:false}]};
    }});
  await expect(tracked.trackingMine(referrer,order.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});expect(trackingCalls).toBe(0);
  await expect(tracked.trackingMine(buyer,order.id,false,one.version+1)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  expect(trackingCalls).toBe(0);
  expect(await tracked.trackingMine(buyer,order.id)).toMatchObject({orderId:order.id,shipmentId:one.id,source:'wechat_logistics',events:[{state:'delivered',message:''}]});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({logisticsState:'delivered',deliveredAt:expect.any(String),receiptConfirmedAt:null});
  const trackingAudit=(await pool.query("SELECT after_state FROM audit_log WHERE action='commerce.shipment.tracking_read' AND object_id=$1",[one.id])).rows;
  expect(trackingAudit).toHaveLength(1);expect(trackingAudit[0].after_state).toEqual({source:'wechat_logistics',eventCount:1});
  const sameParcel=await tracked.trackingMine(buyer,order.id,false,one.version);
  expect(sameParcel).toMatchObject({refreshDue:false,events:[{state:'delivered',message:''}]});
  expect(trackingCalls).toBe(1);
  await pool.query("UPDATE commerce_shipment_tracking_snapshot SET checked_at=checked_at-interval '6 minutes' WHERE shipment_id=$1",[one.id]);
  const stale=await tracked.trackingMine(buyer,order.id,false,one.version,true);
  expect(stale).toMatchObject({refreshDue:true,events:[{state:'delivered'}]});
  expect(trackingCalls).toBe(1);
  // An outbound denial only blocks the remote request. Local data still
  // requires active membership, the correct owner, parcel and version.
  const {DomainError}=await import('@cisme/domain');
  const deniedTracking=new OrderFulfillmentService(pool,authority,addresses,sync,true,{
    query:async()=>{throw new DomainError('SHIPPING_OUTBOUND_NOT_AUTHORIZED','合成接口拒绝',503);},
    capabilities:async()=>{throw Error('unexpected carrier probe');}
  });
  expect(await deniedTracking.trackingMine(buyer,order.id,false,one.version)).toEqual(stale);
  await expect(deniedTracking.trackingMine(referrer,order.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  await expect(deniedTracking.trackingMine(buyer,order.id,false,one.version+1)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  const deliveryEvents=[{time:stale.events[0]!.time,state:'delivered'}];
  for(const result of [await service.detailMine(buyer,order.id),await service.detailManagement(actor,order.id)]){
    expect(result).toHaveProperty('deliveryEvents',deliveryEvents);
    expect(JSON.stringify(result)).not.toContain('合成签收轨迹');
  }
  blockDuringTracking=true;
  await expect(tracked.trackingMine(buyer,order.id)).rejects.toMatchObject({code:'MEMBER_NOT_ACTIVE'});
  await pool.query("UPDATE member SET status='active' WHERE id=$1",[buyer]);
  expect((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='commerce.shipment.tracking_read' AND object_id=$1",[one.id])).rows[0].n).toBe(1);
  await expect(tracked.logisticsCapabilities(buyer)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  expect(await tracked.logisticsCapabilities(actor)).toMatchObject({accounts:[{carrierCode:'SF'}]});
  const {LogisticsViewService}=await import('../../services/api/src/logisticsView.js');
  const {LogisticsRegistrationRejected}=await import('../../services/api/src/wechatLogisticsQuery.js');
  const queryOptions={encryptionKey:'c'.repeat(64),hashKey:'d'.repeat(64),keyVersion:'synthetic-query-v1',appId,merchantId,
    imageUrl:()=>`https://staging-api.cisme.cn/v1/catalog/public-images/synthetic-test-only.jpg`};
  let registrations=0,ready=true,blockQuery=false;
  const queryView=new LogisticsViewService(pool,addresses,sync,{assertReady:async()=>{if(!ready)throw Error('synthetic no permission');},register:async input=>{
    registrations++;expect(input).toMatchObject({receiverPhone:'13800000000',binding:{appId,merchantId,payerOpenid:'verified-buyer-openid'}});
    const check=await pool.connect();try{await check.query('BEGIN');await check.query('SELECT id FROM member WHERE id=$1 FOR UPDATE NOWAIT',[buyer]);await check.query('ROLLBACK');}finally{check.release();}
    if(blockQuery)await pool.query("UPDATE member SET status='blocked' WHERE id=$1",[buyer]);
    return 'synthetic-private-waybill-token-12345';
  }},queryOptions);
  await expect(queryView.view(actor,order.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});expect(registrations).toBe(0);
  ready=false;await expect(queryView.view(buyer,order.id)).rejects.toThrow('synthetic no permission');
  expect((await pool.query("SELECT count(*)::int n FROM idempotency_operation WHERE operation='commerce.logistics.query' AND idempotency_key=$1",[one.id])).rows[0].n).toBe(0);
  ready=true;blockQuery=true;
  await expect(queryView.view(buyer,order.id)).rejects.toMatchObject({code:'MEMBER_NOT_ACTIVE'});
  await pool.query("UPDATE member SET status='active' WHERE id=$1",[buyer]);
  blockQuery=false;
  const queryResult=await queryView.view(buyer,order.id);
  expect(queryResult).toMatchObject({orderId:order.id,shipmentId:one.id,source:'wechat_logistics_plugin',waybillToken:'synthetic-private-waybill-token-12345'});
  expect(registrations).toBe(1);
  const journal=(await pool.query("SELECT response_body,request_hash FROM idempotency_operation WHERE operation='commerce.logistics.query' AND idempotency_key=$1",[one.id])).rows[0];
  expect(journal.response_body.state).toBe('ready');expect(JSON.stringify(journal)).not.toContain('synthetic-private-waybill-token');
  expect(JSON.stringify(journal)).not.toContain('13800000000');expect(JSON.stringify(journal)).not.toContain('verified-buyer-openid');
  expect(await service.detailMine(buyer,order.id)).toMatchObject({logisticsState:'delivered',deliveredAt:expect.any(String),receiptConfirmedAt:null});
  const job=(await pool.query('SELECT shipping_sync_id FROM commerce_shipment WHERE id=$1',[one.id])).rows[0].shipping_sync_id;
  expect(await sync.processOne(job)).toBe('prepared');
  expect(await service.detailMine(buyer,order.id)).toMatchObject({logisticsState:'delivered',wechatSyncState:'prepared'});
  await expect(service.dispatchBatch(actor,'batch-invalid-01',[{orderId:order.id,...input},{orderId:order.id,...input}])).rejects.toMatchObject({code:'SHIPMENT_BATCH_DUPLICATE_ORDER'});
  await expect(service.importRows(actor,'import-invalid-01',`${order.number}\tSF\t顺丰速运\tSF123456789001\t${input.shippedAt}\nWRONGORDER001\tSF\t顺丰速运\tSF123456789002\t${input.shippedAt}`)).rejects.toMatchObject({code:'SHIPMENT_IMPORT_ORDER_NOT_FOUND'});
  const batch=await service.dispatchBatch(actor,'batch-mixed-001',[{orderId:order.id,...input},{orderId:randomUUID(),...input}]);
  expect(batch.results.map(r=>r.status)).toEqual(['rejected','rejected']);
  expect(await service.managementList(actor,{state:'shipped',orderNumber:order.number})).toMatchObject({items:[{id:order.id,logisticsState:'delivered'}]});
  await expect(service.managementList(buyer,{state:'all'},true)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  const exported=await service.managementList(actor,{state:'shipped',orderNumber:order.number},true);
  expect(exported.workbook?.subarray(0,2).toString()).toBe('PK');
  const parsedExport=parseFulfillmentWorkbook(exported.workbook!);
  expect(parsedExport.rowCount).toBe(1);expect(parsedExport.rows).toContain(order.number);expect(parsedExport.rows).toContain('SF123456789001');
  expect(parsedExport.rows).not.toContain('13800000000');
  const audit=(await pool.query("SELECT principal_id,after_state,created_at FROM audit_log WHERE action='commerce.shipment.export' AND principal_id=$1",[`member:${actor}`])).rows;
  expect(audit).toHaveLength(1);expect(audit[0].after_state.count).toBe(1);expect(JSON.stringify(audit)).not.toContain('13800000000');
  const heldExport=await service.managementList(actor,{state:'awaiting_dispatch',orderNumber:held.number},true);
  expect(heldExport.workbook?.subarray(0,2).toString()).toBe('PK');
  expect(heldExport.workbook?.toString('utf8')).not.toContain(held.number);
  async function readyParcel(suffix:string){
    const created=await seedOrder(suffix,null,await dbNow());
    const paidEvent=notification(created.number,`420000000000${suffix}`,`EV-${suffix}`,(await dbNow()).toISOString());
    const payment=await processor.receive(paidEvent.rawBody,paidEvent.headers);expect(await processor.processOne(payment.inboxId)).toBe('applied');
    const snapshot=addresses.sealOrderSnapshot(buyer,created.id,{recipientName:'合成收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'测试地址2号',postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
    await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
      VALUES($1,$2,$3,$4,$5,1)`,[created.id,snapshot.encryptedPayload,snapshot.payloadHmac,snapshot.keyVersion,addressId]);
    return {...created,version:(await pool.query('SELECT version FROM commerce_order WHERE id=$1',[created.id])).rows[0].version};
  }
  const bulkA=await readyParcel('LOCALBULKA'),bulkB=await readyParcel('LOCALBULKB');
  const bulkTime=(await dbNow()).toISOString();
  const rows=`${bulkA.number}\tSF\t顺丰速运\tSF123456789010\t${bulkTime}\n${bulkB.number}\tSF\t顺丰速运\tSF123456789011\t${bulkTime}`;
  const workbook=fulfillmentWorkbook([['订单号','快递代码','快递名称','运单号','实际交寄时间'],...rows.split('\n').map(row=>row.split('\t'))]);
  const preview=parseFulfillmentWorkbook(workbook);expect(preview.rowCount).toBe(2);
  const bulk=await service.importRows(actor,'import-success-0001',preview.rows);
  expect(bulk.results.map(r=>r.status)).toEqual(['accepted','accepted']);
  await pool.query('UPDATE commerce_order SET version=version+1 WHERE id=$1',[bulkA.id]); // Later independent order change.
  expect(await service.importRows(actor,'import-success-0001',rows)).toEqual(bulk);
  await expect(service.importRows(actor,'import-success-0001',rows.replace('SF123456789010','SF123456789999'))).rejects.toMatchObject({code:'SHIPMENT_IMPORT_IDEMPOTENCY_CONFLICT'});
  const importPlan=(await pool.query("SELECT response_body FROM idempotency_operation WHERE operation='commerce.shipment.import_plan' AND idempotency_key='import-success-0001'")).rows[0].response_body;
  expect(importPlan).toEqual([{orderId:bulkA.id,expectedOrderVersion:bulkA.version},{orderId:bulkB.id,expectedOrderVersion:bulkB.version}]);
  expect((await pool.query('SELECT count(*)::int n FROM commerce_shipment WHERE order_id=ANY($1::uuid[])',[[bulkA.id,bulkB.id]])).rows[0].n).toBe(2);
  let uncertainCalls=0;
  const unknownQuery=new LogisticsViewService(pool,addresses,sync,{assertReady:async()=>{},register:async()=>{uncertainCalls++;throw Error('synthetic response lost');}},queryOptions);
  await expect(unknownQuery.view(buyer,bulkA.id)).rejects.toThrow('synthetic response lost');
  await expect(unknownQuery.view(buyer,bulkA.id)).rejects.toMatchObject({code:'LOGISTICS_QUERY_OUTCOME_UNKNOWN'});expect(uncertainCalls).toBe(1);
  let rejectedCalls=0;
  const rejectedQuery=new LogisticsViewService(pool,addresses,sync,{assertReady:async()=>{},register:async()=>{rejectedCalls++;if(rejectedCalls===1)throw new LogisticsRegistrationRejected(9300559);return 'synthetic-second-waybill-token-12345';}},queryOptions);
  await expect(rejectedQuery.view(buyer,bulkB.id)).rejects.toMatchObject({code:'LOGISTICS_QUERY_REJECTED'});
  const readQuery=async()=> (await pool.query(`SELECT response_body FROM idempotency_operation WHERE
    operation='commerce.logistics.query' AND idempotency_key=(SELECT id::text FROM commerce_shipment WHERE order_id=$1)`,
    [bulkB.id])).rows[0].response_body;
  expect(await readQuery()).toMatchObject({state:'rejected',providerCode:9300559,rejectedAt:expect.any(String)});
  const {LogisticsQueryNotDispatched}=await import('../../services/api/src/wechatLogisticsQuery.js');
  const beforeSend=new LogisticsViewService(pool,addresses,sync,{assertReady:async()=>{},register:async()=>{
    throw new LogisticsQueryNotDispatched();
  }},queryOptions);
  await expect(beforeSend.view(buyer,bulkB.id)).rejects.toMatchObject({code:'LOGISTICS_QUERY_NOT_DISPATCHED'});
  expect(await readQuery()).toEqual({state:'rejected',notDispatched:true});
  const concurrentViews=await Promise.allSettled([rejectedQuery.view(buyer,bulkB.id),rejectedQuery.view(buyer,bulkB.id)]);
  expect(concurrentViews.some(r=>r.status==='fulfilled')).toBe(true);expect(rejectedCalls).toBe(2);
  let grantActive=true,probes=0;
  const offline=new LogisticsViewService(pool,addresses,sync,{assertAuthorized(){if(!grantActive)throw Error('revoked');},
    assertReady:async()=>{probes++;throw Error('directory outage');},register:async()=>{throw Error('no replay');}},queryOptions);
  expect(await offline.view(buyer,bulkB.id)).toMatchObject({waybillToken:'synthetic-second-waybill-token-12345'});
  grantActive=false;
  await expect(offline.view(buyer,bulkB.id)).rejects.toThrow('revoked');
  grantActive=true;
  await pool.query("INSERT INTO commerce_wdt_review VALUES($1,'WDT_PARCEL_CANCELLED',false,now())",[bulkB.id]);
  await expect(offline.view(buyer,bulkB.id)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  await expect(service.trackingMine(buyer,bulkB.id)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  expect(probes).toBe(0);
  await pool.query("DELETE FROM commerce_wdt_review WHERE order_id=$1 AND reason='WDT_PARCEL_CANCELLED'",[bulkB.id]);

  const partialOrder=await readyParcel('LOCALPARTIAL');
  const partialEntries=[{orderId:partialOrder.id,...input,shippedAt:(await dbNow()).toISOString(),expectedOrderVersion:partialOrder.version},
    {orderId:randomUUID(),...input}];
  const partial=await service.dispatchBatch(actor,'batch-partial-001',partialEntries);
  expect(partial.results.map(r=>r.status)).toEqual(['accepted','rejected']);
  expect(await service.dispatchBatch(actor,'batch-partial-001',partialEntries)).toEqual(partial);
  await expect(pool.query("UPDATE commerce_order SET fulfillment_policy='{}' WHERE id=$1",[order.id])).rejects.toThrow('FULFILLMENT_PROMISE_IMMUTABLE');
  await expect(pool.query("UPDATE commerce_checkout_quote SET fulfillment_policy='{}' WHERE id=(SELECT source_quote_id FROM commerce_order WHERE id=$1)",[order.id])).rejects.toThrow('FULFILLMENT_PROMISE_IMMUTABLE');
  const ledgerBefore=(await pool.query('SELECT count(*)::int n FROM commission_ledger_entry')).rows[0].n;
  await expect(service.confirmReceipt(referrer,order.id,'local-receipt-0001',1)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  const receipt=await service.confirmReceipt(buyer,order.id,'local-receipt-0001',1);
  expect(await service.confirmReceipt(buyer,order.id,'local-receipt-0001',1)).toEqual(receipt);
  expect(await service.detailMine(buyer,order.id)).toMatchObject({version:2,logisticsState:'delivered',deliveredAt:expect.any(String),receiptConfirmedAt:receipt.receiptConfirmedAt});
  expect(await tracked.trackingMine(buyer,order.id,false,2)).toMatchObject({refreshDue:false,events:[{state:'delivered',message:''}]});
  expect(trackingCalls).toBe(2);

  const shippingCallsBefore=networkCalls;
  const {WechatReceiptService}=await import('../../services/api/src/wechatReceipt.js');
  let platformState=1,receiptQueries=0;
  const receiptReader=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async binding=>{
    receiptQueries++;expect(binding).toMatchObject({merchantId,merchantOrderNumber:order.number,
      transactionId:'420000000000000LOCALSHIP01',payerOpenid:'verified-buyer-openid',payerTotalCents:10000});
    return {platformOrderState:platformState,inComplaint:false};
  }});
  await expect(receiptReader.queryMine(referrer,order.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  expect(receiptQueries).toBe(0);
  for(const [state,label,canOpen] of [[1,'awaiting_shipping',false],[2,'shipped',false],
    [3,'confirmed',false],[4,'completed',false],[6,'settlement_pending',false],
    [77,'unknown',false]] as const){
    platformState=state;
    expect(await receiptReader.queryMine(buyer,order.id)).toMatchObject({status:label,canOpenComponent:canOpen});
    expect(await service.detailMine(buyer,order.id)).toMatchObject({receiptConfirmedAt:receipt.receiptConfirmedAt,
      wechatReceipt:{status:label,canOpenComponent:canOpen}});
  }
  expect(receiptQueries).toBe(6); // Refund is terminal and exercised separately below.
  const {portableQuerySpecs}=await import('../../services/api/src/privacyPortableQueries.js');
  const receiptSpec=portableQuerySpecs.find(spec=>spec.collection==='wechatReceiptObservations');
  expect(receiptSpec).toBeDefined();
  const ownerParts=await pool.query(receiptSpec!.sql,[buyer]);
  const otherParts=await pool.query(receiptSpec!.sql,[referrer]);
  expect(ownerParts.rows).toEqual([expect.objectContaining({order_id:order.id,platform_order_state:77})]);
  expect(otherParts.rows).toEqual([]);
  let entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(resolve=>{entered=resolve;});
  const delayed=new Promise<{platformOrderState:number;inComplaint:boolean}>(resolve=>{release=()=>resolve({platformOrderState:2,inComplaint:false});});
  const oldQuery=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{entered();return delayed;}}).queryMine(buyer,order.id);
  await waiting;
  platformState=3;
  expect(await receiptReader.queryMine(buyer,order.id)).toMatchObject({status:'confirmed'});
  release();
  await expect(oldQuery).rejects.toMatchObject({code:'WECHAT_RECEIPT_NEWER_QUERY_EXISTS'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'confirmed'}});
  const revokedReader=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{
    await pool.query("UPDATE member SET status='blocked' WHERE id=$1",[buyer]);
    return {platformOrderState:4,inComplaint:false};
  }});
  await expect(revokedReader.queryMine(buyer,order.id)).rejects.toMatchObject({code:'MEMBER_NOT_ACTIVE'});
  await pool.query("UPDATE member SET status='active' WHERE id=$1",[buyer]);
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'confirmed'}});
  const changedOrderReader=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{
    await pool.query('UPDATE commerce_order SET version=version+1 WHERE id=$1',[order.id]);
    return {platformOrderState:4,inComplaint:false};
  }});
  await expect(changedOrderReader.queryMine(buyer,order.id)).rejects.toMatchObject({code:'WECHAT_RECEIPT_BINDING_CHANGED'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'confirmed'}});
  // A shipped, verified order must keep moving when the buyer never opens the
  // mini program again. Only the synthetic shipping journal state is advanced.
  await pool.query('DELETE FROM commerce_wechat_receipt_observation WHERE order_id=$1',[order.id]);
  const {WechatReceiptWatch}=await import('../../services/api/src/wechatReceiptWatch.js');
  const failedManual=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{throw Error('synthetic unavailable');}});
  await expect(failedManual.queryMine(buyer,order.id)).rejects.toThrow('synthetic unavailable');
  // The manual attempt was recorded before its read failed, while upload is prepared.
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  let prematureQueries=0;
  const waitingWatch=new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async()=>{
    prematureQueries++;return {platformOrderState:3,inComplaint:false};
  }});
  expect(await waitingWatch.runCycle()).toMatchObject({processed:0,status:'processed'});
  expect(prematureQueries).toBe(0);
  expect((await pool.query('SELECT watch_state,watch_last_error_code,watch_next_attempt_at FROM commerce_wechat_receipt_observation WHERE order_id=$1',[order.id])).rows[0])
    .toMatchObject({watch_state:'active',watch_last_error_code:'SHIPPING_SYNC_PENDING',watch_next_attempt_at:expect.any(Date)});
  const wrongShipment=(await pool.query('SELECT id FROM commerce_shipment WHERE order_id=$1',[bulkB.id])).rows[0].id;
  await pool.query(`INSERT INTO commerce_wechat_receipt_observation
    (order_id,shipment_id,payment_inbox_id,watch_next_attempt_at)
    SELECT o.id,$2,i.id,clock_timestamp()-interval '1 minute' FROM commerce_order o
    JOIN commission_payment_inbox i ON i.order_id=o.id AND i.state='applied' WHERE o.id=$1`,[bulkA.id,wrongShipment]);
  expect(await waitingWatch.runCycle()).toMatchObject({processed:0,status:'processed'});
  expect((await pool.query('SELECT watch_state,watch_last_error_code FROM commerce_wechat_receipt_observation WHERE order_id=$1',[bulkA.id])).rows[0])
    .toMatchObject({watch_state:'manual_review',watch_last_error_code:'PAYMENT_OR_SHIPMENT_BINDING_CHANGED'});
  await pool.query('DELETE FROM commerce_wechat_receipt_observation WHERE order_id=$1',[bulkA.id]);
  await pool.query("UPDATE commerce_shipping_sync SET state='synced' WHERE id=$1",[job]);
  // Advance only this observation's synthetic due time; no buyer visit is needed.
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  const {CommerceOrderService}=await import('../../services/api/src/commerceOrders.js');
  const lists=new CommerceOrderService(pool,authority,addresses,null as never,
    {enabled:false,quoteTtlMinutes:15,pendingOrderTtlMinutes:15});
  let unattendedState=2,unattendedCalls=0;
  const readOnly={queryOrder:async(binding: {transactionId:string})=>{
    unattendedCalls++;expect(binding.transactionId).toBe('420000000000000LOCALSHIP01');
    const other=await pool.connect();try{await other.query('BEGIN');
      await other.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE NOWAIT',[order.id]);
      await other.query('ROLLBACK');}finally{other.release();}
    return {platformOrderState:unattendedState,inComplaint:false};
  }};
  const watch=new WechatReceiptWatch(pool,appId,merchantId,readOnly);
  expect(await watch.runCycle()).toMatchObject({processed:1,status:'processed'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'shipped'}});
  expect((await lists.listMine(buyer,{limit:20})).items.find(item=>item.id===order.id)?.wechatReceipt).toMatchObject({status:'shipped'});
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  unattendedState=6;
  expect(await new WechatReceiptWatch(pool,appId,merchantId,readOnly).runCycle()).toMatchObject({processed:1});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'settlement_pending'}});
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  unattendedState=3;
  expect(await watch.runCycle()).toMatchObject({processed:1});
  expect((await lists.listMine(buyer,{limit:20})).items.find(item=>item.id===order.id)?.wechatReceipt).toMatchObject({status:'confirmed'});
  expect(await service.managementList(actor,{state:'shipped',orderNumber:order.number})).toMatchObject({items:[{id:order.id,wechatReceipt:{status:'confirmed'}}]});
  // A failed provider/account query cools the lane across process restarts.
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  expect(await new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async()=>{throw Error('synthetic 48001');}}).runCycle())
    .toMatchObject({processed:0,status:'cooldown'});
  const callsAfterFailure=unattendedCalls;
  expect(await new WechatReceiptWatch(pool,appId,merchantId,readOnly).runCycle()).toMatchObject({status:'cooldown'});
  expect(unattendedCalls).toBe(callsAfterFailure);
  await pool.query("UPDATE commerce_wechat_receipt_watch_control SET cooldown_until=clock_timestamp()-interval '1 second'");
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[order.id]);
  let watchEntered!:()=>void,releaseWatch!:()=>void;
  const watchWaiting=new Promise<void>(resolve=>{watchEntered=resolve;});
  const blockedWatch=new Promise<{platformOrderState:number;inComplaint:boolean}>(resolve=>{releaseWatch=()=>resolve({platformOrderState:2,inComplaint:false});});
  const slowWatch=new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async()=>{watchEntered();return blockedWatch;}}).runCycle();
  await watchWaiting;
  expect(await new WechatReceiptWatch(pool,appId,merchantId,readOnly).runCycle()).toMatchObject({processed:0});
  // Manual read takes the query fence; the late worker response cannot undo it.
  platformState=4;
  expect(await receiptReader.queryMine(buyer,order.id)).toMatchObject({status:'completed'});
  releaseWatch();
  expect(await slowWatch).toMatchObject({processed:0});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({wechatReceipt:{status:'completed'}});
  expect((await pool.query('SELECT watch_state FROM commerce_wechat_receipt_observation WHERE order_id=$1',[order.id])).rows[0].watch_state).toBe('complete');
  expect(await watch.runCycle()).toMatchObject({processed:0});
  // One order's mismatched provider response must not cool every other order.
  await pool.query("UPDATE commerce_shipping_sync SET state='synced' WHERE order_id=ANY($1::uuid[])",[[bulkA.id,bulkB.id]]);
  for(const [candidate,minutes] of [[bulkA,10],[bulkB,5]] as const){
    await pool.query(`INSERT INTO commerce_wechat_receipt_observation
      (order_id,shipment_id,payment_inbox_id,watch_next_attempt_at)
      SELECT o.id,s.id,i.id,clock_timestamp()-($2::integer * interval '1 minute')
      FROM commerce_order o JOIN commerce_shipment s ON s.order_id=o.id
      JOIN commission_payment_inbox i ON i.order_id=o.id AND i.state='applied'
      WHERE o.id=$1`,[candidate.id,minutes]);
  }
  const mixedWatch=new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async binding=>{
    if(binding.merchantOrderNumber===bulkA.number)
      throw Object.assign(Error('synthetic order response mismatch'),{code:'WECHAT_RECEIPT_ORDER_BINDING_MISMATCH'});
    return {platformOrderState:3,inComplaint:false};
  }});
  expect(await mixedWatch.runCycle()).toMatchObject({processed:1,status:'processed'});
  expect(await service.detailMine(buyer,bulkB.id)).toMatchObject({wechatReceipt:{status:'confirmed'}});
  expect((await pool.query('SELECT watch_failures,watch_state FROM commerce_wechat_receipt_observation WHERE order_id=$1',
    [bulkA.id])).rows[0]).toMatchObject({watch_failures:1,watch_state:'active'});
  for(let attempt=0;attempt<2;attempt++){
    await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[bulkA.id]);
    expect(await mixedWatch.runCycle()).toMatchObject({processed:0,status:'processed'});
  }
  expect((await pool.query('SELECT watch_state FROM commerce_wechat_receipt_observation WHERE order_id=$1',[bulkA.id])).rows[0])
    .toMatchObject({watch_state:'manual_review'});
  expect(networkCalls).toBe(shippingCallsBefore); // Receipt never reaches the shipping executor.
  expect((await pool.query('SELECT status FROM commerce_order WHERE id=$1',[order.id])).rows[0].status).toBe('paid');
  expect((await pool.query('SELECT count(*)::int n FROM commission_ledger_entry')).rows[0].n).toBe(ledgerBefore);
  await expect(pool.query('DELETE FROM commerce_shipment_line WHERE shipment_id=$1',[one.id])).rejects.toThrow();
  await expect(pool.query('UPDATE commerce_shipment SET receipt_confirmed_at=NULL,version=version+1 WHERE id=$1',[one.id])).rejects.toThrow();
  const exportAuditsBeforeRevoke=(await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='commerce.shipment.export' AND principal_id=$1",[`member:${actor}`])).rows[0].n;
  const revoke=await pool.connect();await revoke.query('BEGIN');
  await revoke.query("UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture' WHERE member_id=$1 AND capability='commerce.fulfillment.manage' AND revoked_at IS NULL",[actor]);
  const racing=service.managementList(actor,{state:'all'},true);
  const denied=expect(racing).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  await revoke.query('COMMIT');revoke.release();await denied;
  expect((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='commerce.shipment.export' AND principal_id=$1",[`member:${actor}`])).rows[0].n).toBe(exportAuditsBeforeRevoke);

});

async function externalFixture(suffix:string){
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+5 WHERE sku_id=$1',[sku]);
  const order=await seedOrder(createHash("sha256").update(`external:${suffix}`).digest("hex").slice(0,12).toUpperCase()),transactionId=`WX-EXTERNAL-${suffix}`,refundNo=`PORTAL-REFUND-${suffix}`;
  const paidAt=new Date(order.createdAt.getTime()+1000).toISOString();
  const event=notification(order.number,transactionId,`EV-EXTERNAL-${suffix}`,paidAt);
  const receipt=await processor.receive(event.rawBody,event.headers);expect(await processor.processOne(receipt.inboxId)).toBe('applied');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic finance operator') RETURNING id")).rows[0].id as string;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.money.reconcile','fixture','Synthetic external refund query','test','integration_fixture')`,[actor]);
  const payload={out_trade_no:order.number,transaction_id:transactionId,out_refund_no:refundNo,
    refund_id:`WX-PORTAL-REFUND-${suffix}`,status:'SUCCESS',create_time:paidAt,
    success_time:new Date(order.createdAt.getTime()+2000).toISOString(),
    amount:{total:10000,payer_total:10000,refund:10000,payer_refund:10000,currency:'CNY'}};
  const calls: Array<{url:string;method:string}>=[];
  let tamper:(data:typeof payload)=>unknown=value=>value,beforeResponse:()=>Promise<void>=async()=>{};
  const fetcher:typeof fetch=async(url,init)=>{
    calls.push({url:String(url),method:String(init?.method)});expect(init?.method).toBe('GET');
    expect(new URL(String(url)).pathname).toBe(`/v3/refund/domestic/refunds/${refundNo}`);
    await beforeResponse();const raw=JSON.stringify(tamper(payload));
    const timestamp=String(Math.floor(Date.now()/1000)),nonce=randomUUID();
    const signature=sign('RSA-SHA256',Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),platform.privateKey).toString('base64');
    return new Response(raw,{headers:{'Wechatpay-Serial':'PUB_KEY_ID_3000000001','Wechatpay-Timestamp':timestamp,
      'Wechatpay-Nonce':nonce,'Wechatpay-Signature':signature}});
  };
  const channel=new WechatPayV3Client(merchantId,'SYNTHETIC-MERCHANT-SERIAL',
    platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),new Map([['PUB_KEY_ID_3000000001',publicPem]]),fetcher);
  const authority=new AuthorityService(pool,'test'),ops=new MoneyOperationsService(pool,authority,channel,processor,refunds,null);
  return {order,actor,refundNo,channel,authority,ops,calls,payload,
    tamper:(fn:typeof tamper)=>{tamper=fn;},beforeResponse:(fn:typeof beforeResponse)=>{beforeResponse=fn;}};
}

it('imports a signed existing portal refund exactly once, reverses commission and shows buyer-owned history without restocking',async()=>{
  const f=await externalFixture('once');
  const stock=(await pool.query('SELECT stock_on_hand FROM catalog_inventory_level WHERE sku_id=$1',[sku])).rows[0].stock_on_hand;
  const first=await f.ops.reconcileExternalRefund(f.actor,f.order.id,{outRefundNo:f.refundNo});
  expect(first).toMatchObject({persisted:true,state:'pending'});
  expect(await refunds.processOne(first.inboxId)).toBe('applied');
  expect(await f.ops.reconcileExternalRefund(f.actor,f.order.id,{outRefundNo:f.refundNo}))
    .toMatchObject({inboxId:first.inboxId,intentId:first.intentId,state:'applied'});
  expect((await pool.query('SELECT state,request_id,submission_state FROM commission_refund_intent WHERE id=$1',[first.intentId])).rows[0])
    .toEqual({state:'succeeded',request_id:null,submission_state:'accepted'});
  expect((await pool.query("SELECT sum(amount_cents)::int amount,count(*)::int n FROM commission_ledger_entry WHERE order_id=$1 AND kind='refund_reversal'",[f.order.id])).rows[0])
    .toMatchObject({amount:-2000,n:1});
  expect((await pool.query('SELECT stock_on_hand FROM catalog_inventory_level WHERE sku_id=$1',[sku])).rows[0].stock_on_hand).toBe(stock);
  expect((await pool.query('SELECT status FROM commerce_order WHERE id=$1',[f.order.id])).rows[0].status).toBe('paid');
  expect((await pool.query('SELECT count(*)::int n FROM commerce_refund_request WHERE order_id=$1',[f.order.id])).rows[0].n).toBe(0);
  expect(await listMemberRefundRequests(pool,buyer,{orderId:f.order.id}))
    .toMatchObject({totalCount:1,items:[{id:first.intentId,refundState:'succeeded',amountCents:10000,cashRefundCents:10000,creditReturnCents:0}]});
  expect(await listMemberRefundRequests(pool,f.actor,{orderId:f.order.id})).toMatchObject({totalCount:0,items:[]});
  const orders=new CommerceOrderService(pool,f.authority,null as never,null as never,
    {enabled:false,quoteTtlMinutes:15,pendingOrderTtlMinutes:15});
  expect(await orders.detailMine(buyer,f.order.id)).toMatchObject({status:'paid',refundedCents:10000});
  const list=await orders.listMine(buyer,{limit:50});expect(list.items.find(item=>item.id===f.order.id)?.refundedCents).toBe(10000);
  const commands=new RefundCommandService(pool,f.authority,f.channel,refunds,{merchantId,notifyUrl:'https://synthetic.invalid/refund'});
  await expect(commands.request(buyer,f.order.id,'after-portal-refund',{amountCents:10000,reason:'Synthetic duplicate request'}))
    .rejects.toMatchObject({code:'REFUND_AMOUNT_EXCEEDS_REMAINING'});
  expect(f.calls.every(call=>call.method==='GET')).toBe(true);
});

it.each(['wrong payment','partial','processing'])('does not import %s as a completed full refund',async kind=>{
  const f=await externalFixture(kind.replaceAll(' ','-'));
  f.tamper(data=>({...data,...(kind==='wrong payment'?{transaction_id:'OTHER-TRANSACTION'}:kind==='processing'?{status:'PROCESSING'}:
    {amount:{...data.amount,refund:5000,payer_refund:5000}})}));
  await expect(f.ops.reconcileExternalRefund(f.actor,f.order.id,{outRefundNo:f.refundNo})).rejects.toThrow();
  expect((await pool.query('SELECT count(*)::int n FROM commission_refund_intent WHERE order_id=$1',[f.order.id])).rows[0].n).toBe(0);
});

it('requires current finance permission before a query and again before importing its response',async()=>{
  const f=await externalFixture('authority');
  await expect(f.ops.reconcileExternalRefund(buyer,f.order.id,{outRefundNo:f.refundNo})).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  expect(f.calls).toHaveLength(0);
  f.beforeResponse(async()=>{await pool.query("UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',revoke_reason='Synthetic mid-query permission withdrawal' WHERE member_id=$1 AND capability='commerce.money.reconcile' AND revoked_at IS NULL",[f.actor]);});
  await expect(f.ops.reconcileExternalRefund(f.actor,f.order.id,{outRefundNo:f.refundNo})).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  expect((await pool.query('SELECT count(*)::int n FROM commission_refund_intent WHERE order_id=$1',[f.order.id])).rows[0].n).toBe(0);
});

it('recovers a crash after the accepted external intent without ever posting another refund',async()=>{
  const f=await externalFixture('crash');
  const crash=vi.spyOn(refunds as any,'persistRefund').mockRejectedValueOnce(Error('Synthetic crash after intent commit'));
  await expect(f.ops.reconcileExternalRefund(f.actor,f.order.id,{outRefundNo:f.refundNo})).rejects.toThrow('Synthetic crash');
  crash.mockRestore();
  const intent=(await pool.query('SELECT id,submission_state FROM commission_refund_intent WHERE order_id=$1',[f.order.id])).rows[0];
  expect(intent.submission_state).toBe('accepted');
  const commands=new RefundCommandService(pool,f.authority,f.channel,refunds,{merchantId,notifyUrl:'https://synthetic.invalid/refund'});
  expect(f.calls).toHaveLength(1);
  expect(await commands.reconcileAccepted()).toContainEqual({id:intent.id,state:'verified_fact_pending'});
  const inbox=(await pool.query('SELECT id FROM commission_refund_inbox WHERE refund_intent_id=$1',[intent.id])).rows[0];
  expect(await refunds.processOne(inbox.id)).toBe('applied');expect(f.calls.every(call=>call.method==='GET')).toBe(true);
});


it('resolves only the immutable owner/AppID/merchant order and treats duplicate trade settlement notices as read-only observations',async()=>{
 const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents');
 const order=await seedOrder('TRADENT01',null),transactionId='420000000000000000001801';
 const event=notification(order.number,transactionId,'trade-notice-payment-01',new Date().toISOString());
 const paid=await processor.receive(event.rawBody,event.headers);expect(await processor.processOne(paid.inboxId)).toBe('applied');
 const source=new CommerceOrderService(pool,null as never,null as never,null as never,{enabled:false,quoteTtlMinutes:10,pendingOrderTtlMinutes:30,identityAppId:appId,formalTestPayment:{appId,merchantId}});
 expect(await source.resolveMine(buyer,order.number)).toEqual({id:order.id});
 for(const number of [order.number,'CM20261117ZZZZZZZZZZZZ','../../bad'])await expect(source.resolveMine(referrer,number)).rejects.toMatchObject({code:'ORDER_NOT_FOUND',status:404});
 await expect(new CommerceOrderService(pool,null as never,null as never,null as never,{enabled:false,quoteTtlMinutes:10,pendingOrderTtlMinutes:30,identityAppId:appId,formalTestPayment:{appId:'wx0000000000000001',merchantId}}).resolveMine(buyer,order.number)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
 const before=(await pool.query('SELECT count(*)::int n FROM commission_ledger_entry')).rows[0].n;
 const query=vi.fn(async()=>({platformOrderState:6,inComplaint:false}));const service=new WechatTradeEvents(pool,appId,merchantId,{queryOrder:query});
 const body={MsgType:'event',Event:'trade_manage_order_settlement',CreateTime:Math.floor(Date.now()/1000),merchant_id:merchantId,transaction_id:transactionId,merchant_trade_no:order.number,settlement_time:Math.floor(Date.now()/1000)};
 await service.receive(body);await service.receive(body);
 expect(await new WechatTradeEvents(pool,appId,merchantId,{queryOrder:query}).runCycle()).toMatchObject({processed:1});expect(query).toHaveBeenCalledOnce();
 expect((await pool.query("SELECT state,order_id,observation FROM wechat_trade_notice WHERE event_type='trade_manage_order_settlement' AND payload->>'merchant_trade_no'=$1",[order.number])).rows[0]).toMatchObject({state:'observed',order_id:order.id,observation:{platformOrderState:6,inComplaint:false}});
 expect((await pool.query('SELECT count(*)::int n FROM commission_ledger_entry')).rows[0].n).toBe(before);
 await expect(pool.query("UPDATE wechat_trade_notice SET payload='{}' WHERE payload->>'merchant_trade_no'=$1",[order.number])).rejects.toThrow();
 await service.receive({...body,merchant_trade_no:'CM20261117ZZZZZZZZZZZZ'});expect(await service.runCycle()).toMatchObject({processed:0});expect(query).toHaveBeenCalledOnce();
});
it('persists trade restriction across service restart and never clears it from an access reminder or an unknown status',async()=>{
 const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents');
 const service=new WechatTradeEvents(pool,appId,merchantId);
 const body={MsgType:'event',Event:'wxa_trade_controlled',CreateTime:Math.floor(Date.now()/1000)};
 await service.receive(body);await service.receive(body);
 expect(await new WechatTradeEvents(pool,appId,merchantId).restriction()).toMatchObject({restricted:true});
 await service.receive({...body,Event:'trade_manage_remind_access_api'});await expect(service.requirePaymentsAllowed()).rejects.toMatchObject({code:'WECHAT_TRADE_RESTRICTED'});
 const account={read:async()=>({appId,observedAt:new Date().toISOString(),managed:null,settlementConfirmed:null,checks:[],orderDetailPath:null,pathVerified:false,pathCheck:{httpStatus:null,errcode:null},expectedOrderDetailPath:'',paymentPermissionVerified:false as const})};
 const recovering=new WechatTradeEvents(pool,appId,merchantId,undefined,account);await recovering.refreshAccount();
 await expect(recovering.clearControl('member:'+buyer,'official-case-01',async()=>{})).rejects.toMatchObject({code:'WECHAT_TRADE_NOT_READY'});
 expect(await service.restriction()).toMatchObject({restricted:true});
});

it('never combines partial WeChat account checks into a formal permission, then recovers on a fresh pair',async()=>{
 const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents');
 const isolatedApp='wx0000000000000003';
 let next=Date.now()-10_000;
 const observe=async(managed:boolean|null,settlementConfirmed:boolean|null)=>{
  const service=new WechatTradeEvents(pool,isolatedApp,merchantId,undefined,{read:async()=>({
   appId:isolatedApp,observedAt:new Date(++next).toISOString(),managed,settlementConfirmed,
   checks:['is_trade_managed','is_trade_management_confirmation_completed'].map((operation,i)=>{
    const verified=(i===0?managed:settlementConfirmed)!==null;
    return {operation,verified,httpStatus:200,errcode:verified?0:48001};
   }),orderDetailPath:null,pathVerified:false,pathCheck:{httpStatus:null,errcode:null},
   expectedOrderDetailPath:'',paymentPermissionVerified:false as const
  })});
  const check=await service.refreshAccount();
  if(check.restricted)await expect(service.requirePaymentsAllowed(true)).rejects.toMatchObject({code:'WECHAT_TRADE_RESTRICTED'});
  else await service.requirePaymentsAllowed(true);
  return check.restricted;
 };
 expect(await observe(true,true)).toBe(false);
 expect(await observe(true,null)).toBe(true);
 expect(await observe(null,true)).toBe(true);
 expect(await observe(false,true)).toBe(true);
 expect(await observe(null,true)).toBe(true);
 expect(await observe(true,true)).toBe(false);
});

it('preserves a previously verified false on UNKNOWN and fences concurrent control notices during explicit clearance',async()=>{
 const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents');
 const isolatedApp='wx0000000000000002';
 await pool.query('INSERT INTO wechat_trade_account_state(app_id,managed,settlement_confirmed) VALUES($1,true,false)',[isolatedApp]);
 const unknown=new WechatTradeEvents(pool,isolatedApp,merchantId,undefined,{read:async()=>({appId:isolatedApp,observedAt:new Date().toISOString(),managed:null,settlementConfirmed:null,checks:[],orderDetailPath:null,pathVerified:false,pathCheck:{httpStatus:null,errcode:null},expectedOrderDetailPath:'',paymentPermissionVerified:false as const})});
 expect(await unknown.refreshAccount()).toMatchObject({managed:null,restricted:true});expect(await unknown.restriction()).toMatchObject({restricted:true});
 const body={MsgType:'event',Event:'wxa_trade_controlled',CreateTime:Math.floor(Date.now()/1000)};
 let concurrent=false;
 const ready=new WechatTradeEvents(pool,isolatedApp,merchantId,undefined,{read:async()=>{
   if(concurrent)await unknown.receive({...body,CreateTime:body.CreateTime+1});
   return {appId:isolatedApp,observedAt:new Date().toISOString(),managed:true,settlementConfirmed:true,checks:[],orderDetailPath:'',pathVerified:true,pathCheck:{httpStatus:200,errcode:0},expectedOrderDetailPath:'',paymentPermissionVerified:false as const};
 }});
 await unknown.receive(body);
 await expect(ready.clearControl('member:'+buyer,'platform-clearance-01',async()=>{throw Error('Synthetic role revoked');})).rejects.toThrow('Synthetic role revoked');expect(await ready.restriction()).toMatchObject({restricted:true});
 concurrent=true;await expect(ready.clearControl('member:'+buyer,'platform-clearance-02',async()=>{})).rejects.toMatchObject({code:'WECHAT_TRADE_STATE_CHANGED'});expect(await ready.restriction()).toMatchObject({restricted:true});
 concurrent=false;expect(await ready.clearControl('member:'+buyer,'platform-clearance-03',async()=>{})).toMatchObject({restricted:false});
 await unknown.receive(body);expect(await ready.restriction()).toMatchObject({restricted:false});
 const audit=(await pool.query("SELECT object_id,after_state FROM audit_log WHERE action='commerce.wechat_trade.clearance_recorded' AND after_state->>'appId'=$1",[isolatedApp])).rows;
 expect(audit).toEqual([{object_id:null,after_state:{appId:isolatedApp,reference:'platform-clearance-03'}}]);
});

it('records server-timed dispatch and confirms only eligible non-courier handoffs at the seven-day boundary',async()=>{
  const {loadConfig}=await import('@cisme/config');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const {fulfillmentRuntime}=await import('../../services/api/src/fulfillmentRuntime.js');
  const {unifiedShippingPayload}=await import('../../services/api/src/wechatOrderShipping.js');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {AftersaleService}=await import('../../services/api/src/aftersale.js');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic handoff operator') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic handoff','test','integration_fixture')`,[actor]);
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+20 WHERE sku_id=$1',[sku]);

  const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'synthetic-handoff-session',
    UPLOAD_TOKEN_SECRET:'synthetic-handoff-upload',CONTACT_ENCRYPTION_KEY:'71'.repeat(32),CONTACT_HASH_KEY:'72'.repeat(32),
    COMMERCE_FULFILLMENT_ENABLED:'true',COMMERCE_FULFILLMENT_MERCHANT_ID:merchantId,WECHAT_APP_ID:appId});
  const uploaded=new Set<string>();
  const send=vi.fn((binding,parcel,time)=>{
    expect(unifiedShippingPayload(binding,parcel,time)).toMatchObject({logistics_type:4,shipping_list:[{item_desc:'Verified fixture×1'}]});
    uploaded.add(binding.merchantOrderNumber);
    return Promise.resolve({acknowledged:true as const});
  });
  const {service,sync,runReceiptCycle}=fulfillmentRuntime(config,pool,{
    query:async binding=>uploaded.has(binding.merchantOrderNumber)?{decision:'matched',platformOrderState:2,inComplaint:false}
      :{decision:'not_uploaded',platformOrderState:1,inComplaint:false},
    uploadOnce:send
  })!;
  const hour=60*60_000,now=Date.now();
  async function paidOrder(suffix:string,ageHours=0){
    const paidAt=new Date(now-ageHours*hour);
    const order=await seedOrder(suffix,null,new Date(paidAt.getTime()-1000));
    const signed=notification(order.number,`420000000000000${suffix}`,`EV-HANDOFF-${suffix}`,paidAt.toISOString());
    const received=await processor.receive(signed.rawBody,signed.headers);
    expect(await processor.processOne(received.inboxId)).toBe('applied');
    const {version}=(await pool.query('SELECT version FROM commerce_order WHERE id=$1',[order.id])).rows[0];
    return {...order,version,paymentId:received.inboxId,transactionId:`420000000000000${suffix}`};
  }

  const pickup=await paidOrder('HANDOFFPICK');
  const draft={deliveryMethod:'pickup',evidenceReference:'fixture-handoff-pickup',expectedOrderVersion:pickup.version};
  await expect(service.dispatch(actor,pickup.id,'handoff-pick-invalid',{...draft,trackingNumber:'SYNTHETIC01'})).rejects.toMatchObject({code:'SHIPMENT_INPUT_INVALID'});
  await expect(service.dispatch(actor,pickup.id,'handoff-pick-time',{...draft,shippedAt:new Date(now).toISOString()})).rejects.toMatchObject({code:'SHIPMENT_INPUT_INVALID'});
  const before=(await pool.query('SELECT clock_timestamp() AS instant')).rows[0].instant.getTime();
  const recorded=await service.dispatch(actor,pickup.id,'handoff-pick-register',draft);
  expect(await service.dispatch(actor,pickup.id,'handoff-pick-register',draft)).toEqual(recorded);
  const detail=await service.detailMine(buyer,pickup.id);
  expect(detail).toMatchObject({deliveryMethod:'pickup',carrierName:'用户自提',carrierCode:null,trackingNumber:null,
    logisticsState:'shipped',receiptConfirmedAt:null,wechatSyncState:'prepared'});
  if(!('shippedAt' in detail)||!detail.autoReceiptAt)throw Error('Pickup deadline missing');
  expect(Date.parse(detail.shippedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(detail.autoReceiptAt)-Date.parse(detail.shippedAt)).toBe(168*hour);
  await expect(service.detailMine(referrer,pickup.id)).rejects.toMatchObject({code:'ORDER_NOT_FOUND'});
  await expect(service.trackingMine(buyer,pickup.id)).rejects.toMatchObject({code:'LOGISTICS_NO_COURIER'});
  const job=(await pool.query('SELECT shipping_sync_id FROM commerce_shipment WHERE id=$1',[recorded.id])).rows[0].shipping_sync_id;
  expect(await sync.processOne(job)).toBe('verifying');
  await pool.query('UPDATE commerce_shipping_sync SET next_attempt_at=clock_timestamp() WHERE id=$1',[job]);
  expect(await sync.processOne(job)).toBe('synced');
  expect(send).toHaveBeenCalledOnce();
  expect((await runReceiptCycle()).autoConfirmed).toBe(0);

  const express=await paidOrder('HANDOFFSEND');
  const address=new DeliveryAddressService(pool,config).sealOrderSnapshot(buyer,express.id,{recipientName:'合成收件人',
    phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'合成地址',postalCode:'200000',
    nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[express.id,address.encryptedPayload,address.payloadHmac,address.keyVersion,addressId]);
  await service.dispatch(actor,express.id,'handoff-send-register',{carrierCode:'SF',carrierName:'顺丰速运',trackingNumber:'SYNTHETIC123',
    expectedOrderVersion:express.version,evidenceReference:'fixture-handoff-express'});
  expect(await service.detailMine(buyer,express.id)).toMatchObject({deliveryMethod:'express',carrierCode:'SF',trackingNumber:'SYNTHETIC123',
    shippedAt:expect.any(String),autoReceiptAt:null});

  // Fixtures represent already recorded handoffs. Application commands cannot backdate these deliveries.
  async function historical(suffix:string,ageHours:number,synced=true){
    const order=await paidOrder(suffix,ageHours+1);
    const proposal=await sync.prepare(actor,order.id,`handoff-history-${suffix}`,{deliveryMethod:'local_delivery',description:'Verified fixture×1'},'fixture-handoff-history');
    if(synced){uploaded.add(order.number);expect(await sync.processOne(proposal.id)).toBe('synced');}
    const {id}=(await pool.query(`INSERT INTO commerce_shipment(order_id,shipping_sync_id,carrier_name,delivery_method,shipped_at,created_by_member_id)
      VALUES($1,$2,'同城配送','local_delivery',$3,$4) RETURNING id`,[order.id,proposal.id,new Date(now-ageHours*hour),actor])).rows[0];
    await pool.query(`INSERT INTO commerce_shipment_line(shipment_id,order_line_id,quantity)
      SELECT $1,id,quantity FROM commerce_order_line WHERE order_id=$2`,[id,order.id]);
    return {...order,shipmentId:id};
  }
  const due=await historical('HANDOFFDUE',168);
  const tooEarly=await historical('HANDOFFEARLY',167.99);
  const pending=await historical('HANDOFFSYNC',169,false);
  const held=await historical('HANDOFFHELD',169);
  const cases=new AftersaleService(pool,new AuthorityService(pool,'test'));
  const claim=await cases.request(buyer,held.id,'handoff-after-sale',{kind:'return_refund',reason:'合成订单需售后核对'});
  const complaintOnly=await historical('HONOTICE',169);
  const wxRefund=await historical('HOWXREFUND',169);
  const observe=async(orderId:string,state:number,complaint:boolean)=>pool.query(`INSERT INTO wechat_trade_notice(
    notice_key,app_id,event_type,event_created_at,payload,order_id,state,observation,processed_at)
    VALUES($1,$2,'trade_manage_order_settlement',now(),'{}',$3,'observed',$4,clock_timestamp())`,
    [randomBytes(32).toString('hex'),appId,orderId,{platformOrderState:state,inComplaint:complaint}]);
  await observe(complaintOnly.id,2,true);
  await observe(wxRefund.id,5,false);
  const cycles=await Promise.all([runReceiptCycle(),runReceiptCycle()]);
  expect(cycles.map(x=>x.autoConfirmed).sort()).toEqual([0,1]);
  expect(await service.detailMine(buyer,due.id)).toMatchObject({receiptConfirmedAt:expect.any(String),deliveredAt:null,version:2,logisticsState:'shipped'});
  const events=(await pool.query(`SELECT event_type,actor_principal_id FROM commerce_shipment_event WHERE shipment_id=$1`,[due.shipmentId])).rows;
  expect(events).toEqual([{event_type:'receipt_confirmed',actor_principal_id:'system:automatic-receipt'}]);
  for(const untouched of [pickup,express,tooEarly,pending,held,complaintOnly,wxRefund])expect(await service.detailMine(buyer,untouched.id)).toMatchObject({receiptConfirmedAt:null});
  await cases.act(buyer,claim.id,'handoff-after-sale-cancel',{action:'cancel',expectedVersion:1,note:'合成撤回后允许自动处理'});
  expect((await runReceiptCycle()).autoConfirmed).toBe(1);
  expect((await runReceiptCycle()).autoConfirmed).toBe(0);
  await observe(complaintOnly.id,2,false);
  expect(await service.confirmDueNoCourierReceipts()).toBe(1);
  expect(await service.detailMine(buyer,complaintOnly.id)).toMatchObject({receiptConfirmedAt:expect.any(String)});
  const full=await historical('HANDOFFFULL',169);
  const confirmRefund=async(order:typeof full,refundCents:number,ref:string)=>{
    const refundNumber='RF2026091200'+ref;
    await refundIntent({orderId:order.id,paymentId:order.paymentId,refundNumber,refundCents,eligibleCents:0});
    expect(await service.confirmDueNoCourierReceipts()).toBe(0);
    const fact=refundNotification({orderNumber:order.number,transactionId:order.transactionId,refundNumber,
      providerRefundId:'500000000000000000'+ref,eventId:'EV-HANDOFF-REFUND-'+ref,refundCents,status:'SUCCESS',
      successTime:new Date(now-3600_000).toISOString()});
    const event=await refunds.receive(fact.rawBody,fact.headers);
    expect(await refunds.processOne(event.inboxId)).toBe('applied');
  };
  await confirmRefund(full,10000,'773001');
  const handoffPartial=await historical('HANDOFFPART',169);
  await confirmRefund(handoffPartial,1200,'773002');
  expect(await service.confirmDueNoCourierReceipts()).toBe(1);
  expect(await service.detailMine(buyer,handoffPartial.id)).toMatchObject({receiptConfirmedAt:expect.any(String)});
  for(const o of [full,wxRefund])expect(await service.detailMine(buyer,o.id)).toMatchObject({receiptConfirmedAt:null});
  expect(await service.confirmDueNoCourierReceipts()).toBe(0);
  await expect(pool.query("UPDATE commerce_shipment SET delivery_method='pickup',version=version+1 WHERE id=$1",[due.shipmentId])).rejects.toThrow('SHIPMENT_FACT_IMMUTABLE');

  const shipment=(await pool.query('SELECT id,shipping_sync_id FROM commerce_shipment WHERE order_id=$1',[express.id])).rows[0];
  uploaded.add(express.number);
  expect(await sync.processOne(shipment.shipping_sync_id)).toBe('synced');
  const {WechatReceiptService}=await import('../../services/api/src/wechatReceipt.js');
  let complaint=true;
  // A signed scan or settlement alone does not shorten a local handoff timer.
  const verifyHandoff=(state:number,inComplaint=false)=>new WechatReceiptService(pool,appId,merchantId,
    {queryOrder:async()=>({platformOrderState:state,inComplaint})});
  expect(await verifyHandoff(4).queryMine(buyer,tooEarly.id)).toMatchObject({status:'completed',receiptConfirmedAt:null});
  expect(await service.detailMine(buyer,tooEarly.id)).toMatchObject({receiptConfirmedAt:null});
  // A divergent subsequent read, with no trade notice, must not erase the
  // only refund evidence, stamp a receipt, or reopen the confirmation sheet.
  const refundOnly=await historical('HANDOFFWX5',169);
  const refundView=await verifyHandoff(5).queryMine(buyer,refundOnly.id);
  expect(refundView).toMatchObject({status:'refunded',receiptConfirmedAt:null,canOpenComponent:false});
  for(const state of [3,4,2,6,77]){
    expect(await verifyHandoff(state).queryMine(buyer,refundOnly.id)).toMatchObject({
      status:'refunded',receiptConfirmedAt:null,canOpenComponent:false,observedAt:refundView.observedAt});
  }
  const {WechatReceiptWatch}=await import('../../services/api/src/wechatReceiptWatch.js');
  await pool.query(`UPDATE commerce_wechat_receipt_observation SET watch_state='active',
    watch_next_attempt_at=now()-interval '1 year' WHERE order_id=$1`,[refundOnly.id]);
  const staleWatch=new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async binding=>{
    expect(binding.transactionId).toBe(refundOnly.transactionId);
    return {platformOrderState:3,inComplaint:false};
  }});
  expect(await staleWatch.runCycle(1)).toMatchObject({processed:1});
  expect((await pool.query('SELECT watch_state,platform_order_state FROM commerce_wechat_receipt_observation WHERE order_id=$1',[refundOnly.id])).rows[0])
    .toMatchObject({watch_state:'complete',platform_order_state:5});
  expect(await service.confirmDueNoCourierReceipts()).toBe(0);
  expect(await service.detailMine(buyer,refundOnly.id)).toMatchObject({receiptConfirmedAt:null,wechatReceipt:{status:'refunded',observedAt:refundView.observedAt}});
  expect((await pool.query("SELECT FROM commerce_shipment_event WHERE shipment_id=$1 AND event_type='receipt_confirmed'",[refundOnly.shipmentId])).rowCount).toBe(0);
  expect(await verifyHandoff(2).queryMine(buyer,wxRefund.id)).toMatchObject({canOpenComponent:false,receiptConfirmedAt:null});
  expect(await service.detailMine(buyer,wxRefund.id)).toMatchObject({receiptConfirmedAt:null,wechatReceipt:{canOpenComponent:false}});
  expect(await verifyHandoff(2).queryMine(buyer,pickup.id)).toMatchObject({canOpenComponent:true});
  expect(await verifyHandoff(3,true).queryMine(buyer,pickup.id)).toMatchObject({status:'confirmed',inComplaint:true,receiptConfirmedAt:null});
  expect(await service.detailMine(buyer,pickup.id)).toMatchObject({receiptConfirmedAt:null});
  const confirmedPickup=await verifyHandoff(3).queryMine(buyer,pickup.id);
  expect(confirmedPickup.receiptConfirmedAt).toEqual(expect.any(String));
  expect((await verifyHandoff(3).queryMine(buyer,pickup.id)).receiptConfirmedAt).toBe(confirmedPickup.receiptConfirmedAt);
  expect(await service.detailMine(buyer,pickup.id)).toMatchObject({receiptConfirmedAt:expect.any(String)});
  expect((await pool.query("SELECT 1 FROM commerce_shipment_event WHERE shipment_id=$1 AND event_type='receipt_confirmed'",[recorded.id])).rowCount).toBe(1);
  const receipt=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>({platformOrderState:4,inComplaint:complaint})});
  expect(await receipt.queryMine(buyer,express.id)).toMatchObject({status:'completed',receiptConfirmedAt:null});
  expect(await service.detailMine(buyer,express.id)).toMatchObject({receiptConfirmedAt:null,deliveredAt:null});
  expect((await pool.query('SELECT watch_state FROM commerce_wechat_receipt_observation WHERE order_id=$1',[express.id])).rows[0].watch_state).toBe('active');
  complaint=false;
  await receipt.queryMine(buyer,express.id);
  await receipt.queryMine(buyer,express.id);
  expect(await service.detailMine(buyer,express.id)).toMatchObject({receiptConfirmedAt:expect.any(String),deliveredAt:null,wechatReceipt:{status:'completed'}});
  expect((await pool.query("SELECT actor_principal_id FROM commerce_shipment_event WHERE shipment_id=$1 AND event_type='receipt_confirmed'",[shipment.id])).rows)
    .toEqual([{actor_principal_id:'system:wechat-receipt'}]);
  // New JD parcel: observe a signed scan in a worker without any member opening the page.
  const jdOrder=await paidOrder('JDFULFILL');
  const jdAddress=new DeliveryAddressService(pool,config).sealOrderSnapshot(buyer,jdOrder.id,{recipientName:'合成收件人',
    phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'合成地址',postalCode:'200000',
    nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[jdOrder.id,jdAddress.encryptedPayload,jdAddress.payloadHmac,jdAddress.keyVersion,addressId]);
  const submitted=vi.fn(async(binding:any,parcel:any,time:string)=>{
    expect(unifiedShippingPayload(binding,parcel,time)).toMatchObject({logistics_type:1,shipping_list:[{express_company:'JD',tracking_no:'JDX123456789012'}]});
    return {acknowledged:true as const};
  });
  let wxQueryOk=false;
  const jdRuntime=fulfillmentRuntime(config,pool,{query:async()=>{
    if(!wxQueryOk)throw new Error('temporarily offline');
    return submitted.mock.calls.length?{decision:'matched',platformOrderState:2,inComplaint:false}:{decision:'not_uploaded',platformOrderState:1,inComplaint:false};
  },uploadOnce:submitted})!;
  const jdDispatch={carrierCode:'JD',carrierName:'京东快递',trackingNumber:'JDX123456789012',expectedOrderVersion:jdOrder.version,evidenceReference:'fixture-jd-shipping'};
  const jdShipment=await jdRuntime.service.dispatch(actor,jdOrder.id,'jd-physical-handoff',jdDispatch);
  expect((await jdRuntime.service.dispatch(actor,jdOrder.id,'jd-physical-handoff',jdDispatch)).id).toBe(jdShipment.id);
  const jdJob=(await pool.query('SELECT shipping_sync_id FROM commerce_shipment WHERE id=$1',[jdShipment.id])).rows[0].shipping_sync_id;
  const allow=()=>pool.query('UPDATE commerce_shipping_sync SET next_attempt_at=now() WHERE id=$1',[jdJob]);
  for(let n=0;n<6;n++){await allow();expect(await jdRuntime.sync.processOne(jdJob)).toBe('prepared');}
  wxQueryOk=true;await allow();expect(await jdRuntime.sync.processOne(jdJob)).toBe('verifying');await allow();expect(await jdRuntime.sync.processOne(jdJob)).toBe('synced');
  expect(submitted).toHaveBeenCalledTimes(1);
  const {CommerceCourierWatch,rememberCourierTracking}=await import('../../services/api/src/commerceCourierTracking.js');
  const {transaction}=await import('../../services/api/src/db.js');
  const signedAt=new Date().toISOString();
  const signed={status:'available' as const,events:[{time:signedAt,label:'已签收',message:'合成签收'}]};
  const watch=new CommerceCourierWatch(pool,jdRuntime.sync,new DeliveryAddressService(pool,config),async parcel=>{
    expect(parcel.trackingNumber).toBe('JDX123456789012');return signed;
  });
  await pool.query("UPDATE commerce_courier_tracking SET next_check_at=now()+interval '1 day' WHERE shipment_id<>$1",[jdShipment.id]);
  await Promise.all([watch.runCycle(),watch.runCycle()]);
  const jdView=()=>jdRuntime.service.detailMine(buyer,jdOrder.id);
  expect(await jdView()).toMatchObject({logisticsState:'delivered',deliveredAt:signedAt,receiptConfirmedAt:null,wechatSyncState:'synced'});
  const partial={status:'available' as const,events:[...signed.events,{...signed.events[0]!,label:'部分签收'}]};
  await transaction(pool,c=>rememberCourierTracking(c,{shipmentId:jdShipment.id,version:1},partial));
  expect(await jdView()).toMatchObject({logisticsState:'shipped',receiptConfirmedAt:null});
  await transaction(pool,c=>rememberCourierTracking(c,{shipmentId:jdShipment.id,version:1},signed));
  expect(await jdView()).toMatchObject({logisticsState:'shipped'});
  let platformState=2;
  const platform=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>({platformOrderState:platformState,inComplaint:false})});
  expect(await platform.queryMine(buyer,jdOrder.id)).toMatchObject({canOpenComponent:true});
  platformState=3;await platform.queryMine(buyer,jdOrder.id);
  platformState=4;await platform.queryMine(buyer,jdOrder.id);
  expect(await jdView()).toMatchObject({receiptConfirmedAt:expect.any(String),wechatReceipt:{status:'completed'}});
  expect((await pool.query("SELECT 1 FROM commerce_shipment_event WHERE shipment_id=$1 AND event_type='receipt_confirmed'",[jdShipment.id])).rowCount).toBe(1);

});

it('reads back a corrected WeChat parcel without rewriting dispatch, settlement or ledger facts',async()=>{
  const {loadConfig}=await import('@cisme/config');
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const {OrderFulfillmentService}=await import('../../services/api/src/orderFulfillment.js');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {AftersaleService}=await import('../../services/api/src/aftersale.js');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic correction operator') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic correction','test','integration_fixture')`,[actor]);
  const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'correction-fixture',
    UPLOAD_TOKEN_SECRET:'correction-upload',CONTACT_ENCRYPTION_KEY:'31'.repeat(32),CONTACT_HASH_KEY:'32'.repeat(32)});
  const addresses=new DeliveryAddressService(pool,config),authority=new AuthorityService(pool,'test');
  const initial='SYNTH-OLD-PARCEL',changed='SYNTH-NEW-PARCEL';
  let officialParcel=initial,queries=0;
  const sync=new ShippingSyncService(pool,authority,{enabled:true,appId,merchantId,encryptionKey:'41'.repeat(32),hashKey:'42'.repeat(32),keyVersion:'correction-fixture'},
    {query:async(_binding,parcel)=>{queries++;return {decision:parcel.trackingNumber===officialParcel?'matched':'conflict',platformOrderState:2,inComplaint:false};},
      uploadOnce:async()=>{throw Error('Correction may not upload a parcel');}});
  const service=new OrderFulfillmentService(pool,authority,addresses,sync,true);
  const dbTime=()=>pool.query('SELECT clock_timestamp() AS time').then(r=>r.rows[0].time as Date);
  const createdAt=new Date(+(await dbTime())-120_000);
  const order=await seedOrder('SHIPCOR01',null,createdAt);
  const paid=notification(order.number,'4200000000000000SHIPCOR01','EV-CORRECTION-001',new Date(+createdAt+20_000).toISOString());
  const received=await processor.receive(paid.rawBody,paid.headers);
  expect(await processor.processOne(received.inboxId)).toBe('applied');
  const originalOrder=(await pool.query('SELECT * FROM commerce_order WHERE id=$1',[order.id])).rows[0];
  const sealed=addresses.sealOrderSnapshot(buyer,order.id,{recipientName:'合成收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'测试地址1号',postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[order.id,sealed.encryptedPayload,sealed.payloadHmac,sealed.keyVersion,addressId]);
  const staged=await service.dispatch(actor,order.id,'parcel-original-0001',{expectedOrderVersion:originalOrder.version,
    carrierCode:'SF',carrierName:'顺丰速运',trackingNumber:initial,evidenceReference:'fixture-handoff'});
  const original=(await pool.query('SELECT * FROM commerce_shipment WHERE id=$1',[staged.id])).rows[0];
  expect(await sync.processOne(original.shipping_sync_id)).toBe('synced');
  const originalSync=(await pool.query('SELECT * FROM commerce_shipping_sync WHERE id=$1',[original.shipping_sync_id])).rows[0];
  const observedAt=await dbTime(),historicalTime=originalOrder.paid_at.toISOString();
  const reportEvents=[{time:historicalTime,state:'collected',message:'PRIVATE-FIXTURE',operator:'PRIVATE-OPERATOR'},
    {time:'2000-01-01T00:00:00.000Z',state:'held'},
    {time:new Date(+createdAt+10_000).toISOString(),state:'held'},
    {time:observedAt.toISOString(),state:'delivered',label:'PRIVATE-LABEL'},
    {time:historicalTime,state:'collected'}];
  await pool.query(`INSERT INTO commerce_shipment_tracking_snapshot(shipment_id,parcel_revision,source,observed_at,checked_at,events)
    VALUES($1,$2,'huice_logistics',$3,$3::timestamptz-interval '1 day',$4)`,
    [staged.id,original.shipping_sync_id,observedAt,JSON.stringify(reportEvents)]);
  const expectedScans=[{time:observedAt.toISOString(),state:'delivered'},{time:historicalTime,state:'collected'}];
  for(const result of [await service.detailMine(buyer,order.id),await service.detailManagement(actor,order.id)]){
    expect(result).toHaveProperty('deliveryEvents',expectedScans);
    expect(result).toMatchObject({logisticsState:'shipped',receiptConfirmedAt:null,deliveredAt:null});
    expect(JSON.stringify(result)).not.toContain('PRIVATE-');
  }
  await expect(service.detailManagement(buyer,order.id)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
  const historical=await service.trackingMine(buyer,order.id,false,1);
  expect(historical).toMatchObject({source:'huice_logistics',refreshDue:false});
  expect(historical.events).toEqual(expectedScans.map(event=>({...event,message:''})));
  await expect(service.trackingMine(buyer,order.id,true)).rejects.toMatchObject({code:'LOGISTICS_ACTIVE_SESSION_REQUIRED'});
  await pool.query("INSERT INTO commerce_wdt_review VALUES($1,'WDT_PARCEL_CONFLICT',false,now())",[order.id]);
  expect(await service.detailMine(buyer,order.id)).toMatchObject({trackingNumber:null,logisticsState:'exception'});
  expect(await service.detailManagement(actor,order.id)).toMatchObject({trackingNumber:initial});
  expect(await service.detailMine(buyer,order.id)).not.toHaveProperty('deliveryEvents');
  expect(await service.detailManagement(actor,order.id)).not.toHaveProperty('deliveryEvents');
  await expect(service.trackingMine(buyer,order.id)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  await pool.query("DELETE FROM commerce_wdt_review WHERE order_id=$1 AND reason='WDT_PARCEL_CONFLICT'",[order.id]);
  const newFact={evidenceReference:'fixture-correction',correction:{shipmentVersion:1,carrierCode:'YTO',carrierName:'圆通速递',trackingNumber:changed}};
  expect(await service.reconcileShipping(actor,order.id,'parcel-unmatched-0001',newFact)).toMatchObject({queryOnly:true,correctionRecorded:false});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({carrierName:'顺丰速运',trackingNumber:initial,version:1});
  officialParcel=changed;
  const result=await service.reconcileShipping(actor,order.id,'parcel-corrected-0001',newFact);
  expect(result).toMatchObject({queryOnly:true,correctionRecorded:true,queryOutcome:'matched'});
  const beforeReplay=queries;
  expect(await service.reconcileShipping(actor,order.id,'parcel-corrected-0001',newFact)).toEqual(result);
  expect(queries).toBe(beforeReplay);
  await expect(service.reconcileShipping(actor,order.id,'parcel-stale-0001',newFact)).rejects.toMatchObject({code:'SHIPMENT_CORRECTION_STATE_CHANGED'});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({carrierName:'圆通速递',trackingNumber:changed,version:2,receiptConfirmedAt:null});
  expect(await service.detailMine(buyer,order.id)).not.toHaveProperty('deliveryEvents');
  expect(await service.detailManagement(actor,order.id)).not.toHaveProperty('deliveryEvents');
  await expect(service.trackingMine(buyer,order.id,false,1)).rejects.toMatchObject({code:'LOGISTICS_BINDING_CHANGED'});
  await expect(service.trackingMine(buyer,order.id,false,2)).rejects.toMatchObject({code:'LOGISTICS_NOT_ENABLED'});
  expect(await service.managementList(actor,{state:'shipped',orderNumber:order.number})).toMatchObject({items:[{carrierName:'圆通速递'}]});
  expect((await pool.query('SELECT * FROM commerce_shipment WHERE id=$1',[staged.id])).rows[0]).toEqual({...original,version:2});
  expect((await pool.query('SELECT * FROM commerce_shipping_sync WHERE id=$1',[original.shipping_sync_id])).rows[0]).toEqual(originalSync);
  expect((await pool.query('SELECT * FROM commerce_order WHERE id=$1',[order.id])).rows[0]).toEqual(originalOrder);
  expect((await pool.query('SELECT count(*)::int n FROM commerce_shipment_correction WHERE shipment_id=$1',[staged.id])).rows[0].n).toBe(1);
  await expect(pool.query('DELETE FROM commerce_shipment_correction WHERE shipment_id=$1',[staged.id])).rejects.toThrow();
  await new AftersaleService(pool,authority).request(buyer,order.id,'parcel-return-open-01',{kind:'return_refund',reason:'合成已发货退货申请'});
  await expect(service.reconcileShipping(actor,order.id,'parcel-blocked-0001',{...newFact,correction:{...newFact.correction,shipmentVersion:2}}))
    .rejects.toMatchObject({code:'SHIPMENT_CORRECTION_STATE_CHANGED'});
});

it("reconciles a historical WeChat discount with the original signed query and never reopens the cashier",async()=>{
  await pool.query("UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+2 WHERE sku_id=$1",[sku]);
  const createdAt=new Date(Date.now()-3*86_400_000);
  const order=await seedOrder("991501",10000,createdAt),transactionId="4200000000000000991501";
  const paidAt=new Date(order.createdAt.getTime()+1000).toISOString();
  const original=notification(order.number,transactionId,"EV-P0-HISTORICAL-COUPON",paidAt,9990);
  const first=await processor.receive(original.rawBody,original.headers);
  expect(await processor.processOne(first.inboxId)).toBe("exception");
  const authority=new AuthorityService(pool,"test");
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.order.read','fixture','Payment review list fixture','test','integration_fixture')`,[referrer]);
  const orders=new CommerceOrderService(pool,authority,{} as never,{} as never,
    {enabled:true,quoteTtlMinutes:5,pendingOrderTtlMinutes:30});
  const day=new Date(createdAt.getTime()+8*3600_000).toISOString().slice(0,10);
  const dateFilter={from:day,through:day};
  const review=await orders.managementList(referrer,{...dateFilter,stage:"payment_review"});
  expect(review.items).toContainEqual(expect.objectContaining({id:order.id,paymentReview:"attention"}));
  expect((await orders.managementList(referrer,{...dateFilter,stage:"pending_payment"})).items.some(item=>item.id===order.id)).toBe(false);

  const payment={appid:appId,mchid:merchantId,out_trade_no:order.number,transaction_id:transactionId,
    trade_type:"JSAPI",trade_state:"SUCCESS",success_time:paidAt,payer:{openid:"verified-buyer-openid"},
    amount:{total:10000,payer_total:9990,currency:"CNY",payer_currency:"CNY"},
    promotion_detail:[{coupon_id:"fixture-global-10-fen",scope:"GLOBAL",amount:10,wechatpay_contribute:10}]};
  const fetcher=vi.fn(async (url:string|URL|Request,init?:RequestInit)=>{
    expect(init?.method).toBe("GET");
    expect(new URL(String(url)).pathname).toBe(`/v3/pay/transactions/out-trade-no/${order.number}`);
    const body=JSON.stringify(payment),timestamp=Math.floor(Date.now()/1000).toString(),nonce="isolated-coupon-query";
    const signature=sign("RSA-SHA256",Buffer.from(`${timestamp}\n${nonce}\n${body}\n`),platform.privateKey).toString("base64");
    return new Response(body,{headers:{"Wechatpay-Serial":"PUB_KEY_ID_3000000001","Wechatpay-Timestamp":timestamp,
      "Wechatpay-Nonce":nonce,"Wechatpay-Signature":signature}});
  });
  const channel=new WechatPayV3Client(merchantId,"FIXTURE_SERIAL",
    platform.privateKey.export({type:"pkcs8",format:"pem"}).toString(),new Map([["PUB_KEY_ID_3000000001",publicPem]]),fetcher);
  const checkout=new PaymentAttemptService(pool,orders,processor,channel,{appId,merchantId,
    notifyUrl:"https://fixture.invalid/payments"});
  expect(await checkout.prepare(buyer,`member:${buyer}`,order.id,"isolated")).toMatchObject({state:"verified_pending"});
  await expect(checkout.cancel(buyer,`member:${buyer}`,order.id,"isolated-cancel",{},"isolated"))
    .rejects.toMatchObject({code:"PAYMENT_ALREADY_SUCCEEDED"});
  expect(fetcher).not.toHaveBeenCalled();

  expect(await processor.reconcileIncompleteAmounts(channel,1)).toEqual({checked:1,failed:0});
  const second=await processor.receiveQueried(channel,order.number);
  expect(second).toMatchObject({inboxId:first.inboxId,state:"pending"});
  expect(await processor.processPending()).toContainEqual({id:first.inboxId,state:"applied"});
  expect(await processor.receiveQueried(channel,order.number)).toMatchObject({inboxId:first.inboxId,state:"applied"});
  expect((await pool.query(`SELECT p.state,p.raw_sha256,a.payer_total_cents,a.discount_cents
    FROM commission_payment_inbox p JOIN commerce_verified_payment_amount a ON a.payment_inbox_id=p.id
    WHERE order_id=$1`,[order.id])).rows).toEqual([{state:"applied",raw_sha256:createHash("sha256").update(original.rawBody).digest("hex"),
    payer_total_cents:"9990",discount_cents:"10"}]);
  expect((await pool.query("SELECT status FROM commerce_inventory_reservation WHERE order_id=$1",[order.id])).rows)
    .toEqual([{status:"consumed"}]);
  expect((await pool.query("SELECT kind,amount_cents FROM commission_ledger_entry WHERE order_id=$1",[order.id])).rows)
    .toEqual([{kind:"accrual",amount_cents:"1998"}]);

  for(const [index,cash] of [4994,4996].entries()){
    const refundNumber=`RF-P0-COUPON-REFUND-${index}`,providerRefundId=`P0-REFUND-PROVIDER-${index}`;
    const intent=await refundIntent({orderId:order.id,paymentId:first.inboxId,refundNumber,refundCents:5000});
    expect((await orders.managementList(referrer,{...dateFilter,stage:"unshipped"})).items.some(item=>item.id===order.id)).toBe(false);
    const payload={orderNumber:order.number,transactionId,refundNumber,providerRefundId,refundCents:5000,status:"SUCCESS" as const,
      successTime:new Date(order.createdAt.getTime()+3000+index).toISOString(),payerTotal:9990,payerRefund:cash};
    const a=refundNotification({...payload,eventId:`EV-P0-REFUND-A-${index}`});
    const b=refundNotification({...payload,eventId:`EV-P0-REFUND-B-${index}`});
    const [receipt,duplicate]=await Promise.all([refunds.receive(a.rawBody,a.headers),refunds.receive(b.rawBody,b.headers)]);
    expect(duplicate.inboxId).toBe(receipt.inboxId);
    expect(await refunds.processOne(receipt.inboxId)).toBe("applied");
    expect((await pool.query("SELECT gross_cents,payer_refund_cents FROM commerce_refund_amount WHERE refund_intent_id=$1",[intent])).rows)
      .toEqual([{gross_cents:"5000",payer_refund_cents:String(cash)}]);
    // Preserve cash paid separately from the platform promotion and refunded face value.
    expect(await orders.detailMine(buyer,order.id)).toMatchObject({
      actualPaidCents:9990,paymentDiscountCents:10,refundedCents:5000*(index+1),payerRefundCents:index===0?4994:9990
    });
  }
  expect((await pool.query("SELECT sum(amount_cents)::text AS net FROM commission_ledger_entry WHERE order_id=$1",[order.id])).rows)
    .toEqual([{net:"0"}]);
});

it('binds a verified WeChat coupon to first shipping and receipt queries without changing buyer cash',async()=>{
  const {loadConfig}=await import('@cisme/config');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const {OrderFulfillmentService}=await import('../../services/api/src/orderFulfillment.js');
  const {WechatOrderShippingClient}=await import('../../services/api/src/wechatOrderShipping.js');
  const {WechatReceiptService}=await import('../../services/api/src/wechatReceipt.js');
  const {WechatReceiptWatch}=await import('../../services/api/src/wechatReceiptWatch.js');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic discounted shipping') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Discounted shipping','test','integration_fixture')`,[actor]);
  const addresses=new DeliveryAddressService(pool,loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,
    APP_SESSION_SECRET:'discount-shipping',UPLOAD_TOKEN_SECRET:'discount-upload',CONTACT_ENCRYPTION_KEY:'31'.repeat(32),CONTACT_HASH_KEY:'32'.repeat(32)}));
  const authority=new AuthorityService(pool,'test');
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+1 WHERE sku_id=$1',[sku]);
  const order=await seedOrder('991503',null),transactionId='4200000000000000991503',trackingNumber='SF123456789103';
  const paidAt=new Date().toISOString();
  const event=notification(order.number,transactionId,'EV-COUPON-SHIPPING',paidAt,9990,
    [{coupon_id:'fixture-shipping-coupon',scope:'GLOBAL',amount:10,wechatpay_contribute:10}]);
  const authorize=vi.fn();
  let paidAmount=9999,platformState=1,uploads=0;
  const channel=new WechatOrderShippingClient(async()=>'fixture',authorize,async url=>{
    if(new URL(String(url)).pathname.endsWith('/upload_shipping_info')){
      uploads++;platformState=2;return Response.json({errcode:0});
    }
    return Response.json({errcode:0,order:{transaction_id:transactionId,merchant_id:merchantId,merchant_trade_no:order.number,
      openid:'verified-buyer-openid',paid_amount:paidAmount,order_state:platformState,in_complaint:false,
      ...(platformState===1?{}:{shipping:{delivery_mode:1,logistics_type:1,finish_shipping:true,finish_shipping_count:1,
        shipping_list:[{tracking_no:trackingNumber,express_company:'SF'}]}})}});
  });
  const sync=new ShippingSyncService(pool,authority,{enabled:true,appId,merchantId,encryptionKey:'41'.repeat(32),
    hashKey:'42'.repeat(32),keyVersion:'discount-shipping'},channel);
  const service=new OrderFulfillmentService(pool,authority,addresses,sync,true);
  const input={carrierCode:'SF',carrierName:'顺丰速运',trackingNumber,evidenceReference:'coupon-handoff'};
  await expect(processor.receive(event.rawBody,{...event.headers,'Wechatpay-Signature':''})).rejects.toMatchObject({code:'WECHAT_PAY_FACT_INVALID'});
  await expect(service.dispatch(actor,order.id,'coupon-before-verified',{...input,expectedOrderVersion:1}))
    .rejects.toMatchObject({code:'SHIPMENT_PAID_ORDER_REQUIRED'});
  expect(authorize).not.toHaveBeenCalled();
  const payment=await processor.receive(event.rawBody,event.headers);
  expect(await processor.processOne(payment.inboxId)).toBe('applied');
  const snapshot=addresses.sealOrderSnapshot(buyer,order.id,{recipientName:'合成收件人',phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'测试地址1号',postalCode:'200000',nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[order.id,snapshot.encryptedPayload,snapshot.payloadHmac,snapshot.keyVersion,addressId]);
  const shipment=await service.dispatch(actor,order.id,'coupon-shipment-001',{...input,expectedOrderVersion:2});
  const job=(await pool.query('SELECT shipping_sync_id FROM commerce_shipment WHERE id=$1',[shipment.id])).rows[0].shipping_sync_id;
  const due=()=>pool.query("UPDATE commerce_shipping_sync SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[job]);
  const expected={merchantId,merchantOrderNumber:order.number,transactionId,payerOpenid:'verified-buyer-openid',payerTotalCents:9990,
    verifiedDiscount:{paymentTotalCents:10000,discountCents:10}};
  expect(await sync.processOne(job)).toBe('prepared');
  expect(uploads).toBe(0);
  expect((await pool.query('SELECT last_code,dispatched_at FROM commerce_shipping_sync WHERE id=$1',[job])).rows[0])
    .toEqual({last_code:'WECHAT_SHIPPING_AMOUNT_UNVERIFIED',dispatched_at:null});
  paidAmount=10000;await due();
  expect(await sync.processOne(job)).toBe('verifying');
  expect(authorize).toHaveBeenCalledWith('shipping.upload',expected);
  await due();expect(await sync.processOne(job)).toBe('synced');
  const reader=new WechatReceiptService(pool,appId,merchantId,channel);
  platformState=3;paidAmount=9999;
  await expect(reader.queryMine(buyer,order.id)).rejects.toMatchObject({code:'WECHAT_RECEIPT_ORDER_BINDING_MISMATCH'});
  expect((await pool.query('SELECT receipt_confirmed_at FROM commerce_shipment WHERE id=$1',[shipment.id])).rows[0].receipt_confirmed_at).toBeNull();
  paidAmount=10000;platformState=2;authorize.mockClear();
  expect(await reader.queryMine(buyer,order.id)).toMatchObject({status:'shipped'});
  expect(authorize).toHaveBeenCalledWith('shipping.query',expected);
  const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents.js');
  const notices=new WechatTradeEvents(pool,appId,merchantId,channel),now=Math.floor(Date.now()/1000);
  platformState=6;authorize.mockClear();
  await notices.receive({MsgType:'event',Event:'trade_manage_order_settlement',CreateTime:now,merchant_id:merchantId,
    transaction_id:transactionId,merchant_trade_no:order.number,settlement_time:now});
  expect(await notices.runCycle()).toMatchObject({processed:1});
  expect(authorize).toHaveBeenCalledWith('shipping.query',expected);
  platformState=3;authorize.mockClear();
  // This order must be the next claimant even when other fixture watches are due.
  await pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=now()-interval '1 year' WHERE order_id=$1",[order.id]);
  expect(await new WechatReceiptWatch(pool,appId,merchantId,channel).runCycle(1)).toMatchObject({processed:1});
  expect(authorize).toHaveBeenCalledWith('shipping.query',expected);
  expect(await service.detailMine(buyer,order.id)).toMatchObject({receiptConfirmedAt:expect.any(String),wechatReceipt:{status:'confirmed'}});
  expect(uploads).toBe(1);
  const conflict=notification(order.number,transactionId,'EV-COUPON-SHIPPING-CONFLICT',paidAt,10000);
  await processor.receive(conflict.rawBody,conflict.headers);
  authorize.mockClear();
  await expect(reader.queryMine(buyer,order.id)).rejects.toMatchObject({code:'WECHAT_RECEIPT_PAYMENT_BINDING_REQUIRED'});
  expect(authorize).not.toHaveBeenCalled();
});

it('rechecks complaints after completion and fences stale receipt and notice reads without granting receipt from a notice',async()=>{
  const {loadConfig}=await import('@cisme/config');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {fulfillmentRuntime}=await import('../../services/api/src/fulfillmentRuntime.js');
  const {WechatReceiptService}=await import('../../services/api/src/wechatReceipt.js');
  const {WechatReceiptWatch}=await import('../../services/api/src/wechatReceiptWatch.js');
  const {WechatTradeEvents}=await import('../../services/api/src/wechatTradeEvents.js');
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic complaint shipping') RETURNING id")).rows[0].id;
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.fulfillment.manage','fixture','Complaint shipping','test','integration_fixture')`,[actor]);
  const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'complaint-session',
    UPLOAD_TOKEN_SECRET:'complaint-upload',CONTACT_ENCRYPTION_KEY:'31'.repeat(32),CONTACT_HASH_KEY:'32'.repeat(32),
    COMMERCE_FULFILLMENT_ENABLED:'true',COMMERCE_FULFILLMENT_MERCHANT_ID:merchantId,WECHAT_APP_ID:appId});
  const {service,sync}=fulfillmentRuntime(config,pool,{
    query:async()=>({decision:'matched',platformOrderState:2,inComplaint:false}),
    uploadOnce:async()=>{throw Error('unexpected upload');}
  })!;
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+1 WHERE sku_id=$1',[sku]);
  const order=await seedOrder('TRADENT02',null),transactionId='420000000000000000001802',paidAt=new Date().toISOString();
  const event=notification(order.number,transactionId,'trade-notice-payment-02',paidAt);
  const payment=await processor.receive(event.rawBody,event.headers);
  expect(await processor.processOne(payment.inboxId)).toBe('applied');
  let complaint=true,seq=Math.floor(Date.now()/1000)-60;
  const channel={queryOrder:async()=>({platformOrderState:4,inComplaint:complaint})};
  const notices=new WechatTradeEvents(pool,appId,merchantId,channel);
  const enqueue=()=>notices.receive({MsgType:'event',Event:'trade_manage_order_settlement',CreateTime:++seq,
    merchant_id:merchantId,transaction_id:transactionId,merchant_trade_no:order.number,settlement_time:seq});
  const observe=async()=>{await enqueue();expect(await notices.runCycle(1)).toEqual({processed:1});};
  const status=async()=>(await pool.query('SELECT * FROM commerce_wechat_receipt_observation WHERE order_id=$1',[order.id])).rows[0];
  // A verified get_order read can precede a shipment. Keep the complaint independently.
  await observe();
  expect(await status()).toBeUndefined();
  expect((await pool.query("SELECT observation FROM wechat_trade_notice WHERE order_id=$1 AND state='observed'",[order.id])).rows[0])
    .toMatchObject({observation:{platformOrderState:4,inComplaint:true}});
  const concurrentNotice=new WechatTradeEvents(pool,appId,merchantId,{queryOrder:async()=>{
    await observe();return {platformOrderState:4,inComplaint:false};
  }});
  await enqueue();expect(await concurrentNotice.runCycle(1)).toEqual({processed:1});
  expect((await pool.query(`SELECT observation->>'inComplaint' AS flag FROM wechat_trade_notice
    WHERE order_id=$1 AND state='observed' AND observation ? 'inComplaint'`,[order.id])).rows).toEqual([{flag:'true'},{flag:'true'}]);
  const address=new DeliveryAddressService(pool,config).sealOrderSnapshot(buyer,order.id,{recipientName:'合成收件人',
    phone:'13800000000',province:'上海市',city:'上海市',district:'浦东新区',detail:'合成地址',postalCode:'200000',
    nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
  await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
    VALUES($1,$2,$3,$4,$5,1)`,[order.id,address.encryptedPayload,address.payloadHmac,address.keyVersion,addressId]);
  const shipment=await service.dispatch(actor,order.id,'complaint-send-register',{carrierCode:'SF',carrierName:'顺丰速运',
    trackingNumber:'SF1234567891802',expectedOrderVersion:2,evidenceReference:'fixture-complaint-express'});
  const job=(await pool.query('SELECT shipping_sync_id FROM commerce_shipment WHERE id=$1',[shipment.id])).rows[0].shipping_sync_id;
  expect(await sync.processOne(job)).toBe('synced');
  const reader=new WechatReceiptService(pool,appId,merchantId,channel);
  const watch=new WechatReceiptWatch(pool,appId,merchantId,channel);
  const due=()=>pool.query("UPDATE commerce_wechat_receipt_observation SET watch_next_attempt_at=clock_timestamp()-interval '1 year' WHERE order_id=$1",[order.id]);
  await reader.queryMine(buyer,order.id);
  complaint=false;await observe();
  expect(await status()).toMatchObject({in_complaint:false,watch_state:'active',watch_next_attempt_at:expect.any(Date)});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({receiptConfirmedAt:null});
  await due();expect(await watch.runCycle(1)).toMatchObject({processed:1});
  const received=await service.detailMine(buyer,order.id);
  const confirmed='receiptConfirmedAt' in received?received.receiptConfirmedAt:null;
  expect(confirmed).toEqual(expect.any(String));
  expect(await status()).toMatchObject({in_complaint:false,watch_state:'complete'});
  complaint=true;await observe();
  expect(await status()).toMatchObject({platform_order_state:4,in_complaint:true,watch_state:'active',watch_next_attempt_at:expect.any(Date)});
  await due();expect(await watch.runCycle(1)).toMatchObject({processed:1});
  expect(await status()).toMatchObject({in_complaint:true,watch_state:'active'});
  await reader.queryMine(buyer,order.id);
  expect(await status()).toMatchObject({in_complaint:true,watch_state:'active'});
  // A late negative watch reply must not clear a newer complaint.
  await due();
  const lateWatch=new WechatReceiptWatch(pool,appId,merchantId,{queryOrder:async()=>{
    expect((await status()).watch_lease_token).toBeTruthy();
    await observe();
    return {platformOrderState:4,inComplaint:false};
  }});
  expect(await lateWatch.runCycle(1)).toMatchObject({processed:0,status:'processed'});
  expect(await status()).toMatchObject({in_complaint:true,watch_lease_token:null,watch_lease_until:null,watch_state:'active'});
  const lateOwner=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{
    await observe();return {platformOrderState:4,inComplaint:false};
  }});
  await expect(lateOwner.queryMine(buyer,order.id)).rejects.toMatchObject({code:'WECHAT_RECEIPT_NEWER_QUERY_EXISTS'});
  // In the opposite race, a newer owner query wins. Keep late evidence out of the latest-complaint selection.
  const lateNotice=new WechatTradeEvents(pool,appId,merchantId,{queryOrder:async()=>{
    await reader.queryMine(buyer,order.id);return {platformOrderState:4,inComplaint:false};
  }});
  await enqueue();expect(await lateNotice.runCycle(1)).toEqual({processed:1});
  const late=(await pool.query("SELECT observation FROM wechat_trade_notice WHERE order_id=$1 ORDER BY processed_at DESC LIMIT 1",[order.id])).rows[0].observation;
  expect(late).toMatchObject({superseded:true,supersededInComplaint:false});
  expect(late).not.toHaveProperty('inComplaint');
  expect(await status()).toMatchObject({in_complaint:true,watch_state:'active'});
  complaint=false;await due();expect(await watch.runCycle(1)).toMatchObject({processed:1});
  expect(await status()).toMatchObject({in_complaint:false,watch_state:'complete',watch_next_attempt_at:null});
  expect(await service.detailMine(buyer,order.id)).toMatchObject({receiptConfirmedAt:confirmed});
  expect((await pool.query("SELECT 1 FROM commerce_shipment_event WHERE shipment_id=$1 AND event_type='receipt_confirmed'",[shipment.id])).rowCount).toBe(1);
  const failedReader=new WechatReceiptService(pool,appId,merchantId,{queryOrder:async()=>{throw Error('fixture unavailable');}});
  const followedByFailure=new WechatTradeEvents(pool,appId,merchantId,{queryOrder:async()=>{
    await expect(failedReader.queryMine(buyer,order.id)).rejects.toThrow('fixture unavailable');
    return {platformOrderState:4,inComplaint:true};
  }});
  await enqueue();expect(await followedByFailure.runCycle(1)).toEqual({processed:1});
  expect(await status()).toMatchObject({watch_state:'active',watch_next_attempt_at:expect.any(Date)});
  await pool.query(`UPDATE commerce_wechat_receipt_observation SET watch_state='manual_review',watch_next_attempt_at=NULL,watch_failures=3,
    watch_last_error_code='ORDER_RESPONSE_MISMATCH' WHERE order_id=$1`,[order.id]);
  complaint=true;await observe();
  expect(await status()).toMatchObject({in_complaint:true,watch_state:'manual_review',watch_next_attempt_at:null,
    watch_failures:3,watch_last_error_code:'ORDER_RESPONSE_MISMATCH'});
  const bindingChange=new WechatTradeEvents(pool,appId,merchantId,{queryOrder:async()=>{
    const conflict=notification(order.number,transactionId,'EV-COMPLAINT-CONFLICT',paidAt,9990,
      [{coupon_id:'fixture-conflict',scope:'GLOBAL',amount:10,wechatpay_contribute:10}]);
    await processor.receive(conflict.rawBody,conflict.headers);
    return {platformOrderState:4,inComplaint:false};
  }});
  await enqueue();expect(await bindingChange.runCycle(1)).toEqual({processed:0});
  expect(await status()).toMatchObject({in_complaint:true,watch_state:'manual_review'});
});

it("applies a complete coupon payment and accepts a signed full coupon refund with zero cash",async()=>{
  await pool.query("UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+2 WHERE sku_id=$1",[sku]);
  const order=await seedOrder("991502"),transactionId="4200000000000000991502";
  const event=notification(order.number,transactionId,"EV-P0-ZERO-CASH-COUPON",new Date(order.createdAt.getTime()+1000).toISOString(),0,
    [{coupon_id:"fixture-full-coupon",scope:"GLOBAL",amount:10000}]);
  const payment=await processor.receive(event.rawBody,event.headers);
  expect(await processor.processOne(payment.inboxId)).toBe("applied");
  const refundNumber="RF-P0-COUPON-ZERO-CASH";
  const intent=await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber,refundCents:10000});
  const refunded=refundNotification({orderNumber:order.number,transactionId,refundNumber,providerRefundId:"WX-P0-FULL-ZERO-CASH",
    eventId:"EV-P0-ZERO-CASH-REFUND",refundCents:10000,status:"SUCCESS",successTime:new Date(order.createdAt.getTime()+2000).toISOString(),
    payerTotal:0,payerRefund:0});
  const receipt=await refunds.receive(refunded.rawBody,refunded.headers);
  expect(await refunds.processOne(receipt.inboxId)).toBe("applied");
  expect((await pool.query("SELECT gross_cents,payer_refund_cents FROM commerce_refund_amount WHERE refund_intent_id=$1",[intent])).rows)
    .toEqual([{gross_cents:"10000",payer_refund_cents:"0"}]);
  expect((await pool.query("SELECT id FROM commission_ledger_entry WHERE order_id=$1",[order.id])).rows).toEqual([]);
});

it('sends a verified order to Wangdiantong once, reconciles a lost reply, and protects shipment and refund ownership',async()=>{
  const {DomainError}=await import('@cisme/domain');
  const {loadConfig}=await import('@cisme/config');
  const {TEST_DATABASE_URL}=await import('@cisme/testkit');
  const {ShippingSyncService}=await import('../../services/api/src/shippingSync.js');
  const {OrderFulfillmentService}=await import('../../services/api/src/orderFulfillment.js');
  const {DeliveryAddressService}=await import('../../services/api/src/deliveryAddress.js');
  const {AftersaleService}=await import('../../services/api/src/aftersale.js');
  const {WdtOrders}=await import('../../services/worker/src/wangdianOrders.js');
  const {cismeWdtMapping}=await import('../../services/worker/src/wangdianProducts.js');
  const {wdtBeijingTime}=await import('../../services/worker/src/wangdianTrade.js');
  type Trade=import('../../services/worker/src/wangdianTrade.js').WdtTrade;
  const actor=(await pool.query("INSERT INTO member(display_name) VALUES('Synthetic ERP operator') RETURNING id")).rows[0].id;
  for(const cap of ['commerce.fulfillment.manage','commerce.aftersale.review','commerce.refund.approve']){
    await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
      VALUES($1,$2,'fixture','Synthetic ERP ownership','test','integration_fixture')`,[actor,cap]);
  }
  const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'local-shipping-fixture',
    UPLOAD_TOKEN_SECRET:'local-shipping-upload',CONTACT_ENCRYPTION_KEY:'31'.repeat(32),CONTACT_HASH_KEY:'32'.repeat(32)});
  const addresses=new DeliveryAddressService(pool,config),authority=new AuthorityService(pool,'test');
  const noWechatIo=vi.fn(async()=>{throw Error('Unexpected channel I/O');});
  const sync=new ShippingSyncService(pool,authority,{enabled:true,appId,merchantId,encryptionKey:'41'.repeat(32),
    hashKey:'42'.repeat(32),keyVersion:'local-shipping-v1'},{query:noWechatIo,uploadOnce:noWechatIo});
  const service=new OrderFulfillmentService(pool,authority,addresses,sync,true);
  const now=Date.now(),startAt=new Date(now-60_000).toISOString(),shippedAt=new Date(now-10_000);
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+5 WHERE sku_id=$1',[sku]);
  async function paid(suffix:string,age:number,paidAge=20_000){
    const order=await seedOrder(suffix,null,new Date(now-age),'AIGERONG_SCALP_ESSENCE_100');
    const sealed=addresses.sealOrderSnapshot(buyer,order.id,{recipientName:'合成收件人',phone:'13800000000',
      province:'上海市',city:'上海市',district:'浦东新区',detail:'测试地址1号',postalCode:'200000',
      nationalCode:'310115',provinceCode:'310000',cityCode:'310100',districtCode:'310115'});
    await pool.query(`INSERT INTO commerce_order_address(order_id,encrypted_payload,payload_hmac,key_version,source_address_id,source_address_version)
      VALUES($1,$2,$3,$4,$5,1)`,[order.id,sealed.encryptedPayload,sealed.payloadHmac,sealed.keyVersion,addressId]);
    const event=notification(order.number,'WX-ERP-'+suffix,'EV-ERP-'+suffix,new Date(now-paidAge).toISOString());
    const receipt=await processor.receive(event.rawBody,event.headers);
    expect(await processor.processOne(receipt.inboxId)).toBe('applied');
    return order;
  }
  // Even a verified late payment cannot enroll an order created before cutover.
  const older=await paid('WDTOLD',90_000),pending=await seedOrder('WDTPENDING',null,new Date(now-30_000),'AIGERONG_SCALP_ESSENCE_100');
  const candidate=await paid('WDTNEW',30_000),lost=await paid('WDTLOST',30_000);
  const cfg={scope:randomBytes(32).toString('hex'),actorId:actor,shopId:'123',shopNo:'TEST-SHOP',warehouseNo:'TEST-WAREHOUSE',
    startAt,appId,merchantId,approvalReference:'synthetic-erp-ownership',
    carriers:{'5':{erpName:'测试顺丰',code:'SF',name:'顺丰速运'}},orderNumbers:[older.number,pending.number,candidate.number]};
  const orders:Trade[]=[],requests:Array<{tid:string;status:number;type:number;order_list:{oid:string;num:number}[]}>=[];
  const missing={code:0,message:'',total_count:0,trades:null};
  const journal=async(id:string)=>(await pool.query('SELECT * FROM commerce_wdt_trade WHERE order_id=$1',[id])).rows[0];
  const gifts=cismeWdtMapping.AIGERONG_SCALP_ESSENCE_100!.gifts;
  const expectedLines=(tid:string)=>[{oid:tid+'-1',spec_no:'TEST-SPEC-3-1',num:1},
    ...gifts.map((gift,index)=>({oid:tid+'-1G'+(index+1),spec_no:gift.specNo,num:gift.quantity}))];
  const row={recId:'9007199254740993187',shopId:cfg.shopId,tid:candidate.number,tradeId:'9007199254740993188',
    oids:expectedLines(candidate.number).map(line=>line.oid),logisticsType:'5',logisticsName:'测试顺丰',
    trackingNumber:'SF100000000123',shippedAt:shippedAt.toISOString()};
  let visible=false,badQuantity=false,holdStatus=55;
  const call=vi.fn(async(method:string,fields:Record<string,string>)=>{
    if(method==='trade_push'){
      const [trade]=JSON.parse(fields.trade_list!) as [Trade];
      const id=trade.tid===candidate.number?candidate.id:lost.id;
      expect((await journal(id)).state).toBe('sending'); // HTTP starts only after the DB commit.
      orders.push(trade);
      if(trade.tid===lost.number)throw Error('Simulated ERP timeout after acceptance');
      return {code:0,message:'',new_count:1};
    }
    if(method==='trade_query'){
      const trade=orders.find(item=>item.tid===fields.src_tid);
      if(!trade||!visible)return missing;
      return {code:0,message:'',trades:[{platform_id:127,shop_id:cfg.shopId,src_tids:trade.tid,warehouse_no:cfg.warehouseNo,
        trade_id:row.tradeId,trade_status:trade.tid===lost.number?holdStatus:95,refund_status:0,paid:trade.paid,
        logistics_no:row.trackingNumber,logistics_type:row.logisticsType,consign_time:wdtBeijingTime(shippedAt),
        logistics_list:[{logistics_no:row.trackingNumber,related_logistics_no:'',parent_child_flag:0}],
        goods_list:trade.order_list.map(line=>({src_tid:trade.tid,src_oid:line.oid,spec_no:line.spec_no,num:badQuantity?line.num+1:line.num}))}]};
    }
    if(method==='sales_refund_push'){
      requests.push(...JSON.parse(fields.api_refund_list!));
      return {code:0,message:'',new_count:1};
    }
    throw Error('Unexpected ERP method');
  });
  type ShippingCheck=import('../../services/worker/src/wangdianOrders.js').WdtShippingCheck;
  const verifyShipping=vi.fn<ShippingCheck>(async()=>{});
  const worker=new WdtOrders(pool,cfg,call,authority,addresses,service,verifyShipping);
  expect(await worker.exportNext()).toBe(false);
  expect(call).not.toHaveBeenCalled();
  await pool.query('INSERT INTO commerce_wdt_route(scope,start_at) VALUES($1,$2)',[cfg.scope,startAt]);
  expect(await new WdtOrders(pool,{...cfg,startAt:new Date(now-120_000).toISOString()},call,authority,addresses,service,verifyShipping)
    .exportNext()).toBe(false);
  expect(call).not.toHaveBeenCalled();
  expect(verifyShipping).not.toHaveBeenCalled();
  expect(await service.detailManagement(actor,candidate.id)).toMatchObject({holdReason:'warehouse',warehouseState:'processing'});
  expect(await service.managementList(actor,{orderNumber:candidate.number})).toMatchObject({items:[]});
  await service.managementList(actor,{orderNumber:candidate.number},true);
  expect((await pool.query("SELECT after_state->>'count' AS count FROM audit_log WHERE action='commerce.shipment.export' AND after_state->'filters'->>'orderNumber'=$1",[candidate.number])).rows).toEqual([{count:'0'}]);
  expect(await service.managementList(actor,{orderNumber:older.number})).toMatchObject({items:[{id:older.id}]});
  await expect(service.dispatch(actor,candidate.id,'manual-before-poll',{carrierName:'顺丰速运',carrierCode:'SF',
    trackingNumber:row.trackingNumber,evidenceReference:'manual-before-poll',expectedOrderVersion:2}))
    .rejects.toMatchObject({code:'WDT_DISPATCH_OWNED'});
  const review=async(id:string)=>(await pool.query(`SELECT reason,external_order,next_check_at>clock_timestamp() AS deferred
    FROM commerce_wdt_review WHERE order_id=$1`,[id])).rows[0];
  const retryCheck=(id:string)=>pool.query('UPDATE commerce_wdt_review SET next_check_at=clock_timestamp() WHERE order_id=$1',[id]);
  const noGuard=new WdtOrders(pool,cfg,call,authority,addresses,service);
  await expect(noGuard.exportNext()).rejects.toMatchObject({code:'WDT_WECHAT_CHECK_REQUIRED'});
  await retryCheck(candidate.id);
  for(const code of ['WECHAT_SHIPPING_ORDER_NOT_FOUND','WECHAT_RECEIPT_ORDER_BINDING_MISMATCH','WECHAT_TRADE_RESTRICTED']){
    verifyShipping.mockRejectedValueOnce(new DomainError(code,'Synthetic WeChat hold'));
    await expect(worker.exportNext()).rejects.toMatchObject({code});
    expect(verifyShipping).toHaveBeenLastCalledWith({merchantId,merchantOrderNumber:candidate.number,
      transactionId:'WX-ERP-WDTNEW',payerOpenid:'verified-buyer-openid',payerTotalCents:10000});
    expect(await review(candidate.id)).toEqual({reason:code,external_order:false,deferred:true});
    expect(await worker.exportNext()).toBe(false);
    expect(await journal(candidate.id)).toBeUndefined();
    expect(call.mock.calls.every(([method])=>method==='trade_query')).toBe(true);
    expect(orders).toHaveLength(0);
    await retryCheck(candidate.id);
  }
  // Once the provider can verify this exact payment, two concurrent workers
  // may read it, but only one can own the first send.
  // Park manual dispatch at its real transaction lock, after its SERIALIZABLE
  // snapshot has been taken but before it can lock the order. Both exporters
  // now race to commit ownership before the old snapshot is allowed to run.
  const blocker=await pool.connect(),manualKey='manual-erp-old-snapshot';
  await blocker.query('BEGIN');
  await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['shipment:'+actor+':'+manualKey]);
  const stale=service.dispatch(actor,candidate.id,manualKey,{carrierName:'顺丰速运',carrierCode:'SF',
    trackingNumber:'SF100000000124',evidenceReference:manualKey,expectedOrderVersion:2})
    .then(()=>({code:'unexpected_manual_dispatch'}),error=>error);
  try{
    await vi.waitFor(async()=>{
      const blocked=await blocker.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      expect(blocked.rowCount).toBe(1);
    },{interval:5,timeout:1000});
    expect((await Promise.all([worker.exportNext(),worker.exportNext()])).sort()).toEqual([false,true]);
    expect((await journal(candidate.id)).state).toBe('accepted');
  }finally{
    await blocker.query('ROLLBACK');blocker.release();
  }
  expect(await stale).toMatchObject({code:'WDT_DISPATCH_OWNED'});
  expect((await pool.query('SELECT FROM commerce_shipment WHERE order_id=$1',[candidate.id])).rowCount).toBe(0);
  expect(orders.map(order=>order.tid)).toEqual([candidate.number]);
  expect(orders[0]!.order_list).toMatchObject(expectedLines(candidate.number));
  expect(orders[0]!.order_list[0]).toMatchObject({spec_no:'TEST-SPEC-3-1',price:'100.00',num:1});
  expect(orders[0]!.order_list.slice(1)).toEqual(expect.arrayContaining([
    expect.objectContaining({spec_no:'TEST-SPEC-1-1',price:'0.00',num:1}),
    expect.objectContaining({spec_no:'TEST-SPEC-2-1',price:'0.00',num:1})
  ]));
  expect(orders[0]).toMatchObject({receiver_name:'合成收件人',paid:'100.00'});
  const accepted=await journal(candidate.id);
  expect(accepted.state).toBe('accepted');
  expect(await review(candidate.id)).toBeUndefined();
  expect(await service.detailManagement(actor,candidate.id)).toMatchObject({holdReason:'warehouse',warehouseState:'processing'});
  expect(await service.detailMine(buyer,candidate.id)).toMatchObject({logisticsState:'awaiting_dispatch'});
  expect(await service.managementList(actor,{orderNumber:candidate.number})).toMatchObject({items:[]});
  expect(JSON.stringify(accepted)).not.toMatch(/13800000000|合成收件人|测试地址|verified-buyer-openid/);
  expect(await journal(older.id)).toBeUndefined();
  expect(await journal(pending.id)).toBeUndefined();
  await expect(service.dispatch(actor,candidate.id,'manual-erp-owned',{carrierName:'顺丰速运',carrierCode:'SF',
    trackingNumber:row.trackingNumber,evidenceReference:'manual-erp-owned',expectedOrderVersion:2}))
    .rejects.toMatchObject({code:'WDT_DISPATCH_OWNED'});

  // An earlier payment already shipped, signed, or in dispute at WeChat
  // stays local while the next eligible order makes progress in this pass.
  const blocked=await paid('WDTHOLD',40_000,25_000);
  // A manual ERP order must retain its external hold even if the WeChat
  // preflight would fail. No second push, address read or stock release.
  const external=await paid('WDTEXIST',40_000,25_000);
  const existingCall=vi.fn(async()=>({code:0,message:'',trades:[{src_tids:external.number}]}));
  const alreadyShipped=vi.fn(async()=>{throw new DomainError('WECHAT_SHIPPING_NOT_AWAITING_DISPATCH','Synthetic');});
  const existingWorker=new WdtOrders(pool,{...cfg,orderNumbers:[external.number]},existingCall,authority,addresses,service,alreadyShipped);
  await expect(existingWorker.exportNext()).rejects.toMatchObject({code:'WDT_ORDER_EXISTS'});
  expect(existingCall).toHaveBeenCalledExactlyOnceWith('trade_query',{shop_id:cfg.shopId,src_tid:external.number});
  expect(alreadyShipped).not.toHaveBeenCalled();
  expect(await review(external.id)).toEqual({reason:'WDT_ORDER_EXISTS',external_order:true,deferred:true});
  expect(await journal(external.id)).toBeUndefined();
  verifyShipping.mockImplementation(async binding=>{
    if(binding.merchantOrderNumber===blocked.number)
      throw new DomainError('WECHAT_SHIPPING_NOT_AWAITING_DISPATCH','Synthetic WeChat conflict');
  });
  const retryWorker=new WdtOrders(pool,{...cfg,orderNumbers:[blocked.number,lost.number]},call,authority,addresses,service,verifyShipping);
  await expect(retryWorker.exportNext()).rejects.toThrow('Simulated ERP timeout');
  expect(await review(blocked.id)).toEqual({reason:'WECHAT_SHIPPING_NOT_AWAITING_DISPATCH',external_order:false,deferred:true});
  expect(await journal(blocked.id)).toBeUndefined();
  expect(verifyShipping.mock.calls.slice(-2).map(([b])=>b.merchantOrderNumber)).toEqual([blocked.number,lost.number]);
  expect((await journal(lost.id)).state).toBe('unknown');
  const due=()=>pool.query('UPDATE commerce_wdt_trade SET next_check_at=clock_timestamp() WHERE order_id=$1',[lost.id]);
  await due();
  await expect(retryWorker.reconcileOne()).rejects.toThrow('WDT_REVIEW_REQUIRED');
  expect(await retryWorker.exportNext()).toBe(false);
  visible=true;
  await due();
  expect(await retryWorker.reconcileOne()).toBe(true);
  expect((await journal(lost.id)).state).toBe('matched');
  expect(orders.map(order=>order.tid)).toEqual([candidate.number,lost.number]);

  expect(await worker.receive({...row,oids:row.oids.slice(0,1)})).toBe(false);
  badQuantity=true;
  expect(await worker.receive(row)).toBe(false);
  badQuantity=false;
  expect((await pool.query('SELECT FROM commerce_shipping_sync WHERE order_id=$1',[candidate.id])).rowCount).toBe(0);
  expect(await worker.receive(row)).toBe(true);
  expect(await worker.receive(row)).toBe(true);
  expect(await worker.receive({...row,recId:'123'})).toBe(false);
  expect(await journal(candidate.id)).toMatchObject({state:'shipped',logistics_rec_id:row.recId});
  expect((await pool.query(`SELECT j.state,s.shipped_at FROM commerce_shipment s JOIN commerce_shipping_sync j
    ON j.id=s.shipping_sync_id WHERE s.order_id=$1`,[candidate.id])).rows).toEqual([{state:'prepared',shipped_at:shippedAt}]);
  expect(await service.detailMine(buyer,candidate.id)).toMatchObject({logisticsState:'shipped',carrierName:'顺丰速运',
    trackingNumber:row.trackingNumber});
  await pool.query(`INSERT INTO commerce_wdt_review VALUES($1,'WDT_PARCEL_CANCELLED',false,now())`,[candidate.id]);
  expect(await service.detailMine(buyer,candidate.id)).toMatchObject({logisticsState:'exception',deliveredAt:null});
  expect(await service.managementList(actor,{state:'exception',orderNumber:candidate.number})).toMatchObject({
    items:[{id:candidate.id,logisticsState:'exception'}]});
  expect(await service.managementList(actor,{state:'shipped',orderNumber:candidate.number})).toMatchObject({items:[]});
  await pool.query("DELETE FROM commerce_wdt_review WHERE order_id=$1 AND reason='WDT_PARCEL_CANCELLED'",[candidate.id]);

  const cases=new AftersaleService(pool,authority);
  const claim=await cases.request(buyer,lost.id,'wdt-refund-request',{kind:'refund_only',reason:'合成未发货退款申请'});
  await worker.syncAftersales();
  await worker.syncAftersales();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({tid:lost.number,type:1,status:2,
    order_list:expectedLines(lost.number).map(({oid,num})=>({oid,num}))});
  const channel=new WechatPayV3Client(merchantId,'SYNTHETIC-MERCHANT-SERIAL',
    platform.privateKey.export({type:'pkcs8',format:'pem'}).toString(),new Map([['PUB_KEY_ID_3000000001',publicPem]]),noWechatIo);
  const commands=new RefundCommandService(pool,authority,channel,refunds,{merchantId,notifyUrl:'https://synthetic.invalid/refund'});
  const approve=()=>cases.act(actor,claim.id,'wdt-refund-approve',{action:'request_refund',expectedVersion:1,
    approveRefund:true,note:'合成订单退款审批'},true,commands);
  await expect(approve()).rejects.toMatchObject({code:'WDT_INTERCEPT_REQUIRED'});
  holdStatus=5;
  await due();
  await expect(worker.reconcileOne()).rejects.toThrow('WDT_REVIEW_REQUIRED');
  expect((await journal(lost.id)).state).toBe('cancelled');
  await expect(approve()).rejects.toMatchObject({code:'WDT_INTERCEPT_REQUIRED'});
  expect((await pool.query('SELECT FROM commission_refund_intent WHERE order_id=$1',[lost.id])).rowCount).toBe(0);
  expect((await pool.query('SELECT state FROM commerce_aftersale_case WHERE id=$1',[claim.id])).rows[0].state).toBe('requested');
  await worker.confirmIntercept(lost.number,'synthetic-intercept-001');
  expect(await journal(lost.id)).toMatchObject({state:'intercepted',intercept_reference:'synthetic-intercept-001'});
  await approve();
  expect((await pool.query('SELECT state,submission_state FROM commission_refund_intent WHERE order_id=$1',[lost.id])).rows)
    .toEqual([{state:'prepared',submission_state:'prepared'}]);
  expect(noWechatIo).not.toHaveBeenCalled();

  // A return receipt is a separate, permissioned action. Exact stock-in
  // evidence can survive a failed local transaction without a second POST.
  const received=await cases.request(buyer,candidate.id,'wdt-return-request',{kind:'return_refund',reason:'合成退货收件核验'});
  const warehouseId='100',tracking='RET-SYNTHETIC-001',carrier='合成快递';
  const receiptRequests:number[]=[];
  const inbound=vi.fn(async(method:string,fields:Record<string,string>)=>{
    if(method==='sales_refund_push'){
      const [item]=JSON.parse(fields.api_refund_list!);
      if(item.tid===candidate.number){
        expect(item).toMatchObject({shop_id:cfg.shopId,shop_no:cfg.shopNo,type:2});
        receiptRequests.push(item.status);
      }
      return {code:0,message:'',new_count:1};
    }
    const line={tid:candidate.number,oid:candidate.number+'-1',platform_id:'127',spec_no:'TEST-SPEC-3-1'};
    if(method==='refund_query')return {code:0,total_count:1,refunds:[{
      ...line,shop_id:cfg.shopId,shop_no:cfg.shopNo,refund_id:'701',refund_no:'RT01',src_no:fields.src_no,
      process_status:80,stockin_status:3,type:2,return_warehouse_no:cfg.warehouseNo,return_warehouse_id:warehouseId,
      refund_order_list:[{...line,order_id:'702',src_no:fields.src_no,refund_num:'1.0000',stockin_num:'1.0000'}]
    }]};
    if(method==='stockin_order_query_refund')return {code:0,total_count:1,stockin_list:[{
      status:80,shop_id:cfg.shopId,platform_id:'127',warehouse_id:warehouseId,warehouse_no:cfg.warehouseNo,
      stockin_id:'703',refund_id:'701',src_order_no:'RT01',logistics_no:tracking,
      details_list:[{...line,stockin_id:'703',rec_id:'704',src_order_detail_id:'702',num:'1.000000'}]
    }]};
    throw Error('Unexpected ERP method');
  });
  const inboundWorker=new WdtOrders(pool,{...cfg,warehouseId},inbound,authority,addresses,service);
  await inboundWorker.syncAftersales();
  await cases.act(actor,received.id,'wdt-return-need-info',{action:'request_info',expectedVersion:1,note:'合成退货补件'},true);
  await inboundWorker.syncAftersales();
  await cases.act(buyer,received.id,'wdt-return-more-info',{action:'provide_info',expectedVersion:2,note:'已提交合成退货补件'});
  await inboundWorker.syncAftersales();
  expect(receiptRequests).toEqual([2]);
  await cases.act(actor,received.id,'wdt-return-approve',{action:'approve_return',expectedVersion:3,note:'合成实物退货审批',
    returnInstruction:{recipientName:'合成收件人',phone:'13800000000',region:'上海市',address:'合成退货地址，仅供测试',freightPayer:'merchant'}},true);
  await inboundWorker.syncAftersales();
  await cases.act(buyer,received.id,'wdt-return-ship',{action:'ship_return',expectedVersion:4,note:'合成退货交寄',
    instructionVersion:1,carrier,tracking});
  const level=async()=>(await pool.query('SELECT stock_on_hand FROM catalog_inventory_level WHERE sku_id=$1',[sku])).rows[0].stock_on_hand;
  const before=await level();
  await expect(inboundWorker.syncAftersales()).rejects.toThrow('WDT_AFTERSALE_REVIEW');
  expect((await pool.query('SELECT state,receipt FROM commerce_wdt_aftersale WHERE case_id=$1 AND erp_status=4',[received.id])).rows)
    .toEqual([{state:'accepted',receipt:'received'}]);
  expect(await cases.detail(buyer,received.id)).toMatchObject({state:'return_in_transit',version:5});
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'commerce.return.receive','fixture','Synthetic ERP receiving','test','integration_fixture')`,[actor]);
  await pool.query(`INSERT INTO commerce_wdt_review VALUES($1,'WDT_PARCEL_CANCELLED',false,now())`,[candidate.id]);
  await expect(inboundWorker.syncAftersales()).rejects.toThrow('WDT_AFTERSALE_REVIEW');
  expect(await cases.detail(buyer,received.id)).toMatchObject({state:'return_in_transit',version:5});
  await pool.query("DELETE FROM commerce_wdt_review WHERE order_id=$1 AND reason='WDT_PARCEL_CANCELLED'",[candidate.id]);
  await inboundWorker.syncAftersales();
  await inboundWorker.syncAftersales();
  expect(receiptRequests).toEqual([2,3,4]);
  expect(inbound.mock.calls.filter(([method])=>method==='stockin_order_query_refund')).toHaveLength(1);
  expect(await cases.detail(buyer,received.id)).toMatchObject({state:'return_received',version:6,qualityResult:null});
  expect(await cases.detail(actor,received.id,true)).toMatchObject({state:'return_received',version:6});
  expect((await pool.query("SELECT FROM commerce_aftersale_event WHERE case_id=$1 AND action='receive_return'",[received.id])).rowCount).toBe(1);
  expect((await pool.query('SELECT FROM commission_refund_intent WHERE order_id=$1',[candidate.id])).rowCount).toBe(0);
  expect(await level()).toBe(before);
  expect(noWechatIo).not.toHaveBeenCalled();
});

it('restores a verified unshipped V4 refund only once and never releases a possible external order',async()=>{
  const productId=randomUUID(),skuId=randomUUID(),code='aigerong-v4-02',skuCode='AIGERONG_V4_02';
  await pool.query(`INSERT INTO catalog_product(id,code,name,source_kind,qualification_status,
    publication_status,created_by,updated_by,published_at) VALUES($1,$2,'Synthetic shampoo',
    'admin','eligible','published','fixture','fixture',now())`,[productId,code]);
  await pool.query(`INSERT INTO catalog_sku(id,product_id,code,label,created_by,updated_by)
    VALUES($1,$2,$3,'280 mL','fixture','fixture')`,[skuId,productId,skuCode]);
  await pool.query("INSERT INTO catalog_inventory_level(sku_id,stock_on_hand,updated_by) VALUES($1,3,'fixture')",[skuId]);
  await pool.query(`INSERT INTO commerce_wdt_route(scope,start_at) VALUES(repeat('d',64),now()-interval '1 hour')
    ON CONFLICT(active) DO NOTHING`);
  for(const n of [1,2]){
    const order=await seedOrder('940'+n,null,new Date(),skuCode,{productId,skuId,code,price:12800});
    const transactionId='42000000000000000000940'+n,refundNumber='RF202609120000940'+n;
    const paid=notification(order.number,transactionId,'EV-TEST-940'+n,new Date(+order.createdAt+1000).toISOString());
    const payment=await processor.receive(paid.rawBody,paid.headers);
    expect(await processor.processOne(payment.inboxId)).toBe('applied');
    if(n===2)await pool.query("INSERT INTO commerce_wdt_review VALUES($1,'EXTERNAL',true,now())",[order.id]);
    await refundIntent({orderId:order.id,paymentId:payment.inboxId,refundNumber,refundCents:10000,eligibleCents:0});
    const event=refundNotification({orderNumber:order.number,transactionId,refundNumber,providerRefundId:'50000000000000000000940'+n,
      eventId:'EV-TEST-RETURN-940'+n,refundCents:10000,status:'SUCCESS',successTime:new Date(+order.createdAt+2000).toISOString()});
    const result=await refunds.receive(event.rawBody,event.headers);
    expect(await refunds.processOne(result.inboxId)).toBe('applied');
    expect(await refunds.receive(event.rawBody,event.headers)).toMatchObject({inboxId:result.inboxId,state:'applied'});
    expect((await pool.query('SELECT stock_on_hand,reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1',[skuId])).rows[0])
      .toEqual({stock_on_hand:n===1?3:2,reserved_quantity:0});
    expect((await pool.query('SELECT delta FROM catalog_inventory_adjustment WHERE sku_id=$1',[skuId])).rows).toEqual([{delta:1}]);
  }
});
