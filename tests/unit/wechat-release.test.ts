import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { isPublicHttpsOrigin, isRealWeChatAppId, validateInternalTestPackageSafety, validateWeChatCiPreview, validateWeChatRelease, validateWeChatSourceUpload } from "../../scripts/wechat-release-lib";
import { bundledUnapprovedEditorialFiles } from "../../scripts/editorial-release-gate";
import { evaluateDesignQaEvidence } from "../../scripts/design-qa-lib";
import {
  isPrivateLanHttpOrigin,
  isTemporaryRemoteDebugHttpsOrigin,
  remoteDebugApiOrigin,
  miniProgramApiOrigins,
  legalDocumentVersions,
  shouldUseDevelopmentIdentity
} from "../../apps/miniprogram/release-config";

const completeGates = {
  privacyGuideConfigured: true,
  legalTextsApproved: true,
  serverDomainsConfigured: true,
  demoScopeApproved: true,
  experienceMembersConfigured: true,
  developerUploadConfirmed: true,
  realWeChatIdentityVerified: true,
  miniProgramFilingCompleted: true
};
const exec = promisify(execFile);

describe("WeChat release preflight", () => {
  it("starts the published package in public Community while preserving the four tab destinations",async()=>{
    const app=JSON.parse(await readFile(resolve("apps/miniprogram/app.json"),"utf8")) as {
      pages:string[];subPackages:Array<{root:string;pages:string[]}>;tabBar:{list:Array<{pagePath:string}>}
    };
    expect(app.pages[0]).toBe("pages/community/index");
    const declared=[...app.pages,...app.subPackages.flatMap(pack=>pack.pages.map(page=>`${pack.root}/${page}`))];
    expect(declared.filter(route=>route==="pages/account/index")).toHaveLength(1);
    expect(app.tabBar.list.map(item=>item.pagePath)).toEqual([
      "pages/home/index","pages/shop/index","pages/community/index","pages/profile/index"
    ]);
  });
  it("permits source-only developer upload before trial acceptance while rejecting wrong AppID or unsafe origins",()=>{
    const input={projectAppId:"wx4eac2d4fb11d299b",expectedAppId:"wx4eac2d4fb11d299b",
      privacyCheckEnabled:true,devtoolsCliAvailable:true,trialApiOrigin:miniProgramApiOrigins.trial,
      releaseApiOrigin:miniProgramApiOrigins.release};
    expect(validateWeChatSourceUpload(input)).toEqual([]);
    expect(validateWeChatSourceUpload({...input,expectedAppId:"wx0000000000000000"})).toContain("WECHAT_APP_ID_MISMATCH");
    expect(validateWeChatSourceUpload({...input,trialApiOrigin:"http://127.0.0.1:18080"})).toContain("TRIAL_HTTPS_API_ORIGIN_REQUIRED");
    expect(validateWeChatSourceUpload({...input,releaseApiOrigin:"https://api.cisme.cn/other"})).toContain("RELEASE_HTTPS_API_ORIGIN_REQUIRED");
  });
  it("sends the experience and formal versions to the same registered production API", () => {
    expect(miniProgramApiOrigins.preview).toBe("https://staging-api.cisme.cn");
    expect(miniProgramApiOrigins.release).toBe("https://api.cisme.cn");
    expect(miniProgramApiOrigins.trial).toBe(miniProgramApiOrigins.release);
    expect(miniProgramApiOrigins.devtools).toBe("https://staging-api.cisme.cn");
  });

  it("never uses a development identity or local consent fixture against a cloud function", () => {
    for (const platform of ["devtools", "ios", "android"]) {
      expect(shouldUseDevelopmentIdentity("develop", platform, true, true)).toBe(false);
      expect(legalDocumentVersions("develop", platform, true, true)).toBeNull();
    }
    expect(legalDocumentVersions("develop", "devtools")).toBeNull();
  });
  it("uses real WeChat identity in DevTools and development identity only in an explicit device debug session", () => {
    expect(shouldUseDevelopmentIdentity("develop", "devtools")).toBe(false);
    expect(shouldUseDevelopmentIdentity("develop", "devtools", true)).toBe(false);
    expect(shouldUseDevelopmentIdentity("develop", "ios")).toBe(false);
    expect(shouldUseDevelopmentIdentity("develop", "android")).toBe(false);
    expect(shouldUseDevelopmentIdentity("develop", "ios", true)).toBe(true);
    expect(shouldUseDevelopmentIdentity("develop", "android", true)).toBe(true);
    expect(shouldUseDevelopmentIdentity("trial", "ios", true)).toBe(false);
    expect(shouldUseDevelopmentIdentity("trial", "devtools")).toBe(false);
  });

  it("accepts only explicit private-LAN origins for physical develop-mode debugging", () => {
    expect(isPrivateLanHttpOrigin("http://192.168.31.68:3100")).toBe(true);
    expect(isPrivateLanHttpOrigin("http://10.0.0.2:3100")).toBe(true);
    expect(isPrivateLanHttpOrigin("http://172.31.4.2:3100")).toBe(true);
    expect(isPrivateLanHttpOrigin("http://127.0.0.1:3100")).toBe(false);
    expect(isPrivateLanHttpOrigin("https://192.168.31.68:3100")).toBe(false);
    expect(isPrivateLanHttpOrigin("http://192.168.31.68:3100/v1")).toBe(false);
    const query = { cisme_remote_debug: "1", api_origin: "http://192.168.31.68:3100" };
    expect(remoteDebugApiOrigin("develop", "ios", query)).toBe("http://192.168.31.68:3100");
    expect(remoteDebugApiOrigin("develop", "android", query)).toBe("http://192.168.31.68:3100");
    expect(remoteDebugApiOrigin("develop", "devtools", query)).toBe("");
    expect(remoteDebugApiOrigin("trial", "ios", query)).toBe("");
    expect(remoteDebugApiOrigin("develop", "ios", { ...query, cisme_remote_debug: "0" })).toBe("");
  });

  it("accepts only origin-shaped Quick Tunnel URLs for explicit remote physical develop launches", () => {
    const origin = "https://advocate-alex-adjacent-nelson.trycloudflare.com";
    const query = { cisme_remote_debug: "1", api_origin: origin };
    expect(isTemporaryRemoteDebugHttpsOrigin(origin)).toBe(true);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}:443`)).toBe(true);
    expect(isTemporaryRemoteDebugHttpsOrigin("https://trycloudflare.com")).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}/v1`)).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}?debug=1`)).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin("http://advocate-alex-adjacent-nelson.trycloudflare.com")).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin("https://example.trycloudflare.com.evil.test")).toBe(false);
    expect(remoteDebugApiOrigin("develop", "ios", query)).toBe(origin);
    expect(remoteDebugApiOrigin("develop", "android", query)).toBe(origin);
    expect(remoteDebugApiOrigin("develop", "devtools", query)).toBe("");
    expect(remoteDebugApiOrigin("trial", "ios", query)).toBe("");
    expect(remoteDebugApiOrigin("release", "android", query)).toBe("");
  });

  it("accepts only randomized localhost.run origins for explicit remote physical develop launches", () => {
    const origin = "https://e3f214c903d870.lhr.life";
    const query = { cisme_remote_debug: "1", api_origin: origin };
    expect(isTemporaryRemoteDebugHttpsOrigin(origin)).toBe(true);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}:443`)).toBe(true);
    expect(isTemporaryRemoteDebugHttpsOrigin("https://lhr.life")).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin("https://friendly-name.lhr.life")).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}/v1`)).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin(`${origin}?debug=1`)).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin("http://e3f214c903d870.lhr.life")).toBe(false);
    expect(isTemporaryRemoteDebugHttpsOrigin("https://e3f214c903d870.lhr.life.evil.test")).toBe(false);
    expect(remoteDebugApiOrigin("develop", "ios", query)).toBe(origin);
    expect(remoteDebugApiOrigin("develop", "android", query)).toBe(origin);
    expect(remoteDebugApiOrigin("devtools", "ios", query)).toBe("");
    expect(remoteDebugApiOrigin("trial", "ios", query)).toBe("");
    expect(remoteDebugApiOrigin("release", "android", query)).toBe("");
    expect(remoteDebugApiOrigin("develop", "ios", { ...query, api_origin: encodeURIComponent(origin) })).toBe(origin);
    expect(remoteDebugApiOrigin("develop", "ios", { ...query, api_origin: "%E0%A4%A" })).toBe("");
    expect(remoteDebugApiOrigin("develop", "ios", { ...query, api_origin: encodeURIComponent(`${origin}/v1`) })).toBe("");
  });
  it("checks Mini Program AppID syntax without claiming ownership", () => {
    expect(isRealWeChatAppId("wx0123456789abcdef")).toBe(true);
    expect(isRealWeChatAppId("touristappid")).toBe(false);
  });

  it("accepts only origin-only public HTTPS API URLs", () => {
    expect(isPublicHttpsOrigin("https://demo-api.cisme.example")).toBe(true);
    expect(isPublicHttpsOrigin("https://demo-api.cisme.example/v1")).toBe(false);
    expect(isPublicHttpsOrigin("http://127.0.0.1:3100")).toBe(false);
  });

  it("fails closed for the checked-in uncredentialed trial configuration", () => {
    const errors = validateWeChatRelease({
      target: "trial",
      projectAppId: "touristappid",
      apiOrigin: "",
      privacyCheckEnabled: true,
      devtoolsCliAvailable: true,
      manualGates: { ...completeGates, privacyGuideConfigured: false }
    });
    expect(errors).toEqual(expect.arrayContaining([
      "REAL_WECHAT_APP_ID_REQUIRED",
      "TRIAL_HTTPS_API_ORIGIN_REQUIRED",
      "PRIVACY_GUIDE_CONSOLE_PROOF_REQUIRED"
    ]));
    expect(validateWeChatCiPreview({
      projectAppId: "touristappid",
      expectedAppId: "wx0123456789abcdef",
      apiOrigin: "",
      privacyCheckEnabled: true,
      riskAccepted: false,
      testTargetIsolated: false,
      capabilitiesApproved: false,
      testMembersConfigured: false,
      manualGates: { ...completeGates, privacyGuideConfigured: false }
    })).toEqual(expect.arrayContaining([
      "WECHAT_CI_RISK_ACCEPTANCE_REQUIRED",
      "REAL_WECHAT_APP_ID_REQUIRED",
      "WECHAT_APP_ID_MISMATCH",
      "PREVIEW_HTTPS_API_ORIGIN_REQUIRED",
      "PRIVACY_GUIDE_CONSOLE_PROOF_REQUIRED"
    ]));
  });

  it("requires an explicit target AppID even when the project AppID has valid syntax", () => {
    expect(validateWeChatRelease({
      target: "trial",
      projectAppId: "wx0123456789abcdef",
      apiOrigin: "https://demo-api.cisme.example",
      privacyCheckEnabled: true,
      devtoolsCliAvailable: true,
      manualGates: completeGates
    })).toContain("EXPECTED_WECHAT_APP_ID_REQUIRED");
  });

  it("accepts a fully evidenced experience-version configuration", () => {
    expect(validateWeChatRelease({
      target: "trial",
      projectAppId: "wx0123456789abcdef",
      expectedAppId: "wx0123456789abcdef",
      apiOrigin: "https://demo-api.cisme.example",
      privacyCheckEnabled: true,
      devtoolsCliAvailable: true,
      editorialPreviewContentExcluded: true,
      manualGates: completeGates
    })).toEqual([]);
    expect(validateWeChatCiPreview({
      projectAppId: "wx0123456789abcdef",
      expectedAppId: "wx0123456789abcdef",
      apiOrigin: "https://demo-api.cisme.example",
      privacyCheckEnabled: true,
      riskAccepted: true,
      testTargetIsolated: true,
      capabilitiesApproved: true,
      testMembersConfigured: true,
      manualGates: completeGates
    })).toEqual([]);
  });

  it("requires uploaded code and real WeChat identity before controlled trial", () => {
    const input = {
      target: "trial" as const,
      projectAppId: "wx0123456789abcdef",
      expectedAppId: "wx0123456789abcdef",
      apiOrigin: "https://demo-api.cisme.example",
      privacyCheckEnabled: true,
      devtoolsCliAvailable: true,
      editorialPreviewContentExcluded: true,
      manualGates: { ...completeGates, developerUploadConfirmed: false, realWeChatIdentityVerified: false }
    };
    expect(validateWeChatRelease(input)).toEqual([
      "DEVELOPER_UPLOAD_PROOF_REQUIRED",
      "REAL_WECHAT_IDENTITY_PROOF_REQUIRED"
    ]);
  });

  it("keeps post-experience device and route evidence out of the first trial preflight", async () => {
    const fixtureRoot = await mkdtemp(resolve(tmpdir(), "cisme-wechat-preflight-"));
    const preloadPath = resolve(fixtureRoot, "public-legal-fetch.mjs"), probePath = resolve(fixtureRoot, "requests.jsonl");
    try {
      // Exercise the real CLI and design evidence, while making the anonymous
      // legal transport deterministic. Two live 8s probes consumed this test's
      // budget before the CLI startup/package checks finished on a busy runner.
      await writeFile(preloadPath, [
        'import { appendFileSync } from "node:fs";',
        'globalThis.fetch = async (input, options = {}) => {',
        `  const allowed = ${JSON.stringify([`${miniProgramApiOrigins.trial}/v1/legal`, `${miniProgramApiOrigins.release}/v1/legal`, ...["/health/ready","/v1/identity/capabilities","/v1/capabilities","/v1/ugc/status","/v1/catalog"].map(path=>miniProgramApiOrigins.release+path)])};`,
        '  if (!allowed.includes(input) || options.method !== "GET" || options.credentials !== "omit" || options.redirect !== "manual") throw new Error("UNEXPECTED_PREFLIGHT_FETCH");',
        `  appendFileSync(${JSON.stringify(probePath)}, JSON.stringify({ url: input, method: options.method, credentials: options.credentials, redirect: options.redirect }) + "\\n");`,
        '  return new Response(JSON.stringify({ ready: false, documents: [] }), { status: 200, headers: { "Content-Type": "application/json" } });',
        '};'
      ].join("\n"));
      const preflight = (target: "trial" | "release", gates: Record<string, string>) => exec(process.execPath,
        ["--import", "tsx", "--import", preloadPath, "scripts/wechat-release.ts", "preflight", target], {
          env: { ...process.env, WECHAT_APP_ID: "wx4eac2d4fb11d299b", ...gates }
        }).then(() => undefined, (error: unknown) => error);
      const [failure, releaseFailure] = await Promise.all([
        preflight("trial", {
          WECHAT_DEVELOPER_UPLOAD_CONFIRMED: "false", WECHAT_REAL_IDENTITY_VERIFIED: "false",
          WECHAT_TEST_TARGET_ISOLATED_VERIFIED: "false", WECHAT_TEST_CAPABILITIES_APPROVED: "false", WECHAT_EXPERIENCE_MEMBERS_CONFIGURED: "false"
        }),
        preflight("release", { WECHAT_MINIPROGRAM_FILING_COMPLETED: "false" })
      ]);
      expect(failure).toMatchObject({ code: 1 });
      const trial = JSON.parse((failure as { stderr: string }).stderr);
      expect(trial.errors).toContain("REAL_WECHAT_IDENTITY_PROOF_REQUIRED");
      expect(trial.errors).toContain("EXPERIENCE_MEMBERS_PROOF_REQUIRED");
      expect(trial.errors).toContain("PRODUCTION_SELLABLE_CATALOG_EMPTY");
      expect(trial.errors).not.toContain("INTERNAL_TEST_TARGET_ISOLATION_PROOF_REQUIRED");
      expect(trial.errors.some((error: string) => error.startsWith("DESIGN_QA_ROUTE_MATRIX_INCOMPLETE"))).toBe(false);
      expect(trial.errors.some((error: string) => error.startsWith("DESIGN_QA_DEVICE_EVIDENCE_REQUIRED"))).toBe(false);
      expect(releaseFailure).toMatchObject({ code: 1 });
      const release = JSON.parse((releaseFailure as { stderr: string }).stderr);
      expect(release.errors).toContain("MINIPROGRAM_FILING_REQUIRED");
      expect(release.errors).toContain("PRODUCTION_SELLABLE_CATALOG_EMPTY");
      // The CLI must forward the current package's entire gate result, including
      // valid owner decisions. Missing-device and missing-state cases use
      // isolated fixtures in design-qa-gate.test.ts.
      const qa = await evaluateDesignQaEvidence();
      const gateError = (error: string) => error.startsWith("DESIGN_QA_") || error.startsWith("MINIPROGRAM_PACKAGE:");
      expect(release.errors.filter(gateError)).toEqual(qa.releaseErrors);
      expect(trial.errors.filter(gateError)).toEqual(qa.structuralErrors);
      for (const receipt of [trial, release]) {
        expect(receipt.optionalDeviceTests).toEqual(qa.optionalDeviceTests);
        expect(receipt.legacyEmptyDeviceTests).toEqual(qa.legacyEmptyDeviceTests);
        expect(receipt.waivedDeviceTests).toEqual(qa.waivedDeviceTests);
      }
      for (const [receipt, target] of [[trial, "trial"], [release, "release"]] as const) {
        expect(receipt.errors).toContain("PUBLIC_LEGAL_BOOTSTRAP_FAILED:LEGAL_NOT_PUBLISHED");
        expect(receipt.publicLegalProbe).toMatchObject({ origin: miniProgramApiOrigins[target], path: "/v1/legal", ok: false, code: "LEGAL_NOT_PUBLISHED", status: 200 });
      }
      const requests = (await readFile(probePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const formalChecks = ["/health/ready","/v1/identity/capabilities","/v1/capabilities","/v1/ugc/status","/v1/catalog"]
        .map(path => miniProgramApiOrigins.release + path);
      expect(requests.map(request => request.url).sort()).toEqual([
        `${miniProgramApiOrigins.trial}/v1/legal`, `${miniProgramApiOrigins.release}/v1/legal`,
        ...formalChecks, ...formalChecks
      ].sort());
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps every internal test-package safety proof independent of final design evidence", () => {
    const safe = { riskAccepted: true, testTargetIsolated: true, capabilitiesApproved: true, testMembersConfigured: true };
    expect(validateInternalTestPackageSafety(safe)).toEqual([]);
    expect(validateInternalTestPackageSafety({ ...safe, testTargetIsolated: false })).toContain("INTERNAL_TEST_TARGET_ISOLATION_PROOF_REQUIRED");
    expect(validateInternalTestPackageSafety({ ...safe, capabilitiesApproved: false })).toContain("INTERNAL_TEST_CAPABILITIES_APPROVAL_REQUIRED");
    expect(validateInternalTestPackageSafety({ ...safe, testMembersConfigured: false })).toContain("INTERNAL_TEST_MEMBERS_SCOPE_PROOF_REQUIRED");
  });

  it("does not require unrelated CI-tool risk consent for official DevTools safety checks", () => {
    expect(validateInternalTestPackageSafety({testTargetIsolated:true,capabilitiesApproved:true,testMembersConfigured:true})).toEqual([]);
    expect(validateWeChatCiPreview({projectAppId:'wx0123456789abcdef',expectedAppId:'wx0123456789abcdef',
      apiOrigin:'https://demo-api.cisme.example',privacyCheckEnabled:true,manualGates:completeGates,
      riskAccepted:false,testTargetIsolated:true,capabilitiesApproved:true,testMembersConfigured:true
    })).toContain('WECHAT_CI_RISK_ACCEPTANCE_REQUIRED');
  });

  it("requires cloud transport evidence and keeps experience membership scoped to trial", () => {
    const input = {
      target: "release" as const, projectAppId: "wx0123456789abcdef", expectedAppId: "wx0123456789abcdef",
      apiOrigin: "", cloudTarget: { env: "cloud1-test", name: "cismeApi" },
      privacyCheckEnabled: true, devtoolsCliAvailable: true, editorialPreviewContentExcluded: true,
      manualGates: { ...completeGates, experienceMembersConfigured: false }
    };
    expect(validateWeChatRelease(input)).toEqual(["CLOUD_HTTP_TRANSPORT_PROOF_REQUIRED"]);
    expect(validateWeChatRelease({ ...input, cloudTransportVerified: true })).toEqual([]);
    expect(validateWeChatRelease({ ...input, target: "trial", cloudTransportVerified: true })).toEqual(["EXPERIENCE_MEMBERS_PROOF_REQUIRED"]);
    expect(validateWeChatRelease({ ...input, cloudTransportVerified: true, cloudTarget: { env: "", name: "cismeApi" } })).toContain("CLOUD_HTTP_TARGET_INVALID");
  });

  it("keeps the local simulator independent of public release gates", () => {
    expect(validateWeChatRelease({
      target: "local",
      projectAppId: "touristappid",
      apiOrigin: "http://127.0.0.1:3100",
      privacyCheckEnabled: true,
      devtoolsCliAvailable: true,
      manualGates: {
        privacyGuideConfigured: false,
        legalTextsApproved: false,
        serverDomainsConfigured: false,
        demoScopeApproved: false,
        experienceMembersConfigured: false
      }
    })).toEqual([]);
  });

  it("requires filing for public release even when native cloud transport is verified", () => {
    const input = {
      target: "release" as const, projectAppId: "wx0123456789abcdef", expectedAppId: "wx0123456789abcdef",
      apiOrigin: "", cloudTarget: { env: "cloud1-test", name: "cismeApi" }, cloudTransportVerified: true,
      privacyCheckEnabled: true, devtoolsCliAvailable: true, editorialPreviewContentExcluded: true,
      manualGates: { ...completeGates, serverDomainsConfigured: false, miniProgramFilingCompleted: false }
    };
    expect(validateWeChatRelease(input)).toEqual(["MINIPROGRAM_FILING_REQUIRED"]);
    expect(validateWeChatRelease({ ...input, target: "trial" })).toEqual([]);
    const { cloudTarget, ...directInput } = input;
    expect(validateWeChatRelease({ ...directInput, apiOrigin: "https://api.cisme.example" }))
      .toEqual(expect.arrayContaining(["SERVER_DOMAIN_ALLOWLIST_PROOF_REQUIRED", "MINIPROGRAM_FILING_REQUIRED"]));
  });

  it("excludes retired editorial text and portraits from experience and formal packages", async () => {
    const files = await bundledUnapprovedEditorialFiles(resolve("apps/miniprogram"));
    expect(files).toEqual([]);
    const input = {
      target: "release" as const, projectAppId: "wx0123456789abcdef", expectedAppId: "wx0123456789abcdef",
      apiOrigin: "https://api.cisme.example", privacyCheckEnabled: true, devtoolsCliAvailable: true,
      manualGates: completeGates
    };
    expect(validateWeChatRelease(input)).toEqual(["UNAPPROVED_EDITORIAL_PREVIEW_BUNDLED"]);
    expect(validateWeChatRelease({ ...input, editorialPreviewContentExcluded: files.length === 0 }))
      .not.toContain("UNAPPROVED_EDITORIAL_PREVIEW_BUNDLED");
    expect(validateWeChatRelease({ ...input, target: "trial" })).toEqual(["UNAPPROVED_EDITORIAL_PREVIEW_BUNDLED"]);
    expect(validateWeChatRelease({ ...input, target: "trial", editorialPreviewContentExcluded: true })).toEqual([]);
  });

  it("fails a direct isolated CI invocation before loading the upload tool when release gates are absent", async () => {
    const fixtureRoot = await mkdtemp(resolve(tmpdir(), "cisme-wechat-ci-"));
    const keyPath = resolve(fixtureRoot, "private.key");
    await writeFile(keyPath, "test-only-key");
    try {
      const failure = await exec("./node_modules/.bin/tsx", ["scripts/miniprogram-ci.ts"], {
        env: {
          ...process.env,
          WECHAT_APP_ID: "wx0123456789abcdef",
          WECHAT_PRIVATE_KEY_PATH: keyPath,
          WECHAT_CI_RISK_ACCEPTED: "false",
          WECHAT_PRIVACY_GUIDE_CONFIGURED: "false",
          WECHAT_LEGAL_TEXTS_APPROVED: "false",
          WECHAT_SERVER_DOMAINS_CONFIGURED: "false",
          WECHAT_DEMO_SCOPE_APPROVED: "false"
        }
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("WECHAT_CI_RISK_ACCEPTANCE_REQUIRED")
      });
      expect(failure).toMatchObject({
        stderr: expect.stringContaining("WECHAT_APP_ID_MISMATCH")
      });
      expect(failure).toMatchObject({
        stderr: expect.stringContaining("PRIVACY_GUIDE_CONSOLE_PROOF_REQUIRED")
      });
      expect(failure).toMatchObject({
        stderr: expect.stringContaining("INTERNAL_TEST_TARGET_ISOLATION_PROOF_REQUIRED")
      });
      expect((failure as {stderr:string}).stderr).not.toContain("DESIGN_QA_FINAL_RESULT_NOT_PASSED");
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });
});
