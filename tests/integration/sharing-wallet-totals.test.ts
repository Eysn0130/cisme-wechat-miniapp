import {afterAll,expect,it} from 'vitest';
import {testPool} from '@cisme/testkit';
import {sharingOrderView} from '../../services/api/src/sharingOfficer';
import {sharingWalletResult,sharingWalletSql} from '../../services/api/src/sharingWalletTotals';

// Exercise the actual PostgreSQL aggregation on synthetic projected facts. The
// outer CTEs supply receipt rows without writing orders, agreements or payouts.
const pool=testPool();
afterAll(async()=>{await pool.end();});
const projected=`SELECT * FROM jsonb_to_recordset($4::jsonb) AS r(
 order_id uuid, ordered_at timestamptz, order_status text, attribution_review_pending boolean,
 attribution_review_cash_cents bigint, basis_points integer, cash_merchandise_cents bigint, disputed boolean,
 refunded text, accrued text, reversed text, released text, paid text, held text, recovered text,
 cash_due bigint, tax_due bigint, profit_state text, profit_channel text, profit_basis bigint,
 profit_gross bigint, profit_net bigint, transfer_state text, transfer_deadline timestamptz, transfer_confirmable boolean)`;
const sql=`WITH sharing_settlement_line(member_id,state,tax_cents,net_cents) AS (
 VALUES ($1::uuid,'paid',100,900), ($1,'prepared',400,3600)),
 sharing_profit_order(member_id,state,tax_cents,net_cents) AS (
 VALUES ($1::uuid,'paid',30,270), ($1,'closed',0,0), ($1,'processing',90,810), (NULL::uuid,'paid',99,999))
 SELECT * FROM (${sharingWalletSql(projected)}) wallet`;
const id=(i:number)=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const fact=(i:number,patch:Record<string,unknown>={})=>({
 order_id:id(i),ordered_at:'2026-12-31T16:00:00Z',order_status:'paid',attribution_review_pending:false,
 basis_points:3000,cash_merchandise_cents:10000,refunded:0,disputed:false,accrued:3000,
 reversed:0,released:3000,paid:0,held:0,recovered:0,...patch
});
type Fact=ReturnType<typeof fact>;
async function aggregate(rows:Fact[],retired:boolean){
 const result=await pool.query(sql,[id(100),retired,new Date(),JSON.stringify(rows)]);
 expect(result.rowCount).toBe(1);
 return sharingWalletResult(result.rows[0]);
}
function expected(source:Fact[],retired:boolean){
 const rows=source.map(r=>sharingOrderView(r,retired));
 const metrics={attributionReviewCents:0,pendingCents:0,availableCents:0,paymentHeldCents:0,settledCents:0,
  outstandingRecoveryCents:0,recoveryCashCents:0,recoveryTaxCents:0,paidMerchandiseCents:0,refundedMerchandiseCents:0,
  orderCount:source.length,settledTaxCents:130,settledNetCents:1170};
 const breakdown={creditConvertedCents:0,recoveryCents:0,reservedRecoveryCents:0,netEarnedCents:0};
 for(const r of rows){
  for(const k of ['availableCents','paymentHeldCents','settledCents','outstandingRecoveryCents','recoveryCashCents','recoveryTaxCents'] as const)metrics[k]+=r[k];
  for(const k of ['creditConvertedCents','recoveryCents','reservedRecoveryCents','netEarnedCents'] as const)breakdown[k]+=r[k];
  metrics.attributionReviewCents+=r.attributionReviewCents??0;
  metrics.pendingCents+=r.pendingCents+r.paymentHeldCents-r.reservedRecoveryCents;
  metrics.paidMerchandiseCents+=r.cashMerchandiseCents;
  metrics.refundedMerchandiseCents+=r.refundedMerchandiseCents;
 }
 const awaiting=rows.filter(r=>r.profitSharing?.state==='awaiting_confirmation')
  .sort((a,b)=>Date.parse(a.profitSharing!.transferDeadline)-Date.parse(b.profitSharing!.transferDeadline)||(a.id<b.id?-1:1));
 const months=source.map(r=>new Date(Date.parse(r.ordered_at)+8*3600000).toISOString().slice(0,7));
 return {metrics,breakdown,awaitingTransferOrderId:awaiting[0]?.id??null,orderMonths:[...new Set(months)].sort().reverse()};
}

