import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import sharp from "sharp";
import { atomicJson, digest, evidencePaths, rawPath, readFrame, readReviewBase, verifyHealth,
  writeCandidate, type Review, type RouteHealth } from "../../scripts/visual-review-evidence";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const sourceSha256 = "a".repeat(64);
const reviewId = "isolated-test";
const home = "pages/home/index";
const finance = "pages/management-finance/index";
const guest = "docs/evidence/guest.png";
const reference = "docs/evidence/reference.png";
const read = async (file: string) => JSON.parse(await readFile(file, "utf8"));
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cisme-visual-test-")));
  roots.push(root);
  const directory = join(root, "docs/evidence/visual/review-" + reviewId);
  const review: Review = { root, directory, sourceSha256, fixtureSha256: "b".repeat(64),
    queries: new Map([[home, ""], [finance, "tab=1"]]) };
  await mkdir(join(directory, "screenshots/raw"), { recursive: true });
  const original = join(root, "docs/evidence/visual/current-source-acceptance.json");
  const candidate = join(directory, "candidate-acceptance.json");
  const manifest = {
    schemaVersion: 2, packageSourceSha256: sourceSha256, finalResult: "blocked",
    devtools: { packageSourceSha256: sourceSha256, consoleErrors: 1, consoleEvidenceFiles: ["old-console.json"] },
    evidenceIndex: {
      [guest]: { kind: "route_native", route: home, state: "unauthorized", packageSourceSha256: sourceSha256 },
      [reference]: { kind: "route_reference", route: home, state: "default", packageSourceSha256: null },
      "old-console.json": { kind: "devtools_console", packageSourceSha256: sourceSha256 }
    },
    routeCoverage: [
      { route: home, evidenceFiles: [reference, guest], states: [
        { state: "default", evidenceFiles: [reference], applicability: "applicable", result: "blocked" },
        { state: "unauthorized", evidenceFiles: [guest], applicability: "applicable", result: "passed" }
      ] },
      { route: finance, evidenceFiles: [], matrixComplete: false, result: "blocked" }
    ]
  };
  await atomicJson(original, manifest);
  const base = await readReviewBase(review);
  const paths = evidencePaths(review);
  const png = await sharp({ create: { width: 320, height: 480, channels: 3, background: "blue" } }).png().toBuffer();
  const capture = async (route: string) => {
    await writeFile(join(directory, rawPath(route)), png);
    return readFrame(review, route);
  };
  return { root, original, review, base, paths, directory, candidate, manifest, capture };
}

it("preserves the original, unrelated states and all existing links across zero and one new frame", async () => {
  const { review, base, candidate, original, manifest, capture } = await fixture();
  const bytes = await readFile(original);
  await writeCandidate(review, base, []);
  expect(await read(candidate)).toEqual(manifest);
  const frame = await capture(home);
  const path = relative(review.root, join(review.directory, frame.path));
  await writeCandidate(review, base, [frame]);
  const saved = await read(candidate);
  expect(saved.evidenceIndex).toMatchObject(manifest.evidenceIndex);
  expect(saved.evidenceIndex[path]).toMatchObject({ state: "default-entry", sha256: frame.sha256, route: home });
  expect(saved.routeCoverage[0].states.slice(0, 2)).toEqual(manifest.routeCoverage[0]!.states);
  expect(saved.routeCoverage[0].states[2].evidenceFiles).toEqual([path]);
  expect(saved.routeCoverage[1]).toEqual(manifest.routeCoverage[1]);
  expect(saved.devtools).toEqual(manifest.devtools);
  expect(await readFile(original)).toEqual(bytes);
});

it("does not publish a partially verified batch or overwrite a concurrent edit", async () => {
  const { review, base, candidate, capture, original, manifest } = await fixture();
  await writeCandidate(review, base, []);
  const before = await readFile(candidate);
  const frame = await capture(home);
  const changed = { ...await capture(finance), sha256: "c".repeat(64) };
  await expect(writeCandidate(review, base, [frame, changed])).rejects.toThrow("REVIEW_FRAME_MISMATCH");
  expect(await read(original)).toEqual(manifest);
  await atomicJson(original, { ...manifest, findings: ["parallel review"] });
  await expect(writeCandidate(review, base, [frame])).rejects.toThrow("REVIEW_BASE_CHANGED");
  expect(await readFile(candidate)).toEqual(before);
  expect((await read(original)).findings).toEqual(["parallel review"]);
});

