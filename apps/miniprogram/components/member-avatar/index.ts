import { defaultMemberAvatar } from "../../services/member-avatar";

Component({
  options: { virtualHost: true },
  externalClasses: ["image-class"],
  properties: {
    src: String,
    kind: String,
    commercial: Boolean,
    size: { type: Number, value: 32 },
    sizeRpx: Number,
    fill: Boolean,
    mode: { type: String, value: "aspectFill" },
    placeholderSizeRpx: Number,
    badgeSize: { type: Number, value: 26 },
    intro: Boolean,
    lazyLoad: Boolean,
    label: String,
    decorative: Boolean
  },
  data: { imageSrc: defaultMemberAvatar, isPlaceholder: true },
  observers: {
    src(src: string) {
      const imageSrc = src || defaultMemberAvatar;
      this.setData({ imageSrc, isPlaceholder: imageSrc === defaultMemberAvatar });
    }
  },
  methods: {
    imageLoad(event: WechatMiniprogram.CustomEvent) {
      if (event.currentTarget.dataset.src === this.data.imageSrc) this.triggerEvent("avatarload", { src: this.data.imageSrc });
    },
    imageError(event: WechatMiniprogram.CustomEvent) {
      if (event.currentTarget.dataset.src === this.data.imageSrc && this.data.imageSrc !== defaultMemberAvatar) {
        const src = this.data.imageSrc;
        this.setData({ imageSrc: defaultMemberAvatar, isPlaceholder: true });
        this.triggerEvent("avatarerror", { src });
      }
    }
  }
});
