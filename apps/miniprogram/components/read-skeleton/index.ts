import { shouldReduceMotion } from "../../services/layout";

// Pure presentation. The parent owns the request, access checks and terminal states.
Component({
  options: { virtualHost: true },
  properties: { shape: { type: String, value: "list" }, still: { type: Boolean, value: false } },
  data: { visible: true, reduced: false },
  lifetimes: {
    attached() { this.setData({ reduced: shouldReduceMotion() }); }
  },
  pageLifetimes: {
    hide() { this.setData({ visible: false }); },
    show() { this.setData({ visible: true }); }
  }
});
