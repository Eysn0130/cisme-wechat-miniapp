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

it("keeps the member error passive for both retained and initial states", () => {
  expect(inspector).toContain('<read-notice wx:if="{{error}}" message="{{error}}"/>');
  expect(inspector).not.toMatch(/bind(?:tap|:retry)="retry"/);
  const notice = readFileSync("apps/miniprogram/components/read-notice/index.wxml", "utf8");
  expect(notice).toContain('aria-role="alert"');
  expect(notice).toContain("read-info-plum.svg");
  expect(notice).not.toContain("重试");
});
