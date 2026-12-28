import {describe,it,expect} from 'vitest';
import type {DbClient} from '../../services/api/src/db';
import {sharingOrderView,sharingProfitAgreement,sharingWalletTotals} from '../../services/api/src/sharingOfficer';
import {sharingPolicyInput,sharingMonth,sharingTax,csvCell} from '../../services/api/src/sharingOfficerPolicy';

describe('sharing officer company rules',()=>{
 const policy={enabled:true,attributionDays:null,priority:'first',selfPurchase:false,basisPoints:1000,releaseDays:7,reason:'公司确认首期规则'};
 it('requires explicit attribution and money rules without silent defaults',()=>{
  expect(sharingPolicyInput(policy)).toEqual(policy);
  for(const field of ['enabled','attributionDays','priority','selfPurchase','basisPoints','releaseDays']){
   const value={...policy} as Record<string,unknown>;delete value[field];expect(()=>sharingPolicyInput(value)).toThrow();
  }
 });
 it('rejects self commission, fractional basis points and invalid release periods',()=>{
  for(const patch of [{selfPurchase:true},{basisPoints:10001},{basisPoints:999.1},{releaseDays:-1},{attributionDays:0},{priority:'random'}])
   expect(()=>sharingPolicyInput({...policy,...patch})).toThrow();
  expect(sharingPolicyInput({...policy,basisPoints:0,releaseDays:0,attributionDays:30,priority:'last'})).toMatchObject({basisPoints:0,releaseDays:0,attributionDays:30});
 });
 it('closes months at Shanghai midnight, including December rollover',()=>{
  expect(sharingMonth('2026-12',new Date('2026-12-31T16:00:00Z')).cutoff.toISOString()).toBe('2026-12-31T16:00:00.000Z');
  expect(()=>sharingMonth('2026-12',new Date('2026-12-31T15:59:59Z'))).toThrow();
  for(const invalid of ['2026-13','2026-1','2026-00','2026-10-01'])expect(()=>sharingMonth(invalid)).toThrow();
 });
 it('records reviewed tax rather than assuming a tax exemption or rate',()=>{
  expect(sharingTax(1980,0,'财务审核本次扣税为零')).toEqual({taxCents:0,taxNote:'财务审核本次扣税为零'});
  expect(sharingTax(1980,1980,'财务审核全额代扣')).toMatchObject({taxCents:1980});
  for(const value of [null,undefined,-1,1981,1.2])expect(()=>sharingTax(1980,value,'已审核')).toThrow();
  expect(()=>sharingTax(1980,10,' ')).toThrow();
 });
 it('neutralizes spreadsheet formulas without losing quotes/newlines',()=>{
  expect(csvCell('=1+1')).toBe('"\'=1+1"');expect(csvCell(' @SUM(A1)')).toBe('"\' @SUM(A1)"');
  expect(csvCell('订单"甲"\n乙')).toBe('"订单""甲""\n乙"');expect(csvCell(1980)).toBe('"1980"');
 });
});


describe('officer wallet payout projections',()=>{
 it('keeps the original profit-sharing agreement distinct from the new transfer terms',()=>{
  const date='2026-12-26';
  expect(sharingProfitAgreement(date)).toEqual(sharingProfitAgreement(date,'V2.0.4'));
  // Original signed template, calculated from commit 845ab86 for this date.
  expect(sharingProfitAgreement(date).digest).toBe('b3db2ea50dcf5e942add277fc729568fc3ca4dcbd3cb09c889cb22becfab7dff');
  expect(sharingProfitAgreement(date,'V2.0.5').digest).not.toEqual(sharingProfitAgreement(date).digest);
  expect(()=>sharingProfitAgreement(date,'V2.0.6')).toThrow('结算协议版本需核对');
 });
 it('binds the verified beneficiary and reads one aggregate without treating reservations as receipts',async()=>{
  const calls:unknown[][]=[];
  const result={issue:null,orderMonths:['2026-12','2026-10','2026-09','2026-08'],awaitingTransferOrderId:'older',
   orderCount:'4',attributionReviewCents:'0',pendingCents:'12000',availableCents:'0',paymentHeldCents:'12000',
   settledCents:'0',settledTaxCents:'0',settledNetCents:'0',outstandingRecoveryCents:'0',recoveryCashCents:'0',
   recoveryTaxCents:'0',paidMerchandiseCents:'40000',refundedMerchandiseCents:'0',recoveryCents:'0',
   reservedRecoveryCents:'0',netEarnedCents:'12000'};
  const client={query:async(sql:string,values:unknown[])=>{calls.push([sql,values]);return {rows:[result]};}} as DbClient;
  expect(await sharingWalletTotals(client,'owner',true)).toMatchObject({awaitingTransferOrderId:'older',
   orderMonths:result.orderMonths,metrics:{settledNetCents:0,paymentHeldCents:12000,orderCount:4},
   breakdown:{creditConvertedCents:0,netEarnedCents:12000}});
  expect(calls).toEqual([[expect.stringContaining('s.referrer_member_id=$1'),['owner',true,expect.any(Date)]]]);
  result.netEarnedCents='9007199254740992';
  await expect(sharingWalletTotals(client,'owner')).rejects.toMatchObject({code:'COMMISSION_LEDGER_AMOUNT_INVALID'});
 });
 it('only offers confirmation to the beneficiary of a current actionable merchant transfer',()=>{
  const row={accrued:3000,released:3000,reversed:0,paid:0,held:3000,recovered:0,order_status:'paid',
   profit_state:'processing',profit_basis:10000,profit_channel:'merchant_transfer',transfer_state:'WAIT_USER_CONFIRM',
   disputed:false,transfer_confirmable:true,profit_gross:3000,profit_tax:300,profit_net:2700,profit_offset:0,
   cash_merchandise_cents:10000,refunded:0,transfer_deadline:new Date(Date.now()+300000),package_sealed:'private-package',receiver_sealed:'private-recipient'};
  const owner=sharingOrderView(row,true,true);
  expect(owner.profitSharing).toMatchObject({channel:'merchant_transfer',state:'awaiting_confirmation',canConfirm:true,
   grossCents:3000,taxCents:300,netCents:2700,paidAt:null});
  expect(owner).toMatchObject({paymentHeldCents:3000,settledCents:0});
  const admin=sharingOrderView(row,true,false);
  expect(admin.profitSharing).toMatchObject({state:'awaiting_confirmation'});
  expect(admin.profitSharing).not.toHaveProperty('canConfirm');
  for(const secret of [row.package_sealed,row.receiver_sealed])expect(JSON.stringify([owner,admin])).not.toContain(secret);
  for(const change of [{profit_state:'review'},{profit_channel:'profit_sharing'},{transfer_state:'PROCESSING'},
   {disputed:true},{refunded:1},{transfer_confirmable:false},{transfer_deadline:null},{transfer_deadline:new Date(0)},{profit_net:0}]){
   const current=sharingOrderView({...row,...change},true,true).profitSharing;
   expect(current?.state).not.toBe('awaiting_confirmation');
   expect(current).not.toHaveProperty('canConfirm');
  }
 });
});
