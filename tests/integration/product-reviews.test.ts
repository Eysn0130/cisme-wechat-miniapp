import type {FastifyInstance} from "fastify";
import {afterAll,beforeAll,expect,it,vi} from "vitest";
import {loadConfig} from "@cisme/config";
import {resetDatabase,TEST_DATABASE_URL,testPool} from "@cisme/testkit";
import {createApp} from "../../services/api/src/server";
import {createApiGatewayStorage} from "../../services/api/src/storage";
import {bindSafetyIdentity,directSafetyEnv,safeProvider} from "./ugc-direct-fixture";

const pool=testPool();
const config=loadConfig({
  APP_ENV:"test",DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:"product-review-session",
  ADMIN_API_TOKEN:"synthetic",UPLOAD_TOKEN_SECRET:"product-review-upload",OBJECT_STORAGE_DRIVER:"api_gateway",
  UGC_GO_LIVE_GATE:"true",UGC_LEGAL_APPROVAL_ID:"review-fixture",UGC_PROVENANCE_READY:"true",
  UGC_CONTENT_SAFETY_READY:"true",UGC_MODERATION_READY:"true",...directSafetyEnv
});
const code="review-fixture",otherCode="another-review-fixture",path="/v1/catalog/"+code+"/reviews";
type Actor={memberId:string;sessionToken:string};
let app:FastifyInstance,author:Actor,reader:Actor,moderator:Actor,shipment:string;
const provider=vi.fn(safeProvider);
const auth=(actor:Actor)=>({authorization:"Bearer "+actor.sessionToken});

