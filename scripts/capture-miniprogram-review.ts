import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { inspectMiniProgramPackage } from "./miniprogram-package-lib.js";

import { atomicJson, digest, evidencePaths, present, rawPath, readFrame, readReviewBase, verifyHealth, writeCandidate,
  isRetiredRedirect, verifyRedirect, type Review, type RouteHealth } from "./visual-review-evidence.js";

const reviewId = process.argv[2];
const fixtureFlag = process.argv.indexOf("--fixture");
const fixtureSource = fixtureFlag >= 0 ? process.argv[fixtureFlag + 1] : undefined;
const finalizeOnly = process.argv.includes("--finalize-only");
if (!reviewId || !/^[a-z0-9][a-z0-9+._-]{11,119}$/i.test(reviewId) || !fixtureSource) {
  throw new Error("Usage: tsx scripts/capture-miniprogram-review.ts REVIEW_ID --fixture FIXTURE_JSON");
}

const root = process.cwd();
const project = resolve(root, "apps/miniprogram");
const wechatideClient = process.env.CISME_WECHATIDE_CLIENT || "Codex";
const reviewRoot = resolve(root, `docs/evidence/visual/review-${reviewId}`);
const fixturePath = resolve(root, fixtureSource);
const fixtureBytes = await readFile(fixturePath);
const fixture = JSON.parse(fixtureBytes.toString()) as {
  scope: string;
  origin: string;
  database: { name: string; migrationCount: number; latestMigration: string };
  developmentIdentity: { externalUserId: string };
  routes: Record<string, { path: string; query: string }>;
  assertions: { orderFlowEnabled: boolean; paymentAvailable: boolean; credentialsOrTokensPersisted: boolean };
};
if (fixture.scope !== "local_devtools_synthetic_nonproduction" || fixture.origin !== "http://127.0.0.1:18080" || !/(^|_)test(_|$)/.test(fixture.database.name)) {
  throw new Error("Local synthetic acceptance fixture required");
}
if (fixture.assertions.orderFlowEnabled !== true || fixture.assertions.paymentAvailable !== false || fixture.assertions.credentialsOrTokensPersisted !== false) {
  throw new Error("Acceptance fixture boundary failed");
}

const inspection = await inspectMiniProgramPackage();
if (!inspection.ok) throw new Error(`Mini Program package gate failed: ${inspection.errors.join(",")}`);
const app = JSON.parse(await readFile(resolve(project, "app.json"), "utf8")) as { pages: string[]; subPackages: Array<{ root: string; pages: string[] }> };
const routes = [...app.pages, ...app.subPackages.flatMap((subpackage) => subpackage.pages.map((page) => `${subpackage.root}/${page}`))];
// Default healthy capture must not select a later deleted/error fixture for
// the same route. State-specific fixtures remain in the manifest for review.
const fixtureRoutes = new Map<string, string>();
for (const [name, entry] of Object.entries(fixture.routes)) {
  if (name === "communityDeleted" || fixtureRoutes.has(entry.path)) continue;
  fixtureRoutes.set(entry.path, entry.query);
}
const queryFor = (route: string) => route === "pages/account/index" ? "intent=login" : fixtureRoutes.get(route) ?? "";
const review: Review = {
  root, directory: reviewRoot, sourceSha256: inspection.actual.sourceSha256, fixtureSha256: digest(fixtureBytes),
  queries: new Map(routes.map(route => [route, queryFor(route)]))
};
const base = await readReviewBase(review);
const { compile: compilePath, console: consolePath, network: networkPath, health: routeHealthPath } = evidencePaths(review);
// Reject invalid resumes before touching the simulator or any prior result.
const resumed = finalizeOnly ? await verifyHealth(review) : null;
if (!resumed && (await present(routeHealthPath) ||
    (await Promise.all(routes.map(route => present(join(reviewRoot, rawPath(route)))))).some(Boolean))) {
  throw new Error("Review already has captures. Use --finalize-only or a new review ID.");
}

