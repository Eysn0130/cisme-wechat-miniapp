Component({
  options: {styleIsolation: "apply-shared"},
  properties: {
    title: String, state: String, photo: String, cropPhoto: Boolean,
    buyer: String, buyerCode: String, spec: String, orderCode: String,
    footer: String, amount: Boolean, late: Boolean, disabled: Boolean
  },
  methods: {
    choose() {
      if (!this.data.disabled) this.triggerEvent("choose");
    }
  }
});
