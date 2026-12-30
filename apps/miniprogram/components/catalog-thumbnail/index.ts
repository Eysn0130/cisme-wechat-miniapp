Component({
  options: { virtualHost: true },
  properties: {
    src: String,
    mode: { type: String, value: "aspectFill" },
    label: String
  },
  data: {
    shampoo: "/assets/commerce/product1-hero-v2.jpg",
    essence: "/assets/commerce/product2-hero-v2.jpg"
  }
});
