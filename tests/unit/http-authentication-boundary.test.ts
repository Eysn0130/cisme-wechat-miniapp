import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type pg from "pg";
import { loadConfig } from "@cisme/config";
import { createApp } from "../../services/api/src/server.js";
import type { ObjectStorage } from "../../services/api/src/storage.js";
// Authentication breadth, not subject/object/field/action authorization proof.
// Enumerate the current contract and exercise the actual mounted Fastify routes.
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
type Operation = { security?: Array<Record<string, unknown>> };
const document=yaml.load(readFileSync("openapi/openapi.yaml","utf8")) as {paths:Record<string,Record<string,Operation>>};
const methods=["get","post","put","patch","delete","head","options"];
const routes=Object.entries(document.paths).flatMap(([path,operations])=>Object.entries(operations)
  .filter(([method,op])=>methods.includes(method)&&op.security?.length===1&&"session" in op.security[0]!)
  .map(([method])=>({method:method.toUpperCase() as Method,path})));
const accesses={query:vi.fn(()=>{throw Error("Unauthenticated request reached database");}),connect:vi.fn(()=>{throw Error("Unauthenticated request reached database");})};
let app:Awaited<ReturnType<typeof createApp>>;
beforeAll(async()=>{
  const config=loadConfig({APP_ENV:"test",DATABASE_URL:"postgres://unused",APP_SESSION_SECRET:"route-test",ADMIN_API_TOKEN:"route-test",UPLOAD_TOKEN_SECRET:"route-test"});
  app=await createApp({config,pool:accesses as unknown as pg.Pool,storage:{} as ObjectStorage});await app.ready();
});
afterAll(async()=>{await app?.close();});
it("retains the explicit authentication denominator",()=>{
  expect(routes).toHaveLength(361);
  // Editorial comments and blocks are member-private. Article text stays public.
  for(const operation of [
    {method:"POST",path:"/v1/management/sharing-officer/customer-options"},
    {method:"GET",path:"/v1/me/rewards/claims/{claimId}/tracking"},
    {method:"POST",path:"/v1/me/aftersales/{caseId}/return-pickup/options"},
    {method:"POST",path:"/v1/me/aftersales/{caseId}/return-pickup/book"},
    {method:"POST",path:"/v1/me/aftersales/{caseId}/return-pickup/status"},
    {method:"POST",path:"/v1/me/aftersales/{caseId}/return-pickup/cancel"},
    {method:"GET",path:"/v1/me/points/redemptions/{id}/tracking"},
    {method:"POST",path:"/v1/management/money/orders/{orderId}/external-refund"},
    {method:"POST",path:"/v1/management/shipments/import-xlsx/preview"},
    {method:"POST",path:"/v1/management/shipments/carrier-match"},
    {method:"POST",path:"/v1/me/share-visits/recover"},
    {method:"GET",path:"/v1/me/sharing-officer/orders/{id}/transfer-confirmation"},
    {method:"GET",path:"/v1/me/sharing-officer/customers"},
    {method:"GET",path:"/v1/me/sharing-officer/customers/{customerId}/purchases"},
    {method:"POST",path:"/v1/me/sharing-officer/payee/view"},
    {method:"GET",path:"/v1/me/community/following"},
    {method:"GET",path:"/v1/me/community-profile"},
    {method:"PUT",path:"/v1/me/community-profile"},
    {method:"PUT",path:"/v1/management/community/official-profile"},
    {method:"POST",path:"/v1/me/support/resume-ai"},
    {method:"POST",path:"/v1/me/support/new-topic"},
    {method:"POST",path:"/v1/management/support/conversations/{conversationId}/return-to-queue"},
    {method:"POST",path:"/v1/management/support/conversations/{conversationId}/dismiss"},
    {method:"GET",path:"/v1/editorial/articles/{id}/comments"},
    {method:"GET",path:"/v1/ugc/posts/{postId}/comments"},
    {method:"POST",path:"/v1/editorial/articles/{id}/comments"},
    {method:"DELETE",path:"/v1/editorial/articles/{id}/comments/{commentId}"},
    {method:"PUT",path:"/v1/editorial/articles/{id}/comments/{commentId}/like"},
    {method:"POST",path:"/v1/editorial/articles/{id}/comments/{commentId}/report"},
    {method:"PUT",path:"/v1/editorial/blocks/{memberId}"},
    {method:"GET",path:"/v1/editorial/blocks"},
    {method:"GET",path:"/v1/management/editorial/comments"},
    {method:"POST",path:"/v1/management/editorial/comments/{commentId}/review"},
    {method:"PUT",path:"/v1/management/editorial/articles/{id}/comments-policy"},
    {method:"GET",path:"/v1/me/editorial/activity/{section}"},
    {method:"DELETE",path:"/v1/me/editorial/saves/{articleId}"},
    {method:"POST",path:"/v1/catalog/{productCode}/reviews"},
    {method:"PUT",path:"/v1/catalog/{productCode}/reviews/{reviewId}/vote"},
    {method:"GET",path:"/v1/management/product-review-reports"},
    {method:"GET",path:"/v1/me/daily-care-records"},
    {method:"GET",path:"/v1/me/care-usage-calendar"},
    {method:"POST",path:"/v1/me/daily-care-records"},
    {method:"PUT",path:"/v1/me/daily-care-records/{id}"},
    {method:"DELETE",path:"/v1/me/daily-care-records/{id}"},
    {method:"POST",path:"/v1/me/daily-care-records/{id}/restore"},
  ])expect(routes).toContainEqual(operation);
  expect(routes).not.toContainEqual({method:"GET",path:"/v1/editorial/articles/{id}"});
});
it.each(routes)("rejects missing and invalid authentication before data access: $method $path",async({method,path})=>{
  const index=routes.findIndex(r=>r.method===method&&r.path===path);
  const url=path.replace(/\{[^}]+\}/g,"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  for(const authorization of [undefined,"Bearer invalid-synthetic-session"]){
    const result=await app.inject({method,url,remoteAddress:`192.0.2.${index+1}`,headers:authorization?{authorization}:{},
      ...(["GET","HEAD","OPTIONS"].includes(method)?{}:{payload:{}})});
    expect(result.statusCode,`${method} ${path}: ${result.body}`).toBe(401);
    expect(result.headers["cache-control"]).toBe("private, no-store");
  }
  expect(accesses.query).not.toHaveBeenCalled();expect(accesses.connect).not.toHaveBeenCalled();
});
it("prevents caching cloud-wrapped auth errors and anonymous API responses",async()=>{
  for(const url of ["/v1/capabilities","/v1/commerce/orders/status","/v1/me/privacy-requests","/v1/not-a-route"]){
    const result=await app.inject({url,headers:{"x-cisme-transport":"cloud-http-v1"}});
    expect(result.headers["cache-control"],url).toBe("private, no-store");
  }
  expect((await app.inject({url:"/health/live"})).headers["cache-control"]).toBeUndefined();
});
