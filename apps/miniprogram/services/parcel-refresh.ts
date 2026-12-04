const timers = new WeakMap<object, ReturnType<typeof setInterval>>();

export function watchVisibleParcel(page: object, refresh: () => void) {
  if (!timers.has(page)) timers.set(page,setInterval(refresh,120_000));
}

export function stopWatchingParcel(page: object) {
  const timer = timers.get(page);
  if (timer !== undefined) clearInterval(timer);
  timers.delete(page);
}
