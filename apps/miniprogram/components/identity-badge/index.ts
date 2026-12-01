import { avatarIdentityBadge, identityLabel } from "../../services/display-identity";

Component({
  options: { virtualHost: true },
  properties: {
    kind: String,
    commercial: Boolean,
    size: { type: Number, value: 24 },
    intro: Boolean,
    decorative: Boolean
  },
  data: { mark: "", label: "" },
  observers: {
    "kind,commercial"(kind: string, commercial: boolean) {
      const mark = avatarIdentityBadge(kind, commercial);
      this.setData({ mark, label: identityLabel(mark) });
    }
  }
});