async function finished() {
  const f = await fixture();
  const { directory, paths, capture, review } = f;
  const screenshotIndex = [await capture(home), await capture(finance)];
  const routes: RouteHealth[] = screenshotIndex.map(({ route, path, sha256 }) => ({
    route, query: review.queries.get(route)!, currentPage: route, screenshot: path, sha256, loading: false,
    result: route === home ? "PASS_LOCAL_SYNTHETIC" : "PASS_EXPECTED_MONEY_DISABLED",
    error: route === home ? "" : "当前环境没有开放资金核对。"
  }));
  const verifiedAt = "2026-12-28T07:24:22Z";
  const common = { sourceSha256, verifiedAt };
  await atomicJson(join(directory, "source-manifest.json"), {
    reviewId, fixtureSha256: review.fixtureSha256, miniProgram: { sourceSha256 }, screenshotIndex
  });
  await atomicJson(paths.compile, { ...common, routeCount: routes.length, result: "PASS_LOCAL_SYNTHETIC",
    routes: routes.map(({ route, query }) => ({ route, query, result: "success" })) });
  for (const file of [paths.console, paths.network]) await atomicJson(file, { ...common, result: "PASS_BOUNDED_FILTER", matches: 0 });
  const checksums = {
    compile: digest(await readFile(paths.compile)), console: digest(await readFile(paths.console)), network: digest(await readFile(paths.network))
  };
  await atomicJson(paths.health, { ...common, schemaVersion: 2, reviewId, fixtureSha256: review.fixtureSha256,
    routes, checksums, result: "PASS_LOCAL_SYNTHETIC_2_OF_2" });
  return f;
}

it("resumes verified captures without promoting guest or guarded states, retaining prior console findings", async () => {
  const { root, review, paths, base, candidate, directory, original, manifest } = await finished();
  expect(paths.health).toBe(join(directory, "route-runtime-health-aaaaaaaa.json"));
  const health = await readFile(paths.health);
  await writeCandidate(review, base, "verified");
  const next = await read(candidate);
  expect(next.evidenceIndex[guest]).toEqual(manifest.evidenceIndex[guest]);
  expect(next.evidenceIndex[relative(root, join(directory, rawPath(home)))].state).toBe("authenticated-route-success");
  expect(next.evidenceIndex[relative(root, join(directory, rawPath(finance)))].state).toBe("money-disabled");
  expect(next.devtools.consoleEvidenceFiles).toEqual(["old-console.json", relative(root, paths.console)]);
  expect(next.devtools.consoleErrors).toBe(1);
  expect(next.finalResult).toBe("blocked");
  expect(await readFile(paths.health)).toEqual(health);
  expect(await read(original)).toEqual(manifest);
});

it.each(["old-package", "old-fixture", "duplicate", "missing", "query", "route", "failed", "busy", "wrong-guard",
  "digest", "image", "open", "console"])("rejects a mismatched %s before any overwrite", async fault => {
  const { review, paths, base, candidate, directory, original, manifest } = await finished();
  const report = await read(paths.health);
  const row = report.routes[0];
  switch (fault) {
    case "old-package": report.sourceSha256 = sourceSha256.slice(0, 8) + "b".repeat(56); break;
    case "old-fixture": report.fixtureSha256 = "e".repeat(64); break;
    case "duplicate": report.routes[1] = row; break;
    case "missing": report.routes.pop(); break;
    case "query": row.query = "tab=elsewhere"; break;
    case "route": row.currentPage = finance; break;
    case "failed": row.result = "FAILED"; break;
    case "busy": row.loading = true; break;
    case "wrong-guard": row.result = "PASS_EXPECTED_MONEY_DISABLED"; break;
    case "digest": row.sha256 = "0".repeat(64); break;
    case "image": await writeFile(join(directory, row.screenshot), "changed"); break;
    case "open": {
      const log = await read(paths.compile);
      log.routes[0].result = "failed";
      await atomicJson(paths.compile, log);
      report.checksums.compile = digest(await readFile(paths.compile));
      break;
    }
    case "console": await writeFile(paths.console, "{}"); break;
  }
  await atomicJson(paths.health, report);
  await writeFile(candidate, "previous output");
  await expect(verifyHealth(review)).rejects.toThrow();
  await expect(writeCandidate(review, base, "verified")).rejects.toThrow();
  expect(await readFile(candidate, "utf8")).toBe("previous output");
  expect(await read(paths.health)).toEqual(report);
  expect(await read(original)).toEqual(manifest);
});

it("emits a logical viewport only for its verified route and never infers crop or copy from an image", async () => {
  const { root, review, paths, base, candidate, directory } = await finished();
  const report = await read(paths.health);
  report.routes[0].windowInfo = { source: "wx.getWindowInfo", windowWidth: 375, windowHeight: 812 };
  await atomicJson(paths.health, report);
  await writeCandidate(review, base, "verified");
  const saved = await read(candidate);
  const frame = (route: string) => saved.evidenceIndex[relative(root, join(directory, rawPath(route)))];
  expect(frame(home)).toMatchObject({ widthPx: 320, heightPx: 480, viewport: "375x812", fixtureSha256: review.fixtureSha256 });
  expect(frame(finance)).not.toHaveProperty("viewport");
  expect(frame(finance).fixtureSha256).toBe(review.fixtureSha256);
  for (const route of [home, finance]) {
    expect(frame(route)).not.toHaveProperty("crop");
    expect(frame(route)).not.toHaveProperty("copySha256");
  }
  expect(saved.finalResult).toBe("blocked");
});

