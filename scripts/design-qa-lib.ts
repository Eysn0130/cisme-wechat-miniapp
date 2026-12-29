import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import sharp from "sharp";
import { relative, resolve, sep } from "node:path";
import { crc32 } from "node:zlib";
import { inspectMiniProgramPackage } from "./miniprogram-package-lib";

type Result = "passed" | "blocked";
type DevicePlatform = "ios" | "android";
type DeviceResult = Result | "failed" | "waived" | "not_tested";
type DeviceStatus = Record<DevicePlatform, DeviceResult | "invalid">;

interface DesignQaManifest {
  schemaVersion: number;
  packageSourceSha256: string;
  finalResult: Result;
  evidenceIndex: Record<string, EvidenceDescriptor>;
  devtools: null | {
    packageSourceSha256: string;
    compileErrors: number;
    consoleErrors: number | null;
    networkFailures: number | null;
    compileEvidenceFiles: string[];
    consoleEvidenceFiles: string[];
    networkEvidenceFiles: string[];
    routeRuntimeHealthFiles?: string[];
  };
  routeCoverage: Array<{
    route: string;
    matrixComplete: boolean;
    result: Result;
    evidenceFiles: string[];
    states?: Array<{
      state: string;
      applicability: "applicable" | "not_applicable";
      result: Result;
      reason?: string;
      evidenceFiles: string[];
    }>;
  }>;
  devices?: Array<{
    platform: DevicePlatform;
    result: DeviceResult;
    packageSourceSha256?: string | null;
    evidenceFiles: string[];
    ownerWaiver?: {
      authority: "project_owner";
      scope: "android_physical_device";
      packageSourceSha256: string;
      decisionDate: string;
      question: string;
      answer: string;
    };
  }>;
  findings: Array<{
    id: string;
    severity: "P0" | "P1" | "P2";
    status: "open" | "blocked" | "fixed";
  }>;
}

type EvidenceKind =
  | "devtools_compile"
  | "devtools_console"
  | "devtools_network"
  | "devtools_route_runtime_health"
  | "route_reference"
  | "route_native"
  | "route_comparison"
  | "device_ios"
  | "device_android";

interface EvidenceDescriptor {
  sha256: string;
  bytes: number;
  mimeType: "image/png" | "image/jpeg" | "application/json";
  widthPx?: number;
  heightPx?: number;
  kind: EvidenceKind;
  packageSourceSha256: string | null;
  route?: string;
  state?: string;
  viewport?: string;
  fixtureSha256?: string;
  copySha256?: string;
  crop?: "full" | [number, number, number, number];
  platform?: "ios" | "android";
  deviceModel?: string;
  osVersion?: string;
  hardware?: boolean;
  sharedState?: { sourcePath: string; sourceSha256: string; reason: string };
}

const requiredRouteStates = [
  "default",
  "loading",
  "empty",
  "error",
  "unauthorized",
  "long-copy",
  "keyboard",
  "modal",
  "scroll-bottom",
  "back-restore"
] as const;

