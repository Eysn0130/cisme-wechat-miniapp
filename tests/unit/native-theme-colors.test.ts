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
