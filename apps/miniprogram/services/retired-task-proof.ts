import { cancelLinkNavigation, navigateLink } from "./link-navigation";
import { currentChromeStyle } from "./layout";

/** Old links return to the existing community tab without reading or mutating a submission. */
export function retiredTaskProofPage(): WechatMiniprogram.Page.Options<
  { chromeStyle: string; returnFailed: boolean }, { returnToCommunity(): void }
> {
  return {
    data: { chromeStyle: currentChromeStyle(), returnFailed: false },
    onLoad() { this.returnToCommunity(); },
    onUnload() { cancelLinkNavigation(this); },
    returnToCommunity() {
      this.setData({ returnFailed: false });
      navigateLink(this,
        callbacks => wx.switchTab({ url: "/pages/community/index", ...callbacks }),
        () => this.setData({ returnFailed: true })
      );
    }
  };
}
