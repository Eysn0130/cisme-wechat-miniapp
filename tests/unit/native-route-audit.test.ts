import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { evaluateDesignQaEvidence } from "../../scripts/design-qa-lib";
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditNativeRoutes, unregisteredPageSources } from "../../scripts/audit-native-routes";

describe("native route source audit", () => {
  it("keeps all registered routes, access policies, source paths and evidence gates inspectable", async () => {
    const audit = await auditNativeRoutes();
    expect(audit.routes).toHaveLength(48);
    expect(audit.unregisteredPageSources).toEqual([]);
    expect(audit.evidenceManifestMatchesSource).toBe(true);
    const source = JSON.parse(await readFile("docs/evidence/visual/current-source-acceptance.json", "utf8"));
    const gate = await evaluateDesignQaEvidence();
    expect(gate.structuralErrors).toEqual([]);
    expect(source.routeCoverage).toHaveLength(audit.routes.length);
    // The audit must reflect the actual reviewed state. Requiring 48 blocked
    // routes forever would break CI on the very first accepted page.
    for (const { route, stateGate } of audit.routes) {
      const row = source.routeCoverage.find((entry: { route: string }) => entry.route === route);
      expect(stateGate).toEqual({ matrixComplete: row.matrixComplete, result: row.result });
      const unresolved = gate.releaseErrors.some(code => code.split(":")[1] === route);
      expect(stateGate).toEqual(unresolved
        ? { matrixComplete: false, result: "blocked" }
        : { matrixComplete: true, result: "passed" });
    }
    expect(audit.routes.find(row => row.route === "pages/home/index")?.access).toBe("member");
    expect(audit.routes.find(row => row.route === "pages/points/index")).toMatchObject({
      access: "member", sourceMarkers: { memberAccessCall: true, snapshotOwnerCall: true }
    });
    expect(audit.routes.find(row => row.route === "pages/points/index")?.apiPathExpressions).not.toContain("/v1/me/points/checkin");
    expect(audit.routes.find(row => row.route === "pages/home/index")?.serviceCallsites).toContain("readCareUsage");
  });
});

it("distinguishes detached page sources from registered redirects, nested components and helpers", async () => {
  const root = await mkdtemp(join(tmpdir(), "cisme-route-inventory-"));
  try {
    const dir = join(root, "pages/old");
    await mkdir(dir, { recursive: true });
    for (const file of ["redirect", "gone", "component"]) {
      await writeFile(join(dir, file + ".ts"), file === "component" ? "Component({})" : "Page({})");
      await writeFile(join(dir, file + ".json"), JSON.stringify({ component: file === "component" }));
      await writeFile(join(dir, file + ".wxml"), "<view/>");
    }
    await writeFile(join(dir, "helper.ts"), "// Page({})");
    await writeFile(join(dir, "stray.ts"), "Page({})");
    expect(await unregisteredPageSources(root, ["pages/old/redirect"])).toEqual(["pages/old/gone", "pages/old/stray"]);
    expect(await readFile(join(dir, "gone.ts"), "utf8")).toBe("Page({})");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
