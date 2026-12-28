import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateDesignQaEvidence } from "../../scripts/design-qa-lib";
import * as packages from "../../scripts/miniprogram-package-lib";
import { updateCurrentSourceManifest } from "../../scripts/update-current-source-manifest";

const source = "e".repeat(64);
const old = {
  schemaVersion: 2, packageSourceSha256: source, finalResult: "passed",
  devtools: { compileErrors: 0 }, note: "old.jpg", previousSourceRecord: { path: "old.jpg" },
  evidenceIndex: { "old.jpg": {} }, routeCoverage: [{ route: "old", matrixComplete: true }],
  devices: [
    { platform: "ios", result: "passed", evidenceFiles: ["old.jpg"] },
    { platform: "android", result: "waived", evidenceFiles: [], ownerWaiver: { packageSourceSha256: source } }
  ],
  findings: [
    { id: "unresolved", status: "open", severity: "P0", evidenceFiles: ["old.jpg"] },
    { id: "done", status: "fixed", severity: "P1" }
  ]
};
// The archive must preserve formatting and original bytes, including the final CRLF.
const bytes = Buffer.from(JSON.stringify(old, null, "\t") + "\r\n");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const archiveFile = `source-acceptance-${source}-${sha256}.json`;

describe("native source manifest rotation", () => {
  let root: string, directory: string, current: string, archive: string, app: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(resolve(tmpdir(), "cisme-rotate-")));
    directory = resolve(root, "docs/evidence/visual");
    app = resolve(root, "apps/miniprogram");
    current = resolve(directory, "current-source-acceptance.json");
    archive = resolve(directory, archiveFile);
    await mkdir(directory, { recursive: true });
    await mkdir(resolve(app, "pages"), { recursive: true });
    await writeFile(resolve(app, "project.config.json"), JSON.stringify({
      setting: { ignoreUploadUnusedFiles: false }, packOptions: { include: [{ type: "folder", value: "services" }] }
    }));
    await writeFile(resolve(app, "app.json"), JSON.stringify({ pages: ["pages/test"] }));
    for (const name of ["app.wxss", "pages/test.ts", "pages/test.json", "pages/test.wxml", "pages/test.wxss"]) {
      await writeFile(resolve(app, name), "");
    }
    await writeFile(current, bytes);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("runs the CLI against its working directory and reports the inspected package", async () => {
    const project = resolve(import.meta.dirname, "../..");
    const { stdout } = await promisify(execFile)(resolve(project, "node_modules/.bin/tsx"),
      [resolve(project, "scripts/update-current-source-manifest.ts")], { cwd: root });
    expect(JSON.parse(stdout)).toEqual((await packages.inspectMiniProgramPackage(app)).actual);
    expect(await readFile(archive)).toEqual(bytes);
  });

  it("archives exactly, keeps pending risks and never rebinds old evidence, passes or waivers", async () => {
    const legacy = resolve(directory, `source-acceptance-${source.slice(0, 12)}.json`);
    await writeFile(legacy, "another source");
    const actual = await updateCurrentSourceManifest(root);
    expect(await readFile(archive)).toEqual(bytes);
    expect(await readFile(legacy, "utf8")).toBe("another source");
    const text = await readFile(current, "utf8");
    expect(text).not.toMatch(/old\.jpg|passed|ownerWaiver|waived|done/);
    expect(JSON.parse(text)).toEqual({
      schemaVersion: 2, packageSourceSha256: actual.sourceSha256, finalResult: "blocked",
      devtools: null, evidenceIndex: {},
      routeCoverage: [{ route: "pages/test", result: "blocked", matrixComplete: false, evidenceFiles: [] }],
      devices: ["ios", "android"].map(platform => ({
        platform, result: "not_tested", evidenceFiles: [], packageSourceSha256: actual.sourceSha256
      })),
      findings: [{ id: "unresolved", status: "open", severity: "P0" }],
      previousSourceRecord: { path: `docs/evidence/visual/${archiveFile}`, packageSourceSha256: source, sha256, bytes: bytes.length }
    });
    const gate = await evaluateDesignQaEvidence(root);
    expect(gate.structuralErrors).toEqual([]);
    expect(gate.releaseReady).toBe(false);
    expect(gate.releaseErrors).toContain("DESIGN_QA_OPEN_P0_OR_P1");
    expect(gate.releaseErrors).toContain("DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:pages/test");
    const before = await stat(current);
    await updateCurrentSourceManifest(root);
    expect((await stat(current)).ino).toBe(before.ino);
    expect(await readFile(current, "utf8")).toBe(text);
    expect(await readdir(directory)).toHaveLength(3);
  });

  it("reuses exact archives, keeps different reviews of one source and carries genuine device failures", async () => {
    await writeFile(archive, bytes);
    const before = await stat(archive);
    await updateCurrentSourceManifest(root);
    expect((await stat(archive)).ino).toBe(before.ino);
    const another = JSON.stringify({ ...old, findings: [], devices: [
      { platform: "ios", result: "failed", evidenceFiles: ["old.jpg"] },
      { platform: "android", result: "blocked", evidenceFiles: [], packageSourceSha256: null }
    ] });
    await writeFile(current, another);
    await updateCurrentSourceManifest(root);
    const manifest = JSON.parse(await readFile(current, "utf8"));
    expect(manifest.findings).toEqual([{ id: "UNRESOLVED_IOS_DEVICE_REPORT", severity: "P1", status: "blocked" }]);
    expect(await readFile(resolve(root, manifest.previousSourceRecord.path), "utf8")).toBe(another);
    expect(await readFile(archive)).toEqual(bytes);
    expect(await readdir(directory)).toHaveLength(3);
  });

  it("carries a real blocked hardware report even when the old proof list is empty", async () => {
    await writeFile(current, JSON.stringify({ ...old, findings: [], devices: [
      { platform: "android", result: "blocked", reason: "keyboard overlap", evidenceFiles: [] }
    ] }));
    await updateCurrentSourceManifest(root);
    const gate = await evaluateDesignQaEvidence(root);
    expect(gate.releaseErrors).toContain("DESIGN_QA_OPEN_P0_OR_P1");
    expect(gate.optionalDeviceTests).toEqual({ ios: "not_tested", android: "not_tested" });
  });

  it.each(["archive", "lock"] as const)("rejects an occupied %s without overwriting either file", async kind => {
    const occupied = kind === "archive" ? archive : current + ".lock";
    await writeFile(occupied, "occupied");
    await expect(updateCurrentSourceManifest(root)).rejects.toThrow(kind === "archive" ? "MANIFEST_ARCHIVE_CONFLICT" : "EEXIST");
    expect(await readFile(current)).toEqual(bytes);
    expect(await readFile(occupied, "utf8")).toBe("occupied");
    expect(await readdir(directory)).toHaveLength(2);
  });

  it.each(["package", "manifest", "archive", "lock"] as const)("detects concurrent %s edits before publishing", async kind => {
    const inspect = packages.inspectMiniProgramPackage;
    const edited = { package: resolve(app, "app.wxss"), manifest: current, archive, lock: current + ".lock" }[kind];
    vi.spyOn(packages, "inspectMiniProgramPackage").mockImplementationOnce(inspect).mockImplementationOnce(async path => {
      expect(await readFile(archive)).toEqual(bytes);
      expect(await readFile(current)).toEqual(bytes);
      await writeFile(edited, "changed");
      return inspect(path);
    });
    await expect(updateCurrentSourceManifest(root)).rejects.toThrow(
      kind === "package" ? "MANIFEST_PACKAGE_CHANGED" : "MANIFEST_CONCURRENT_CHANGE"
    );
    expect(await readFile(current)).toEqual(kind === "manifest" ? Buffer.from("changed") : bytes);
    expect(await readdir(directory)).toHaveLength(2);
  });

  it.each(["symlink", "hardlink", "directory", "archive", "package"] as const)("refuses %s redirection", async kind => {
    const outside = resolve(root, "outside");
    if (kind === "directory") {
      await rename(directory, outside);
      await symlink(outside, directory);
    } else if (kind === "symlink" || kind === "hardlink") {
      await rename(current, outside);
      if (kind === "symlink") await symlink(outside, current);
      else await link(outside, current);
    } else {
      await writeFile(outside, bytes);
      await symlink(outside, kind === "archive" ? archive : resolve(app, "external"));
    }
    await expect(updateCurrentSourceManifest(root)).rejects.toThrow("MANIFEST_UNSAFE");
    expect(await readFile(current)).toEqual(bytes);
    expect(await readFile(kind === "directory" ? resolve(outside, "current-source-acceptance.json") : outside)).toEqual(bytes);
  });

  it("does not derive an archive path from invalid source data or replace an invalid package", async () => {
    await writeFile(current, JSON.stringify({ ...old, packageSourceSha256: "../../escape" }));
    await expect(updateCurrentSourceManifest(root)).rejects.toThrow("MANIFEST_SOURCE_INVALID");
    await writeFile(current, bytes);
    await rm(resolve(app, "pages/test.ts"));
    await expect(updateCurrentSourceManifest(root)).rejects.toThrow("PAGE_FILE_MISSING");
    expect(await readFile(current)).toEqual(bytes);
    expect(await readdir(directory)).toEqual(["current-source-acceptance.json"]);
  });
});