function parseToolOutput(raw: string): any {
  const offset = raw.indexOf("{");
  if (offset < 0) throw new Error(`wechatide returned no JSON: ${raw.slice(0, 160)}`);
  const parsed = JSON.parse(raw.slice(offset));
  if (!parsed.ok || parsed.result?.success === false) throw new Error(`wechatide ${parsed.tool ?? "tool"} failed: ${parsed.message ?? JSON.stringify(parsed.result)}`);
  return parsed;
}

function wechatide(_category: "project-action" | "runtime", tool: string, args: string[]): any {
  const raw = execFileSync("wechatide", ["-c", wechatideClient, tool, "--project", project, ...args], { cwd: root, encoding: "utf8", timeout: 45_000 });
  return parseToolOutput(raw);
}

const wechatideStatus = parseToolOutput(execFileSync("wechatide", ["-c", wechatideClient, "check_wechatide_status"], { cwd: root, encoding: "utf8", timeout: 45_000 }));
const wechatideVersion = wechatideStatus.result?.skillVersion;
if (typeof wechatideVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(wechatideVersion)) {
  throw new Error("WeChat IDE skill version unavailable for evidence provenance");
}

function pageData(path: string): unknown {
  return wechatide("project-action", "automation_page_action", ["--action", "getData", "--data-path", path]).result.data;
}

function lineCount(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return 0;
  return value.trim().split(/\r?\n/).length;
}

const runtime = wechatide("project-action", "automation_evaluate", [
  "--fn-source",
  `function(){var a=getApp();return {apiBaseUrl:a.globalData.apiBaseUrl,hasSession:Boolean(a.globalData.sessionToken),storedSession:Boolean(wx.getStorageSync(a.globalData.sessionStorageKey)),platform:wx.getDeviceInfo().platform,envVersion:wx.getAccountInfoSync().miniProgram.envVersion,devUserMatches:wx.getStorageSync("cisme.devUserId")===${JSON.stringify(fixture.developmentIdentity.externalUserId)}};}`
]).result.result.result as Record<string, unknown>;
if (runtime.apiBaseUrl !== fixture.origin || runtime.hasSession !== true || runtime.storedSession !== true || runtime.platform !== "devtools" || runtime.envVersion !== "develop" || runtime.devUserMatches !== true) {
  throw new Error(`DevTools authenticated acceptance preflight failed: ${JSON.stringify(runtime)}`);
}
// A disposable database reset invalidates a token left in the IDE from the
// previous fixture. Check the current session against this server before any
// protected route is counted as healthy; never export the token itself.
const liveSession = wechatide("project-action", "automation_evaluate", ["--fn-source",
  `function(){return new Promise(function(resolve){var a=getApp();wx.request({url:${JSON.stringify(fixture.origin)}+"/v1/me",header:{Authorization:"Bearer "+a.globalData.sessionToken},success:function(response){resolve({status:response.statusCode,member:Boolean(response.data&&response.data.id)})},fail:function(){resolve({status:0,member:false})}})})}`
]).result.result.result as { status?: number; member?: boolean };
if (liveSession.status !== 200 || liveSession.member !== true) {
  throw new Error(`DevTools session is not valid in the current disposable acceptance database: HTTP ${liveSession.status ?? 0}`);
}
runtime.liveSessionHttpStatus = liveSession.status;

