import {referralPurchaseRule,type PointRules} from '../../services/points';

export type RuleRow = {title:string; summary:string; copy:string};
const row=(title:string,summary:string,copy:string):RuleRow=>({title,summary,copy});

export function pointRuleRows(r:PointRules):RuleRow[]{
  const tasks=r.taskVersion===2;
  const common=[
    row('护理记录',`每天 ${r.daily} 分 · 感受另加 ${r.note} 分`,'每天首次有效记录计分，同日使用多款产品只计一次。感受需满 10 个有效字。'),
    row('连续护理',`7 天 +${r.streak7} · 30 天 +${r.streak30}`,'每满一个周期奖励一次，中断后重新计算。无需每天洗发。'),
  ];
  const expiry=row('有效期',`${r.expiryMonths} 个自然月`,`到期前 ${r.reminderDays} 天提醒。取消订单释放冻结积分，已过期部分按原规则处理。退款退回的积分如已到期，有效期延长 ${r.refundGraceDays} 天。`);
  const balance=row('积分不足','后续积分优先抵扣','奖励撤回后余额不足，会产生欠分。补足前暂停使用。积分不可提现或转让。');
  const spending=`${r.pointsPerYuan} 分抵 1 元`;
  const limit=(r.discountBps/100).toFixed(0);
  if(!tasks)return [...common,
    row('首次建档',`+${r.questionnaire} 分`,'完成基础护理档案即可。跳过个人情况或拒绝可选授权不影响奖励。'),
    row('体验笔记',`每篇 ${r.post} 分 · 每周 ${r.postWeeklyLimit} 篇`,`通过安全检查后计分，官方精选另加 ${r.featured} 分。重复或无意义内容不计，删除或下架会撤回奖励。`),
    row('有效评论',`每条 ${r.comment} 分 · 每天 ${r.commentDailyLimit} 条`,'重复或无意义的评论不计分，删除或下架会撤回奖励。'),
    row('购物',`首购另加 ${r.firstOrder} 分`,'商品现金实付每满 1 元积 1 分，运费除外。活动商品按下单倍率计分。首购确认收货后处理，退款撤回奖励，不恢复首购资格。'),
    row('生日月',`首单再乘 ${r.birthdayMultiplier} 倍`,'生日须在下单前填写，每年可设置一次。生日月首单按商品原倍率加倍。'),
    row('邀请首购',`邀请人 +${r.inviteSponsor} · 好友 +${r.inviteFriend}`,referralPurchaseRule(r)),
    row('积分抵扣',spending,`单笔最多抵商品价的 ${limit}%，运费除外。正常上架商品也可全额用积分兑换。`),
    expiry,balance,row('规则变更','已得积分按原规则保留','变更将提前公示，仅适用于生效后的新记录。每项奖励只发一次。可在积分明细查看，有疑问请联系客服。')
  ];
  return [...common,
    row('个人资料',`首次完善 +${r.profile}`,`首次完善头像和昵称可获奖励。首次完整填写护理问卷另得 ${r.questionnaire} 分。`),
    row('发布心得',`每篇 ${r.originalPost} 分 · 每月 ${r.originalMonthlyLimit} 篇`,`首次公开发帖另加 ${r.firstPost} 分。原创护理心得与产品体验每篇只计一项。重复内容不计，删除或下架会撤回奖励。`),
    row('产品体验',`每篇 ${r.experiencePost} 分 · 每月 ${r.experienceMonthlyLimit} 篇`,'关联商品、填写使用天数，写下真实过程和感受。好评和差评同样计分。'),
    row('评论',`每条 ${r.comment} 分 · 每天 ${r.commentDailyLimit} 条`,`至少 ${r.commentMinHan} 个汉字。自评、重复、未公开或已撤回的评论不计分。点赞和浏览不计分。`),
    row('分享帖子',`每篇 ${r.share} 分 · 每天 ${r.shareDailyLimit} 篇`,'分享后，其他已登录会员有效访问才计分。同一篇每天只计一次，按北京时间计算。'),
    row('改进建议',`每条 ${r.suggestion} 分 · 每月 ${r.suggestionMonthlyLimit} 条`,'建议审核通过后计分。'),
    row('购物',`日常 ${r.dailyShoppingMultiplier} 倍 · 普通首购 +${r.firstOrder}`,`商品现金实付每满 1 元积 ${r.shoppingPointsPerYuan} 基础分，运费除外。预售商品标注 3 倍时不叠加日常倍率。支付核实后到账，退款按原订单扣回。`),
    row('邀请首购',`邀请人 +${r.inviteSponsor} · 好友 +${r.inviteFriend}`,referralPurchaseRule(r)),
    row('分享成交',`每单 ${r.shareOrder} 分`,`除受邀首单外，奖励下单前 ${r.shareOrderWindowDays} 天内首个有效分享人。一单只奖一次。商品现金全退会撤回固定奖励，部分退款后仍有实付则保留。积分与分享官佣金分开计算。`),
    row('每月 '+r.memberDay+' 日',spending,`按北京时间，可多次抵扣。每笔最多抵参与商品券后现金额的 ${limit}%，运费除外。礼品按标价单独兑换，库存不足不扣分。`),
    row('退款','按比例退回抵扣积分','按商品现金实际退款比例退回。已下单和已发放的奖励按原规则处理。'),
    expiry,balance
  ];
}
