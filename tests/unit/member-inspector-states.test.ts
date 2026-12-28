import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const inspector = readFileSync("apps/miniprogram/pages/management-members/components/member-inspector/index.wxml", "utf8");

it("removes all identity and tab skeletons after an initial read fails", () => {
  for (const part of ["inspector-identity-placeholder", "inspector-tabs-placeholder", "inspector-skeleton"]) {
    const line = inspector.split("\n").find(row => row.includes(part));
    expect(line).toContain("loading");
    expect(line).toContain("!error");
  }
});

it("offers a single retry on initial failure and an inline retry when member data is retained", () => {
  const first = inspector.match(/<view wx:if="{{error}}"[^>]*>[\s\S]*?<\/view>/)?.[0];
  expect(first).toContain('class="{{member?\'inspector-error\':\'cisme-empty\'}}"');
  expect(first).toContain('aria-role="alert"');
  expect(first).toContain("{{error}}");
  expect(first).toContain('bindtap="retry" disabled="{{loading}}"');
  expect(first).toContain('<image wx:if="{{!member}}"');
  expect(inspector.match(/bindtap="retry"/g)).toHaveLength(1);
});
