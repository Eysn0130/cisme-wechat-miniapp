import {aigerongCatalog} from '../../services/api/src/aigerongCatalog';
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@cisme/config";
import { TEST_DATABASE_URL, resetDatabase, testPool } from "@cisme/testkit";
import { createApp } from "../../services/api/src/server";
import { CommerceOrderService, expirePendingOrders } from "../../services/api/src/commerceOrders";
import type { AuthorityService } from "../../services/api/src/authority";
import type { DeliveryAddressService } from "../../services/api/src/deliveryAddress";
import type { CommercialMembershipService } from "../../services/api/src/commercialMembership";
import { createApiGatewayStorage } from "../../services/api/src/storage";

const pool = testPool();
const config = loadConfig({
  APP_ENV: "test", DATABASE_URL: TEST_DATABASE_URL, APP_SESSION_SECRET: "commerce-order-session",
  ADMIN_API_TOKEN: "legacy-admin", UPLOAD_TOKEN_SECRET: "commerce-order-upload", OBJECT_STORAGE_DRIVER: "api_gateway",
  CONTACT_ENCRYPTION_KEY: "11".repeat(32), CONTACT_HASH_KEY: "22".repeat(32), CONTACT_KEY_VERSION: "order-test-v1",
  COMMERCE_ORDER_FLOW_ENABLED: "true", COMMERCE_QUOTE_TTL_MINUTES: "10", COMMERCE_PENDING_ORDER_TTL_MINUTES: "30",
  COMMERCE_FULFILLMENT_ENABLED: "true", COMMERCE_FULFILLMENT_MERCHANT_ID: "1900000001", WECHAT_APP_ID: "wx4eac2d4fb11d299b"
});
let app: FastifyInstance;
let operator: any;
let buyerA: any;
let buyerB: any;
let product: any;

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const identity = async (name: string) => (await app.inject({ method: "POST", url: "/v1/identity/dev", payload: {
  externalUserId: name, displayName: name, consents: [{ documentType: "privacy", version: "v1" }, { documentType: "terms", version: "v1" }]
} })).json();
const address = async (person: any, suffix: string) => {
  const response = await app.inject({ method: "POST", url: "/v1/me/addresses", headers: { ...auth(person.sessionToken), "idempotency-key": `address-${suffix}-0001` }, payload: {
    recipientName: `合成收货人${suffix}`, phone: `1380000${suffix.padStart(4, "0")}`, province: "上海市", city: "上海市", district: "浦东新区",
    detail: `合成测试路 ${suffix} 号`, postalCode: "200000", nationalCode: "310115", provinceCode: "310000", cityCode: "310100", districtCode: "310115",
    label: "home", isDefault: true
  } });
  expect(response.statusCode).toBe(200);
  return response.json();
};
const quote = (person: any, targetAddress: any, key: string, quantity = 1) => app.inject({ method: "POST", url: "/v1/me/commerce/quotes",
  headers: { ...auth(person.sessionToken), "idempotency-key": key }, payload: { skuId: product.variants[0].id, quantity, addressId: targetAddress.id, addressVersion: targetAddress.version } });
const createOrder = (person: any, quoteId: string, key: string) => app.inject({ method: "POST", url: "/v1/me/orders",
  headers: { ...auth(person.sessionToken), "idempotency-key": key }, payload: { quoteId } });

