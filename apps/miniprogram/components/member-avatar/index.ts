import { defaultMemberAvatar } from "../../services/member-avatar";

Component({
  options: { virtualHost: true },
  properties: {
    src: String,
    kind: String,
    size: { type: Number, value: 32 },
    badgeSize: { type: Number, value: 26 },
    decorative: Boolean
  },
  data: { imageSrc: defaultMemberAvatar },
  observers: {
    src(src: string) { this.setData({ imageSrc: src || defaultMemberAvatar }); }
  },
  methods: {
    imageError(event: WechatMiniprogram.CustomEvent) {
      if (event.currentTarget.dataset.src === this.data.imageSrc && this.data.imageSrc !== defaultMemberAvatar) {
        this.setData({ imageSrc: defaultMemberAvatar });
      }
    }
  }
});