const opened: Array<{ route: string; query: string; result: string; redirect?: RouteHealth["redirect"] }> = [];
const routeHealth: RouteHealth[] = resumed?.routes ?? [];
if (!resumed) {
  execFileSync(resolve(root, "node_modules/.bin/tsx"), ["scripts/generate-visual-review-pack.ts", reviewId, "--fixture", fixtureSource, "--prepare-only"], { cwd: root, stdio: "inherit", env: { ...process.env, CISME_WECHATIDE_VERSION: wechatideVersion } });
  for (const route of routes) {
    const query = queryFor(route);
    if (isRetiredRedirect(route, query)) {
      // Observe the real entry and automatic switchTab in one runtime call.
      // The community frame belongs only to its own query, never this source.
      const redirect = wechatide("project-action", "automation_evaluate", ["--fn-source",
        `function(){
          var prior=getCurrentPages().slice(-1)[0];
          return new Promise(function(resolve){
            wx.reLaunch({url:${JSON.stringify("/" + route)}, fail:function(){resolve(null)},success:function(){
              var entry=getCurrentPages().slice(-1)[0];
              setTimeout(function(){
                var stack=getCurrentPages(), last=stack[stack.length-1];
                resolve({entered:entry&&entry.route,settled:last&&last.route,stackDepth:stack.length,
                  replaced:entry!==prior&&entry!==last&&last!==prior});
              },1300);
            }});
          });
        }`
      ]).result.result.result;
      const currentPage = wechatide("project-action", "automation_runtime_info", ["--action", "currentPage"]).result.currentPage.path;
      const loading = pageData("loading"), error = pageData("error");
      if (loading !== false || error !== "") throw new Error("Community destination not healthy");
      const row: RouteHealth = { route, query, currentPage, redirect, loading, error, screenshot: null, sha256: null,
        result: "PASS_RETIRED_REDIRECT" };
      verifyRedirect(row);
      opened.push({ route, query, result: "success", redirect });
      routeHealth.push(row);
      console.log(JSON.stringify({ event: "MINIPROGRAM_ROUTE_REDIRECT", route, redirect }));
      continue;
    }
    const openArguments = ["--page", route, ...(query ? ["--query", query] : [])];
    wechatide("project-action", "simulator_open_page", openArguments);
    const screenshot = resolve(reviewRoot, rawPath(route));
    const captured = wechatide("runtime", "simulator_screenshot", ["--path", screenshot, "--wait", "4", "--optimize=false"]).result;
    // Match the existing evidence gate before a low-resolution frame can enter
    // the current acceptance index. Change the IDE display scale; never upscale.
    if (!(captured.imageWidth >= 320 && captured.imageHeight >= 480)) {
      throw new Error(`Native capture resolution too small (${captured.imageWidth}x${captured.imageHeight}); increase the IDE simulator display scale and capture again.`);
    }
    // Sample each screenshot separately. A resumed review must keep the old
    // measurements even when the current simulator uses a different viewport.
    const info = wechatide("project-action", "automation_evaluate", ["--fn-source",
      `function(){
        var pages=getCurrentPages(),page=pages[pages.length-1];
        if (!page || typeof wx.getWindowInfo !== "function") return null;
        try {
          var w=wx.getWindowInfo();
          return {route:page.route,windowWidth:w.windowWidth,windowHeight:w.windowHeight};
        } catch (_) { return null; }
      }`
    ]).result.result.result as { route?: string; windowWidth?: number; windowHeight?: number } | null;
    if (info?.route && info.route !== route) throw new Error(`Viewport sample route changed for ${route}`);
    const windowInfo = info?.route === route && typeof info.windowWidth === "number" && typeof info.windowHeight === "number"
      && Number.isSafeInteger(info.windowWidth) && Number.isSafeInteger(info.windowHeight)
      && info.windowWidth > 0 && info.windowHeight > 0
      ? { source: "wx.getWindowInfo" as const, windowWidth: info.windowWidth, windowHeight: info.windowHeight }
      : undefined;
    const current = wechatide("project-action", "automation_runtime_info", ["--action", "currentPage"]).result.currentPage as { path?: string };
    const loadingValue = pageData("loading");
    const errorValue = pageData("error");
    const loading = typeof loadingValue === "boolean" ? loadingValue : "not_exposed";
    const error = typeof errorValue === "string" ? errorValue : "";
    // This fixture deliberately has no payment provider. Verify the guarded
    // finance state instead of enabling money just to produce a clean frame.
    const guardedFinance = route === "pages/management-finance/index"
      && error === "当前环境没有开放资金核对。"
      && pageData("moneyEnabled") === false
      && JSON.stringify(pageData("sections")) === "[]"
      && wechatide("project-action", "automation_evaluate", ["--fn-source",
        "function(){var p=getCurrentPages();return p[p.length-1].data.authority===null;}"]
      ).result.result.result === true;
    const retiredEditorial = route === "pages/post/index"
      && query === "id=brand-scalp-ritual"
      && error === "该内容尚未完成展示授权，请返回社区查看其他内容。"
      && pageData("errorKind") === "missing"
      // getData serializes a null page field as {}. Check the actual runtime
      // value, as for the guarded finance page's null authority.
      && wechatide("project-action", "automation_evaluate", ["--fn-source",
        "function(){var pages=getCurrentPages();return pages[pages.length-1].data.item===null;}"]
      ).result.result.result === true;
    if (current.path !== route || loading === true || (error.trim() && !guardedFinance && !retiredEditorial)) {
      throw new Error(`Route health failed for ${route}: ${JSON.stringify({ current: current.path, loading, error })}`);
    }
    opened.push({ route, query, result: "success" });
    const result = guardedFinance ? "PASS_EXPECTED_MONEY_DISABLED" : retiredEditorial ? "PASS_EXPECTED_EDITORIAL_RETIRED" : "PASS_LOCAL_SYNTHETIC";
    const frame = await readFrame(review, route);
    if (captured.imageWidth !== frame.widthPx || captured.imageHeight !== frame.heightPx) throw new Error("Capture dimensions changed");
    routeHealth.push({ route, query, currentPage: current.path, loading, error, screenshot: frame.path, sha256: frame.sha256, result,
      ...(windowInfo ? { windowInfo } : {}) });
    console.log(JSON.stringify({ event: "MINIPROGRAM_ROUTE_HEALTH", route, query, result }));
  }
  execFileSync(resolve(root, "node_modules/.bin/tsx"), ["scripts/generate-visual-review-pack.ts", reviewId, "--fixture", fixtureSource, "--prepare-only"], { cwd: root, stdio: "inherit", env: { ...process.env, CISME_WECHATIDE_VERSION: wechatideVersion } });
}
const consoleFilter = "grep -Ein 'error|uncaught|exception|fail'";
const networkFilter = "grep -Ein 'fail|error|ECONN|ERR_|status[^0-9]*(0|4[0-9]{2}|5[0-9]{2})'";
const consoleResult = wechatide("runtime", "get_simulator_console", ["--command", consoleFilter]).result;
const networkResult = wechatide("runtime", "get_simulator_network", ["--command", networkFilter]).result;
const consoleMatches = lineCount(consoleResult);
const networkMatches = lineCount(networkResult);
if (consoleMatches || networkMatches) throw new Error(`Bounded runtime filters found matches: console=${consoleMatches}, network=${networkMatches}`);