beforeAll(async () => {
  await resetDatabase(pool);
  app = await createApp({ config, pool, storage: createApiGatewayStorage(config) });
  operator = await identity("order-operator"); buyerA = await identity("order-buyer-a"); buyerB = await identity("order-buyer-b");
  for (const capability of ["commerce.product.manage", "commerce.qualification.manage", "commerce.inventory.manage", "commerce.order.read", "member.manage"]) {
    await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
      VALUES($1,$2,'fixture','R4-B order integration','test','integration_fixture')`, [operator.memberId, capability]);
  }
  const payload = { code: "synthetic-r4b-order", name: "合成订单验证商品", subtitle: "仅用于隔离订单域验证", description: "无真实销售或支付含义。",
    imagePath: "/assets/icons/spray-bottle-plum.svg", sourceKind: "synthetic_test", sku: { code: "SYNTH_R4B_ORDER", label: "合成规格", priceCents: 12345 } };
  const created = (await app.inject({ method: "POST", url: "/v1/management/catalog/products", headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-product-create-01" }, payload })).json();
  const qualified = (await app.inject({ method: "POST", url: `/v1/management/catalog/products/${created.productId}/qualification`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-product-qualify-01" },
    payload: { expectedVersion: created.version, status: "eligible", reason: "Synthetic order integration", evidenceRef: "fixture://r4b-order/eligible-v1" } })).json();
  const published = (await app.inject({ method: "POST", url: `/v1/management/catalog/products/${created.productId}/publication`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-product-publish-01" },
    payload: { expectedVersion: qualified.version, action: "publish", reason: "Synthetic order integration" } })).json();
  const sku = published.variants[0];
  await app.inject({ method: "POST", url: `/v1/management/catalog/skus/${sku.id}/inventory-adjustments`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-stock-add-001" },
    payload: { expectedVersion: sku.inventoryVersion, delta: 4, reason: "Synthetic order inventory" } });
  product = (await app.inject({ method: "GET", url: `/v1/catalog/${created.code}` })).json();
  const qualification=await app.inject({method:"POST",url:`/v1/management/members/${buyerB.memberId}/membership`,
    headers:auth(operator.sessionToken),payload:{state:"active",expiresAt:"2027-09-12T00:00:00Z",expectedVersion:0,reason:"合成订单推荐关系测试"}});
  expect(qualification.statusCode).toBe(200);
  const code=(await app.inject({method:"POST",url:"/v1/me/commercial-membership/code",headers:auth(buyerB.sessionToken)})).json().code;
  const referral=await app.inject({method:"POST",url:"/v1/me/referral/confirm",headers:auth(buyerA.sessionToken),
    payload:{code,confirmationKey:"synthetic-order-referral-0001"}});
  expect(referral.statusCode, JSON.stringify(referral.json())).toBe(200);
});

afterAll(async () => { await app.close(); await pool.end(); });

describe("R4-B isolated pending-payment order flow", () => {
  it("quotes server-authoritative CNY totals and rejects idempotency-key drift", async () => {
    expect((await app.inject({ method: "GET", url: "/v1/commerce/orders/status" })).json()).toMatchObject({ orderFlowEnabled: true, paymentAvailable: false, paymentOnboarding: "IN_PROGRESS", scope: "synthetic_nonproduction" });
    expect(product).toMatchObject({ purchaseEnabled: true, sellability: "purchasable" });
    const target = await address(buyerA, "1001");
    const first = await quote(buyerA, target, "quote-idem-buyer-a-01", 2);
    expect(first.statusCode).toBe(200);
    expect((await pool.query("SELECT principal_id FROM audit_log WHERE action='commerce.quote.create' AND object_id=$1",
      [first.json().id])).rows[0].principal_id).toBe(buyerA.principalId);
    const crossAddress = await quote(buyerB, target, "cross0001");
    expect(crossAddress.statusCode).toBe(404);
    expect(crossAddress.json().code).toBe("DELIVERY_ADDRESS_NOT_FOUND");
    const forgedQuote = await app.inject({ method: "POST", url: "/v1/me/commerce/quotes",
      headers: { ...auth(buyerA.sessionToken), "idempotency-key": "cross0002" },
      payload: { skuId: product.variants[0].id, quantity: 1, addressId: target.id,
        addressVersion: target.version, memberId: buyerB.memberId, role: "review_lead", totalCents: 1 } });
    expect(forgedQuote.statusCode).toBe(422);
    for(const unsupported of [{couponCode:"coupon-01"},{pointsTenderCents:100},{shoppingCreditCents:100},
      {lines:[{skuId:product.variants[0].id}]},{purpose:"commercial_purchase"}]){
      const rejected=await app.inject({method:"POST",url:"/v1/me/commerce/quotes",
        headers:{...auth(buyerA.sessionToken),"idempotency-key":`reject-${Object.keys(unsupported)[0]}-01`},
        payload:{skuId:product.variants[0].id,quantity:1,addressId:target.id,addressVersion:target.version,...unsupported}});
      expect(rejected.statusCode).toBe(422);expect(rejected.json().code).toBe("COMMERCE_TENDER_UNSUPPORTED");
    }
    expect(first.json()).toMatchObject({ currency: "CNY", quantity: 2, unitPriceCents: 12345, subtotalCents: 24690, memberDiscountCents: 0, shippingCents: 0, totalCents: 24690, paymentAvailable: false });
    expect(first.json().fulfillmentPolicy).toMatchObject({dispatchWithinHoursAfterPaid:720,dispatchPromise:'支付成功后30天内发货。'});
    const replay = await quote(buyerA, target, "quote-idem-buyer-a-01", 2);
    expect(replay.json()).toMatchObject({ id: first.json().id, totalCents: 24690 });
    const conflict = await quote(buyerA, target, "quote-idem-buyer-a-01", 1);
    expect(conflict.statusCode).toBe(409); expect(conflict.json().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("keeps the product share reference in the checkout quote and binds it to idempotency", async () => {
    const target=(await app.inject({method:"GET",url:"/v1/me/addresses",headers:auth(buyerA.sessionToken)})).json().addresses[0];
    const source={shareId:"f".repeat(32),visitKey:"synthetic-officer-checkout-visit"};
    const request=(sharingSource:typeof source)=>app.inject({method:"POST",url:"/v1/me/commerce/quotes",
      headers:{...auth(buyerA.sessionToken),"idempotency-key":"sharing-source-checkout-01"},
      payload:{skuId:product.variants[0].id,quantity:1,addressId:target.id,addressVersion:target.version,sharingSource}});
    const first=await request(source);
    expect(first.statusCode).toBe(200);
    const id=first.json().id;
    expect(first.json()).not.toHaveProperty("sharingSource");
    expect((await pool.query("SELECT sharing_source FROM commerce_checkout_quote WHERE id=$1",[id])).rows[0].sharing_source).toEqual(source);
    expect((await request(source)).json().id).toBe(id);
    expect((await request({...source,visitKey:"synthetic-different-officer-visit"})).statusCode).toBe(409);
  });

  it("rejects inherited quotes whose formal payment cannot follow the approved refund allocation",async()=>{
    const target=(await app.inject({method:"GET",url:"/v1/me/addresses",headers:auth(buyerA.sessionToken)})).json().addresses[0];
    const formal=new CommerceOrderService(pool,{} as AuthorityService,{} as DeliveryAddressService,
      {} as CommercialMembershipService,{enabled:true,quoteTtlMinutes:10,pendingOrderTtlMinutes:30,
        formalPayment:{appId:"synthetic-formal-app",merchantId:"synthetic-formal-merchant",authorize:()=>{},recoveryAvailable:()=>true}});
    for(const [suffix,discount,shipping,version] of [
      ["shipping",0,100,"launch-base-price-free-shipping-v1"],
      ["discount",100,0,"launch-base-price-free-shipping-v1"],
      ["old-rule",0,0,"r4b-synthetic-base-price-v1"]
    ] as const){
      const quoteKey=`formal-quote-${suffix}-01`;
      const original=(await quote(buyerA,target,quoteKey)).json();
      await pool.query(`UPDATE commerce_checkout_quote SET pricing_rule_version=$2,member_discount_cents=$3,
        shipping_cents=$4,total_cents=subtotal_cents-$3+$4 WHERE id=$1`,
        [original.id,version,discount,shipping]);
      await expect(formal.quote(buyerA.memberId,buyerA.principalId,quoteKey,
        {skuId:product.variants[0].id,quantity:1,addressId:target.id,addressVersion:target.version}))
        .rejects.toMatchObject({code:"COMMERCE_QUOTE_POLICY_CHANGED"});
      await expect(formal.create(buyerA.memberId,buyerA.principalId,`formal-order-${suffix}-01`,
        {quoteId:original.id},`formal-order-${suffix}-trace`))
        .rejects.toMatchObject({code:"COMMERCE_QUOTE_POLICY_CHANGED"});
      expect((await pool.query("SELECT status FROM commerce_checkout_quote WHERE id=$1",[original.id])).rows[0].status).toBe("active");
      expect((await pool.query("SELECT id FROM commerce_order WHERE source_quote_id=$1",[original.id])).rowCount).toBe(0);
    }
  });

  it("creates one immutable order, redacts management address, and releases once on cancel", async () => {
    const target = (await app.inject({ method: "GET", url: "/v1/me/addresses", headers: auth(buyerA.sessionToken) })).json().addresses[0];
    const quoted = (await quote(buyerA, target, "quote-create-buyer-a-01", 1)).json();
    const share=(await app.inject({method:"POST",url:"/v1/shares",headers:{...auth(buyerB.sessionToken),"idempotency-key":"content-order-share-01"},
      payload:{targetType:"invite",targetRef:"home"}})).json();
    const created=await app.inject({method:"POST",url:"/v1/me/orders",headers:{...auth(buyerA.sessionToken),"idempotency-key":"order-create-buyer-a-01"},
      payload:{quoteId:quoted.id,shareVisits:[{kind:"content",shareId:share.shareId,visitKey:"content-checkout-visit-01",target:{type:"invite",ref:"home"},capture:{stream:"checkout-stream-01",order:1}}]}});
    expect((await pool.query("SELECT points_share_referrer FROM commerce_order WHERE id=$1",[created.json().id])).rows)
      .toEqual([{points_share_referrer:buyerB.memberId}]);
    expect((await createOrder(buyerA,quoted.id,"order-create-buyer-a-01")).json().id).toBe(created.json().id);
    expect(created.statusCode).toBe(200);
    expect(created.json().fulfillmentPolicy).toEqual(quoted.fulfillmentPolicy);
    expect(created.json()).toMatchObject({ status: "pending_payment", currency: "CNY", totalCents: 12345, paymentAvailable: false, address: { recipientName: "合成收货人1001", phone: "13800001001" } });
    expect((await pool.query("SELECT principal_id FROM audit_log WHERE action='commerce.order.create' AND object_id=$1",
      [created.json().id])).rows[0].principal_id).toBe(buyerA.principalId);
    const crossQuoteCreate = await createOrder(buyerB, quoted.id, "cross0003");
    expect(crossQuoteCreate.statusCode).toBe(404);
    expect(crossQuoteCreate.json().code).toBe("QUOTE_NOT_FOUND");
    const forgedCreate = await app.inject({ method: "POST", url: "/v1/me/orders",
      headers: { ...auth(buyerB.sessionToken), "idempotency-key": "cross0004" },
      payload: { quoteId: quoted.id, memberId: buyerA.memberId, status: "paid", role: "review_lead" } });
    expect(forgedCreate.statusCode).toBe(422);
    const crossList = await app.inject({ method: "GET", url: "/v1/me/orders?limit=20",
      headers: auth(buyerB.sessionToken) });
    expect(crossList.statusCode).toBe(200);
    expect(crossList.json().items.some((item: { id: string }) => item.id === created.json().id)).toBe(false);
    expect(JSON.stringify(crossList.json())).not.toContain("13800001001");
    const crossCancel = await app.inject({ method: "POST", url: `/v1/me/orders/${created.json().id}/cancel`,
      headers: { ...auth(buyerB.sessionToken), "idempotency-key": "cross0005" },
      payload: { expectedVersion: created.json().version, reason: "合成跨人取消", memberId: buyerA.memberId, role: "review_lead" } });
    expect(crossCancel.statusCode).toBe(404);
    expect(crossCancel.json().code).toBe("ORDER_NOT_FOUND");
    expect((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action='commerce.order.cancel' AND object_id=$1",
      [created.json().id])).rows[0].n).toBe(0);
    const snapshot=(await pool.query("SELECT buyer_member_id,referrer_member_id,basis_points,cash_merchandise_cents,source_kind FROM commission_order_snapshot WHERE order_id=$1",[created.json().id])).rows[0];
    expect(snapshot).toMatchObject({buyer_member_id:buyerA.memberId,referrer_member_id:buyerB.memberId,basis_points:2000,
      cash_merchandise_cents:"12345",source_kind:"synthetic_nonproduction"});
    expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1",[created.json().id])).rows[0].n).toBe(0);
    const replay = await createOrder(buyerA, quoted.id, "order-create-buyer-a-01");
    expect(replay.json().id).toBe(created.json().id);
    const secondKey = await createOrder(buyerA, quoted.id, "order-create-buyer-a-02");
    expect(secondKey.json().id).toBe(created.json().id);
    expect((await pool.query("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1", [product.variants[0].id])).rows[0].reserved_quantity).toBe(1);

    const management = await app.inject({ method: "GET", url: `/v1/management/commerce/orders/${created.json().id}`, headers: auth(operator.sessionToken) });
    expect(management.statusCode).toBe(200);
    expect(management.json().address).toEqual({ recipientNameMasked: "合**", phoneMasked: "****1001", province: "上海市", city: "上海市", district: "浦东新区" });
    expect(JSON.stringify(management.json())).not.toContain("合成测试路");
    const list = await app.inject({url:"/v1/management/commerce/orders",headers:auth(operator.sessionToken)});
    expect(list.json().items.find((entry:{id:string})=>entry.id===created.json().id))
      .toMatchObject({buyerName:"order-buyer-a",buyerNumber:expect.any(String),address:null});
    expect(list.body).not.toContain("13800001001");
    const warehouse=await identity("order-warehouse");
    await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
      VALUES($1,'commerce.fulfillment.manage','fixture','Synthetic address read','test','integration_fixture')`,[warehouse.memberId]);
    const shipmentPath=`/v1/management/commerce/orders/${created.json().id}/shipment`;
    const snapshotPath=shipmentPath+'?includeDeliveryAddress=1';
    expect((await app.inject({url:snapshotPath,headers:auth(operator.sessionToken)})).statusCode).toBe(403);
    expect((await app.inject({url:shipmentPath,headers:auth(warehouse.sessionToken)})).json()).not.toHaveProperty('deliveryAddress');
    const dispatchDetail=await app.inject({url:snapshotPath,headers:auth(warehouse.sessionToken)});
    expect(dispatchDetail.statusCode,dispatchDetail.body).toBe(200);
    expect(dispatchDetail.headers['cache-control']).toBe('private, no-store');
    expect(dispatchDetail.json().deliveryAddress).toEqual({recipientName:'合成收货人1001',phone:'13800001001',
      province:'上海市',city:'上海市',district:'浦东新区',detail:'合成测试路 1001 号'});
    const audit=(await pool.query(`SELECT principal_id,before_state,after_state FROM audit_log
      WHERE action='commerce.shipment.delivery_address_read' AND object_id=$1`,[created.json().id])).rows;
    expect(audit).toEqual([{principal_id:`member:${warehouse.memberId}`,before_state:null,after_state:null}]);
    await pool.query(`UPDATE authority_grant SET revoked_at=now(),revoked_by='fixture'
      WHERE member_id=$1 AND capability='commerce.fulfillment.manage'`,[warehouse.memberId]);
    expect((await app.inject({url:snapshotPath,headers:auth(warehouse.sessionToken)})).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/v1/me/orders/${created.json().id}`, headers: auth(buyerB.sessionToken) })).statusCode).toBe(404);
    const ownDetail = await app.inject({ method: "GET", url: `/v1/me/orders/${created.json().id}`, headers: auth(buyerA.sessionToken) });
    expect(ownDetail.statusCode).toBe(200);
    expect(ownDetail.json().address).toMatchObject({ recipientName: "合成收货人1001", phone: "13800001001" });
    expect(ownDetail.body).not.toContain("encrypted_payload");

    const latestInventory = (await app.inject({ method: "GET", url: `/v1/management/catalog/products/${product.productId}`, headers: auth(operator.sessionToken) })).json().variants[0];
    const belowReserved = await app.inject({ method: "POST", url: `/v1/management/catalog/skus/${latestInventory.id}/inventory-adjustments`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-stock-below-reserved" },
      payload: { expectedVersion: latestInventory.inventoryVersion, delta: -latestInventory.stockOnHand, reason: "Reserved floor test" } });
    expect(belowReserved.statusCode).toBe(409); expect(belowReserved.json().code).toBe("INVENTORY_RESERVED_QUANTITY_CONFLICT");

    const cancelled = await app.inject({ method: "POST", url: `/v1/me/orders/${created.json().id}/cancel`, headers: { ...auth(buyerA.sessionToken), "idempotency-key": "order-cancel-buyer-a-01" },
      payload: { expectedVersion: created.json().version, reason: "合成测试取消", memberId: buyerB.memberId, role: "review_lead", status: "paid" } });
    expect(cancelled.statusCode).toBe(200); expect(cancelled.json()).toMatchObject({ status: "cancelled", version: 2 });
    expect((await pool.query("SELECT principal_id FROM audit_log WHERE action='commerce.order.cancel' AND object_id=$1",
      [created.json().id])).rows[0].principal_id).toBe(buyerA.principalId);
    expect((await pool.query("SELECT count(*)::int AS n FROM commission_ledger_entry WHERE order_id=$1",[created.json().id])).rows[0].n).toBe(0);
    const cancelReplay = await app.inject({ method: "POST", url: `/v1/me/orders/${created.json().id}/cancel`, headers: { ...auth(buyerA.sessionToken), "idempotency-key": "order-cancel-buyer-a-01" },
      payload: { expectedVersion: created.json().version, reason: "合成测试取消" } });
    expect(cancelReplay.json()).toMatchObject({ status: "cancelled", version: 2 });

    const otherQuote = (await quote(buyerA, target, "quote-cancel-target-b-01", 1)).json();
    const otherOrder = await createOrder(buyerA, otherQuote.id, "order-cancel-target-b-01");
    expect(otherOrder.statusCode).toBe(200);
    const wrongTargetReplay = await app.inject({ method: "POST", url: `/v1/me/orders/${otherOrder.json().id}/cancel`, headers: { ...auth(buyerA.sessionToken), "idempotency-key": "order-cancel-buyer-a-01" },
      payload: { expectedVersion: created.json().version, reason: "合成测试取消" } });
    expect(wrongTargetReplay.statusCode).toBe(409);
    expect(wrongTargetReplay.json().code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await app.inject({ method: "GET", url: `/v1/me/orders/${otherOrder.json().id}`, headers: auth(buyerA.sessionToken) })).json().status).toBe("pending_payment");
    const otherCancelled = await app.inject({ method: "POST", url: `/v1/me/orders/${otherOrder.json().id}/cancel`, headers: { ...auth(buyerA.sessionToken), "idempotency-key": "order-cancel-target-b-02" },
      payload: { expectedVersion: otherOrder.json().version, reason: "合成测试清理" } });
    expect(otherCancelled.statusCode).toBe(200);
    expect((await pool.query("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1", [product.variants[0].id])).rows[0].reserved_quantity).toBe(0);
    expect((await pool.query("SELECT count(*)::int count FROM commerce_order_transition WHERE order_id=$1", [created.json().id])).rows[0].count).toBe(2);
  });

  it("returns a member to the current global rate without rewriting earlier order snapshots",async()=>{
    const target=(await app.inject({method:"GET",url:"/v1/me/addresses",headers:auth(buyerA.sessionToken)})).json().addresses[0];
    const override=(await pool.query(`INSERT INTO commission_rate_rule(member_id,action,basis_points,state,effective_at,
      proposed_effective_at,rule_version,created_by,approved_by,reason,decided_at)
      VALUES($1,'override',3000,'active',now()-interval '2 hours',now()-interval '2 hours',
      'legacy-v1','fixture','fixture-reviewer','独立测试会员费率',now()-interval '3 hours') RETURNING id`,[buyerB.memberId])).rows[0].id;
    const beforeQuote=(await quote(buyerA,target,"rate-override-quote-01")).json();
    const before=await createOrder(buyerA,beforeQuote.id,"rate-override-order-01");
    expect(before.statusCode).toBe(200);
    expect((await pool.query("SELECT rate_rule_id,basis_points FROM commission_order_snapshot WHERE order_id=$1",[before.json().id])).rows[0])
      .toMatchObject({rate_rule_id:override,basis_points:3000});

    await pool.query(`INSERT INTO commission_rate_rule(member_id,action,basis_points,state,effective_at,
      proposed_effective_at,rule_version,created_by,approved_by,reason,decided_at)
      VALUES($1,'inherit',NULL,'active',now()-interval '1 hour',now()-interval '1 hour',
      'legacy-v1','fixture','fixture-reviewer','恢复继承全局费率',now()-interval '2 hours')`,[buyerB.memberId]);
    const afterQuote=(await quote(buyerA,target,"rate-inherit-quote-01")).json();
    const after=await createOrder(buyerA,afterQuote.id,"rate-inherit-order-01");
    expect(after.statusCode).toBe(200);
    const inherited=(await pool.query("SELECT rate_rule_id,basis_points FROM commission_order_snapshot WHERE order_id=$1",[after.json().id])).rows[0];
    expect(inherited.basis_points).toBe(2000);expect(inherited.rate_rule_id).not.toBe(override);
    expect((await pool.query("SELECT basis_points FROM commission_order_snapshot WHERE order_id=$1",[before.json().id])).rows[0].basis_points).toBe(3000);
    for(const [order,key] of [[before,"rate-override-cancel-01"],[after,"rate-inherit-cancel-01"]] as const){
      const cancelled=await app.inject({method:"POST",url:`/v1/me/orders/${order.json().id}/cancel`,
        headers:{...auth(buyerA.sessionToken),"idempotency-key":key},
        payload:{expectedVersion:order.json().version,reason:"Synthetic rate fixture cleanup"}});
      expect(cancelled.statusCode).toBe(200);
    }
  });

  it("does not pay a recommender for a qualified promoter's own new purchase",async()=>{
    const granted=await app.inject({method:"POST",url:`/v1/management/members/${buyerA.memberId}/membership`,
      headers:auth(operator.sessionToken),payload:{state:"active",term:"engineering_12_calendar_months",
        expectedVersion:0,reason:"验证已具推广资格的买方不产生上级佣金"}});
    expect(granted.statusCode).toBe(200);
    const target=(await app.inject({method:"GET",url:"/v1/me/addresses",headers:auth(buyerA.sessionToken)})).json().addresses[0];
    const proposed=(await quote(buyerA,target,"qualified-buyer-quote-01")).json();
    const purchased=await createOrder(buyerA,proposed.id,"qualified-buyer-order-01");
    expect(purchased.statusCode).toBe(200);
    expect((await pool.query("SELECT count(*)::int AS n FROM commission_order_snapshot WHERE order_id=$1",
      [purchased.json().id])).rows[0].n).toBe(0);
    const cancelled=await app.inject({method:"POST",url:`/v1/me/orders/${purchased.json().id}/cancel`,
      headers:{...auth(buyerA.sessionToken),"idempotency-key":"qualified-buyer-cancel-01"},
      payload:{expectedVersion:purchased.json().version,reason:"合成商品订单清理"}});
    expect(cancelled.statusCode).toBe(200);
  });

  it("builds member and management list summaries with a fixed SQL bound and no address decryption", async () => {
    let commerceReadQueries = 0;
    let addressReads = 0;
    const onAcquire = (client: any) => {
      if (client.__commerceQueryCounter) return;
      const originalClientQuery = client.query.bind(client);
      const originalRelease = client.release.bind(client);
      client.__commerceQueryCounter = true;
      client.query = (...queryArgs: unknown[]) => {
        const sql = String(queryArgs[0]);
        if (/^\s*SELECT/i.test(sql) && /commerce_order(?:\s|_|\b)/.test(sql)) commerceReadQueries += 1;
        if (/commerce_order_address/i.test(sql)) addressReads += 1;
        return originalClientQuery(...queryArgs);
      };
      client.release = (...releaseArgs: unknown[]) => {
        client.query = originalClientQuery;
        client.release = originalRelease;
        delete client.__commerceQueryCounter;
        return originalRelease(...releaseArgs);
      };
    };
    pool.on("acquire", onAcquire);
    try {
      const mine = await app.inject({ method: "GET", url: "/v1/me/orders?limit=20", headers: auth(buyerA.sessionToken) });
      expect(mine.statusCode).toBe(200);
      expect(mine.json().items.length).toBeGreaterThan(0);
      expect(mine.json().items.every((item: any) => item.address === null)).toBe(true);
      expect(commerceReadQueries).toBe(2);
      expect(addressReads).toBe(0);

      commerceReadQueries = 0;
      addressReads = 0;
      const management = await app.inject({ method: "GET", url: "/v1/management/commerce/orders?limit=20", headers: auth(operator.sessionToken) });
      expect(management.statusCode).toBe(200);
      expect(management.json().items.length).toBeGreaterThan(0);
      expect(management.json().items.every((item: any) => item.address === null)).toBe(true);
      expect(commerceReadQueries).toBe(3); // fixed list, total count and batched lines; no per-row reads
      expect(addressReads).toBe(0);
    } finally {
      pool.off("acquire", onAcquire);
    }
  });

  it("rejects stale address and price facts before reserving inventory", async () => {
    const target = await address(buyerB, "1002");
    const addressQuote = (await quote(buyerB, target, "quote-address-stale-01", 1)).json();
    const updated = await app.inject({ method: "PUT", url: `/v1/me/addresses/${target.id}`, headers: auth(buyerB.sessionToken), payload: { ...target, detail: "合成测试路 1002 号更新", expectedVersion: target.version } });
    expect(updated.statusCode).toBe(200);
    const staleAddress = await createOrder(buyerB, addressQuote.id, "order-address-stale-01");
    expect(staleAddress.statusCode).toBe(409); expect(staleAddress.json().code).toBe("DELIVERY_ADDRESS_CHANGED");

    const fresh = updated.json();
    const priceQuote = (await quote(buyerB, fresh, "quote-price-stale-01", 1)).json();
    const managed = (await app.inject({ method: "GET", url: `/v1/management/catalog/products/${product.productId}`, headers: auth(operator.sessionToken) })).json();
    const sku = managed.variants[0];
    const changed = await app.inject({ method: "PUT", url: `/v1/management/catalog/products/${managed.productId}`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-price-change-001" }, payload: {
      name: managed.name, subtitle: managed.subtitle, description: managed.description, imagePath: managed.image, expectedVersion: managed.version,
      sku: { id: sku.id, expectedVersion: sku.version, expectedPriceVersion: sku.priceVersion, code: sku.code, label: sku.label, priceCents: 12346, active: true }
    } });
    expect(changed.statusCode).toBe(200);
    const stalePrice = await createOrder(buyerB, priceQuote.id, "order-price-stale-01");
    expect(stalePrice.statusCode).toBe(409); expect(stalePrice.json().code).toBe("QUOTE_STALE");
  });

  it("expires pending orders exactly once and keeps event payloads free of address PII", async () => {
    const target = (await app.inject({ method: "GET", url: "/v1/me/addresses", headers: auth(buyerB.sessionToken) })).json().addresses[0];
    product = (await app.inject({ method: "GET", url: "/v1/catalog/synthetic-r4b-order" })).json();
    const quoted = (await quote(buyerB, target, "quote-expiry-buyer-b-01", 1)).json();
    const created = await createOrder(buyerB, quoted.id, "order-expiry-buyer-b-01");
    expect(created.statusCode).toBe(200);
    const future = new Date(Date.now() + 31 * 60_000);
    expect(await expirePendingOrders(pool, future, 50)).toBe(1);
    expect(await expirePendingOrders(pool, future, 50)).toBe(0);
    const detail = await app.inject({ method: "GET", url: `/v1/me/orders/${created.json().id}`, headers: auth(buyerB.sessionToken) });
    expect(detail.json()).toMatchObject({ status: "expired", version: 2, terminalReason: "PAYMENT_WINDOW_EXPIRED" });
    expect((await pool.query("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1", [product.variants[0].id])).rows[0].reserved_quantity).toBe(0);
    const events = await pool.query<{ payload: unknown }>("SELECT payload FROM outbox_event WHERE aggregate_id=$1", [created.json().id]);
    const serialized = JSON.stringify(events.rows);
    expect(serialized).not.toContain("13800001002"); expect(serialized).not.toContain("合成测试路"); expect(events.rowCount).toBe(2);
  });

  it("isolates a drifting expiry, backs it off across workers and releases the repaired reservation once",async()=>{
    const owner=await identity("expiry-batch-buyer");
    const delivery=await address(owner,"5003");
    const reserve=async(suffix:string,quantity:number)=>{
      const quoted=await quote(owner,delivery,"expiry-batch-quote-"+suffix,quantity);
      expect(quoted.statusCode,quoted.body).toBe(200);
      const created=await createOrder(owner,quoted.json().id,"expiry-batch-order-"+suffix);
      expect(created.statusCode,created.body).toBe(200);
      return created.json().id as string;
    };
    const first=await reserve("bad",2),second=await reserve("good",1),sku=product.variants[0].id;
    await pool.query("UPDATE commerce_order SET expires_at=expires_at-interval '1 minute' WHERE id=$1",[first]);
    // Only the second row has enough reserved stock. The first row must
    // retain every original reservation until its underlying drift is fixed.
    await pool.query("UPDATE catalog_inventory_level SET reserved_quantity=1 WHERE sku_id=$1",[sku]);
    const future=new Date(Date.now()+31*60_000);
    const state=async(order:string)=>(await pool.query(`SELECT o.status,o.version,o.expiry_attempt_count,
      o.expiry_last_error_code,o.expiry_retry_at,r.status AS reservation FROM commerce_order o
      JOIN commerce_inventory_reservation r ON r.order_id=o.id WHERE o.id=$1`,[order])).rows[0];
    expect(await expirePendingOrders(pool,future,2)).toBe(1);
    const failed=await state(first);
    expect(failed).toMatchObject({status:"pending_payment",version:1,reservation:"active",
      expiry_attempt_count:1,expiry_last_error_code:"INVENTORY_RESERVATION_DRIFT"});
    expect(+failed.expiry_retry_at).toBeGreaterThan(+future);
    expect(await state(second)).toMatchObject({status:"expired",version:2,reservation:"released",expiry_attempt_count:0});
    await pool.query("UPDATE catalog_inventory_level SET reserved_quantity=2 WHERE sku_id=$1",[sku]);
    expect(await expirePendingOrders(pool,future,2)).toBe(0);
    expect(await state(first)).toEqual(failed);
    const retry=new Date(+failed.expiry_retry_at+1);
    const work=await Promise.all([expirePendingOrders(pool,retry,2),expirePendingOrders(pool,retry,2)]);
    expect(work[0]+work[1]).toBe(1);
    expect(await state(first)).toMatchObject({status:"expired",version:2,reservation:"released",
      expiry_attempt_count:1,expiry_retry_at:null,expiry_last_error_code:null});
    expect((await pool.query("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1",[sku])).rows[0].reserved_quantity).toBe(0);
    expect((await pool.query(`SELECT aggregate_id FROM outbox_event WHERE aggregate_id=ANY($1::uuid[])
      AND event_type='commerce.order.expired.v1'`,[[first,second]])).rows.map(r=>r.aggregate_id).sort()).toEqual([first,second].sort());
  });

  it("allows only one buyer to reserve the last available unit", async () => {
    const managed = (await app.inject({ method: "GET", url: `/v1/management/catalog/products/${product.productId}`, headers: auth(operator.sessionToken) })).json();
    const sku = managed.variants[0];
    const toOne = 1 - sku.stockOnHand;
    if (toOne !== 0) {
      const adjusted = await app.inject({ method: "POST", url: `/v1/management/catalog/skus/${sku.id}/inventory-adjustments`, headers: { ...auth(operator.sessionToken), "idempotency-key": "r4b-last-unit-setup" },
        payload: { expectedVersion: sku.inventoryVersion, delta: toOne, reason: "Last unit concurrency setup" } });
      expect(adjusted.statusCode).toBe(200);
    }
    const [addressA, addressB] = await Promise.all([
      app.inject({ method: "GET", url: "/v1/me/addresses", headers: auth(buyerA.sessionToken) }),
      app.inject({ method: "GET", url: "/v1/me/addresses", headers: auth(buyerB.sessionToken) })
    ]);
    product = (await app.inject({ method: "GET", url: "/v1/catalog/synthetic-r4b-order" })).json();
    const [quoteA, quoteB] = await Promise.all([
      quote(buyerA, addressA.json().addresses[0], "quote-last-unit-a-01", 1),
      quote(buyerB, addressB.json().addresses[0], "quote-last-unit-b-01", 1)
    ]);
    expect([quoteA.statusCode, quoteB.statusCode]).toEqual([200, 200]);
    const attempts = await Promise.all([
      createOrder(buyerA, quoteA.json().id, "order-last-unit-a-01"),
      createOrder(buyerB, quoteB.json().id, "order-last-unit-b-01")
    ]);
    expect(attempts.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect(attempts.find((result) => result.statusCode === 409)?.json().code).toBe("INVENTORY_NOT_AVAILABLE");
    expect((await pool.query("SELECT reserved_quantity FROM catalog_inventory_level WHERE sku_id=$1", [product.variants[0].id])).rows[0].reserved_quantity).toBe(1);
  });

  it("refuses a destructive schema-34 rollback once order facts exist", async () => {
    const migration = await readFile("db/migrations/202609110007_commerce_pending_order.sql", "utf8");
    const down = migration.split("-- migrate:down")[1]!;
    await expect(pool.query(down)).rejects.toThrow("COMMERCE_ORDER_ROLLBACK_REQUIRES_DATA_PRESERVATION");
    expect((await pool.query("SELECT to_regclass('public.commerce_order') name")).rows[0].name).toBe("commerce_order");
  });
});

for(const action of ['quote','create','cancel','list','detail'] as const)it(`rejects ${action} when a concurrent member block wins before the operation commits`,async()=>{
 await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+4 WHERE sku_id=$1',[product.variants[0].id]);
 const target=await address(buyerA,`88${['quote','create','cancel','list','detail'].indexOf(action)}`);
 const quoteResult=await quote(buyerA,target,`concurrent-block-quote-${action}`);expect(quoteResult.statusCode).toBe(200);
 const prepared=action==='create'||action==='quote'?null:await createOrder(buyerA,quoteResult.json().id,`concurrent-block-order-${action}`);
 if(prepared)expect(prepared.statusCode).toBe(200);
 const order=prepared?.json();
 const before={orders:(await pool.query('SELECT count(*)::int n FROM commerce_order')).rows[0].n,
  quotes:(await pool.query('SELECT count(*)::int n FROM commerce_checkout_quote')).rows[0].n,
  audits:(await pool.query('SELECT count(*)::int n FROM audit_log')).rows[0].n,
  outbox:(await pool.query('SELECT count(*)::int n FROM outbox_event')).rows[0].n};
 const blocker=await pool.connect();let pending:Promise<{statusCode:number;json():any}>|undefined;
 try{
  await blocker.query('BEGIN');await blocker.query("UPDATE member SET status='blocked' WHERE id=$1",[buyerA.memberId]);
  let settled=false;
  pending=(action==='quote'?quote(buyerA,target,`concurrent-block-fresh-${action}`):action==='create'?
   createOrder(buyerA,quoteResult.json().id,`concurrent-block-fresh-${action}`):action==='cancel'?
   app.inject({method:'POST',url:`/v1/me/orders/${order.id}/cancel`,headers:{...auth(buyerA.sessionToken),'idempotency-key':`concurrent-block-fresh-${action}`},payload:{expectedVersion:order.version,reason:'synthetic cancellation'}}):
   app.inject({url:action==='list'?'/v1/me/orders':`/v1/me/orders/${order.id}`,headers:auth(buyerA.sessionToken)})).finally(()=>{settled=true;});
  for(let n=0;n<50&&!settled;n++){
   const waiting=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");
   if(waiting.rowCount)break;await new Promise(resolve=>setTimeout(resolve,5));
  }
  await blocker.query('COMMIT');expect((await pending).statusCode).toBe(403);
  expect((await pool.query('SELECT count(*)::int n FROM commerce_order')).rows[0].n).toBe(before.orders);
  expect((await pool.query('SELECT count(*)::int n FROM commerce_checkout_quote')).rows[0].n).toBe(before.quotes);
  expect((await pool.query('SELECT count(*)::int n FROM audit_log')).rows[0].n).toBe(before.audits);
  expect((await pool.query('SELECT count(*)::int n FROM outbox_event')).rows[0].n).toBe(before.outbox);
  if(order)expect((await pool.query('SELECT status FROM commerce_order WHERE id=$1',[order.id])).rows[0].status).toBe('pending_payment');
 }finally{await blocker.query('ROLLBACK');blocker.release();await pending;await pool.query("UPDATE member SET status='active' WHERE id=$1",[buyerA.memberId]);}
});

for(const action of ['list','detail'] as const)for(const revocation of ['role','member'] as const)it(`denies management order ${action} when ${revocation} withdrawal wins the lock`,async()=>{
 const actor=await identity(`order-reader-${action}-${revocation}`);
 await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
  VALUES($1,'commerce.order.read','fixture','synthetic read withdrawal','test','integration_fixture')`,[actor.memberId]);
 const order=(await pool.query('SELECT id FROM commerce_order WHERE member_id=$1 LIMIT 1',[buyerA.memberId])).rows[0];
 const options={url:action==='list'?'/v1/management/commerce/orders':`/v1/management/commerce/orders/${order.id}`,headers:auth(actor.sessionToken)};
 expect((await app.inject(options)).statusCode).toBe(200);
 const blocker=await pool.connect();let pending:Promise<{statusCode:number}>|undefined;
 try{
  await blocker.query('BEGIN');
  if(revocation==='member')await blocker.query("UPDATE member SET status='blocked' WHERE id=$1",[actor.memberId]);
  else await blocker.query("UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',revoke_reason='synthetic revoke' WHERE member_id=$1",[actor.memberId]);
  let settled=false;pending=app.inject(options).finally(()=>{settled=true;});
  for(let n=0;n<50&&!settled;n++){
   if((await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount)break;
   await new Promise(resolve=>setTimeout(resolve,5));
  }
  await blocker.query('COMMIT');expect((await pending).statusCode).toBe(403);
 }finally{await blocker.query('ROLLBACK');blocker.release();await pending;}
});

it('keeps the separately encrypted order snapshot after erasing its source address',async()=>{
  await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+2 WHERE sku_id=$1',[product.variants[0].id]);
  product=(await app.inject({method:'GET',url:'/v1/catalog/synthetic-r4b-order'})).json();
  const source=await address(buyerA,'9888');
  const quoted=await quote(buyerA,source,'quote-address-erasure-snapshot-01');
  expect(quoted.statusCode,quoted.body).toBe(200);
  const created=await createOrder(buyerA,quoted.json().id,'order-address-erasure-snapshot-01');
  expect(created.statusCode,created.body).toBe(200);
  const orderId=created.json().id;
  const before=(await pool.query('SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1',[orderId])).rows[0];
  const removed=await app.inject({method:'DELETE',url:`/v1/me/addresses/${source.id}`,
    headers:auth(buyerA.sessionToken),payload:{expectedVersion:source.version}});
  expect(removed.statusCode,removed.body).toBe(200);
  expect(removed.json().erased).toBe(true);
  expect((await pool.query('SELECT encrypted_payload,key_version FROM member_delivery_address WHERE id=$1',[source.id])).rows[0])
    .toMatchObject({encrypted_payload:'',key_version:'erased'});
  expect((await pool.query('SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1',[orderId])).rows[0])
    .toEqual(before);
  const detail=await app.inject({url:`/v1/me/orders/${orderId}`,headers:auth(buyerA.sessionToken)});
  expect(detail.statusCode,detail.body).toBe(200);
  expect(detail.json().address).toMatchObject({recipientName:'合成收货人9888',phone:'13800009888'});
});

it('filters administrator orders by stage and Beijing dates and rejects cursors from a different filter',async()=>{
 const actor=await identity('isolated-order-filter-'+Date.now());await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source) VALUES($1,'commerce.order.read','fixture','isolated filter test','test','integration_fixture')`,[actor.memberId]);
 const first=await app.inject({url:'/v1/management/commerce/orders?limit=1&stage=all',headers:auth(actor.sessionToken)});expect(first.statusCode,first.body).toBe(200);expect(first.json().totalCount).toBeGreaterThan(1);expect(first.json().items.every((r:any)=>r.address===null)).toBe(true);expect(first.json().nextCursor).toBeTruthy();
 const wrong=await app.inject({url:'/v1/management/commerce/orders?limit=1&stage=closed&cursor='+encodeURIComponent(first.json().nextCursor),headers:auth(actor.sessionToken)});expect(wrong.statusCode).toBe(422);
 const closed=await app.inject({url:'/v1/management/commerce/orders?stage=closed',headers:auth(actor.sessionToken)});expect(closed.statusCode,closed.body).toBe(200);expect(closed.json().items.every((r:any)=>['cancelled','expired'].includes(r.status))).toBe(true);
 for(const query of ['from=2026-02-30','from=2026-11-18&through=2026-11-17','stage=not-a-state'])expect((await app.inject({url:'/v1/management/commerce/orders?'+query,headers:auth(actor.sessionToken)})).statusCode).toBe(422);
 const empty=await app.inject({url:'/v1/management/commerce/orders?from=2000-01-01&through=2000-01-01',headers:auth(actor.sessionToken)});expect(empty.statusCode,empty.body).toBe(200);expect(empty.json()).toMatchObject({totalCount:0,items:[],nextCursor:null});
});

it('binds the seven offers across catalog, quote and purchase and blocks unsupported warehouse gifts',async()=>{
 const buyer=await identity('isolated-catalog-v4-buyer');
 const target=await address(buyer,'8801');
 for(const row of aigerongCatalog){
  const image='https://staging-api.cisme.cn/v1/catalog/aigerong-v4/'+row.id+'/cover.jpg';
  const post=(url:string,action:string,payload:object)=>app.inject({method:'POST',url:'/v1/management/catalog/'+url,
    headers:{...auth(operator.sessionToken),'idempotency-key':'catalog-v4-'+row.id+'-'+action},payload});
  const result=await post('products','create',{code:row.code,name:row.name,subtitle:row.subtitle,description:row.id==='06'?'历史赠品说明':row.description,
    sourceKind:'synthetic_test',sku:row.sku});
  expect(result.statusCode,result.body).toBe(200);
  const item=result.json(),prefix='products/'+item.productId;
  const decision=await post(prefix+'/qualification','qualify',{status:'eligible',expectedVersion:item.version,
    reason:'Synthetic catalog integration',evidenceRef:'fixture://v4/'+row.id});
  expect(decision.statusCode,decision.body).toBe(200);
  const publish=await post(prefix+'/publication','publish',{action:'publish',expectedVersion:decision.json().version,reason:'Synthetic catalog integration'});
  expect(publish.statusCode,publish.body).toBe(200);
  const sku=publish.json().variants[0];
  const changed=await app.inject({method:'PUT',url:'/v1/management/catalog/'+prefix,headers:{
    ...auth(operator.sessionToken),'idempotency-key':'catalog-v4-recode-'+row.id},payload:{name:row.name,expectedVersion:publish.json().version,
    sku:{id:sku.id,code:'WRONG_'+row.id,label:row.sku.label,priceCents:row.sku.priceCents,expectedVersion:sku.version,expectedPriceVersion:sku.priceVersion}}});
  expect(changed.statusCode,changed.body).toBe(409);
  if(row.id==='06'){
   const update=()=>app.inject({method:'PUT',url:'/v1/management/catalog/'+prefix,headers:{
    ...auth(operator.sessionToken),'idempotency-key':'catalog-v4-double-description'},payload:{
     expectedVersion:publish.json().version,name:row.name,subtitle:row.subtitle,description:row.description,
     sku:{...row.sku,id:sku.id,expectedVersion:sku.version,expectedPriceVersion:sku.priceVersion,active:true}}});
   const edited=await update();
   expect(edited.statusCode,edited.body).toBe(200);
   expect(edited.json()).toMatchObject({version:4,description:'每单赠洗护体验装各 5 条',price:29800,
     variants:[{id:sku.id,version:2,priceVersion:2,inventoryVersion:1,stockOnHand:0}]});
   expect((await update()).json()).toEqual(edited.json());
   expect((await app.inject({url:'/v1/catalog/'+row.code})).json().purchaseEnabled).toBe(false);
  }
  const stock=await post('skus/'+sku.id+'/inventory-adjustments','stock',{expectedVersion:sku.inventoryVersion,delta:10,reason:'Synthetic component allocation'});
  expect(stock.statusCode,stock.body).toBe(row.stockMapped?200:409);
  const detail=await app.inject({url:'/v1/catalog/'+row.code});
  expect(detail.json()).toMatchObject({code:row.code,price:row.sku.priceCents,image,purchaseEnabled:row.stockMapped});
  const submit=()=>app.inject({method:'POST',url:'/v1/me/commerce/quotes',headers:{...auth(buyer.sessionToken),
    'idempotency-key':'catalog-v4-quote-'+row.id},payload:{skuId:sku.id,quantity:2,addressId:target.id,addressVersion:target.version}});
  const response=await submit();
  if(!row.stockMapped){expect(response.statusCode,response.body).toBe(409);continue;}
  expect(response.statusCode,response.body).toBe(200);
  expect(response.json()).toMatchObject({item:{productCode:row.code,skuCode:row.sku.code,image},
    subtotalCents:row.sku.priceCents*2,totalCents:row.sku.priceCents*2,unitPriceCents:row.sku.priceCents});
  const placed=await createOrder(buyer,response.json().id,'catalog-v4-pending-'+row.id);
  expect(placed.statusCode,placed.body).toBe(200);
  expect(placed.json()).toMatchObject({status:'pending_payment',totalCents:row.sku.priceCents*2,
    lines:[{productCode:row.code,skuCode:row.sku.code,quantity:2,image}]});
  const replay=await createOrder(buyer,response.json().id,'catalog-v4-pending-'+row.id);
  expect(replay.json().id).toBe(placed.json().id);
  if(row.id==='05'||row.id==='06'){
   if(row.id==='05')await pool.query("INSERT INTO commerce_wdt_route(scope,start_at) VALUES(repeat('b',64),now())");
   await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=reserved_quantity WHERE sku_id=$1',[sku.id]);
   const cancelled=await app.inject({method:'POST',url:'/v1/me/orders/'+placed.json().id+'/cancel',
    headers:{...auth(buyer.sessionToken),'idempotency-key':'catalog-v4-cancel-kit-'+row.id},payload:{expectedVersion:placed.json().version,reason:'合成取消订单'}});
   expect(cancelled.statusCode,cancelled.body).toBe(200);
   const requote=()=>app.inject({method:'POST',url:'/v1/me/commerce/quotes',headers:{...auth(buyer.sessionToken),
    'idempotency-key':'catalog-v4-after-reset-'+row.id},payload:{skuId:sku.id,quantity:1,addressId:target.id,addressVersion:target.version}});
   expect((await requote()).json().code).toBe('INVENTORY_NOT_AVAILABLE');
   await pool.query(`INSERT INTO commerce_wdt_stock(scope,source,spec_no,rec_id,revision,available,observed_at)
    SELECT repeat('a',64),'warehouse','TEST-'||n,n::text,1,1,statement_timestamp() FROM generate_series(1,6) n
    ON CONFLICT (scope,source,spec_no) DO UPDATE SET observed_at=excluded.observed_at,applied=false`);
   expect((await app.inject({url:'/v1/catalog/'+row.code})).json().purchaseEnabled).toBe(false);
   expect((await requote()).json().code).toBe('INVENTORY_NOT_AVAILABLE');
   await pool.query("UPDATE commerce_wdt_stock SET applied=true WHERE source='warehouse'");
   await pool.query('UPDATE catalog_inventory_level SET stock_on_hand=1 WHERE sku_id=$1',[sku.id]);
   expect((await requote()).statusCode).toBe(200);
  }
 }
});
