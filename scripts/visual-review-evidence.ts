import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import sharp from "sharp";

export const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const rawPath = (route: string) => `screenshots/raw/${route.replaceAll("/", "__")}.png`;
export interface Review {
  root: string;
  directory: string;
  sourceSha256: string;
  fixtureSha256: string | null;
  queries: Map<string, string>;
}
export interface Frame {
  route: string;
  path: string;
  sha256: string;
  bytes: number;
  widthPx: number;
  heightPx: number;
  capturedAt: string;
}
export interface RouteHealth {
  route: string;
  query: string;
  currentPage: string;
  windowInfo?: { source: "wx.getWindowInfo"; windowWidth: number; windowHeight: number };
  loading: boolean | "not_exposed";
  error: string;
  screenshot: string | null;
  sha256: string | null;
  redirect?: { entered: string; settled: string; stackDepth: number; replaced: boolean };
  result: "PASS_RETIRED_REDIRECT" | "PASS_LOCAL_SYNTHETIC" | "PASS_EXPECTED_MONEY_DISABLED" | "PASS_EXPECTED_EDITORIAL_RETIRED";
}

export function isRetiredRedirect(route: string, query: string | undefined) {
  return query === "" && ["pages/task/index", "pages/submit/index", "pages/progress/index"].includes(route);
}

export function verifyRedirect(row: RouteHealth) {
  check(isRetiredRedirect(row.route, row.query) && row.result === "PASS_RETIRED_REDIRECT"
    && row.redirect?.entered === row.route && row.redirect.settled === "pages/community/index"
    && row.redirect.stackDepth === 1 && row.redirect.replaced === true && row.currentPage === row.redirect.settled
    && row.screenshot === null && row.sha256 === null && row.windowInfo === undefined
    && row.loading === false && row.error === "", "REVIEW_REDIRECT_INVALID");
}

