import { chromeStyle as geometryStyle, deriveChromeMetrics, type ChromeMetrics, type MenuGeometry } from "./layout-metrics";
export { deriveChromeMetrics, type ChromeMetrics } from "./layout-metrics";

export function chromeStyle(metrics: ChromeMetrics): string {
  const geometry = geometryStyle(metrics);
  return shouldReduceMotion()
    ? geometry + ";--cisme-load-repeat:0;--cisme-load-progress:0ms;--cisme-load-arrival:0ms;--cisme-motion-press:0ms;--cisme-motion-fade:0ms;--cisme-motion-sheet:0ms;--cisme-motion-scale:1"
    : geometry;
}

export function readChromeMetrics(): ChromeMetrics {
  const windowInfo = wx.getWindowInfo();
  let menu: MenuGeometry | undefined;
  try { menu = wx.getMenuButtonBoundingClientRect(); }
  catch { /* Base-library fallback uses measured window data above. */ }
  return deriveChromeMetrics(windowInfo, menu);
}

export function currentChromeStyle(): string {
  const app = getApp<IAppOption>();
  const metrics = readChromeMetrics();
  const style = chromeStyle(metrics);
  if (app?.globalData) {
    app.globalData.chromeMetrics = metrics;
    app.globalData.chromeStyle = style;
  }
  return style;
}

// Cache only the device grade decision. Live system preferences stay in WXSS.
let lowPerformance: boolean | undefined;
export function shouldReduceMotion(): boolean {
  if (lowPerformance !== undefined) return lowPerformance;
  try {
    const { benchmarkLevel } = wx.getDeviceInfo() as WechatMiniprogram.DeviceInfo & { benchmarkLevel?: number };
    lowPerformance = typeof benchmarkLevel === "number" && benchmarkLevel > 0 && benchmarkLevel <= 20;
    return lowPerformance;
  } catch {
    return false;
  }
}

export function motionDuration(_duration: number): number {
  // JavaScript-driven scrolling cannot reliably observe the OS motion setting
  // across supported WeChat base libraries, so recovery motion stays instant.
  return 0;
}
