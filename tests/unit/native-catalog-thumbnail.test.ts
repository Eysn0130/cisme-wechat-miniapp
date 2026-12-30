// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import sharp from "sharp";
import { expect, it } from "vitest";
import { nativeCatalogImage, catalogPlaceholderImage } from "../../apps/miniprogram/services/catalog";
import { nativePageComponents } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const root = "apps/miniprogram";
const styles = readFileSync(root + "/components/catalog-thumbnail/index.wxss", "utf8");

it("only reframes the two packaged shop banners, clearing the crop when the same row is reused", () => {
  const host = simulate.render(simulate.load({
    usingComponents: nativePageComponents(simulate),
    template: '<view><catalog-thumbnail id="thumb" src="{{photo}}" mode="aspectFit"/></view>',
    data: { photo: nativeCatalogImage("/assets/commerce/product1-glass-v4b.jpg") }
  }));
  host.attach(document.body);
  try {
    const thumb = host.querySelector("#thumb");
    expect(thumb.querySelector(".catalog-thumbnail__image--shampoo")).toBeTruthy();
    host.setData({ photo: "/assets/commerce/product2-hero-v2.jpg" });
    expect(thumb.querySelector(".catalog-thumbnail__image--shampoo")).toBeFalsy();
    expect(thumb.querySelector(".catalog-thumbnail__image--essence")).toBeTruthy();
    for (const photo of [catalogPlaceholderImage, "https://synthetic.invalid/assets/commerce/product2-hero-v2.jpg",
      "/pages/product/assets/product1-campaign-v2.jpg"]) {
      host.setData({ photo });
      expect(thumb.querySelector(".catalog-thumbnail__image--shampoo")).toBeFalsy();
      expect(thumb.querySelector(".catalog-thumbnail__image--essence")).toBeFalsy();
      expect(thumb.data).toMatchObject({ src: photo, mode: "aspectFit" });
    }
  } finally { host.detach(); }
});

// Bounding boxes cover the full sets, including the pump and tube cap, in
// the two approved source images. A right-aligned 1:1 crop cuts off the tube.
it.each([
  [1, "shampoo", 1030, 1560], [2, "essence", 963, 1743]
] as const)("keeps the full product set inside the square crop for banner %i", async (n, name, left, right) => {
  const {width, height} = await sharp(root + "/assets/commerce/product" + n + "-hero-v2.jpg").metadata();
  expect([width, height]).toEqual([1870, 841]);
  const widthPct = Number(styles.match(/width:([\d.]+)%;max-width:none/)?.[1]);
  const inset = Number(styles.match(new RegExp("__image--" + name + "\\{left:-([\\d.]+)%"))?.[1]);
  expect(widthPct / 100).toBeCloseTo(width / height, 4);
  const start = inset * height / 100;
  expect(start).toBeGreaterThanOrEqual(0);
  expect(start + height).toBeLessThanOrEqual(width);
  expect(start).toBeLessThan(left);
  expect(start + height).toBeGreaterThan(right);
  expect(Math.abs(start + height / 2 - (left + right) / 2)).toBeLessThan(4);
});

it.each(["checkout", "management-catalog", "management-product", "points", "management-points", "support", "management-support-chat"])(
  "registers the same native product thumbnail for %s", page => {
    const entry = root + "/pages/" + page + "/index";
    const config = JSON.parse(readFileSync(entry + ".json", "utf8"));
    expect(config.usingComponents["catalog-thumbnail"]).toBe("/components/catalog-thumbnail/index");
    expect(readFileSync(entry + ".wxml", "utf8")).toContain("<catalog-thumbnail ");
  });
