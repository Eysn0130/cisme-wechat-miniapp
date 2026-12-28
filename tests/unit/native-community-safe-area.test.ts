import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps the last story above the full floating publish target and the bottom safe area', () => {
  const css = (file: string) => readFileSync('apps/miniprogram/' + file, 'utf8');
  const fab = css('custom-tab-bar/index.wxss').match(/\.community-fab\s*\{([^}]+)\}/)?.[1] ?? '';
  const feed = css('pages/community/index.wxss').match(/\.community-page\s*\{([^}]+)\}/)?.[1] ?? '';
  const offset = (rule: string) => Number(rule.match(/var\(--cisme-safe-bottom,\s*env\(safe-area-inset-bottom\)\)\s*\+\s*(\d+)px/)?.[1]);
  const height = Number(fab.match(/\bheight:\s*(\d+)px/)?.[1]);
  expect(height).toBeGreaterThan(0);
  expect(offset(feed)).toBeGreaterThanOrEqual(offset(fab) + height + 12);
});
