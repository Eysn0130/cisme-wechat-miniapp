import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("uses page color tokens for flat route paints that match the shared palette", () => {
  const read = (path: string) => readFileSync("apps/miniprogram/" + path, "utf8");
  const app = JSON.parse(read("app.json")) as {pages: string[]; subPackages: {root: string; pages: string[]}[]};
  const routes = [...app.pages, ...app.subPackages.flatMap(pkg => pkg.pages.map(name => pkg.root + "/" + name))];
  const palette = new Set(Array.from(read("app.wxss").matchAll(
    /--cisme-(?:plum|plum-deep|ink|ink-deep|muted|danger|lilac|page):\s*(#[a-f0-9]{6});/gi
  ), match => match[1]!.toLowerCase()));
  expect(palette.size).toBeGreaterThan(0);
  const literals: string[] = [];
  for (const route of routes) {
    // Gradients and var() fallbacks serve different purposes than flat colors.
    const paints = read(route + ".wxss").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(
      /[;{]\s*(?:color|background|background-color|border-color|border)\s*:\s*(?:[\d.]+(?:px|rpx)\s+solid\s+)?(#[a-f0-9]{6})(?=\s*(?:!important\s*)?[;}])/gi
    );
    for (const [, color] of paints) {
      if (color && palette.has(color.toLowerCase())) literals.push(route + " " + color);
    }
  }
  expect(literals).toEqual([]);
});

it("pins the native overscroll surfaces separately from the WXSS content background", () => {
  const read = (path: string) => readFileSync("apps/miniprogram/" + path, "utf8");
  const app = JSON.parse(read("app.json"));
  // Window JSON cannot resolve WXSS variables. Keep the existing native
  // undersurface and per-route overrides, including the white article view.
  expect(app.window.backgroundColor).toBe("#f7f1f8");
  const page = read("app.wxss").match(/--cisme-page:\s*(#[a-f0-9]{6});/i)?.[1];
  expect(page).toBe("#f7f2f8");
  const overrides: Record<string, string> = {};
  const routes = app.pages.concat(app.subPackages.flatMap((pkg: {root: string; pages: string[]}) =>
    pkg.pages.map(name => pkg.root + "/" + name)));
  for (const route of routes) {
    const color = JSON.parse(read(route + ".json")).backgroundColor;
    if (color) overrides[route] = color;
  }
  expect(overrides).toEqual({
    "pages/commission/index": "#faf7fb", "pages/shop/index": "#f7f4f8",
    "pages/records/index": page, "pages/post/index": "#ffffff"
  });
});
