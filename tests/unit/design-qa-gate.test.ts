import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateDesignQaEvidence } from "../../scripts/design-qa-lib";
import { inspectMiniProgramPackage } from "../../scripts/miniprogram-package-lib";

const sourceRoot = resolve(import.meta.dirname, "../..");
const exec = promisify(execFile);
const temporaryRoots: string[] = [];

function crc32(content: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, payload])));
  return Buffer.concat([length, typeBytes, payload, crc]);
}

const width = 320, height = 480;
function validPng(sequence: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // Separate, opaque one-bit grayscale images. Encode the file number in
  // visible pixels so the fixture does not rely on metadata for uniqueness.
  header[8] = 1;
  header[9] = 0;
  const row = Buffer.alloc(1 + width / 8);
  for (let i = 1; i < row.length; i += 2) row.writeUInt16BE(sequence, i);
  const scanlines = Buffer.alloc(row.length * height, row);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

const states = ["default", "loading", "empty", "error", "unauthorized", "long-copy", "keyboard", "modal", "scroll-bottom", "back-restore"];
const home = "pages/home/index";
function routeEvidence(route: string, state: string) {
  return ["web", "native", "comparisons"].map(kind => `docs/evidence/${kind}/${route}/${state}.png`);
}

function homeCoverage(manifest: Record<string, any>) {
  return manifest.routeCoverage.find((entry: { route: string }) => entry.route === home);
}

function fillRoute(route: Record<string, any>) {
  route.matrixComplete = true;
  route.result = "passed";
  route.states = states.map(state => ({
    state, applicability: "applicable", result: "passed", evidenceFiles: routeEvidence(route.route, state)
  }));
}

function fillHome(manifest: Record<string, any>) {
  fillRoute(homeCoverage(manifest));
}

// Change the bytes and all corresponding metadata together. A rejection
// must come from the evidence semantics, not an out-of-date file digest.
async function replaceEvidence(root: string, path: string, content: Buffer, mimeType: string) {
  const manifestPath = resolve(root, "docs/evidence/visual/current-source-acceptance.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const descriptor = manifest.evidenceIndex[path];
  descriptor.sha256 = createHash("sha256").update(content).digest("hex");
  descriptor.bytes = content.length;
  descriptor.mimeType = mimeType;
  if (mimeType === "application/json") {
    delete descriptor.widthPx;
    delete descriptor.heightPx;
  }
  await writeFile(resolve(root, path), content);
  await writeFile(manifestPath, JSON.stringify(manifest));
}

async function createEvidenceFixture(
  mutator: (manifest: Record<string, any>) => void,
  metadataMutator?: (manifest: Record<string, any>) => void
): Promise<string> {
  const fixtureRoot = await mkdtemp(resolve(tmpdir(), "cisme-design-qa-"));
  temporaryRoots.push(fixtureRoot);
  await cp(resolve(sourceRoot, "apps/miniprogram"), resolve(fixtureRoot, "apps/miniprogram"), { recursive: true });
  // Bind synthetic descriptors to a distinct package digest, even when all routes match.
  await writeFile(resolve(fixtureRoot, "apps/miniprogram/synthetic-test-only.txt"), "");
  const { actual, routes } = await inspectMiniProgramPackage(resolve(fixtureRoot, "apps/miniprogram"));
  // Synthetic evidence exists only in this disposable test root. Production
  // screenshots and their completeness must never define the test fixture.
  const hash = actual.sourceSha256.slice(0, 8);
  const currentManifest: Record<string, any> = {
    schemaVersion: 2,
    packageSourceSha256: actual.sourceSha256,
    finalResult: "blocked",
    evidenceIndex: {},
    devtools: {
      packageSourceSha256: actual.sourceSha256,
      compileErrors: 0,
      consoleErrors: 0,
      networkFailures: null,
      compileEvidenceFiles: [`docs/evidence/fixture-${hash}-compile.png`],
      consoleEvidenceFiles: [`docs/evidence/fixture-${hash}-console.png`],
      networkEvidenceFiles: []
    },
    routeCoverage: routes.map((route) => ({ route, matrixComplete: false, result: "blocked", evidenceFiles: [] })),
    devices: [],
    findings: [{ id: "SYNTHETIC_TEST_FIXTURE", severity: "P1", status: "open" }]
  };
  mutator(currentManifest);
  const manifestPath = resolve(fixtureRoot, "docs/evidence/visual/current-source-acceptance.json");
  await mkdir(dirname(manifestPath), { recursive: true });
  const evidencePaths = [
    ...currentManifest.devtools.compileEvidenceFiles,
    ...currentManifest.devtools.consoleEvidenceFiles,
    ...currentManifest.devtools.networkEvidenceFiles,
    ...currentManifest.routeCoverage.flatMap((entry: Record<string, any>) => entry.states?.length
      ? entry.states.flatMap((state: Record<string, any>) => state.evidenceFiles)
      : entry.evidenceFiles),
    ...currentManifest.devices.flatMap((entry: Record<string, any>) => entry.evidenceFiles)
  ].filter((path: unknown): path is string => typeof path === "string");
  for (const [i, path] of evidencePaths.entries()) {
    const content = validPng(i + 1);
    const target = resolve(fixtureRoot, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    const devtoolsKind = currentManifest.devtools.compileEvidenceFiles.includes(path) ? "devtools_compile"
      : currentManifest.devtools.consoleEvidenceFiles.includes(path) ? "devtools_console"
        : currentManifest.devtools.networkEvidenceFiles.includes(path) ? "devtools_network" : null;
    const routeEntry = currentManifest.routeCoverage.find((entry: Record<string, any>) =>
      entry.evidenceFiles?.includes(path) || entry.states?.some((state: Record<string, any>) => state.evidenceFiles.includes(path)));
    const stateEntry = routeEntry?.states?.find((state: Record<string, any>) => state.evidenceFiles.includes(path));
    const deviceEntry = currentManifest.devices.find((entry: Record<string, any>) => entry.evidenceFiles.includes(path));
    const routeKind = path.includes("/web/") ? "route_reference"
      : path.includes("/comparisons/") ? "route_comparison" : "route_native";
    const kind = devtoolsKind ?? (deviceEntry ? `device_${deviceEntry.platform}` : routeKind);
    currentManifest.evidenceIndex[path] = {
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: content.byteLength,
      mimeType: "image/png",
      widthPx: width,
      heightPx: height,
      kind,
      packageSourceSha256: kind === "route_reference" ? null : actual.sourceSha256,
      ...(routeEntry ? { route: routeEntry.route, state: stateEntry?.state ?? "default", viewport: "320x480@1x",
        fixtureSha256: createHash("sha256").update("isolated-data").digest("hex"),
        copySha256: createHash("sha256").update("isolated-copy").digest("hex"), crop: "full" } : {}),
      ...(deviceEntry ? {
        platform: deviceEntry.platform,
        state: "device-smoke",
        viewport: "320x480@1x",
        deviceModel: "fixture-device",
        osVersion: "fixture-os",
        hardware: true
      } : {})
    };
  }
  metadataMutator?.(currentManifest);
  await writeFile(manifestPath, JSON.stringify(currentManifest));
  return fixtureRoot;
}

async function strictGate(root: string) {
  // The CLI resolves its root from import.meta.dirname, so cwd alone cannot isolate it.
  await mkdir(resolve(root, "scripts"), { recursive: true });
  for (const path of ["package.json", "scripts/check-design-qa.ts", "scripts/design-qa-lib.ts", "scripts/miniprogram-package-lib.ts"]) {
    await cp(resolve(sourceRoot, path), resolve(root, path));
  }
  await mkdir(resolve(root, "node_modules"), { recursive: true });
  await symlink(resolve(sourceRoot, "node_modules/sharp"), resolve(root, "node_modules/sharp"), "dir");
  return exec(resolve(sourceRoot, "node_modules/.bin/tsx"), ["scripts/check-design-qa.ts", "--require-passed"], { cwd: root });
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("design QA evidence gate", () => {
  it("validates the real manifest structure and current source binding at every release stage", async () => {
    const status = await evaluateDesignQaEvidence();
    expect(status.ok).toBe(true);
    expect(status.structuralErrors).toEqual([]);
    expect(status.releaseReady).toBe(status.releaseErrors.length === 0);
  });

  it("blocks incomplete evidence and unresolved critical findings in an isolated package", async () => {
    const root = await createEvidenceFixture(() => {});
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(true);
    expect(status.releaseReady).toBe(false);
    expect(status.structuralErrors).toEqual([]);
    expect(status.releaseErrors).toContain("DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:pages/home/index");
    expect(status.releaseErrors).toContain("DESIGN_QA_OPEN_P0_OR_P1");
    expect(status.releaseErrors.some(error => error.startsWith("DESIGN_QA_DEVICE_"))).toBe(false);
    expect(status.waivedDeviceTests).toEqual([]);
    expect(status.optionalDeviceTests).toEqual({ ios: "not_tested", android: "not_tested" });
  });

  it("reports a missing device section as optional without bypassing console and route checks", async () => {
    const root = await createEvidenceFixture(() => {}, manifest => { delete manifest.devices; });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.optionalDeviceTests).toEqual({ ios: "not_tested", android: "not_tested" });
    expect(status.waivedDeviceTests).toEqual([]);
    expect(status.legacyEmptyDeviceTests).toEqual([]);
    expect(status.structuralErrors).toEqual([]);
    expect(status.releaseErrors).toContain("DESIGN_QA_CURRENT_NETWORK_EVIDENCE_REQUIRED");
    expect(status.releaseErrors).toContain(`DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:${home}`);
  });

  it("recognizes only the historical empty blocked slots as untested and reports their origin", async () => {
    const root = await createEvidenceFixture(manifest => {
      manifest.devices = [
        { platform: "ios", result: "blocked", evidenceFiles: [], packageSourceSha256: null },
        { platform: "android", result: "blocked", evidenceFiles: [] }
      ];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.optionalDeviceTests).toEqual({ ios: "not_tested", android: "not_tested" });
    expect(status.legacyEmptyDeviceTests).toEqual(["ios", "android"]);
    expect(status.releaseErrors.some(error => error.startsWith("DESIGN_QA_DEVICE_"))).toBe(false);
    expect(status.structuralErrors).toEqual([]);
  });

  it("retains explicit failures and blocked observations even when hardware is optional", async () => {
    const root = await createEvidenceFixture(manifest => {
      manifest.devices = [
        { platform: "ios", result: "blocked", evidenceFiles: [], reason: "Unresolved keyboard occlusion." },
        { platform: "android", result: "failed", evidenceFiles: [] }
      ];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.optionalDeviceTests).toEqual({ ios: "blocked", android: "failed" });
    expect(status.legacyEmptyDeviceTests).toEqual([]);
    expect(status.releaseErrors).toContain("DESIGN_QA_DEVICE_TEST_FAILED:ios");
    expect(status.releaseErrors).toContain("DESIGN_QA_DEVICE_TEST_FAILED:android");
  });

  it("never downgrades a blocked device that has a capture or an explicit package binding", async () => {
    const root = await createEvidenceFixture(manifest => {
      manifest.devices = [
        { platform: "ios", result: "blocked", evidenceFiles: ["docs/evidence/ios-blocked.png"] },
        { platform: "android", result: "blocked", evidenceFiles: [], packageSourceSha256: manifest.packageSourceSha256 }
      ];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.optionalDeviceTests).toEqual({ ios: "blocked", android: "blocked" });
    expect(status.legacyEmptyDeviceTests).toEqual([]);
    expect(status.releaseErrors).toContain("DESIGN_QA_DEVICE_TEST_FAILED:ios");
    expect(status.releaseErrors).toContain("DESIGN_QA_DEVICE_TEST_FAILED:android");
  });

  it("rejects contradictory untested entries and claims without hardware evidence", async () => {
    const root = await createEvidenceFixture(manifest => {
      manifest.devices = [
        { platform: "ios", result: "not_tested", evidenceFiles: ["docs/evidence/ios.png"] },
        { platform: "android", result: "passed", evidenceFiles: [] }
      ];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.optionalDeviceTests).toEqual({ ios: "invalid", android: "invalid" });
    expect(status.structuralErrors).toContain("DESIGN_QA_DEVICE_RESULT_INVALID:ios");
    expect(status.structuralErrors).toContain("DESIGN_QA_DEVICE_EVIDENCE_REQUIRED:android");
  });

  it.each(["platform", "hardware", "binding", "os", "state"])(
    "checks every attached device image when one is valid but another has an invalid %s", async fault => {
      const valid = "docs/evidence/ios-1.png", other = "docs/evidence/ios-2.png";
      const root = await createEvidenceFixture(manifest => {
        manifest.devices = [{ platform: "ios", result: "passed", evidenceFiles: [valid, other] }];
      }, manifest => {
        const proof = manifest.evidenceIndex[other];
        if (fault === "platform") proof.platform = "android";
        if (fault === "hardware") proof.hardware = false;
        if (fault === "binding") proof.packageSourceSha256 = "0".repeat(64);
        if (fault === "os") proof.osVersion = " ";
        if (fault === "state") delete proof.state;
      });
      const status = await evaluateDesignQaEvidence(root);
      expect(status.optionalDeviceTests).toEqual({ ios: "invalid", android: "not_tested" });
      expect(status.structuralErrors).toContain("DESIGN_QA_DEVICE_EVIDENCE_REQUIRED:ios");
    }
  );

  it("never credits one capture to both physical platforms", async () => {
    const ios = "docs/evidence/ios.png", android = "docs/evidence/android.png";
    const root = await createEvidenceFixture(manifest => {
      manifest.devices = [
        { platform: "ios", result: "passed", evidenceFiles: [ios] },
        { platform: "android", result: "passed", evidenceFiles: [android] }
      ];
    });
    await replaceEvidence(root, android, await readFile(resolve(root, ios)), "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain("DESIGN_QA_EVIDENCE_ROLE_COLLISION:android:device-smoke");
    expect(status.optionalDeviceTests).toEqual({ ios: "invalid", android: "invalid" });
  });

  it("records a source-bound Android waiver without passing other acceptance gates", async () => {
    const root = await createEvidenceFixture((manifest) => {
      manifest.devices = [{
        platform: "android", result: "waived", evidenceFiles: [],
        ownerWaiver: {
          authority: "project_owner", scope: "android_physical_device",
          packageSourceSha256: manifest.packageSourceSha256, decisionDate: "2026-11-15",
          question: "Can the owner provide an Android device for the final physical-device acceptance?",
          answer: "Skip this Android hardware check."
        }
      }];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(true);
    expect(status.waivedDeviceTests).toEqual(["android"]);
    expect(status.optionalDeviceTests).toEqual({ ios: "not_tested", android: "waived" });
    expect(status.releaseErrors.some(error => error.startsWith("DESIGN_QA_DEVICE_"))).toBe(false);
    expect(status.releaseErrors).toContain("DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:pages/home/index");
    expect(status.releaseReady).toBe(false);
  });

  it.each(["ios", "stale-source", "missing-owner", "missing-answer", "invalid-date", "mixed-evidence", "passed-with-waiver"])(
    "rejects an invalid owner waiver: %s", async (fault) => {
      const root = await createEvidenceFixture((manifest) => {
        const device: Record<string, any> = {
          platform: fault === "ios" ? "ios" : "android", result: "waived", evidenceFiles: [],
          ownerWaiver: {
            authority: "project_owner", scope: "android_physical_device",
            packageSourceSha256: manifest.packageSourceSha256, decisionDate: "2026-11-15",
            question: "Can the owner provide an Android device for the final physical-device acceptance?",
            answer: "Skip this Android hardware check."
          }
        };
        if (fault === "stale-source") device.ownerWaiver.packageSourceSha256 = "0".repeat(64);
        if (fault === "missing-owner") device.ownerWaiver.authority = "agent";
        if (fault === "missing-answer") device.ownerWaiver.answer = "";
        if (fault === "invalid-date") device.ownerWaiver.decisionDate = "2026-02-30";
        if (fault === "mixed-evidence") device.evidenceFiles = ["docs/evidence/waiver-must-not-be-device-proof.png"];
        if (fault === "passed-with-waiver") device.result = "passed";
        manifest.devices = [device];
      });
      const status = await evaluateDesignQaEvidence(root);
      expect(status.ok).toBe(false);
      expect(status.waivedDeviceTests).toEqual([]);
      expect(status.structuralErrors).toContain(`DESIGN_QA_DEVICE_WAIVER_INVALID:${fault === "ios" ? "ios" : "android"}`);
      expect(status.releaseReady).toBe(false);
    }
  );

  it("reports the incomplete fixture and exits 1 in strict mode", async () => {
    const root = await createEvidenceFixture(() => {});
    const status = await evaluateDesignQaEvidence(root);
    expect(status.packageSourceSha256).not.toBe((await inspectMiniProgramPackage(resolve(sourceRoot, "apps/miniprogram"))).actual.sourceSha256);
    expect(status.releaseErrors).toContain("DESIGN_QA_FINAL_RESULT_NOT_PASSED");
    await expect(strictGate(root)).rejects.toMatchObject({
      code: 1, stdout: JSON.stringify(status, null, 2) + "\n"
    });
  });

  it.each(["not_tested", "passed"])("allows a complete synthetic matrix through the strict CLI with both devices %s", async result => {
    const root = await createEvidenceFixture((manifest) => {
      manifest.finalResult = "passed";
      manifest.findings = [];
      manifest.devtools.networkFailures = 0;
      manifest.devtools.networkEvidenceFiles = [`docs/evidence/fixture-${manifest.packageSourceSha256.slice(0, 8)}-network.png`];
      manifest.devices = ["ios", "android"].map(platform => ({
        platform, result, evidenceFiles: result === "passed" ? [`docs/evidence/fixture-${platform}.png`] : []
      }));
      manifest.routeCoverage.forEach(fillRoute);
    });
    const { stdout } = await strictGate(root);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true, releaseReady: true, structuralErrors: [], releaseErrors: [],
      optionalDeviceTests: { ios: result, android: result }, waivedDeviceTests: [], legacyEmptyDeviceTests: []
    });
  }, 15_000);

  it("pairs only matching data, copy, logical viewport and crop for each route state", async () => {
    const root = await createEvidenceFixture(fillHome, manifest => {
      const ref = (state: string) => manifest.evidenceIndex[routeEvidence(home, state)[0]!];
      ref("default").viewport = "393x852";
      ref("loading").fixtureSha256 = "b".repeat(64);
      ref("empty").copySha256 = "d".repeat(64);
      ref("error").crop = [0, 44, 320, 436];
      ref("unauthorized").crop = [0, 44, 320, 480];
      delete ref("long-copy").copySha256;
      ref("keyboard").viewport = "320x480@2x";
      ref("keyboard").crop = [0, 0, 320, 480];
    });
    const status = await evaluateDesignQaEvidence(root);
    for (const name of ["default", "loading", "empty", "error", "unauthorized", "long-copy"]) {
      expect(status.releaseErrors).toContain(`DESIGN_QA_ROUTE_STATE_EVIDENCE_INCOMPLETE:${home}:${name}`);
    }
    expect(status.releaseErrors.some(e => e.endsWith(":keyboard"))).toBe(false);
  });

  it("rejects an unresolved additional state on a supposedly complete page", async () => {
    const root = await createEvidenceFixture(manifest => {
      fillHome(manifest);
      homeCoverage(manifest).states.push({ state: "retry", applicability: "applicable", result: "blocked", evidenceFiles: [] });
    });
    expect((await evaluateDesignQaEvidence(root)).releaseErrors).toContain(`DESIGN_QA_ROUTE_STATE_BLOCKED:${home}:retry`);
  });

  it("rejects malformed collections and findings without throwing or interpreting strings as booleans", async () => {
    const root = await createEvidenceFixture(() => {});
    const path = resolve(root, "docs/evidence/visual/current-source-acceptance.json");
    const m = JSON.parse(await readFile(path, "utf8"));
    for (const fault of [null, { ...m, routeCoverage: [null] }, { ...m, findings: [{ ...m.findings[0], severity: "p0" }] },
      { ...m, routeCoverage: [{ ...m.routeCoverage[0], matrixComplete: "false" }] },
      { ...m, devtools: { ...m.devtools, consoleEvidenceFiles: 1 } }]) {
      await writeFile(path, JSON.stringify(fault));
      expect(await evaluateDesignQaEvidence(root)).toMatchObject({
        ok: false, releaseReady: false, structuralErrors: ["DESIGN_QA_MANIFEST_COLLECTIONS_INVALID"]
      });
    }
  });

  it("keeps a partial native capture available without completing a route", async () => {
    const root = await createEvidenceFixture(manifest => {
      homeCoverage(manifest).states = [{
        state: "default", applicability: "applicable", result: "blocked", evidenceFiles: [routeEvidence(home, "default")[1]]
      }];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toEqual([]);
    expect(status.releaseErrors).toContain(`DESIGN_QA_ROUTE_MATRIX_INCOMPLETE:${home}`);
  });

  it("rejects duplicate routes, states and device rows even if the first entry would win", async () => {
    const root = await createEvidenceFixture(manifest => {
      fillHome(manifest);
      homeCoverage(manifest).states.push({ state: "default", applicability: "applicable", result: "blocked", evidenceFiles: [] });
      manifest.routeCoverage.push({ route: home, matrixComplete: false, result: "blocked", evidenceFiles: [] });
      manifest.devices = [
        { platform: "ios", result: "passed", evidenceFiles: ["docs/evidence/fixture-ios.png"] },
        { platform: "ios", result: "blocked", evidenceFiles: [] }
      ];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toEqual(expect.arrayContaining([
      `DESIGN_QA_DUPLICATE_ROUTE:${home}`, `DESIGN_QA_DUPLICATE_STATE:${home}:default`, "DESIGN_QA_DUPLICATE_DEVICE:ios"
    ]));
  });

  it("does not accept a route whose entire matrix is marked inapplicable", async () => {
    const root = await createEvidenceFixture(manifest => {
      fillHome(manifest);
      homeCoverage(manifest).states = states.map(state => ({
        state, applicability: "not_applicable", result: "passed", evidenceFiles: [],
        reason: "Long but invalid when applied to the default state of a real page."
      }));
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.releaseErrors).toContain(`DESIGN_QA_DEFAULT_STATE_REQUIRED:${home}`);
  });

  it("refuses JSON in place of route captures, comparisons and hardware evidence", async () => {
    const device = "docs/evidence/fixture-ios.png";
    const root = await createEvidenceFixture(manifest => {
      fillHome(manifest);
      manifest.devices = [{ platform: "ios", result: "passed", evidenceFiles: [device] }];
    });
    const paths = [...routeEvidence(home, "default"), device];
    for (const path of paths) {
      const content = Buffer.from(JSON.stringify({ path, detail: "Synthetic JSON alone does not demonstrate any visual state." }));
      await replaceEvidence(root, path, content, "application/json");
    }
    const status = await evaluateDesignQaEvidence(root);
    for (const path of paths) expect(status.structuralErrors).toContain(`DESIGN_QA_VISUAL_IMAGE_REQUIRED:${path}`);
  });

  it.each([[0, 1], [1, 2], [0, 2]])("refuses the same bytes for roles %i and %i of a state", async (from, to) => {
    const root = await createEvidenceFixture(fillHome);
    const paths = routeEvidence(home, "default");
    await replaceEvidence(root, paths[to]!, await readFile(resolve(root, paths[from]!)), "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_ROLE_COLLISION:${home}:default`);
  });

  it("keeps the first decoded role and reports every later conflict in manifest order", async () => {
    const root = await createEvidenceFixture(fillHome);
    const original = await readFile(resolve(root, routeEvidence(home, "default")[0]!));
    const repeated = [states[0]!, states[2]!, states.at(-1)!];
    for (const state of repeated) {
      await replaceEvidence(root, routeEvidence(home, state)[1]!, original, "image/png");
    }
    const result = await evaluateDesignQaEvidence(root);
    expect(result.structuralErrors.filter(code => code.startsWith("DESIGN_QA_EVIDENCE_ROLE_COLLISION:")))
      .toEqual(repeated.map(state => `DESIGN_QA_EVIDENCE_ROLE_COLLISION:${home}:${state}`));
    expect(result.releaseReady).toBe(false);
  });

  it("compares decoded pixels when file metadata differs between a reference and capture", async () => {
    const root = await createEvidenceFixture(fillHome);
    const [reference, native] = routeEvidence(home, "default");
    const original = await readFile(resolve(root, reference!));
    const edited = Buffer.concat([
      original.subarray(0, -12), pngChunk("tEXt", Buffer.from("Comment\0synthetic fixture")), original.subarray(-12)
    ]);
    await replaceEvidence(root, native!, edited, "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toEqual([`DESIGN_QA_EVIDENCE_ROLE_COLLISION:${home}:default`]);
  });

  it("retains a documented optional state and a restored page matching its original appearance", async () => {
    const root = await createEvidenceFixture(manifest => {
      fillHome(manifest);
      const keyboard = homeCoverage(manifest).states.find((item: { state: string }) => item.state === "keyboard");
      Object.assign(keyboard, {
        applicability: "not_applicable", reason: "This isolated fixture has no editable controls or keyboard intent.",
        evidenceFiles: []
      });
    });
    const original = await readFile(resolve(root, routeEvidence(home, "default")[1]!));
    await replaceEvidence(root, routeEvidence(home, "back-restore")[1]!, original, "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toEqual([]);
    expect(status.releaseErrors.filter(item => item.includes(home))).toEqual([]);
  });

  it("refuses a linked directory leading to visual evidence outside the repository", async () => {
    const root = await createEvidenceFixture(fillHome);
    const outside = await mkdtemp(resolve(tmpdir(), "cisme-external-qa-"));
    temporaryRoots.push(outside);
    const path = routeEvidence(home, "default")[1]!;
    const folder = dirname(resolve(root, path));
    await cp(folder, outside, { recursive: true });
    await rm(folder, { recursive: true });
    await symlink(outside, folder, "dir");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_PATH_OUTSIDE_REPOSITORY:${path}`);
  });

  it("rejects evidence filed under the wrong DevTools category", async () => {
    const root = await createEvidenceFixture((manifest) => {
      const hash = manifest.packageSourceSha256.slice(0, 8);
      manifest.devtools.consoleEvidenceFiles = [`docs/evidence/devtools-package-${hash}-compile.png`];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toEqual(expect.arrayContaining([
      expect.stringContaining("DESIGN_QA_EVIDENCE_TYPE_MISMATCH:console:")
    ]));
  });

  it("rejects evidence metadata whose category contradicts the manifest list", async () => {
    const root = await createEvidenceFixture(() => {}, (manifest) => {
      const path = manifest.devtools.consoleEvidenceFiles[0];
      manifest.evidenceIndex[path].kind = "devtools_compile";
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toEqual(expect.arrayContaining([
      expect.stringContaining("DESIGN_QA_EVIDENCE_KIND_MISMATCH:console:")
    ]));
  });

  it("rejects renamed or mutated evidence whose digest no longer matches", async () => {
    const root = await createEvidenceFixture(() => {}, (manifest) => {
      const path = manifest.devtools.compileEvidenceFiles[0];
      manifest.evidenceIndex[path].sha256 = "0".repeat(64);
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toEqual(expect.arrayContaining([
      expect.stringContaining("DESIGN_QA_EVIDENCE_DIGEST_MISMATCH:")
    ]));
  });

  it("rejects a header-only fake image even when its digest and dimensions metadata match", async () => {
    const root = await createEvidenceFixture(() => {});
    const manifestPath = resolve(root, "docs/evidence/visual/current-source-acceptance.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, any>;
    const path = manifest.devtools.compileEvidenceFiles[0] as string;
    const fake = Buffer.alloc(128);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(fake, 0);
    fake.writeUInt32BE(width, 16);
    fake.writeUInt32BE(height, 20);
    await writeFile(resolve(root, path), fake);
    manifest.evidenceIndex[path].sha256 = createHash("sha256").update(fake).digest("hex");
    manifest.evidenceIndex[path].bytes = fake.length;
    await writeFile(manifestPath, JSON.stringify(manifest));

    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_IMAGE_STRUCTURE_INVALID:${path}`);
  });

  it("rejects unreferenced entries left in the current evidence index", async () => {
    const root = await createEvidenceFixture(() => {}, (manifest) => {
      const exemplar = Object.values(manifest.evidenceIndex)[0] as Record<string, unknown>;
      manifest.evidenceIndex["docs/evidence/visual/current-run/native/orphan.png"] = {
        ...exemplar,
        sha256: "0".repeat(64)
      };
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toContain("DESIGN_QA_EVIDENCE_UNREFERENCED:docs/evidence/visual/current-run/native/orphan.png");
  });

  it("rejects typed DevTools evidence from a different source hash", async () => {
    const root = await createEvidenceFixture((manifest) => {
      manifest.devtools.networkEvidenceFiles = ["docs/evidence/devtools-package-deadbeef-network.har"];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(false);
    expect(status.structuralErrors).toEqual(expect.arrayContaining([
      expect.stringContaining("DESIGN_QA_EVIDENCE_HASH_MISMATCH:network:")
    ]));
  });

  it("does not accept compile or route screenshots in place of a missing Console category", async () => {
    const root = await createEvidenceFixture((manifest) => {
      manifest.devtools.consoleEvidenceFiles = [];
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.ok).toBe(true);
    expect(status.releaseReady).toBe(false);
    expect(status.releaseErrors).toContain("DESIGN_QA_CURRENT_CONSOLE_EVIDENCE_REQUIRED");
  });

  it("does not accept a three-file route count without the required state matrix", async () => {
    const root = await createEvidenceFixture((manifest) => {
      const route = manifest.routeCoverage.find((entry: Record<string, any>) => entry.route === "pages/home/index");
      route.result = "passed";
      route.matrixComplete = true;
      route.evidenceFiles = [
        "docs/evidence/visual/current-run/web/home-default-375x812.png",
        `docs/evidence/visual/current-run/native/home-default-${manifest.packageSourceSha256.slice(0, 8)}-375x812.png`,
        `docs/evidence/visual/current-run/comparisons/home-default-${manifest.packageSourceSha256.slice(0, 8)}.png`
      ];
      delete route.states;
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.releaseReady).toBe(false);
    expect(status.releaseErrors).toContain("DESIGN_QA_ROUTE_STATE_MISSING:pages/home/index:default");
  });
});

describe("design QA independent evidence files", () => {
  const shop = "pages/shop/index";
  const twoPages = (manifest: Record<string, any>) => {
    fillHome(manifest);
    fillRoute(manifest.routeCoverage.find((row: { route: string }) => row.route === shop));
  };

  it("does not let a path alias supply a second capture of a restored page", async () => {
    const original = routeEvidence(home, "default")[1]!;
    const alias = original.replace("docs/", "docs/./");
    const root = await createEvidenceFixture(fillHome, manifest => {
      const restored = homeCoverage(manifest).states.find((row: { state: string }) => row.state === "back-restore");
      delete manifest.evidenceIndex[restored.evidenceFiles[1]];
      restored.evidenceFiles[1] = alias;
      manifest.evidenceIndex[alias] = { ...manifest.evidenceIndex[original], state: "back-restore" };
    });
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_REUSED:${alias}`);
  });

  it("rejects an entire set of screenshots reused under another page's default state", async () => {
    const root = await createEvidenceFixture(twoPages);
    const copies = routeEvidence(shop, "default");
    for (const [i, path] of routeEvidence(home, "default").entries()) {
      await replaceEvidence(root, copies[i]!, await readFile(resolve(root, path)), "image/png");
    }
    const status = await evaluateDesignQaEvidence(root);
    for (const copy of copies) expect(status.structuralErrors).toContain(`DESIGN_QA_ROUTE_CAPTURE_REUSED:${copy}`);
  });

  it.each(["valid", "digest", "path", "reason", "viewport", "state", "fixture", "missing"])(
    "checks a shared loading state against a distinct file regardless of manifest order (%s)", async fault => {
      const original = routeEvidence(shop, "loading")[1]!;
      const copy = routeEvidence(home, fault === "state" ? "error" : "loading")[1]!;
      const root = await createEvidenceFixture(twoPages, manifest => {
        const from = manifest.evidenceIndex[original], to = manifest.evidenceIndex[copy];
        if (fault === "valid") to.crop = [0, 0, 320, 480];
        if (fault === "viewport") to.viewport = "375x812";
        if (fault === "fixture") to.fixtureSha256 = "d".repeat(64);
        if (fault !== "missing") to.sharedState = {
          sourcePath: fault === "path" ? copy : original,
          sourceSha256: fault === "digest" ? "f".repeat(64) : from.sha256,
          reason: fault === "reason" ? " " : "Both pages show the same full-screen loader before their own content arrives."
        };
      });
      const bytes = await readFile(resolve(root, original));
      const tagged = Buffer.concat([
        bytes.subarray(0, -12), pngChunk("tEXt", Buffer.from("Comment\0separate capture")), bytes.subarray(-12)
      ]);
      await replaceEvidence(root, copy, tagged, "image/png");
      const status = await evaluateDesignQaEvidence(root);
      if (fault === "valid") expect(status.structuralErrors).toEqual([]);
      else expect(status.structuralErrors.some(error => error.startsWith("DESIGN_QA_ROUTE_CAPTURE_REUSED:"))).toBe(true);
    }
  );

  it("decodes DevTools screenshots before accepting them as separate categories", async () => {
    const root = await createEvidenceFixture(() => {});
    const { devtools } = JSON.parse(await readFile(resolve(root, "docs/evidence/visual/current-source-acceptance.json"), "utf8"));
    const bytes = await readFile(resolve(root, devtools.compileEvidenceFiles[0]));
    await replaceEvidence(root, devtools.consoleEvidenceFiles[0], Buffer.concat([
      bytes.subarray(0, -12), pngChunk("tEXt", Buffer.from("Comment\0different category")), bytes.subarray(-12)
    ]), "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_ROLE_COLLISION:${devtools.consoleEvidenceFiles[0]}`);
  });

  it("rejects a PNG with intact pixels and an incorrect chunk CRC even when the file digest matches", async () => {
    const root = await createEvidenceFixture(() => {});
    const { devtools } = JSON.parse(await readFile(resolve(root, "docs/evidence/visual/current-source-acceptance.json"), "utf8"));
    const path = devtools.compileEvidenceFiles[0];
    const image = validPng(10);
    // The last four bytes are the IEND checksum, outside the encoded pixel data.
    image[image.length - 1] = image[image.length - 1]! ^ 1;
    await replaceEvidence(root, path, image, "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_IMAGE_STRUCTURE_INVALID:${path}`);
    expect(status.structuralErrors).not.toContain(`DESIGN_QA_EVIDENCE_DIGEST_MISMATCH:${path}`);
  });

  it("rejects a valid PNG container with undecodable DevTools pixels", async () => {
    const root = await createEvidenceFixture(() => {});
    const { devtools } = JSON.parse(await readFile(resolve(root, "docs/evidence/visual/current-source-acceptance.json"), "utf8"));
    const path = devtools.compileEvidenceFiles[0];
    const image = validPng(10);
    await replaceEvidence(root, path, Buffer.concat([
      image.subarray(0, 33), pngChunk("IDAT", Buffer.from("not a valid compressed scanline")), image.subarray(-12)
    ]), "image/png");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors).toContain(`DESIGN_QA_EVIDENCE_IMAGE_STRUCTURE_INVALID:${path}`);
  });
});

it("rejects stale or contradictory DevTools JSON receipts and a copied receipt used for another category", async () => {
  const root = await createEvidenceFixture(manifest => {
    manifest.devtools.networkEvidenceFiles = [`docs/evidence/fixture-${manifest.packageSourceSha256.slice(0, 8)}-network.json`];
    manifest.devtools.networkFailures = 0;
  });
  const { devtools, packageSourceSha256 } = JSON.parse(await readFile(resolve(root, "docs/evidence/visual/current-source-acceptance.json"), "utf8"));
  const compile = devtools.compileEvidenceFiles[0], consoleFile = devtools.consoleEvidenceFiles[0], network = devtools.networkEvidenceFiles[0];
  const receipt = { packageSourceSha256, captures: [{ tool: "get_simulator_console", matches: 0 }] };
  await replaceEvidence(root, compile, Buffer.from(JSON.stringify({ packageSourceSha256: "f".repeat(64), failed: 1 })), "application/json");
  await replaceEvidence(root, consoleFile, Buffer.from(JSON.stringify(receipt)), "application/json");
  await replaceEvidence(root, network, Buffer.from(JSON.stringify(receipt, null, 2)), "application/json");
  const status = await evaluateDesignQaEvidence(root);
  expect(status.structuralErrors).toEqual(expect.arrayContaining([
    `DESIGN_QA_DEVTOOLS_RECEIPT_INVALID:${compile}`,
    `DESIGN_QA_EVIDENCE_ROLE_COLLISION:${network}`,
    `DESIGN_QA_DEVTOOLS_RECEIPT_INVALID:${network}`
  ]));
  expect(status.structuralErrors.some(error => error.endsWith(consoleFile))).toBe(false);
});

it("checks both generator and capture-batch metadata in DevTools JSON", async () => {
  const root = await createEvidenceFixture(() => {});
  const manifest = JSON.parse(await readFile(resolve(root, "docs/evidence/visual/current-source-acceptance.json"), "utf8"));
  const name = manifest.devtools.consoleEvidenceFiles[0];
  const clean = { sourceSha256: manifest.packageSourceSha256, tool: "wechatide 1 get_simulator_console", matches: 0 };
  for (const change of [{ matches: 2 }, { sourceSha256: "a".repeat(64) }, { tool: "wechatide 1 get_simulator_network" },
    { result: "FAILED_CAPTURE" }, { captures: [{ tool: "get_simulator_console", matches: 7 }] }, {}]) {
    await replaceEvidence(root, name, Buffer.from(JSON.stringify({ ...clean, ...change })), "application/json");
    const status = await evaluateDesignQaEvidence(root);
    expect(status.structuralErrors.includes(`DESIGN_QA_DEVTOOLS_RECEIPT_INVALID:${name}`)).toBe(!!Object.keys(change).length);
  }
});