beforeAll(async()=>{
  await resetDatabase(pool);
  vi.stubGlobal("fetch",provider);
  app=await createApp({config,pool,storage:createApiGatewayStorage(config)});
  const identity=async(name:string)=>(await app.inject({method:"POST",url:"/v1/identity/dev",payload:{
    externalUserId:name,displayName:name,consents:[{documentType:"privacy",version:"v1"},{documentType:"terms",version:"v1"}]
  }})).json<Actor>();
  [author,reader,moderator]=await Promise.all(["合成买家","合成读者","合成审核员"].map(identity)) as [Actor,Actor,Actor];
  await bindSafetyIdentity(pool,author.memberId);
  await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source)
    VALUES($1,'community.moderate','fixture','isolated moderation test','test','integration_fixture'),
          ($2,'member.manage','fixture','isolated badge test','test','integration_fixture'),
          ($2,'community.admin_badge','fixture','isolated badge test','test','integration_fixture')`,[moderator.memberId,author.memberId]);
  await pool.query(`INSERT INTO ugc_go_live_approval(approval_reference,signed_by,evidence,signed_at,expires_at)
    VALUES('review-fixture','test','{"scope":"synthetic"}',now(),now()+interval '1 hour')`);
  await pool.query("UPDATE emergency_switch SET enabled=true WHERE key='community'");
  const product=(await pool.query(`INSERT INTO catalog_product(code,name,source_kind,qualification_status,publication_status,created_by,updated_by,published_at)
    VALUES($1,'合成产品','admin','eligible','published','fixture','fixture',now()),
          ($2,'另一个产品','admin','eligible','published','fixture','fixture',now()) RETURNING id,code`,[code,otherCode])).rows.find(r=>r.code===code).id;
  const sku=(await pool.query(`INSERT INTO catalog_sku(product_id,code,label,created_by,updated_by)
    VALUES($1,'REVIEW_SKU','合成规格','fixture','fixture') RETURNING id`,[product])).rows[0].id;
  const address=(await pool.query(`INSERT INTO member_delivery_address(id,member_id,encrypted_payload,payload_hmac,key_version,label,client_request_key)
    VALUES(gen_random_uuid(),$1,'synthetic',$2,'test','home','sample-address') RETURNING id`,[author.memberId,"a".repeat(64)])).rows[0].id;
  const quote=(await pool.query(`INSERT INTO commerce_checkout_quote(member_id,product_id,sku_id,address_id,address_version,quantity,currency,unit_price_cents,
    subtotal_cents,member_discount_cents,shipping_cents,total_cents,pricing_rule_version,product_version,sku_version,price_version,status,
    idempotency_key,request_hash,expires_at,consumed_at)
    VALUES($1,$2,$3,$4,1,1,'CNY',10000,10000,0,0,10000,'fixture-r1',1,1,1,'consumed','review-paid-quote',$5,now()+interval '1 day',now()) RETURNING id`,
    [author.memberId,product,sku,address,"b".repeat(64)])).rows[0].id;
  const order=(await pool.query(`INSERT INTO commerce_order(order_number,member_id,source_quote_id,status,currency,subtotal_cents,member_discount_cents,
    shipping_cents,total_cents,pricing_rule_version,expires_at,transaction_source_kind,paid_at,terminal_reason)
    VALUES('CM20261210000000000001',$1,$2,'paid','CNY',10000,0,0,10000,'fixture-r1',now()+interval '1 day','verified_commerce',now(),'Verified payment') RETURNING id`,
    [author.memberId,quote])).rows[0].id;
  await pool.query(`INSERT INTO commerce_order_line(order_id,line_number,product_id,sku_id,product_code,product_name,sku_code,sku_label,
    quantity,unit_price_cents,line_subtotal_cents,line_discount_cents,line_total_cents)
    VALUES($1,1,$2,$3,$4,'合成产品','REVIEW_SKU','合成规格',1,10000,10000,0,10000)`,[order,product,sku,code]);
  const sync=(await pool.query(`INSERT INTO commerce_shipping_sync(order_id,created_by_member_id,request_key,request_hmac,encrypted_parcel,key_version,evidence_reference)
    VALUES($1,$2,'review-shipping-request',$3,'synthetic','test','fixture-test') RETURNING id`,[order,moderator.memberId,"a".repeat(64)])).rows[0].id;
  shipment=(await pool.query(`INSERT INTO commerce_shipment(order_id,shipping_sync_id,carrier_name,shipped_at,created_by_member_id)
    VALUES($1,$2,'合成承运商',now(),$3) RETURNING id`,[order,sync,moderator.memberId])).rows[0].id;
});
afterAll(async()=>{await app?.close();await pool.end();vi.unstubAllGlobals();});

it("publishes only a checked review from its received order and applies exactly one vote per other member",async()=>{
  const publish=(actor=author,body="合成评价",key="review-operation-1")=>app.inject({method:"POST",url:path,
    headers:{...auth(actor),"idempotency-key":key},payload:{body}});
  const read=(actor?:Actor,url=path)=>app.inject({method:"GET",url,...(actor?{headers:auth(actor)}:{})});
  expect((await publish()).json().code).toBe("PRODUCT_REVIEW_RECEIPT_REQUIRED");
  expect(provider).not.toHaveBeenCalled();
  await pool.query("UPDATE commerce_shipment SET receipt_confirmed_at=clock_timestamp(),version=version+1 WHERE id=$1",[shipment]);
  expect((await read(author)).json()).toMatchObject({enabled:true,canReview:true,reviews:[]});
  expect((await read(reader)).json().canReview).toBe(false);
  expect((await publish(reader)).json().code).toBe("PRODUCT_REVIEW_RECEIPT_REQUIRED");

  provider.mockImplementationOnce(safeProvider).mockResolvedValueOnce(new Response(JSON.stringify({errcode:0,result:{suggest:"risky"}})));
  expect((await publish()).json().code).toBe("UGC_COMMENT_CONTENT_NOT_ALLOWED");
  expect((await read()).json().reviews).toEqual([]);
  const sent=await publish();
  expect(sent.statusCode,sent.body).toBe(200);
  const {id}=sent.json();
  expect((await publish()).json().id).toBe(id);
  expect((await publish(author,"改过的稿件")).json().code).toBe("IDEMPOTENCY_CONFLICT");
  expect((await publish(author,"第二次评价","review-operation-2")).json().code).toBe("PRODUCT_REVIEW_RECEIPT_REQUIRED");
  expect((await read()).json()).toMatchObject({canReview:false,reviews:[{id,body:"合成评价",author:{name:"合成买家",identityBadge:"administrator"},
    vote:null,up:0,down:0}]});
  expect((await read(undefined,"/v1/catalog/"+otherCode+"/reviews")).json().reviews).toEqual([]);

  const vote=(actor:Actor,value:string|null,url=path)=>app.inject({method:"PUT",url:url+"/"+id+"/vote",headers:auth(actor),payload:{vote:value}});
  expect((await vote(author,"up")).statusCode).toBe(403);
  expect((await vote(reader,"up","/v1/catalog/"+otherCode+"/reviews")).statusCode).toBe(404);
  const up=await Promise.all([vote(reader,"up"),vote(reader,"up")]);
  for(const result of up)expect(result.json()).toEqual({up:1,down:0,vote:"up"});
  expect((await vote(reader,"down")).json()).toEqual({up:0,down:1,vote:"down"});
  expect((await read()).json().reviews[0]).toMatchObject({up:0,down:1,vote:null});
  expect((await vote(reader,null)).json()).toEqual({up:0,down:0,vote:null});

  const queue="/v1/management/product-review-reports";
  const report=path+"/"+id+"/report";
  expect((await app.inject({method:"POST",url:report,headers:auth(reader)})).statusCode).toBe(200);
  expect((await read(reader,queue)).statusCode).toBe(403);
  expect((await read(moderator,queue)).json().items).toMatchObject([{id,reports:1}]);
  expect((await app.inject({method:"POST",url:queue+"/"+id+"/hide",headers:auth(moderator)})).statusCode).toBe(200);
  expect((await read()).json().reviews).toEqual([]);
  expect((await vote(reader,"up")).statusCode).toBe(404);
  expect((await app.inject({method:"DELETE",url:path+"/"+id,headers:auth(author)})).statusCode).toBe(200);
  await pool.query("UPDATE emergency_switch SET enabled=false WHERE key='community'");
  expect((await read()).json()).toMatchObject({enabled:false,reviews:[]});
});
