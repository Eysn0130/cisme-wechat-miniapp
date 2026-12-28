/** Held only for the life of this page instance. Never publish owner keys in data. */
type Position = { top: number; pausedFor?: string };
const positions = new WeakMap<object, Position>();

export function rememberPageScroll(page: object, event: { scrollTop: number }) {
  if (!Number.isFinite(event.scrollTop)) return;
  const top = Math.max(0, event.scrollTop);
  // A permission gate can temporarily collapse the entire view. A real touch
  // cancels the pending restoration even if the user scrolls to the very top.
  if (top === 0 && positions.get(page)?.pausedFor) return;
  positions.set(page, { top });
}

export function clearPageScroll(page: object) {
  positions.delete(page);
}

export function cancelPageScrollRestore(page: object) {
  if (positions.get(page)?.pausedFor) clearPageScroll(page);
}

export function pausePageScroll(page: object, key: string) {
  const position = positions.get(page);
  if (!key || !position?.top || position.pausedFor) return clearPageScroll(page);
  positions.set(page, { top: position.top, pausedFor: key });
}

export function resumePageScroll(page: object, key: string, current: () => boolean, wait?: (restore: () => void, valid: () => boolean) => void) {
  const position = positions.get(page);
  if (!position?.pausedFor) return;
  if (position.pausedFor !== key || !current()) return clearPageScroll(page);
  const restore = () => {
    // Ignore completions after a second navigation, input or a new page read.
    if (positions.get(page) !== position) return;
    if (!current()) return clearPageScroll(page);
    const restored = { top: position.top };
    positions.set(page, restored);
    wx.pageScrollTo({
      scrollTop: restored.top, duration: 0,
      fail: () => { if (positions.get(page) === restored) clearPageScroll(page); }
    });
  };
  wx.nextTick(() => {
    const valid = () => positions.get(page) === position && current();
    if (wait && valid()) wait(restore, valid);
    else restore();
  });
}
