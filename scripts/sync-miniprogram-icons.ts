import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const source = resolve(process.cwd(), "node_modules/@phosphor-icons/core/assets/thin");
const destination = resolve(process.cwd(), "apps/miniprogram/assets/icons");
const colors = {
  plum: "#56306f",
  ink: "#352a3a",
  muted: "#746979",
  active: "#3f2358",
  white: "#ffffff"
} as const;

const assets: Record<string, Array<keyof typeof colors>> = {
  "arrow-left": ["ink"],
  "bookmark-simple": ["plum", "white"],
  "caret-right": ["muted", "white"],
  check: ["plum", "white"],
  "check-circle": ["plum"],
  "clipboard-text": ["muted", "active"],
  clock: ["plum"],
  "chat-circle": ["plum"],
  copy: ["plum"],
  drop: ["muted", "active"],
  gear: ["plum"],
  gift: ["plum"],
  heart: ["plum", "white"],
  images: ["plum"],
  "link-simple": ["plum"],
  "list-checks": ["plum"],
  "lock-key": ["plum"],
  "magnifying-glass": ["ink"],
  "note-pencil": ["plum"],
  package: ["plum"],
  plus: ["white"],
  receipt: ["plum"],
  "share-network": ["plum", "white"],
  "shield-check": ["plum"],
  "spray-bottle": ["plum"],
  star: ["muted", "active"],
  storefront: ["plum"],
  "upload-simple": ["plum"],
  user: ["muted", "active"],
  "user-circle": ["plum"],
  users: ["muted", "active"],
  wallet: ["plum"]
};

// Keep project icons that are not generated from Phosphor: native pages still use them.
await mkdir(destination, { recursive: true });
let count = 0;
for (const [icon, variants] of Object.entries(process.argv.includes("--navigation-selection-only") ? {} : assets)) {
  const svg = await readFile(resolve(source, `${icon}-thin.svg`), "utf8");
  for (const variant of variants) {
    const color = colors[variant];
    const sourceSvg = icon === "caret-right" && variant === "white"
      ? await readFile(resolve(source, "../regular/caret-right.svg"), "utf8")
      : icon === "plus"
        ? await readFile(resolve(source, "../regular/plus.svg"), "utf8")
        : svg;
    let output = sourceSvg.replaceAll("currentColor", color);
    if (icon === "arrow-left" && variant === "ink") {
      // The compact native back control uses an extra outline in the 256-unit viewBox.
      if (output.split("<path ").length !== 2) throw new Error("ARROW_LEFT_SOURCE_CHANGED");
      output = output.replace("<path ", `<path stroke="${color}" stroke-width="8" stroke-linejoin="round" `);
    }
    await writeFile(resolve(destination, `${icon}-${variant}.svg`), output);
    count += 1;
  }
}

// Match the existing outline family with its filled weight for selected tabs.
for (const icon of ["drop", "storefront", "users", "user"]) {
  const svg = await readFile(resolve(source, `../fill/${icon}-fill.svg`), "utf8");
  await writeFile(resolve(destination, `tab-${icon}-selected.svg`), svg.replaceAll("currentColor", colors.white));
  count += 1;
}

console.log(`synced ${count} licensed Phosphor SVG variants`);
