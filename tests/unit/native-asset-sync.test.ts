import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const sourceRoot = resolve(import.meta.dirname, "../..");
const icons = "apps/miniprogram/assets/icons";

it("rebuilds native icons twice with the approved back stroke and no external prototype", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "cisme-native-assets-"));
  try {
    const run = (name: string) => exec("npm", ["--offline", "run", name], {
      cwd: root, env: { ...process.env, npm_config_cache: resolve(root, "npm-cache"), TSX_DISABLE_CACHE: "1" }
    });
    await mkdir(resolve(root, "scripts"));
    for (const file of ["package.json", "scripts/sync-prototype-assets.ts", "scripts/sync-miniprogram-icons.ts",
      "apps/miniprogram/assets/cisme/cisme-home-background-v1.jpg", icons]) {
      await cp(resolve(sourceRoot, file), resolve(root, file), { recursive: true });
    }
    await symlink(resolve(sourceRoot, "node_modules"), resolve(root, "node_modules"), "dir");
    const approved = (await readdir(resolve(sourceRoot, icons))).filter(name => name.endsWith(".svg")).sort();
    await unlink(resolve(root, icons, "arrow-left-ink.svg"));
    for (let attempt = 0; attempt < 2; attempt++) {
      await run("assets:sync");
      expect((await readdir(resolve(root, icons))).filter(name => name.endsWith(".svg")).sort()).toEqual(approved);
      for (const file of approved) {
        expect(await readFile(resolve(root, icons, file), "utf8"), file).toEqual(await readFile(resolve(sourceRoot, icons, file), "utf8"));
      }
    }
    await expect(run("assets:verify-prototype")).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("cisme-home-prototype")
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 20_000);
