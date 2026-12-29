import { dismissNativeKeyboardOnTap } from "../../../../services/native-keyboard";

Component({
  options: { styleIsolation: "apply-shared" },
  properties: {
    trackingOnly: { type: Boolean, value: false },
    scanPending: { type: Boolean, value: false },
    scanError: { type: String, value: '' },
    heading: { type: Boolean, value: false },
    recovery: { type: Boolean, value: false },
    correcting: { type: Boolean, value: false },
    disabled: { type: Boolean, value: false },
    busy: { type: Boolean, value: false },
    trackingNumber: { type: String, value: "" },
    trackingLimit: { type: Number, value: 64 },
    carrierName: { type: String, value: "" },
    carrierCode: { type: String, value: "" },
    carrierLabels: { type: Array, value: [] },
    carrierIndex: { type: Number, value: 0 },
    carrierSuggestions: { type: Array, value: [] },
    carrierLoading: { type: Boolean, value: false },
    carrierRecovery: { type: Boolean, value: false },
    carrierMessage: { type: String, value: "" },
    manualCarrier: { type: Boolean, value: false },
    allowManualCarrier: { type: Boolean, value: false },
    requireCarrierCode: { type: Boolean, value: false },
    submitLabel: { type: String, value: "确认发货" },
  },
  methods: {
    dismissNativeKeyboardOnTap,
    input(event: WechatMiniprogram.Input) {
      this.triggerEvent("fieldinput", { field: event.currentTarget.dataset.field, value: event.detail.value });
    },
    blur() { this.triggerEvent("detect"); },
    scan() { this.triggerEvent("scan"); },
    pick(event: WechatMiniprogram.PickerChange) { this.triggerEvent("pick", { value: event.detail.value }); },
    recoverCarriers() {
      const d=this.data;
      if (d.carrierRecovery && d.carrierMessage && !d.carrierLoading && !d.disabled && !d.busy &&
          !d.trackingOnly && !d.recovery && !d.manualCarrier && !d.carrierName && !d.carrierCode && d.carrierLabels.length<2)
        this.triggerEvent("recovercarriers");
    },
    toggleManual() { this.triggerEvent("togglemanual"); },
    choose(event: WechatMiniprogram.TouchEvent) { this.triggerEvent("suggestion", { id: event.currentTarget.dataset.id }); },
    submit() { this.triggerEvent("register"); },
  },
});