function detectMimeType(content: Buffer): EvidenceDescriptor["mimeType"] | null {
  if (content.length >= 8 && content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (content.length >= 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return "image/jpeg";
  try { JSON.parse(content.toString("utf8")); return "application/json"; } catch { return null; }
}

function imageDimensions(content: Buffer, mimeType: EvidenceDescriptor["mimeType"]): { width: number; height: number } | null {
  if (mimeType === "image/png" && content.length >= 24) {
    return { width: content.readUInt32BE(16), height: content.readUInt32BE(20) };
  }
  if (mimeType === "image/jpeg") {
    let offset = 2;
    while (offset + 8 < content.length) {
      if (content[offset] !== 0xff) { offset += 1; continue; }
      const marker = content[offset + 1];
      if (marker === undefined) return null;
      const length = content.readUInt16BE(offset + 2);
      if (length < 2) return null;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { width: content.readUInt16BE(offset + 7), height: content.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

function imageStructureValid(content: Buffer, mimeType: EvidenceDescriptor["mimeType"]): boolean {
  if (mimeType === "image/png") {
    let offset = 8;
    let chunks = 0;
    let hasHeader = false;
    let hasData = false;
    let hasEnd = false;
    while (offset + 12 <= content.length) {
      const length = content.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > content.length) return false;
      const type = content.subarray(offset + 4, offset + 8).toString("ascii");
      const payload = content.subarray(offset + 8, offset + 8 + length);
      const expectedCrc = content.readUInt32BE(offset + 8 + length);
      if (crc32(content.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) return false;
      chunks += 1;
      if (chunks === 1) hasHeader = type === "IHDR" && length === 13;
      if (type === "IDAT" && length > 0) hasData = true;
      if (type === "IEND") {
        hasEnd = length === 0 && end === content.length;
        offset = end;
        break;
      }
      if (type === "IHDR" && payload.length !== 13) return false;
      offset = end;
    }
    return hasHeader && hasData && hasEnd && offset === content.length;
  }
  if (mimeType === "image/jpeg") {
    return content.length >= 128
      && content[0] === 0xff
      && content[1] === 0xd8
      && content[content.length - 2] === 0xff
      && content[content.length - 1] === 0xd9
      && content.includes(Buffer.from([0xff, 0xda]));
  }
  return mimeType === "application/json";
}

// Hash the full decoded RGBA buffer, even when two files claim the same digest.
// Return only the key to avoid retaining raw bitmaps in the validation queue.
async function pixelKey(content: Buffer, width: number, height: number): Promise<string | null> {
  try {
    const pixels = await sharp(content, { failOn: "warning", limitInputPixels: 24_000_000 })
      .ensureAlpha().raw().toBuffer();
    return `${width}x${height}:${createHash("sha256").update(pixels).digest("hex")}`;
  } catch {
    return null;
  }
}

async function evidenceFileErrors(
  root: string,
  paths: string[],
  index: Record<string, EvidenceDescriptor>,
  currentSourceSha256: string
): Promise<string[]> {
  const diagnostics: string[][] = [];
  // Keep canonical paths, file identity, collision attribution and diagnostics in
  // manifest order. Overlap only the expensive decoding with the next file reads.
  const pending: Array<{ pixels: number; key: Promise<string | null>; record(key: string | null): void }> = [];
  let inFlightPixels = 0;
  async function commitFirst() {
    const job = pending.shift()!;
    job.record(await job.key);
    inFlightPixels -= job.pixels;
  }
  const canonicalRoot = await realpath(root);
  const roles = new Map<string, EvidenceKind>();
  const captures = new Map<string, Map<string, EvidenceDescriptor>>();
  const fileIds = new Set<string>();
  const visualKinds = new Set<EvidenceKind>(["route_native", "route_reference", "route_comparison", "device_ios", "device_android"]);
  const seen = new Set<string>();
  for (const relativePath of paths) {
    const errors: string[] = [];
    diagnostics.push(errors);
    if (typeof relativePath !== "string" || !relativePath.trim()) {
      errors.push("DESIGN_QA_EVIDENCE_PATH_INVALID");
      continue;
    }
    const absolute = resolve(canonicalRoot, relativePath);
    if (!absolute.startsWith(`${canonicalRoot}${sep}`)) {
      errors.push(`DESIGN_QA_EVIDENCE_PATH_OUTSIDE_REPOSITORY:${relativePath}`);
      continue;
    }
    if (seen.has(absolute) || relative(canonicalRoot, absolute) !== relativePath) {
      errors.push(`DESIGN_QA_EVIDENCE_REUSED:${relativePath}`);
      continue;
    }
    seen.add(absolute);
    const descriptor = index[relativePath];
    if (!descriptor) {
      errors.push(`DESIGN_QA_EVIDENCE_METADATA_MISSING:${relativePath}`);
      continue;
    }
    try {
      // Resolve the repository itself once (macOS /var can be an alias).
      // A linked parent must not allow reading a file outside the repository.
      if (await realpath(absolute) !== absolute) {
        errors.push(`DESIGN_QA_EVIDENCE_PATH_OUTSIDE_REPOSITORY:${relativePath}`);
        continue;
      }
      const before = await lstat(absolute, { bigint: true });
      const fileId = `${before.dev}:${before.ino}`;
      if (!before.isFile() || before.nlink !== 1n || fileIds.has(fileId)) {
        errors.push(`DESIGN_QA_EVIDENCE_NOT_INDEPENDENT:${relativePath}`);
        continue;
      }
      fileIds.add(fileId);
      const content = await readFile(absolute);
      const after = await lstat(absolute, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs
          || before.size !== BigInt(content.length) || await realpath(absolute) !== absolute) {
        errors.push(`DESIGN_QA_EVIDENCE_CHANGED:${relativePath}`);
        continue;
      }
      const actualSha256 = createHash("sha256").update(content).digest("hex");
      const actualMimeType = detectMimeType(content);
      if (content.byteLength < 64) errors.push(`DESIGN_QA_EVIDENCE_FILE_TOO_SMALL:${relativePath}`);
      if (descriptor.bytes !== content.byteLength) errors.push(`DESIGN_QA_EVIDENCE_SIZE_MISMATCH:${relativePath}`);
      if (descriptor.sha256 !== actualSha256) errors.push(`DESIGN_QA_EVIDENCE_DIGEST_MISMATCH:${relativePath}`);
      if (!actualMimeType || descriptor.mimeType !== actualMimeType) errors.push(`DESIGN_QA_EVIDENCE_MIME_MISMATCH:${relativePath}`);
      const visual = visualKinds.has(descriptor.kind);
      if (visual && actualMimeType !== "image/png" && actualMimeType !== "image/jpeg") {
        errors.push(`DESIGN_QA_VISUAL_IMAGE_REQUIRED:${relativePath}`);
      }
      if (actualMimeType === "application/json" && !visual) {
        const report = JSON.parse(content.toString("utf8"));
        const category = descriptor.kind;
        const key = createHash("sha256").update(JSON.stringify(report)).digest("hex");
        if (roles.has(key) && roles.get(key) !== category) errors.push(`DESIGN_QA_EVIDENCE_ROLE_COLLISION:${relativePath}`);
        roles.set(key, category);
        // Preserve raw HAR and native receipts. Reject explicit contradictions,
        // including a failed report renamed to a different run or category.
        const metric = category === "devtools_compile" ? "compileErrors"
          : category === "devtools_console" ? "consoleErrors" : "networkFailures";
        const conflicts = (item: { tool?: string; matches?: number }) => {
          const command = typeof item?.tool === "string" ? item.tool.split(/\s+/).at(-1) : "";
          if (command !== "get_simulator_console" && command !== "get_simulator_network") return false;
          return category !== (command === "get_simulator_console" ? "devtools_console" : "devtools_network")
            || (item.matches !== undefined && item.matches !== 0);
        };
        if (!report || typeof report !== "object"
          || ("sourceSha256" in report && report.sourceSha256 !== currentSourceSha256)
          || ("packageSourceSha256" in report && report.packageSourceSha256 !== currentSourceSha256)
          || ("kind" in report && report.kind !== category)
          || (metric in report && report[metric] !== 0)
          || (category === "devtools_compile" && "failed" in report && report.failed !== 0 && report.failed !== false)
          || [report.status, report.result].some(x => typeof x === "string" && /^(fail(ed)?|error|blocked)(_|$)/i.test(x))
          || conflicts(report) || (Array.isArray(report.captures) && report.captures.some(conflicts))) {
          errors.push(`DESIGN_QA_DEVTOOLS_RECEIPT_INVALID:${relativePath}`);
        }
      }
      if (actualMimeType === "image/png" || actualMimeType === "image/jpeg") {
        if (!imageStructureValid(content, actualMimeType)) errors.push(`DESIGN_QA_EVIDENCE_IMAGE_STRUCTURE_INVALID:${relativePath}`);
        const dimensions = imageDimensions(content, actualMimeType);
        if (!dimensions || dimensions.width < 320 || dimensions.height < 480) {
          errors.push(`DESIGN_QA_EVIDENCE_IMAGE_DIMENSIONS_INVALID:${relativePath}`);
        } else if (descriptor.widthPx !== dimensions.width || descriptor.heightPx !== dimensions.height) {
          errors.push(`DESIGN_QA_EVIDENCE_DIMENSIONS_MISMATCH:${relativePath}`);
        } else {
          const pixels = dimensions.width * dimensions.height;
          // At most four normal frames or one oversized frame. The decoder still
          // enforces its own independent 24 MP input limit.
          while (pending.length && (pending.length >= 4 || inFlightPixels + pixels > 8_000_000)) {
            await commitFirst();
          }
          // A decode error belongs before any later source-binding errors.
          const position = errors.length;
          inFlightPixels += pixels;
          pending.push({ pixels, key: pixelKey(content, dimensions.width, dimensions.height), record(key) {
            if (key === null) {
              errors.splice(position, 0, `DESIGN_QA_EVIDENCE_IMAGE_STRUCTURE_INVALID:${relativePath}`);
              return;
            }
            const other = roles.get(key);
            if (other && other !== descriptor.kind) {
              const label = visual ? `${descriptor.route ?? descriptor.platform}:${descriptor.state}` : relativePath;
              errors.splice(position, 0, `DESIGN_QA_EVIDENCE_ROLE_COLLISION:${label}`);
            } else roles.set(key, descriptor.kind);
            if (descriptor.kind.startsWith("route_")) {
              const group = captures.get(key) ?? new Map<string, EvidenceDescriptor>();
              group.set(relativePath, descriptor);
              captures.set(key, group);
            }
          } });
        }
      }
      if (descriptor.kind !== "route_reference" && descriptor.packageSourceSha256 !== currentSourceSha256) {
        errors.push(`DESIGN_QA_EVIDENCE_SOURCE_MISMATCH:${relativePath}`);
      }
      if (descriptor.kind === "route_reference" && descriptor.packageSourceSha256 !== null) {
        errors.push(`DESIGN_QA_REFERENCE_MUST_BE_SOURCE_INDEPENDENT:${relativePath}`);
      }
    } catch {
      errors.push(`DESIGN_QA_EVIDENCE_FILE_MISSING:${relativePath}`);
    }
  }
  while (pending.length) await commitFirst();
  const errors = diagnostics.flat();
  // A restored page may look exactly as it did before navigation. Across
  // routes, allow only an explicitly documented shared component state. A
  // reference to an independent file must resolve regardless of index order.
  const sharedStates = new Set(["loading", "empty", "error", "unauthorized"]);
  for (const group of captures.values()) {
    if (new Set([...group.values()].map(entry => entry.route)).size < 2) continue;
    const primary = [...group.entries()].find(([, item]) => item.sharedState === undefined);
    for (const [path, proof] of group) {
      const shared = proof.sharedState;
      if (!shared && primary && primary[1].route === proof.route) continue;
      const source = shared && group.get(shared.sourcePath);
      if (!shared || !source || source.sharedState !== undefined || source.route === proof.route
        || source.kind !== proof.kind || source.sha256 !== shared.sourceSha256
        || !proof.state || !sharedStates.has(proof.state) || source.state !== proof.state
        || !comparisonKey(proof) || comparisonKey(source) !== comparisonKey(proof)
        || typeof shared.reason !== "string" || shared.reason.trim().length < 20) {
        errors.push(`DESIGN_QA_ROUTE_CAPTURE_REUSED:${path}`);
      }
    }
  }
  return errors;
}

function typedDevtoolsEvidenceErrors(manifest: DesignQaManifest, currentSourceSha256: string): string[] {
  if (!manifest.devtools) return [];
  const hashPrefix = currentSourceSha256.slice(0, 8);
  const hashMarker = new RegExp(`(?:^|[-_/])${hashPrefix}(?:[-_./]|$)`, "i");
  const categories: Array<[string, unknown, RegExp, EvidenceKind]> = [
    ["compile", manifest.devtools.compileEvidenceFiles, /compile/i, "devtools_compile"],
    ["console", manifest.devtools.consoleEvidenceFiles, /console/i, "devtools_console"],
    ["network", manifest.devtools.networkEvidenceFiles, /(?:network|\.har$)/i, "devtools_network"],
    ["route-runtime-health", manifest.devtools.routeRuntimeHealthFiles, /route-runtime-health/i, "devtools_route_runtime_health"]
  ];
  return categories.flatMap(([category, files, marker, kind]) => {
    if (files === undefined || files === null) return [];
    if (!Array.isArray(files) || files.some((path) => typeof path !== "string")) {
      return [`DESIGN_QA_EVIDENCE_LIST_INVALID:${category}`];
    }
    return files.flatMap((path) => {
      const errors: string[] = [];
      if (!hashMarker.test(path)) errors.push(`DESIGN_QA_EVIDENCE_HASH_MISMATCH:${category}:${path}`);
      if (!marker.test(path)) errors.push(`DESIGN_QA_EVIDENCE_TYPE_MISMATCH:${category}:${path}`);
      if (manifest.evidenceIndex?.[path]?.kind !== kind) errors.push(`DESIGN_QA_EVIDENCE_KIND_MISMATCH:${category}:${path}`);
      return errors;
    });
  });
}

// Pixel dimensions can differ with DPR or a side-by-side comparison.
// Pair the logical viewport and crop, never the output bitmap dimensions.
function comparisonKey(entry: EvidenceDescriptor) {
  const viewport = /^(\d+)x(\d+)(?:@\d+(?:\.\d+)?x)?$/.exec(entry.viewport ?? "");
  if (!viewport || !Number(viewport[1]) || !Number(viewport[2])
    || ![entry.fixtureSha256, entry.copySha256].every(digest =>
      typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))) return null;
  const crop = entry.crop;
  const w = Number(viewport[1]), h = Number(viewport[2]);
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h)) return null;
  if (crop !== "full" && (!Array.isArray(crop) || crop.length !== 4
    || !crop.every(v => Number.isSafeInteger(v) && v >= 0) || !crop[2] || !crop[3]
    || crop[0] + crop[2] > w || crop[1] + crop[3] > h)) return null;
  return JSON.stringify([w, h, crop === "full" ? [0, 0, w, h] : crop, entry.fixtureSha256, entry.copySha256]);
}

function validCollections(manifest: DesignQaManifest) {
  const files = (list: unknown) => Array.isArray(list) && list.every(p => typeof p === "string" && p.trim());
  const types = ["passed", "blocked"];
  return !!manifest && !!manifest.evidenceIndex && typeof manifest.evidenceIndex === "object"
    && !Array.isArray(manifest.evidenceIndex) && types.includes(manifest.finalResult)
    && Array.isArray(manifest.findings) && manifest.findings.every(f => typeof f?.id === "string" && f.id.trim()
      && ["P0", "P1", "P2"].includes(f.severity) && ["open", "blocked", "fixed"].includes(f.status))
    && (manifest.devtools === null || (!!manifest.devtools &&
      [manifest.devtools.compileEvidenceFiles, manifest.devtools.networkEvidenceFiles,
        manifest.devtools.consoleEvidenceFiles, manifest.devtools.routeRuntimeHealthFiles].every(v => v == null || files(v))))
    && Array.isArray(manifest.routeCoverage) && manifest.routeCoverage.every(r => typeof r?.route === "string"
      && r.route.trim() && types.includes(r.result) && typeof r.matrixComplete === "boolean" && files(r.evidenceFiles)
      && (r.states === undefined || (Array.isArray(r.states) && r.states.every(state =>
        typeof state?.state === "string" && state.state.trim() && types.includes(state.result)
        && ["applicable", "not_applicable"].includes(state.applicability)
        && (state.reason == null || typeof state.reason === "string") && files(state.evidenceFiles)))));
}

function routeMatrixErrors(manifest: DesignQaManifest, route: string, currentSourceSha256: string): string[] {
  const coverage = manifest.routeCoverage.find((entry) => entry.route === route);
  if (!coverage || coverage.result !== "passed" || !coverage.matrixComplete) return [`DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:${route}`];
  const states = coverage.states ?? [];
  const errors: string[] = [];
  for (const stateName of new Set([...requiredRouteStates, ...states.map(entry => entry.state)])) {
    const state = states.find((entry) => entry.state === stateName);
    if (!state) {
      errors.push(`DESIGN_QA_ROUTE_STATE_MISSING:${route}:${stateName}`);
      continue;
    }
    if (stateName === "default" && state.applicability !== "applicable") {
      errors.push(`DESIGN_QA_DEFAULT_STATE_REQUIRED:${route}`);
      continue;
    }
    if (state.applicability === "not_applicable") {
      if (state.result !== "passed" || !state.reason || state.reason.trim().length < 20) errors.push(`DESIGN_QA_ROUTE_STATE_NA_REASON_REQUIRED:${route}:${stateName}`);
      continue;
    }
    if (state.applicability !== "applicable" || state.result !== "passed") {
      errors.push(`DESIGN_QA_ROUTE_STATE_BLOCKED:${route}:${stateName}`);
      continue;
    }
    const descriptors = state.evidenceFiles
      .map((path) => manifest.evidenceIndex?.[path])
      .filter((entry): entry is EvidenceDescriptor => entry !== undefined);
    const groups = new Map<string, Set<EvidenceKind>>();
    for (const entry of descriptors) {
      const key = comparisonKey(entry);
      const reference = entry.kind === "route_reference";
      if (key === null || entry.route !== route || entry.state !== stateName
        || !(reference || entry.kind === "route_native" || entry.kind === "route_comparison")
        || entry.packageSourceSha256 !== (reference ? null : currentSourceSha256)) {
        errors.push(`DESIGN_QA_ROUTE_STATE_CONTEXT_INVALID:${route}:${stateName}`);
        continue;
      }
      const kinds = groups.get(key) ?? new Set<EvidenceKind>();
      kinds.add(entry.kind);
      groups.set(key, kinds);
    }
    if (!groups.size || [...groups.values()].some(kinds => kinds.size !== 3)) {
      errors.push(`DESIGN_QA_ROUTE_STATE_EVIDENCE_INCOMPLETE:${route}:${stateName}`);
    }
  }
  return errors;
}

type DeviceEntry = NonNullable<DesignQaManifest["devices"]>[number];

// Prior Android decisions stay source-bound. Skipping an optional test now
// requires no waiver and never implies a successful hardware run.
function validDeviceWaiver(evidence: DeviceEntry, currentSourceSha256: string): boolean {
  const waiver = evidence.ownerWaiver;
  return evidence.platform === "android"
    && evidence.result === "waived"
    && Array.isArray(evidence.evidenceFiles)
    && evidence.evidenceFiles.length === 0
    && waiver?.authority === "project_owner"
    && waiver.scope === "android_physical_device"
    && waiver.packageSourceSha256 === currentSourceSha256
    && /^\d{4}-\d{2}-\d{2}$/.test(waiver.decisionDate)
    && Number.isFinite(Date.parse(`${waiver.decisionDate}T00:00:00Z`))
    && new Date(`${waiver.decisionDate}T00:00:00Z`).toISOString().slice(0, 10) === waiver.decisionDate
    && typeof waiver.question === "string" && waiver.question.trim().length >= 20
    && typeof waiver.answer === "string" && waiver.answer.trim().length > 0;
}

function deviceEvidence(manifest: DesignQaManifest, currentSourceSha256: string) {
  const results: DeviceStatus = { ios: "not_tested", android: "not_tested" };
  const legacyEmpty: DevicePlatform[] = [];
  const structuralErrors: string[] = [];
  const releaseErrors: string[] = [];
  const paths: string[] = [];
  const seen = new Set<DevicePlatform>();
  const entries = manifest.devices ?? [];
  if (!Array.isArray(entries) || manifest.devices === null) {
    structuralErrors.push("DESIGN_QA_MANIFEST_COLLECTIONS_INVALID");
    results.ios = results.android = "invalid";
  } else for (const entry of entries) {
    const platform = entry?.platform;
    if (platform !== "ios" && platform !== "android") {
      structuralErrors.push("DESIGN_QA_DEVICE_PLATFORM_INVALID");
      continue;
    }
    if (seen.has(platform)) {
      structuralErrors.push(`DESIGN_QA_DUPLICATE_DEVICE:${platform}`);
      results[platform] = "invalid";
      continue;
    }
    seen.add(platform);
    results[platform] = "invalid";
    const files = entry.evidenceFiles;
    if (!Array.isArray(files) || !files.every(path => typeof path === "string" && path.trim())) {
      structuralErrors.push(`DESIGN_QA_DEVICE_FILES_INVALID:${platform}`);
      continue;
    }
    paths.push(...files);
    if (entry.packageSourceSha256 != null && entry.packageSourceSha256 !== currentSourceSha256) {
      structuralErrors.push(`DESIGN_QA_DEVICE_SOURCE_MISMATCH:${platform}`);
      continue;
    }
    if (entry.result === "waived" || entry.ownerWaiver !== undefined) {
      if (validDeviceWaiver(entry, currentSourceSha256)) results[platform] = "waived";
      else structuralErrors.push(`DESIGN_QA_DEVICE_WAIVER_INVALID:${platform}`);
      continue;
    }
    // Old generators emitted an empty blocked slot for each untested device.
    // An actual report (including a failure reason) must never be swallowed.
    const empty = files.length === 0 && Object.keys(entry).every(key =>
      ["platform", "result", "packageSourceSha256", "evidenceFiles"].includes(key));
    if (empty && (entry.result === "not_tested" || (entry.result === "blocked" && entry.packageSourceSha256 == null))) {
      results[platform] = "not_tested";
      if (entry.result === "blocked") legacyEmpty.push(platform);
      continue;
    }
    if (entry.result !== "passed" && entry.result !== "blocked" && entry.result !== "failed") {
      structuralErrors.push(`DESIGN_QA_DEVICE_RESULT_INVALID:${platform}`);
      continue;
    }
    if ((entry.result === "passed" && !files.length) || !files.every(path => {
      const proof = manifest.evidenceIndex?.[path];
      return proof?.kind === `device_${platform}` && proof.platform === platform && proof.hardware === true
        && proof.packageSourceSha256 === currentSourceSha256
        && [proof.deviceModel, proof.osVersion, proof.viewport, proof.state].every(field => typeof field === "string" && field.trim());
    })) {
      structuralErrors.push(`DESIGN_QA_DEVICE_EVIDENCE_REQUIRED:${platform}`);
      continue;
    }
    results[platform] = entry.result;
    if (entry.result !== "passed") releaseErrors.push(`DESIGN_QA_DEVICE_TEST_FAILED:${platform}`);
  }
  return { results, legacyEmpty, paths, structuralErrors, releaseErrors };
}

export async function evaluateDesignQaEvidence(root = resolve(import.meta.dirname, "..")) {
  const manifestPath = resolve(root, "docs/evidence/visual/current-source-acceptance.json");
  const packageResult = await inspectMiniProgramPackage(resolve(root, "apps/miniprogram"));
  const structuralErrors: string[] = [];
  let manifest: DesignQaManifest;
  let invalidReason = "DESIGN_QA_MANIFEST_MISSING_OR_INVALID";
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as DesignQaManifest;
    invalidReason = "DESIGN_QA_MANIFEST_COLLECTIONS_INVALID";
    if (!validCollections(manifest)) throw new Error(invalidReason);
  } catch {
    return {
      ok: false,
      releaseReady: false,
      packageSourceSha256: packageResult.actual.sourceSha256,
      waivedDeviceTests: [] as DevicePlatform[],
      optionalDeviceTests: { ios: "invalid", android: "invalid" } as DeviceStatus,
      legacyEmptyDeviceTests: [] as DevicePlatform[],
      structuralErrors: [invalidReason],
      releaseErrors: ["DESIGN_QA_CURRENT_SOURCE_EVIDENCE_REQUIRED"]
    };
  }

  if (manifest.schemaVersion !== 2) structuralErrors.push("DESIGN_QA_MANIFEST_SCHEMA_UNSUPPORTED");
  if (manifest.packageSourceSha256 !== packageResult.actual.sourceSha256) structuralErrors.push("DESIGN_QA_PACKAGE_HASH_MISMATCH");
  // Partial, source-bound captures are useful. They must not conceal a
  // conflicting entry later in the manifest, even on a still-blocked route.
  const routes = new Set<string>();
  for (const entry of manifest.routeCoverage ?? []) {
    if (routes.has(entry.route)) structuralErrors.push(`DESIGN_QA_DUPLICATE_ROUTE:${entry.route}`);
    routes.add(entry.route);
    const states = new Set<string>();
    for (const { state } of entry.states ?? []) {
      if (states.has(state)) structuralErrors.push(`DESIGN_QA_DUPLICATE_STATE:${entry.route}:${state}`);
      states.add(state);
    }
  }
  const deviceChecks = deviceEvidence(manifest, packageResult.actual.sourceSha256);
  structuralErrors.push(...deviceChecks.structuralErrors);
  const evidencePaths = [
    ...(manifest.devtools?.compileEvidenceFiles ?? []),
    ...(manifest.devtools?.consoleEvidenceFiles ?? []),
    ...(manifest.devtools?.networkEvidenceFiles ?? []),
    ...(manifest.devtools?.routeRuntimeHealthFiles ?? []),
    ...((manifest.routeCoverage ?? []).flatMap((entry) => entry.states?.length
      ? entry.states.flatMap((state) => state.evidenceFiles ?? [])
      : entry.evidenceFiles ?? [])),
    ...deviceChecks.paths
  ];
  const referencedEvidence = new Set(evidencePaths);
  for (const indexedPath of Object.keys(manifest.evidenceIndex ?? {})) {
    if (!referencedEvidence.has(indexedPath)) structuralErrors.push(`DESIGN_QA_EVIDENCE_UNREFERENCED:${indexedPath}`);
  }
  structuralErrors.push(...await evidenceFileErrors(root, evidencePaths, manifest.evidenceIndex ?? {}, packageResult.actual.sourceSha256));
  structuralErrors.push(...typedDevtoolsEvidenceErrors(manifest, packageResult.actual.sourceSha256));
  // File checks can still invalidate a claimed result (e.g. a tampered image).
  // Do not advertise a verified device while the evidence set is malformed.
  const platforms = ["ios", "android"] as const;
  if (structuralErrors.length) {
    for (const platform of platforms) {
      if (deviceChecks.results[platform] === "passed") deviceChecks.results[platform] = "invalid";
    }
  }

  const releaseErrors: string[] = [];
  if (manifest.finalResult !== "passed") releaseErrors.push("DESIGN_QA_FINAL_RESULT_NOT_PASSED");
  if (!manifest.devtools) releaseErrors.push("DESIGN_QA_CURRENT_DEVTOOLS_EVIDENCE_REQUIRED");
  else {
    if (manifest.devtools.packageSourceSha256 !== packageResult.actual.sourceSha256) releaseErrors.push("DESIGN_QA_DEVTOOLS_HASH_MISMATCH");
    if (manifest.devtools.compileErrors !== 0) releaseErrors.push("DESIGN_QA_DEVTOOLS_COMPILE_ERRORS");
    if (!Array.isArray(manifest.devtools.compileEvidenceFiles) || manifest.devtools.compileEvidenceFiles.length === 0) {
      releaseErrors.push("DESIGN_QA_CURRENT_COMPILE_EVIDENCE_REQUIRED");
    }
    if (manifest.devtools.consoleErrors === null) releaseErrors.push("DESIGN_QA_CURRENT_CONSOLE_EVIDENCE_REQUIRED");
    else if (manifest.devtools.consoleErrors !== 0) releaseErrors.push("DESIGN_QA_CONSOLE_ERRORS");
    if (!Array.isArray(manifest.devtools.consoleEvidenceFiles) || manifest.devtools.consoleEvidenceFiles.length === 0) {
      releaseErrors.push("DESIGN_QA_CURRENT_CONSOLE_EVIDENCE_REQUIRED");
    }
    if (manifest.devtools.networkFailures === null) releaseErrors.push("DESIGN_QA_CURRENT_NETWORK_EVIDENCE_REQUIRED");
    else if (manifest.devtools.networkFailures !== 0) releaseErrors.push("DESIGN_QA_NETWORK_FAILURES");
    if (!Array.isArray(manifest.devtools.networkEvidenceFiles) || manifest.devtools.networkEvidenceFiles.length === 0) {
      releaseErrors.push("DESIGN_QA_CURRENT_NETWORK_EVIDENCE_REQUIRED");
    }
  }
  for (const route of packageResult.routes) releaseErrors.push(...routeMatrixErrors(manifest, route, packageResult.actual.sourceSha256));
  releaseErrors.push(...deviceChecks.releaseErrors);
  if (manifest.findings.some((finding) => (finding.severity === "P0" || finding.severity === "P1") && finding.status !== "fixed")) {
    releaseErrors.push("DESIGN_QA_OPEN_P0_OR_P1");
  }
  releaseErrors.push(...structuralErrors);
  releaseErrors.push(...packageResult.errors.map((error) => `MINIPROGRAM_PACKAGE:${error}`));

  return {
    ok: structuralErrors.length === 0,
    releaseReady: releaseErrors.length === 0,
    packageSourceSha256: packageResult.actual.sourceSha256,
    optionalDeviceTests: deviceChecks.results,
    legacyEmptyDeviceTests: deviceChecks.legacyEmpty.filter(platform => deviceChecks.results[platform] === "not_tested"),
    waivedDeviceTests: platforms.filter(platform => deviceChecks.results[platform] === "waived"),
    structuralErrors,
    releaseErrors: [...new Set(releaseErrors)]
  };
}
