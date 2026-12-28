import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectMiniProgramPackage } from "./miniprogram-package-lib";

const visual = "docs/evidence/visual";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const platforms = ["ios", "android"] as const;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function checkDirectory(path: string) {
  check(realpathSync(path) === path && lstatSync(path).isDirectory(), "MANIFEST_UNSAFE_DIRECTORY");
}

function snapshot(path: string) {
  const stat = lstatSync(path, { bigint: true });
  check(stat.isFile() && stat.nlink === 1n && realpathSync(path) === path, "MANIFEST_UNSAFE_FILE");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const seen = fstatSync(fd, { bigint: true });
    check(seen.dev === stat.dev && seen.ino === stat.ino && seen.ctimeNs === stat.ctimeNs, "MANIFEST_CONCURRENT_CHANGE");
    return { bytes: readFileSync(fd), ino: stat.ino, dev: stat.dev, ctimeNs: stat.ctimeNs };
  } finally { closeSync(fd); }
}

function unchanged(path: string, expected: ReturnType<typeof snapshot>) {
  const now = snapshot(path);
  check(now.dev === expected.dev && now.ino === expected.ino && now.ctimeNs === expected.ctimeNs
    && now.bytes.equals(expected.bytes), "MANIFEST_CONCURRENT_CHANGE");
}

// Exclusive staging in the target directory. Never remove another writer's lock.
async function withStage(path: string, bytes: Buffer, publish: () => Promise<void>) {
  const fd = openSync(path, "wx", 0o600);
  const owned = fstatSync(fd, { bigint: true });
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    await publish();
  } finally {
    closeSync(fd);
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current && current.ino === owned.ino && current.dev === owned.dev) unlinkSync(path);
  }
}

async function archive(path: string, bytes: Buffer) {
  // link is an atomic create-if-absent. The content-addressed name cannot
  // overwrite an old 12-character archive or another review of the same build.
  const temp = `${path}.${randomUUID()}.tmp`;
  await withStage(temp, bytes, async () => {
    try { linkSync(temp, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  });
  const record = snapshot(path);
  check(record.bytes.equals(bytes), "MANIFEST_ARCHIVE_CONFLICT");
  return record;
}

function openFindings(previous: Record<string, unknown>) {
  check(Array.isArray(previous.findings), "MANIFEST_FINDINGS_INVALID");
  const findings = [];
  for (const item of previous.findings) {
    check(typeof item?.id === "string" && item.id.trim() && ["P0", "P1", "P2"].includes(item.severity)
      && ["open", "blocked", "fixed"].includes(item.status), "MANIFEST_FINDINGS_INVALID");
    // Detailed historical descriptions and evidence remain in the exact archive.
    if (item.status !== "fixed") findings.push({ id: item.id, severity: item.severity, status: item.status });
  }
  const devices = previous.devices === undefined ? [] : previous.devices;
  check(Array.isArray(devices), "MANIFEST_DEVICES_INVALID");
  for (const entry of devices) {
    check(platforms.includes(entry?.platform) && Array.isArray(entry.evidenceFiles)
      && ["passed", "failed", "blocked", "waived", "not_tested"].includes(entry.result), "MANIFEST_DEVICES_INVALID");
    const placeholder = entry.packageSourceSha256 == null && entry.evidenceFiles.length === 0
      && Object.keys(entry).every(key => ["platform", "result", "packageSourceSha256", "evidenceFiles"].includes(key));
    if (entry.result === "failed" || (entry.result === "blocked" && !placeholder)) {
      const id = `UNRESOLVED_${entry.platform.toUpperCase()}_DEVICE_REPORT`;
      if (!findings.some(f => f.id === id && f.severity !== "P2")) findings.push({ id, severity: "P1", status: "blocked" });
    }
  }
  return findings;
}

async function inspect(root: string) {
  checkDirectory(root);
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    check(entry.isDirectory() || (entry.isFile() && lstatSync(resolve(entry.parentPath, entry.name)).nlink === 1),
      "MANIFEST_UNSAFE_PACKAGE_ENTRY");
  }
  const result = await inspectMiniProgramPackage(root);
  check(result.ok, JSON.stringify(result.errors));
  return result;
}

export async function updateCurrentSourceManifest(root = process.cwd()) {
  const directory = resolve(root, visual);
  const current = resolve(directory, "current-source-acceptance.json");
  const packageRoot = resolve(root, "apps/miniprogram");
  checkDirectory(directory);
  const original = snapshot(current);
  const previous = JSON.parse(original.bytes.toString("utf8"));
  check(previous?.schemaVersion === 2 && typeof previous.packageSourceSha256 === "string"
    && /^[a-f0-9]{64}$/.test(previous.packageSourceSha256), "MANIFEST_SOURCE_INVALID");
  const result = await inspect(packageRoot);
  const packageSourceSha256 = result.actual.sourceSha256;
  unchanged(current, original);
  if (previous.packageSourceSha256 === packageSourceSha256) return result.actual;

  const sha256 = digest(original.bytes);
  const path = `${visual}/source-acceptance-${previous.packageSourceSha256}-${sha256}.json`;
  const next = {
    schemaVersion: 2, packageSourceSha256, finalResult: "blocked",
    evidenceIndex: {}, devtools: null,
    routeCoverage: result.routes.map(route => ({ route, matrixComplete: false, result: "blocked", evidenceFiles: [] })),
    devices: platforms.map(platform => ({ platform, result: "not_tested", packageSourceSha256, evidenceFiles: [] })),
    findings: openFindings(previous),
    previousSourceRecord: { packageSourceSha256: previous.packageSourceSha256, path, sha256, bytes: original.bytes.length }
  };

  const lock = `${current}.lock`;
  const bytes = Buffer.from(JSON.stringify(next, null, 2) + "\n");
  await withStage(lock, bytes, async () => {
    const staged = snapshot(lock);
    check(staged.bytes.equals(bytes), "MANIFEST_STAGE_INVALID");
    const archivePath = resolve(root, path);
    const saved = await archive(archivePath, original.bytes);
    check((await inspect(packageRoot)).actual.sourceSha256 === packageSourceSha256, "MANIFEST_PACKAGE_CHANGED");
    // No await between comparing the on-disk snapshots and the atomic replace.
    unchanged(archivePath, saved);
    unchanged(lock, staged);
    unchanged(current, original);
    renameSync(lock, current);
  });
  return result.actual;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await updateCurrentSourceManifest()));
}
