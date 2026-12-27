import {it,expect} from 'vitest';
import {parseProfitBill,reconcileProfitBill,parseOfficerTransferBill,reconcileOfficerTransferBills} from '../../services/api/src/sharingProfitBill';

const csv=[
 '分账时间,分账发起方,分账方,微信订单号,微信分账/回退单号,分账明细单号,商户分账/回退单号,订单金额,分账接收方,金额,业务类型,处理状态,分账描述,备注',
 '`2026-02-01 01:02:03,`m1,`m1,`tx,`wx,`detail,`PS1,`100.00,`openid,`27.00,`分出,`成功,"分享,佣金",',
 '`2026-02-01 01:02:03,`m1,`m1,`tx,`wx,`other,`PS1,`100.00,`m1,`72.40,`解冻,`成功,`解冻,',
 '总条数,分账成功出资金,分账失败已转回分账方,解冻资金给分账方,分账回退资金',
 '`2.0,`27.00,`0.0,`72.40,`0.00'
].join('\r\n');
function parse(input=csv){return parseProfitBill(Buffer.from(input),'2026-02-01','m1');}
it('parses verified WeChat payout records without mistaking the unfreeze for a second receipt',()=>{
 const {entries,releases}=parse();
 expect([...entries.values()]).toEqual([{transaction:'tx',providerOrder:'wx',detail:'detail',
  merchantOrder:'PS1',receiver:'openid',cents:2700,orderCents:10000}]);
 expect([...releases.values()]).toEqual([{transaction:'tx',providerOrder:'wx',detail:'other',
  merchantOrder:'PS1',receiver:'m1',cents:7240,orderCents:10000}]);
});
it.each([['27.00','27.001'],['2026-02-01','2026-01-31'],['分出','分账回退'],['2.0,','3.0,'],
 ['分账接收方','分账方'],['m1,`tx','m2,`tx'],['成功,','失败,'],['27.00','0.01'],['解冻,','分出,']])(
 'rejects malformed or unreconciled profit statements (%s)',(field,value)=>{
  expect(()=>parse(csv.replace(field,value))).toThrow();
 });

const paidSplit={state:'paid' as const,out_order_no:'PS1',provider_order_id:'wx',detail_id:'detail',
 provider_transaction_id:'tx',payment_cents:'10000',net_cents:'2700',unsplit_cents:'9940',ledger_ok:true,receiver:'openid'};
const closedSplit={...paidSplit,state:'closed' as const,out_order_no:'UF1',net_cents:'0',detail_id:'other',
 receiver:null,unsplit_cents:'7240'};