it.each([
  { source: "image", windowWidth: 320, windowHeight: 480 },
  { source: "wx.getWindowInfo", windowWidth: 0, windowHeight: 812 },
  { source: "wx.getWindowInfo", windowWidth: 375, windowHeight: "812" }
])("rejects invalid window measurements without replacing the previous candidate", async info => {
  const { review, base, paths, candidate } = await finished();
  const report = await read(paths.health);
  report.routes[0].windowInfo = info;
  await atomicJson(paths.health, report);
  await writeFile(candidate, "prior");
  await expect(writeCandidate(review, base, "verified")).rejects.toThrow("REVIEW_WINDOW_INFO_INVALID");
  expect(await readFile(candidate, "utf8")).toBe("prior");
});

it("checks the actual fixture before binding an unreviewed raw capture", async () => {
  const { review, base, capture, directory, candidate, root } = await fixture();
  const file = join(directory, "acceptance-fixture.json");
  const path = relative(root, join(directory, rawPath(home)));
  const raw = await capture(home);
  await writeCandidate(review, base, [raw]);
  const entry = (await read(candidate)).evidenceIndex[path];
  expect(entry).not.toHaveProperty("viewport");
  expect(entry).not.toHaveProperty("fixtureSha256");
  const content = Buffer.from('{"synthetic":true}\n');
  await writeFile(file, content);
  review.fixtureSha256 = digest(content);
  await writeCandidate(review, base, [raw]);
  expect((await read(candidate)).evidenceIndex[path].fixtureSha256).toBe(digest(content));
  const previous = await readFile(candidate);
  await writeFile(file, "{}");
  await expect(writeCandidate(review, base, [raw])).rejects.toThrow("REVIEW_FIXTURE_MISMATCH");
  expect(await readFile(candidate)).toEqual(previous);
});

it("requires both redirect events, never imports the destination image and leaves the three retired routes blocked", async () => {
  const { review, paths, base, candidate, directory } = await finished();
  const report = await read(paths.health), compile = await read(paths.compile);
  const original = await read(base.path);
  const retired = ["task", "submit", "progress"].map(name => `pages/${name}/index`);
  const target = "pages/community/index";
  for (const route of retired) {
    review.queries.set(route, "");
    const redirect = { entered: route, settled: target, stackDepth: 1, replaced: true };
    report.routes.push({ route, query: "", currentPage: target, redirect, screenshot: null, sha256: null,
      loading: false, error: "", result: "PASS_RETIRED_REDIRECT" });
    compile.routes.push({ route, query: "", result: "success", redirect });
    original.routeCoverage.push({ route, matrixComplete: false, result: "blocked", evidenceFiles: [] });
  }
  await atomicJson(base.path, original);
  const fresh = await readReviewBase(review);
  report.result = "PASS_LOCAL_SYNTHETIC_5_OF_5";
  compile.routeCount = 5;
  await atomicJson(paths.compile, compile);
  report.checksums.compile = digest(await readFile(paths.compile));
  await atomicJson(paths.health, report);
  await writeCandidate(review, fresh, "verified");
  const saved = await read(candidate);
  expect(saved.routeCoverage.slice(2)).toEqual(original.routeCoverage.slice(2));
  expect(saved.finalResult).toBe("blocked");
  expect(Object.values(saved.evidenceIndex).filter((entry: any) => retired.includes(entry.route))).toEqual([]);
  const prior = await readFile(candidate);
  for (const invalid of [
    { redirect: null }, { redirect: { ...report.routes[2].redirect, entered: target } },
    { redirect: { ...report.routes[2].redirect, settled: home } }, { query: "id=x" },
    { redirect: { ...report.routes[2].redirect, replaced: false } }, { currentPage: home }, { loading: true },
    { screenshot: rawPath(home) }, { result: "PASS_LOCAL_SYNTHETIC" }
  ]) {
    const changed = structuredClone(report);
    Object.assign(changed.routes[2], invalid);
    await atomicJson(paths.health, changed);
    await expect(writeCandidate(review, fresh, "verified")).rejects.toThrow();
    expect(await readFile(candidate)).toEqual(prior);
  }
  await atomicJson(paths.health, report);
  await writeFile(join(directory, rawPath(retired[0]!)), "not a source frame");
  await expect(verifyHealth(review)).rejects.toThrow("REVIEW_REDIRECT_FRAME_INVALID");
});

it("still requires real source frames for nonempty queries and every unrelated route", async () => {
  const { isRetiredRedirect } = await import("../../scripts/visual-review-evidence");
  expect(isRetiredRedirect("pages/task/index", "from=community")).toBe(false);
  expect(isRetiredRedirect("pages/progress/index", undefined)).toBe(false);
  expect(isRetiredRedirect("pages/submit/index", " ")).toBe(false);
  expect(isRetiredRedirect("pages/task/index/extra", "")).toBe(false);
  expect(isRetiredRedirect(home, "")).toBe(false);
});