it('keeps paid receipts independent of an empty verified projection',async()=>{
 expect(await aggregate([],true)).toEqual(expected([],true));
});
it.each([true,false])('matches per-order buckets before summing for retired=%s',async retired=>{
 const rows=[fact(1),fact(2,{ordered_at:'2026-12-31T15:59:59.999Z',released:900,reversed:100,held:600}),
  fact(3,{profit_state:'review'}),fact(4,{profit_state:'expired'}),fact(5,{disputed:true}),
  fact(6,{profit_state:'processing',held:2500,reversed:2000,refunded:6667}),
  fact(7,{profit_state:'waiting',reversed:2999,refunded:9998}),
  fact(8,{paid:2500,reversed:1500,recovered:101}),fact(9,{paid:3000,reversed:2000,tax_due:170,cash_due:1530}),
  fact(10,{attribution_review_pending:true,attribution_review_cash_cents:5,accrued:0,released:0}),
  fact(11,{attribution_review_pending:true,attribution_review_cash_cents:99,disputed:true}),
  fact(12,{attribution_review_pending:true}),fact(13,{paid:3000,profit_state:'closed',profit_net:0}),
  fact(14,{profit_state:'waiting',released:0}),fact(15,{released:0,refunded:10000,reversed:3000})];
 expect(await aggregate(rows,retired)).toEqual(expected(rows,retired));
});
it('orders eligible confirmations by deadline at JS precision, then UUID across months',async()=>{
 const now=Date.now(),deadline=(ms:number)=>new Date(now+ms).toISOString();
 const transfer={profit_state:'processing',profit_channel:'merchant_transfer',profit_basis:10000,held:3000,
  transfer_state:'WAIT_USER_CONFIRM',transfer_confirmable:true,profit_gross:3000,profit_tax:300,profit_net:2700,transfer_deadline:deadline(60000)};
 const rows=[fact(1,{...transfer,ordered_at:'2026-12-26',transfer_deadline:deadline(600000)}),
  fact(2,{...transfer,ordered_at:'2026-09-01',disputed:true}),fact(3,{...transfer,ordered_at:'2026-08-01',transfer_deadline:deadline(-1)}),
  fact(4,{...transfer,ordered_at:'2026-10-11',transfer_deadline:deadline(300000)})];
 expect((await aggregate(rows,true)).awaitingTransferOrderId).toBe(id(4));
 rows.push(fact(9,{...transfer,transfer_deadline:deadline(120000).replace('Z','100Z')}),
  fact(8,{...transfer,transfer_deadline:deadline(120000).replace('Z','900Z')}));
 for(const [i,change] of [{profit_state:'review'},{profit_net:0},{refunded:1},{transfer_state:'PROCESSING'},
  {profit_channel:'profit_sharing'},{transfer_confirmable:false},{transfer_deadline:null},{profit_basis:null}].entries())
  rows.push(fact(20+i,{...transfer,...change}));
 const result=await aggregate(rows,true);
 expect(result).toEqual(expected(rows,true));
 expect(result.awaitingTransferOrderId).toBe(id(8));
});
it.each([
 [{paid:-1},'COMMISSION_LEDGER_AMOUNT_INVALID'],[{accrued:'9007199254740992'},'COMMISSION_LEDGER_AMOUNT_INVALID'],
 [{reversed:3001},'COMMISSION_LEDGER_INVARIANT'],[{released:3001},'COMMISSION_LEDGER_INVARIANT'],
 [{paid:3001},'COMMISSION_LEDGER_INVARIANT'],[{held:201,paid:2800},'COMMISSION_HOLD_EXCEEDS_RELEASED'],
 [{profit_state:'waiting',cash_merchandise_cents:9900000001},'COMMISSION_AMOUNT_INVALID']
] as const)('rejects invalid individual facts %o even when totals would balance',async (change,code)=>{
 const rows=[fact(1),fact(2,change)];
 expect(()=>expected(rows,true)).toThrow(expect.objectContaining({code}));
 await expect(aggregate(rows,true)).rejects.toMatchObject({code});
});