const [splitHeader,payout,release,splitSummary]=csv.split('\r\n');
function reconcile(input:string,locals:Parameters<typeof reconcileProfitBill>[3]=[paidSplit]){
 return reconcileProfitBill(Buffer.from(input),'2026-02-01','m1',locals);
}
const paidOnly=[splitHeader,payout,splitSummary,'1,27.00,0,0,0'].join('\n');
const releaseOnly=[splitHeader,release!.replace('PS1','UF1'),splitSummary,'1,0,0,72.40,0'].join('\n');
const noMovements=[splitHeader,splitSummary,'0,0,0,0,0'].join('\n');
it('counts one wallet receipt whether the statement includes an automatic merchant release or not',()=>{
 for(const statement of [csv,paidOnly])expect(reconcile(statement)).toEqual({localCount:1,providerCount:1,mismatches:0});
 expect(reconcile(csv,[{...paidSplit,unsplit_cents:null}]).mismatches).toBe(1);
 expect(reconcile(csv.replaceAll('72.40','73.00')).mismatches).toBe(1); // gross minus net ignores the fee
 expect(reconcile(csv.replaceAll('100.00','101.00')).mismatches).toBe(1);
 expect(reconcile(csv,[{...paidSplit,ledger_ok:false}]).mismatches).toBe(1);
 expect(reconcile(csv,[{...paidSplit,receiver:null}]).mismatches).toBe(1);
});
it('requires a submitted merchant-only unfreeze to match an exact release without any wallet count',()=>{
 expect(reconcile(releaseOnly,[closedSplit])).toEqual({localCount:0,providerCount:0,mismatches:0});
 expect(reconcile(noMovements,[])).toEqual({localCount:0,providerCount:0,mismatches:0});
 expect(reconcile(noMovements,[closedSplit]).mismatches).toBe(1);
 expect(reconcile(releaseOnly,[]).mismatches).toBe(1);
 for(const change of [{detail_id:'other2'},{provider_order_id:'wrong'},{provider_transaction_id:'wrong'},
     {payment_cents:'10001'},{unsplit_cents:null},{unsplit_cents:'7239'},{ledger_ok:false}]){
  expect(reconcile(releaseOnly,[{...closedSplit,...change}]).mismatches).toBe(1);
 }
});
it('does not let a matching officer receipt hide a changed, duplicated, or orphaned merchant release',()=>{
 for(const [from,to] of [['`tx','`other-tx'],['`wx','`other-wx'],['`PS1','`unrelated'],['`other','`detail'],['`m1,`72','`m2,`72'],
    ['`100.00','`101.00'],['`成功','`失败'],['`解冻','`逾期解冻'],['`解冻','`分账回退']] as const){
  expect(reconcile(csv.replace(release!,release!.replace(from,to))).mismatches).toBeGreaterThan(0);
 }
 const repeated=[splitHeader,payout,release,release!.replace('other','new'),splitSummary,'3,27.00,0,144.80,0'].join('\n');
 expect(reconcile(repeated).mismatches).toBeGreaterThan(0);
});
it('reports an inconsistent, incomplete, returned or ambiguous verified daily summary as a discrepancy',()=>{
 for(const totals of ['2,27,0,72.41,0','2,27,0.01,72.40,0','2,27,0,72.40,0.01','2,27,0,72.40',
  '2,27,0,72.40,0,0','2,27,0,,0','1,27,0,72.40,0']){
  expect(reconcile([splitHeader,payout,release,splitSummary,totals].join('\n'))).toEqual({localCount:1,providerCount:null,mismatches:1});
 }
 expect(reconcile(csv.replace('解冻资金给分账方','分账成功出资金')).mismatches).toBe(1);
 expect(reconcile(csv.replace(splitSummary!,'总条数,分账成功出资金')).mismatches).toBe(1);
});

const first='2026-02-01',second='2026-02-02';
const provider='1330000071100999991182020050700019480001',outBill='OF0123456789abcd';
const header='记账时间,微信支付业务单号,资金流水单号,业务名称,业务类型,收支类型,收支金额(元),账户结余(元),资金变更提交申请人,备注,业务凭证号';
const summary='资金流水总笔数,收入笔数,收入金额,支出笔数,支出金额';
function operation(day:string,direction?:'收入'|'支出'){
 const rows=[header,'`'+day+' 01:02:03,`other,`deposit,`充值,`充值,`收入,`100.00,`100.00,`system,`other,`OTHER'];
 if(direction)rows.push(['`'+day+' 20:00:15',provider,provider,'商家转账','运营账户',direction,'53.46','46.54','system',
   '"private,memo"',outBill].join(','));
 rows.push(summary,direction==='支出'?'`2,`1,`100.00,`1,`53.46':direction==='收入'?'`2,`2,`153.46,`0,`0.00':'`1,`1,`100.00,`0,`0.00');
 return rows.join('\r\n');
}
function statement(day:string,direction?:'收入'|'支出',merchant='m1'){
 return {day,transfer_movements:parseOfficerTransferBill(Buffer.from(operation(day,direction)),day,merchant)};
}
const success={out_order_no:outBill,provider_order_id:provider,net_cents:'5346',start_day:first,end_day:second,
 state:'paid',transfer_state:'SUCCESS',posted:true,settled:true};