if (!resumed) {
  const verifiedAt = new Date().toISOString();
  await Promise.all([
    writeFile(compilePath, JSON.stringify({
      schemaVersion: 1,
      sourceSha256: inspection.actual.sourceSha256,
      tool: `wechatide ${wechatideVersion} simulator_open_page and wx.reLaunch for retired redirects`,
      project,
      routeCount: routes.length,
      routes: opened,
      verifiedAt,
      result: "PASS_LOCAL_SYNTHETIC",
      qualification: "All route opens used the query recorded here after authenticated local API/session preflight; this is not physical-device acceptance."
    }, null, 2) + "\n"),
    writeFile(consolePath, JSON.stringify({
      schemaVersion: 1,
      sourceSha256: inspection.actual.sourceSha256,
      tool: `wechatide ${wechatideVersion} get_simulator_console`,
      filter: consoleFilter,
      matches: consoleMatches,
      verifiedAt,
      result: "PASS_BOUNDED_FILTER",
      qualification: "The bounded post-route-open filter had no matches; this does not prove the complete historical console buffer is empty."
    }, null, 2) + "\n"),
    writeFile(networkPath, JSON.stringify({
      schemaVersion: 1,
      sourceSha256: inspection.actual.sourceSha256,
      tool: `wechatide ${wechatideVersion} get_simulator_network`,
      filter: networkFilter,
      matches: networkMatches,
      verifiedAt,
      result: "PASS_BOUNDED_FILTER",
      qualification: "The bounded post-route-open filter had no matches; this is not a structured HAR or staging-network proof."
    }, null, 2) + "\n"),
  ]);
  await atomicJson(routeHealthPath, {
    schemaVersion: 2, reviewId, sourceSha256: review.sourceSha256, fixtureSha256: review.fixtureSha256, verifiedAt,
    environment: { origin: fixture.origin, database: fixture.database, runtime },
    routes: routeHealth, result: `PASS_LOCAL_SYNTHETIC_${routeHealth.length}_OF_${routes.length}`,
    checksums: {
      compile: digest(await readFile(compilePath)), console: digest(await readFile(consolePath)),
      network: digest(await readFile(networkPath))
    },
    exclusions: ["production data", "real payment", "formal upload", "physical-device acceptance"]
  });
  await verifyHealth(review);
}

