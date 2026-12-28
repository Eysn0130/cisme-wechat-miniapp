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

it('keeps the member code readable and the system status bar clear when the member card moves',()=>{
  const css=(page:string)=>readFileSync('apps/miniprogram/pages/'+page+'/index.wxss','utf8');
  const users=css('management-members');
  const width=Number(users.match(/\.users-identity\{[^}]*min-width:(\d+)px/)?.[1]);
  expect(width).toBeGreaterThanOrEqual(150);
  expect(users).toMatch(/\.users-number\{[^}]*white-space:normal;[^}]*word-break:break-all/);
  expect(css('profile')).toMatch(/\.profile-bar\{[^}]*position:fixed;[^}]*--cisme-topbar-height[^}]*pointer-events:none/);
  expect(css('post')).toMatch(/\.post-published\s*\{[^}]*color:#746c78/);
});

it('keeps the long care record actions inside a bounded vertical scroll area with bottom padding',()=>{
  const page='apps/miniprogram/pages/records/index';
  const markup=readFileSync(page+'.wxml','utf8');
  const sheet=markup.match(/<scroll-view class="record-detail__sheet"[\s\S]*?<\/scroll-view>/)?.[0]??'';
  expect(sheet).toContain('scroll-y="{{true}}"');
  expect(sheet).toContain('bindtap="openUsagePoints"');
  expect(sheet).toContain('bindtap="adjustUsageToday"');
  const css=readFileSync(page+'.wxss','utf8');
  expect(css).toMatch(/\.record-detail__sheet\s*\{[^}]*max-height:[^;]*--cisme-topbar-height/);
  expect(css).toMatch(/\.record-detail__content\s*\{[^}]*padding:[^;]*--cisme-safe-bottom/);
});