const failed={...success,state:'review',transfer_state:'CANCELLED',posted:false,settled:false};
const pending={...failed,end_day:null,state:'processing',transfer_state:'WAIT_USER_CONFIRM'};
const debit=statement(first,'支出'),credit=statement(second,'收入'),empty=statement(second);
it('verifies the entire signed operations statement and stores only a joint digest and integer cents',()=>{
 const entries=debit.transfer_movements;
 expect(entries).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),cents:5346}]);
 expect(credit.transfer_movements).toEqual([{key:entries[0]!.key,cents:-5346}]);
 expect(statement(first,'支出','m2').transfer_movements[0]!.key).not.toBe(entries[0]!.key);
 for(const secret of [provider,outBill,'private','memo','system','OTHER'])expect(JSON.stringify(entries)).not.toContain(secret);
});
it('rejects malformed business and provider IDs, unverifiable dates, headers and summary totals',()=>{
 for(const [from,to] of [[provider,'133000001'],[first,second],['20:00:15','35:00:15'],['业务凭证号','资金流水单号'],
  ['收入金额','支出金额'],['100.00','110.00'],['`100.00,`1,`53.46','`100.00,`0,`53.46'],
  ['`2,`1','`3,`1'],['53.46','53.467'],[outBill,'OF00?'],['支出,53.46','未知,53.46']] as const){
  const modified=operation(first,'支出').replace(from,to);
  expect(()=>parseOfficerTransferBill(Buffer.from(modified),first,'m1')).toThrow();
 }
});
it('does not book a locked debit as paid before the signed terminal result and final-day evidence',()=>{
 for(const row of [pending,success,failed]){
  expect(reconcileOfficerTransferBills([debit],[row],'m1')[0]).toMatchObject({state:'pending',mismatches:0});
 }
 expect(reconcileOfficerTransferBills([debit,empty],[success],'m1').map(row=>row.state)).toEqual(['matched','matched']);
 expect(reconcileOfficerTransferBills([statement(first),statement(second,'支出')],[success],'m1').map(row=>row.state))
   .toEqual(['matched','matched']);
});
it('reconciles a next-day credit only for a confirmed failed or cancelled officer transfer',()=>{
 for(const transfer_state of ['FAIL','CANCELLED']){
  const reports=reconcileOfficerTransferBills([credit,debit],[{...failed,transfer_state}],'m1');
  expect(reports.map(row=>row.state)).toEqual(['matched','matched']);
  const returnedLater=reconcileOfficerTransferBills([debit,credit],[{...failed,transfer_state,end_day:first}],'m1');
  expect(returnedLater.map(row=>row.state)).toEqual(['matched','matched']);
 }
 for(const row of [success,{...failed,settled:true}]){
  expect(reconcileOfficerTransferBills([debit,credit],[row],'m1').every(report=>report.state==='mismatch')).toBe(true);
 }
 expect(reconcileOfficerTransferBills([debit,empty],[failed],'m1')[0]).toMatchObject({state:'mismatch'});
 expect(reconcileOfficerTransferBills([statement(first),credit],[failed],'m1')[1]).toMatchObject({state:'mismatch'});
});
it('detects missing, orphaned, duplicate, wrongly posted or cross-merchant payouts in either direction',()=>{
 const sameDay={...success,end_day:first};
 for(const row of [{...sameDay,net_cents:'5345'},{...sameDay,posted:false},{...sameDay,provider_order_id:'other-provider'},
    {...sameDay,out_order_no:'OF123456'}])
  expect(reconcileOfficerTransferBills([debit],[row],'m1')[0]).toMatchObject({state:'mismatch'});
 expect(reconcileOfficerTransferBills([debit],[],'m1')[0]).toMatchObject({state:'mismatch',local_count:0,provider_count:1});
 expect(reconcileOfficerTransferBills([statement(first)],[sameDay],'m1')[0]).toMatchObject({state:'mismatch',local_count:1,provider_count:0});
 const duplicate={day:first,transfer_movements:[...debit.transfer_movements,...debit.transfer_movements]};
 expect(reconcileOfficerTransferBills([duplicate],[sameDay],'m1')[0]).toMatchObject({state:'mismatch',provider_count:2});
 expect(reconcileOfficerTransferBills([debit],[sameDay],'m2')[0]).toMatchObject({state:'mismatch'});
});