const routesCsvPath = resolve(reviewRoot, "routes.csv");
const routesCsv = (await readFile(routesCsvPath, "utf8"))
  .replaceAll("REDIRECT_PENDING", "REDIRECT_VERIFIED_NO_SOURCE_FRAME")
  .replaceAll("CAPTURED_NOT_VISUALLY_ACCEPTED", "HEALTHY_RUNTIME_FRAME_CAPTURED_REVIEW_OPEN")
  .replaceAll("Route-specific authenticated/default frame captured after health preflight; interaction and responsive matrices still require review", "API/session/runtime health passed; visual interaction and responsive matrices remain open");
await writeFile(routesCsvPath, routesCsv);

const sourceManifestPath = resolve(reviewRoot, "source-manifest.json");
const sourceManifest = JSON.parse(await readFile(sourceManifestPath, "utf8"));
sourceManifest.capture.runtimeHealthyRoutes = routeHealth.filter(row => row.result === "PASS_LOCAL_SYNTHETIC").length;
sourceManifest.capture.runtimeGuardedRoutes = routeHealth.filter(row => row.result.startsWith("PASS_EXPECTED_")).length;
sourceManifest.capture.runtimeRedirects = routeHealth.filter(row => row.redirect).length;
sourceManifest.capture.runtimeHealthEvidence = basename(routeHealthPath);
sourceManifest.capture.result = "AUTHENTICATED_HEALTHY_NATIVE_BASELINE_CAPTURED_VISUAL_ACCEPTANCE_BLOCKED";
await writeFile(sourceManifestPath, JSON.stringify(sourceManifest, null, 2) + "\n");

const rawScreenshots = routeHealth.flatMap(row => row.screenshot ? [resolve(reviewRoot, row.screenshot)] : []);
execFileSync("magick", ["montage", "-font", "/System/Library/Fonts/HelveticaNeue.ttc", ...rawScreenshots, "-thumbnail", "181x392", "-tile", "5x", "-geometry", "+4+4", resolve(reviewRoot, "contact-sheets/healthy-routes.png")]);

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => {
    const absolute = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(absolute) : [absolute];
  }))).flat();
}
// A resumed capture keeps the original timestamps, outcomes and bounded logs.
await writeCandidate(review, base, "verified");

const artifactFiles = (await filesUnder(reviewRoot)).filter((file) => basename(file) !== "SHA256SUMS").sort((a, b) => a.localeCompare(b));
const sums: string[] = [];
for (const file of artifactFiles) sums.push(`${createHash("sha256").update(await readFile(file)).digest("hex")}  ${relative(reviewRoot, file)}`);
await writeFile(resolve(reviewRoot, "SHA256SUMS"), sums.join("\n") + "\n");
console.log(JSON.stringify({
  event: "CISME_MINIPROGRAM_HEALTHY_REVIEW_CAPTURED",
  reviewId,
  reviewRoot,
  sourceSha256: inspection.actual.sourceSha256,
  routeHealth: `${routeHealth.length}/${routes.length}`,
  consoleMatches,
  networkMatches,
  checksums: sums.length
}, null, 2));
