import { expect,it } from "vitest";
import { clubRulesV1,clubRulesV2 } from "../../services/api/src/pointsLedger";
import { pointRuleRows } from "../../apps/miniprogram/pages/points/rules";
import { readFileSync } from "node:fs";

it("separates rates from details and keeps distinct policy versions",()=>{
  const old=pointRuleRows(clubRulesV1);
  const current=pointRuleRows(clubRulesV2);
  for(const rows of [old,current]){
    expect(new Set(rows.map(r=>r.title)).size).toBe(rows.length);
    for(const r of rows){
      expect(r.summary.length).toBeLessThan(23);
      expect(r.copy.length).toBeLessThan(100);
      expect(JSON.stringify(r)).not.toMatch(/undefined|NaN|新事实|按原快照/);
    }
  }
  const detail=(title:string)=>current.find(r=>r.title===title)!;
  expect(old.find(r=>r.title==="邀请首购")?.copy).toContain("确认收货");
  expect(detail("邀请首购").copy).toContain("普通首购奖励不叠加");
  expect(detail("分享成交").copy).toContain("商品现金全退");
  expect(detail("每月 18 日").copy).toContain("券后现金额的 20%");
  expect(detail("积分不足").copy).toContain("不可提现或转让");
  expect(detail("产品体验").copy).toContain("好评和差评同样计分");
  const alternate=pointRuleRows({...clubRulesV2,inviteFriend:141,inviteSponsor:190,shareOrderWindowDays:15,shareOrder:12});
  expect(alternate.find(r=>r.title==="邀请首购")?.summary).toBe("邀请人 +190 · 好友 +141");
  expect(alternate.find(r=>r.title==="分享成交")).toMatchObject({summary:"每单 12 分",copy:expect.stringContaining("下单前 15 天")});
});

it("distinguishes announced and current rule details and keeps actions accessible",()=>{
  const view=readFileSync("apps/miniprogram/pages/points/index.wxml","utf8");
  expect(view).toContain("ruleId:'next:'+nextPolicy.version");
  expect(view).toContain("ruleId:'current:'+rule.title");
  expect(view).toContain('aria-expanded="{{expandedRule===ruleId}}"');
  expect(view).toContain('wx:if="{{expandedRule===ruleId}}" class="rule-detail"');
  expect(view).toContain('bindtap="closeRules"');
});
