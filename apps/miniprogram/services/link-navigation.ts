// A WeChat navigation interrupted before its callbacks run must not leave
// an old shared link on a permanent loading screen.
const pending = new WeakMap<object, ReturnType<typeof setTimeout>>();

export function cancelLinkNavigation(page: object) {
  const timer = pending.get(page);
  if (timer !== undefined) clearTimeout(timer);
  pending.delete(page);
}

export function navigateLink(
  page: object,
  navigate: (callbacks: {success: () => void; fail: () => void; complete: () => void}) => void,
  onFailure: () => void,
) {
  if (pending.has(page)) return;
  const finish = (failed: boolean) => {
    if (pending.get(page) !== timer) return;
    cancelLinkNavigation(page);
    if (failed) onFailure();
  };
  const timer = setTimeout(() => finish(true), 8000);
  pending.set(page, timer);
  try {
    // A lone complete without success or fail is also an unknown result.
    navigate({success: () => finish(false), fail: () => finish(true), complete: () => finish(true)});
  } catch {
    finish(true);
  }
}
