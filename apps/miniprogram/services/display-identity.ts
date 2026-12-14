import { officialEditorialPublisherId } from "./editorial-publisher";

export type CommunityIdentityBadge = "sharing-officer" | "administrator" | "official";
type MemberIdentityBadge = "sharing-officer" | "administrator" | "support" | "commercial";
export type MemberDisplayIdentity = "member" | MemberIdentityBadge;
const labels: Record<string, string> = {
  member: "普通会员",
  "sharing-officer": "分享官",
  administrator: "管理员",
  official: "CISME 官方",
  support: "官方客服",
  commercial: "CISME 商业会员"
};

export function identityLabel(kind: unknown): string {
  return typeof kind === "string" && Object.prototype.hasOwnProperty.call(labels, kind) ? labels[kind]! : "";
}

export function communityIdentityBadge(kind: unknown, authorId?: string): CommunityIdentityBadge | "" {
  if (authorId === officialEditorialPublisherId) return "official";
  return kind === "administrator" || kind === "sharing-officer" ? kind : "";
}

export function memberIdentityBadge(kind: unknown): MemberIdentityBadge | "" {
  return kind === "sharing-officer" || kind === "administrator" || kind === "support" || kind === "commercial" ? kind : "";
}

export function avatarIdentityBadge(kind: unknown, commercial: boolean) {
  return kind === "official" ? kind : memberIdentityBadge(kind) || (commercial ? "commercial" : "");
}

const badgesSeen = new Set<string>();

export function claimIdentityBadgeIntro(authorId: string, badge: CommunityIdentityBadge | MemberIdentityBadge): boolean {
  const key = authorId + ":" + badge;
  if (badgesSeen.has(key)) return false;
  badgesSeen.add(key);
  return true;
}