export function evidencePaths(review: Review) {
  const prefix = review.sourceSha256.slice(0, 8);
  return {
    compile: join(review.directory, `devtools-${prefix}-compile-open.json`),
    console: join(review.directory, `devtools-${prefix}-console-filter.json`),
    network: join(review.directory, `devtools-${prefix}-network-filter.json`),
    health: join(review.directory, `route-runtime-health-${prefix}.json`)
  };
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Never replace the live acceptance manifest, or files already referenced by it.
export async function readReviewBase(review: Review) {
  const path = join(review.root, "docs/evidence/visual/current-source-acceptance.json");
  const source = await readFile(path);
  const manifest = JSON.parse(source.toString()) as {
    schemaVersion: number;
    packageSourceSha256: string;
    finalResult: string;
    evidenceIndex: Record<string, Record<string, unknown>>;
    devtools: null | Record<string, unknown>;
    routeCoverage: Array<{ route: string; matrixComplete: boolean; result: string; evidenceFiles: string[];
      states?: Array<{ state: string; result: string; evidenceFiles: string[]; applicability: string }> }>;
  };
  check(manifest.schemaVersion === 2 && manifest.packageSourceSha256 === review.sourceSha256, "REVIEW_PACKAGE_MISMATCH");
  check(Object.keys(manifest.evidenceIndex).every(file => !resolve(review.root, file).startsWith(review.directory + sep)),
    "REVIEW_DIRECTORY_ALREADY_REFERENCED");
  const prior = join(review.directory, "source-manifest.json");
  if (await present(prior)) {
    const stored = JSON.parse(await readFile(prior, "utf8"));
    check(stored.miniProgram?.sourceSha256 === review.sourceSha256 &&
      stored.fixtureSha256 === review.fixtureSha256 && `review-${stored.reviewId}` === basename(review.directory), "REVIEW_DIRECTORY_BINDING_CHANGED");
  }
  return { manifest, path, sha256: digest(source) };
}

export async function readFrame(review: Review, route: string): Promise<Frame> {
  const path = rawPath(route);
  const file = resolve(review.directory, path);
  check(review.queries.has(route) && file.startsWith(review.directory + sep) && await realpath(file) === file, "REVIEW_FRAME_PATH_INVALID");
  const before = await lstat(file);
  check(before.isFile() && before.nlink === 1, "REVIEW_FRAME_NOT_INDEPENDENT");
  const content = await readFile(file);
  const after = await lstat(file);
  check(before.ino === after.ino && before.ctimeMs === after.ctimeMs && content.length === before.size, "REVIEW_FRAME_CHANGED");
  const image = sharp(content, { failOn: "warning" });
  const { format, width, height } = await image.metadata();
  check(format === "png" && width >= 320 && height >= 480, "REVIEW_FRAME_DIMENSIONS_OR_FORMAT_INVALID");
  await image.raw().toBuffer(); // Reject a truncated body even if its header survived.
  return { route, path, sha256: digest(content), bytes: content.length, widthPx: width, heightPx: height, capturedAt: before.mtime.toISOString() };
}

function observedState(row: RouteHealth) {
  if (row.result === "PASS_LOCAL_SYNTHETIC" && row.error === "") return "authenticated-route-success";
  if (row.result === "PASS_EXPECTED_MONEY_DISABLED" && row.route === "pages/management-finance/index"
    && row.error === "当前环境没有开放资金核对。") return "money-disabled";
  if (row.result === "PASS_EXPECTED_EDITORIAL_RETIRED" && row.route === "pages/post/index"
    && row.query === "id=brand-scalp-ritual" && row.error === "该内容尚未完成展示授权，请返回社区查看其他内容。") return "editorial-retired";
  throw new Error("REVIEW_ROUTE_OUTCOME_INVALID");
}

export async function verifyFrames(review: Review, frames: Frame[]) {
  const seen = new Set<string>();
  for (const frame of frames) {
    check(!isRetiredRedirect(frame.route, review.queries.get(frame.route)), "REVIEW_REDIRECT_FRAME_INVALID");
    check(!seen.has(frame.route), "REVIEW_DUPLICATE_FRAME");
    seen.add(frame.route);
    const actual = await readFrame(review, frame.route);
    check(actual.path === frame.path && actual.sha256 === frame.sha256 && actual.bytes === frame.bytes &&
      actual.widthPx === frame.widthPx && actual.heightPx === frame.heightPx && actual.capturedAt === frame.capturedAt,
      "REVIEW_FRAME_MISMATCH");
  }
}

export async function verifyHealth(review: Review) {
  const paths = evidencePaths(review);
  const report = JSON.parse(await readFile(paths.health, "utf8"));
  const source = JSON.parse(await readFile(join(review.directory, "source-manifest.json"), "utf8"));
  const size = review.queries.size;
  const frameCount = [...review.queries].filter(([route, query]) => !isRetiredRedirect(route, query)).length;
  check(size && report.schemaVersion === 2 && report.sourceSha256 === review.sourceSha256 &&
    source.miniProgram?.sourceSha256 === review.sourceSha256 && `review-${source.reviewId}` === basename(review.directory) &&
    report.reviewId === source.reviewId && Boolean(review.fixtureSha256) && report.fixtureSha256 === review.fixtureSha256 &&
    source.fixtureSha256 === review.fixtureSha256 && report.result === `PASS_LOCAL_SYNTHETIC_${size}_OF_${size}` &&
    Array.isArray(source.screenshotIndex) && source.screenshotIndex.length === frameCount &&
    Array.isArray(report.routes) && report.routes.length === size, "REVIEW_HEALTH_BINDING_INVALID");

  const frames: Frame[] = source.screenshotIndex;
  const routes: RouteHealth[] = report.routes;
  const byRoute = new Map(frames.map(frame => [frame.route, frame]));
  const states = new Map<string, string>();
  const viewports = new Map<string, string>();
  for (const row of routes) {
    const frame = byRoute.get(row.route);
    check(!states.has(row.route) && review.queries.has(row.route) && review.queries.get(row.route) === row.query,
      "REVIEW_ROUTE_HEALTH_INVALID");
    if (isRetiredRedirect(row.route, row.query)) {
      verifyRedirect(row);
      check(!frame && !await present(join(review.directory, rawPath(row.route))), "REVIEW_REDIRECT_FRAME_INVALID");
      states.set(row.route, "redirect-only");
      continue;
    }
    check(frame && row.redirect === undefined && row.currentPage === row.route && (row.loading === false || row.loading === "not_exposed") &&
      row.screenshot === rawPath(row.route) && frame.path === row.screenshot && frame.sha256 === row.sha256,
      "REVIEW_ROUTE_HEALTH_INVALID");
    // Logical window size belongs to this route and capture, not the bitmap
    // or the simulator that happens to be open when a run is resumed.
    if (row.windowInfo !== undefined) {
      const info = row.windowInfo;
      check(info?.source === "wx.getWindowInfo"
        && Number.isSafeInteger(info.windowWidth) && info.windowWidth > 0
        && Number.isSafeInteger(info.windowHeight) && info.windowHeight > 0, "REVIEW_WINDOW_INFO_INVALID");
      viewports.set(row.route, `${info.windowWidth}x${info.windowHeight}`);
    }
    states.set(row.route, observedState(row));
  }
  for (const kind of ["compile", "console", "network"] as const) {
    const content = await readFile(paths[kind]);
    const log = JSON.parse(content.toString());
    check(report.checksums?.[kind] === digest(content) && log.sourceSha256 === review.sourceSha256 &&
      log.verifiedAt === report.verifiedAt && typeof log.verifiedAt === "string" && Number.isFinite(Date.parse(log.verifiedAt)), "REVIEW_LOG_BINDING_INVALID");
    if (kind === "compile") {
      check(log.result === "PASS_LOCAL_SYNTHETIC" && log.routeCount === size && Array.isArray(log.routes) &&
        log.routes.length === size && routes.every(({ route, query }, index) => {
          const opened = log.routes[index];
          return opened?.route === route && opened.query === query && opened.result === "success"
            && JSON.stringify(opened.redirect) === JSON.stringify(routes[index]?.redirect);
        }), "REVIEW_ROUTE_OPEN_FAILED");
    } else check(log.result === "PASS_BOUNDED_FILTER" && log.matches === 0, "REVIEW_FILTER_NOT_CLEAN");
  }
  await verifyFrames(review, frames);
  return { frames, routes, states, viewports };
}

export async function atomicJson(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function writeCandidate(review: Review, base: Awaited<ReturnType<typeof readReviewBase>>, input: Frame[] | "verified") {
  const manifest = structuredClone(base.manifest);
  const verified = input === "verified" ? await verifyHealth(review) : null;
  const frames = input === "verified" ? verified!.frames : input;
  if (!verified) await verifyFrames(review, frames);
  const fixture = join(review.directory, "acceptance-fixture.json");
  const hasFixture = await present(fixture);
  if (hasFixture) {
    const stat = await lstat(fixture);
    check(stat.isFile() && stat.nlink === 1 && await realpath(fixture) === fixture
      && digest(await readFile(fixture)) === review.fixtureSha256, "REVIEW_FIXTURE_MISMATCH");
  }
  const fixtureSha256 = verified || hasFixture ? review.fixtureSha256 : null;
  check(fixtureSha256 === null || /^[a-f0-9]{64}$/.test(fixtureSha256), "REVIEW_FIXTURE_MISMATCH");
  for (const frame of frames) {
    const path = relative(review.root, join(review.directory, frame.path));
    const state = verified?.states.get(frame.route) ?? "default-entry";
    const matches = manifest.routeCoverage.filter(entry => entry.route === frame.route);
    check(matches.length === 1 && !manifest.evidenceIndex[path], "REVIEW_ROUTE_OR_PATH_CONFLICT");
    const entry = matches[0]!;
    const { route, sha256, bytes, widthPx, heightPx } = frame;
    const viewport = verified?.viewports.get(route);
    manifest.evidenceIndex[path] = { route, sha256, bytes, widthPx, heightPx, state, kind: "route_native",
      mimeType: "image/png", packageSourceSha256: review.sourceSha256,
      ...(viewport ? { viewport } : {}), ...(fixtureSha256 ? { fixtureSha256 } : {}) };
    entry.evidenceFiles.push(path);
    if (entry.states?.length) {
      // Preserve existing state references and outcomes. A supplemental capture
      // is not the reviewed "default", an error replay, or a substitute for either.
      const slot = entry.states.find(s => s.state === state);
      if (slot) slot.evidenceFiles.push(path);
      else entry.states.push({ state, applicability: "applicable", result: "blocked", evidenceFiles: [path] });
    }
    entry.result = "blocked";
    entry.matrixComplete = false;
  }
  if (verified) {
    for (const row of verified.routes.filter(row => row.redirect)) {
      const matches = manifest.routeCoverage.filter(entry => entry.route === row.route);
      check(matches.length === 1, "REVIEW_ROUTE_OR_PATH_CONFLICT");
      matches[0]!.matrixComplete = false;
      matches[0]!.result = "blocked";
    }
    const paths = evidencePaths(review);
    const tools = manifest.devtools ??= { packageSourceSha256: review.sourceSha256, compileErrors: 0,
      consoleErrors: 0, networkFailures: 0, environment: "local_devtools_synthetic_nonproduction" };
    check(tools.packageSourceSha256 === review.sourceSha256, "REVIEW_DEVTOOLS_PACKAGE_MISMATCH");
    for (const [file, kind, key] of [
      [paths.compile, "devtools_compile", "compileEvidenceFiles"], [paths.console, "devtools_console", "consoleEvidenceFiles"],
      [paths.network, "devtools_network", "networkEvidenceFiles"], [paths.health, "devtools_route_runtime_health", "routeRuntimeHealthFiles"]
    ] as const) {
      const path = relative(review.root, file);
      const content = await readFile(file);
      manifest.evidenceIndex[path] = { sha256: digest(content), bytes: content.length,
        mimeType: "application/json", kind, packageSourceSha256: review.sourceSha256 };
      const existing = tools[key] ?? [];
      check(Array.isArray(existing), "REVIEW_DEVTOOLS_LIST_INVALID");
      tools[key] = [...existing, path];
    }
  }
  if (frames.length || verified) manifest.finalResult = "blocked";
  check(digest(await readFile(base.path)) === base.sha256, "REVIEW_BASE_CHANGED");
  await atomicJson(join(review.directory, "candidate-acceptance.json"), manifest);
}
