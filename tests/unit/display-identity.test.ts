import {readFileSync,readdirSync} from 'node:fs';
import { expect, it, vi } from "vitest";
import { memberDisplayIdentities } from "../../services/api/src/displayIdentity";
import { avatarIdentityBadge, communityIdentityBadge, identityLabel, claimIdentityBadgeIntro, memberIdentityBadge } from "../../apps/miniprogram/services/display-identity";
import { officialEditorialPublisherId } from "../../apps/miniprogram/services/editorial-publisher";
import { feedColumnPatch, projectFeedCards } from "../../apps/miniprogram/services/feed-projection";

it("omits the badge for ordinary or unknown avatars and preserves each verified role", () => {
  for (const identity of ["member", "", undefined, "invalid"]) expect(avatarIdentityBadge(identity, false)).toBe("");
  for (const identity of ["sharing-officer", "administrator", "support", "official"]) {
    expect(avatarIdentityBadge(identity, false)).toBe(identity);
    expect(avatarIdentityBadge(identity, true)).toBe(identity);
  }
  expect(avatarIdentityBadge("member", true)).toBe("commercial");
  expect(avatarIdentityBadge("commercial",false)).toBe("commercial");
  expect(communityIdentityBadge("commercial","member")).toBe("");
});

it("uses effective administrative and explicit display grants together, and counts a sharing officer independently", async () => {
  const rows = [
    { id: "ordinary", grants: [], officer: false },
    { id: "officer", grants: [], officer: true },
    { id: "administrator", grants: ["community.moderate", "community.admin_badge"], officer: true },
    { id: "designationOnly", grants: ["community.admin_badge"], officer: false },
    { id: "support", grants: ["support.read", "support.reply", "community.admin_badge"], officer: false },
    { id: "finance", grants: ["commerce.refund.approve", "commission.settlement.approve"], officer: false },
    { id: "manager", grants: ["member.manage"], officer: true }
  ];
  const query = vi.fn().mockResolvedValue({ rows });
  const ids = rows.map(row => row.id);
  const projection = await memberDisplayIdentities({ query } as any, "test", ids);
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]![0]).toContain("g.revoked_at IS NULL");
  expect(query.mock.calls[0]![1].slice(0, 2)).toEqual([ids, "test"]);
  expect([...projection].map(([id, role]) => [id, role.privateIdentity, role.publicBadge])).toEqual([
    ["ordinary", "member", undefined],
    ["officer", "sharing-officer", "sharing-officer"],
    ["administrator", "administrator", "administrator"],
    ["designationOnly", "member", undefined],
    ["support", "support", undefined],
    ["finance", "member", undefined],
    ["manager", "administrator", "sharing-officer"]
  ]);
});

it("reserves the official mark for the official account and plays an intro only once for a given identity", () => {
  expect(communityIdentityBadge("official","ordinary")).toBe("");
  expect(communityIdentityBadge("support","ordinary")).toBe("");
  expect(communityIdentityBadge(undefined,officialEditorialPublisherId)).toBe("official");
  expect(identityLabel("member")).toBe("普通会员");
  expect(identityLabel("support")).toBe("官方客服");
  expect(identityLabel(undefined)).toBe("");
  expect(memberIdentityBadge("sharing-officer")).toBe("sharing-officer");
  expect(memberIdentityBadge("administrator")).toBe("administrator");
  expect(memberIdentityBadge("support")).toBe("support");
  expect(memberIdentityBadge("member")).toBe("");
  expect(memberIdentityBadge("official")).toBe("");
  expect(claimIdentityBadgeIntro("sample-author","administrator")).toBe(true);
  expect(claimIdentityBadgeIntro("sample-author","administrator")).toBe(false);
  expect(claimIdentityBadgeIntro("another-author","administrator")).toBe(true);
});

it("projects the badge and private overlay independently, then replaces a restored text-only card", () => {
  const story = { id:"story", kind:"formal", title:"护理故事", authorId:"officer", identityBadge:"sharing-officer" };
  const hidden = projectFeedCards([{ ...story, hidden:true, hiddenCoverId:"cover" }]);
  const restored = projectFeedCards([story]);
  expect(hidden[0][0]).toMatchObject({ hidden:true, hiddenCoverId:"cover", identityBadge:"sharing-officer" });
  expect(restored[0][0]).not.toHaveProperty("hidden");
  expect(feedColumnPatch(hidden,restored)).toEqual({ "feedColumns[0][0]":restored[0][0] });
  expect(feedColumnPatch(restored,projectFeedCards([{ ...story, identityBadge:undefined }])))
    .toMatchObject({ "feedColumns[0][0]":{ identityBadge:"" } });
});

it('binds a verified badge on every native member avatar except the static AI help icon',()=>{
 const root='apps/miniprogram';
 let count=0;
 for(const file of readdirSync(root,{recursive:true,encoding:'utf8'}).filter(name=>name.endsWith('.wxml'))){
  const body=readFileSync(root+'/'+file,'utf8');
  for(const [tag] of body.matchAll(/<member-avatar\b[^>]*>/g)){
   if(tag.includes('supportAiAvailable')&&tag.includes('cisme-ai-avatar-v1.png'))continue;
   expect(tag,file).toContain('kind="{{');count++;
  }
 }
 expect(count).toBeGreaterThan(25);
});
