import {it,expect} from 'vitest';
import {parseProfitBill} from '../../services/api/src/sharingProfitBill';

const csv=[
 '分账时间,分账发起方,分账方,微信订单号,微信分账/回退单号,分账明细单号,商户分账/回退单号,订单金额,分账接收方,金额,业务类型,处理状态,分账描述,备注',
 '`2026-02-01 01:02:03,`m1,`m1,`tx,`wx,`detail,`PS1,`100.00,`openid,`27.00,`分出,`成功,"分享,佣金",',
 '`2026-02-01 01:02:03,`m1,`m1,`tx,`wx,`other,`PS1,`100.00,`m1,`72.40,`解冻,`成功,`解冻,',
 '总条数,分账成功出资金,分账失败已转回分账方,解冻资金给分账方,分账回退资金',
 '`2.0,`27.00,`0.0,`72.40,`0.00'
].join('\r\n');
function parse(input=csv){return parseProfitBill(Buffer.from(input),'2026-02-01','m1');}
it('parses verified WeChat payout records without mistaking the unfreeze for a second receipt',()=>{
 expect([...parse().values()]).toEqual([{transaction:'tx',providerOrder:'wx',detail:'detail',
  merchantOrder:'PS1',receiver:'openid',cents:2700}]);
});
it.each([['27.00','27.001'],['2026-02-01','2026-01-31'],['分出','分账回退'],['2.0,','3.0,'],
 ['分账接收方','分账方'],['m1,`tx','m2,`tx'],['成功,','失败,'],['27.00','0.01'],['解冻,','分出,']])(
 'rejects malformed or unreconciled profit statements (%s)',(field,value)=>{
  expect(()=>parse(csv.replace(field,value))).toThrow();
 });
