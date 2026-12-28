// The auto-height field can grow after the authorized form is remounted.
// Check only on a pending return, at most five times, and stop on new input.
export function waitForProductForm(restore: () => void, valid: () => boolean) {
  if (typeof wx.createSelectorQuery !== "function") return restore();
  const measure = (lastHeight = -1, remaining = 4) => {
    if (!valid()) return;
    wx.createSelectorQuery().select(".product-admin").boundingClientRect(rect => {
      if (!valid()) return;
      if (!rect || !remaining || (rect.height > 0 && rect.height === lastHeight)) return restore();
      setTimeout(() => measure(rect.height, remaining - 1), 80);
    }).exec();
  };
  measure();
}
