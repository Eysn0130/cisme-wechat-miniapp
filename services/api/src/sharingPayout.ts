import type {DbClient} from './db.js';
import {sharingFail as fail,sharingInt as int,sharingText as text} from './sharingOfficerPolicy.js';

type Row=Record<string,any>;
type Offset={orderId:string;orderNumber:string;amountCents:number};

export function payoutState(r:Row){
 return r.state!=='reviewed'?r.state:r.payout_unknown_at?'unknown':r.payout_by?'paying':'reviewed';
}

// The finance advisory lock serializes commands across admins. Order locks
// additionally serialize refund notifications with the pre-transfer check.
export async function lockOfficerOrders(client:DbClient,member:string){
 await client.query(`SELECT o.id FROM commerce_order o JOIN effective_commission_order_snapshot s ON s.order_id=o.id
  WHERE s.referrer_member_id=$1 AND s.program='sharing_officer' ORDER BY o.id FOR UPDATE OF o`,[member]);
}
export async function offsetPlan(client:DbClient,member:string,budget:number,ownOrder:string|null=null){
 // A long-running investigation retains its exact prior-order offsets, but
 // cannot consume the same cents twice or freeze unrelated future earnings.
 const rows=(await client.query(`SELECT b.*,COALESCE((
    SELECT sum((j->>'amountCents')::bigint) FROM sharing_profit_order p
    CROSS JOIN LATERAL jsonb_array_elements(p.offset_plan) j
    WHERE p.state='processing' AND p.member_id=b.member_id AND p.order_id IS DISTINCT FROM $2::uuid
     AND j->>'orderId'=b.order_id::text),0) AS reserved
   FROM sharing_recovery_balance b WHERE b.member_id=$1 ORDER BY b.paid_at,b.order_id`,[member,ownOrder])).rows;
 const entries:Offset[]=[];
 let remaining=budget,carry=0,taxDue=0;
 for(const r of rows){
  const due=Number(r.cash_due)-Number(r.reserved),tax=Number(r.tax_due);
  if(due<0||tax<0||due+tax+Number(r.reserved)!==Number(r.outstanding))fail('SHARING_RECOVERY_MISMATCH','原单回收金额异常，请核对');
  const amountCents=Math.min(remaining,due);
  if(amountCents)entries.push({orderId:r.order_id,orderNumber:r.order_number,amountCents});
  remaining-=amountCents;carry+=due-amountCents;taxDue+=tax;
 }
 return {entries,offset:budget-remaining,carry,taxDue};
}
export async function assertNoWire(client:DbClient,member:string){
 const pending=await client.query("SELECT 1 FROM sharing_settlement_line WHERE member_id=$1 AND state='reviewed' AND payout_by IS NOT NULL UNION ALL SELECT 1 FROM sharing_profit_order WHERE member_id=$1 AND state='processing' AND (NOT query_only OR offset_cents>0)",[member]);
 if(pending.rowCount)fail('SHARING_WIRE_ACTIVE','有付款待核对，请先确认结果');
}

export async function beginPayment(client:DbClient,line:Row,actor:string,input:Row){
 if(line.state!=='reviewed'||input.confirmed!==true||line.payout_by)fail('SHARING_REVIEW_REQUIRED','请先审核本期付款');
 await assertNoWire(client,line.member_id);
 const plan=await offsetPlan(client,line.member_id,Number(line.gross_cents)-Number(line.tax_cents));
 const old:Offset[]=line.offset_plan;
 if(plan.carry!==Number(line.carry_cents)||plan.offset!==Number(line.offset_cents)||old.length!==plan.entries.length||
    old.some((v,i)=>v.orderId!==plan.entries[i]?.orderId||v.amountCents!==plan.entries[i]?.amountCents))
  fail('SHARING_OFFSET_CHANGED','抵扣已变化，请重新审核');
 const net=Number(line.net_cents);
 if(input.netCents!==net)fail('SHARING_NET_CHANGED','实付已变化，请重新核对');
 if(!net)return finishPayment(client,line,actor,null,'本期无需转账',null);
 const payee=(await client.query('SELECT version FROM sharing_payee WHERE member_id=$1 FOR SHARE',[line.member_id])).rows[0];
 if(!payee||payee.version!==line.payee_version)fail('SHARING_PAYEE_CHANGED','收款资料已变化，请重新审核后付款');
 return (await client.query(`UPDATE sharing_settlement_line SET payout_by=$2,payout_started_at=clock_timestamp(),
  version=version+1 WHERE id=$1 RETURNING *`,[line.id,actor])).rows[0];
}

export async function reconcilePayment(client:DbClient,line:Row,action:string,actor:string,input:Row){
 if(!line.payout_by||line.state!=='reviewed')fail('SHARING_PAYMENT_NOT_STARTED','请先锁定付款金额');
 if(action==='mark_unknown'&&!line.payout_unknown_at&&input.confirmed===true){
  return (await client.query(`UPDATE sharing_settlement_line SET payout_unknown_at=clock_timestamp(),
   version=version+1 WHERE id=$1 RETURNING *`,[line.id])).rows[0];
 }
 if(action==='confirm_failure'&&line.payout_unknown_at&&input.unpaidConfirmed===true){
  if(line.payout_by===actor)fail('SHARING_SECOND_REVIEW','请另一位财务核实未付款凭证',403);
  return (await client.query(`UPDATE sharing_settlement_line SET state='voided',failure_by=$2,
   payment_note=$3,version=version+1 WHERE id=$1 RETURNING *`,[line.id,actor,text(input.reason,'未付款凭证',6,300)])).rows[0];
 }
 if(action!=='record_payment'||input.paidConfirmed!==true||input.netCents!==Number(line.net_cents))
  fail('SHARING_PAYMENT_CONFIRM_REQUIRED','请核对银行实际付款金额');
 const reference=text(input.paymentReference,'付款流水号',4,160),note=text(input.paymentNote,'付款记录',1,500);
 const paidAt=new Date(text(input.paidAt,'付款时间',10,40)),now=(await client.query('SELECT clock_timestamp() AS at')).rows[0].at as Date;
 if(!Number.isFinite(+paidAt)||paidAt>now||+paidAt<Math.floor(+new Date(line.payout_started_at)/1000)*1000)
  fail('SHARING_PAYMENT_TIME_INVALID','请核对锁定后的实际付款时间',422);
 if((await client.query('SELECT 1 FROM sharing_settlement_line WHERE upper(btrim(payment_reference))=upper($1)',[reference])).rowCount)
  fail('SHARING_PAYMENT_REFERENCE_DUPLICATE','该付款流水号已登记');
 // Payout has already left the bank. A later refund creates a separate
 // exposure. Repricing the locked wire here would lose the payment fact.
 return finishPayment(client,line,actor,reference,note,paidAt);
}

async function finishPayment(client:DbClient,line:Row,actor:string,reference:string|null,note:string,paidAt:Date|null){
 const updated=(await client.query(`UPDATE sharing_settlement_line SET state='paid',paid_by=$2,paid_at=COALESCE($3,clock_timestamp()),
   payment_reference=$4,payment_note=$5,version=version+1 WHERE id=$1 RETURNING *`,[line.id,actor,paidAt,reference,note])).rows[0];
 const sources=(await client.query('SELECT * FROM sharing_settlement_allocation WHERE line_id=$1 ORDER BY order_id',[line.id])).rows;
 if(!sources.length||sources.reduce((sum,s)=>sum+Number(s.amount_cents),0)!==Number(line.gross_cents))
  fail('SHARING_ALLOCATION_MISSING','结算来源金额不符');
 for(const source of sources)await client.query(`INSERT INTO commission_ledger_entry(order_id,referrer_member_id,event_key,kind,amount_cents,source_fact_id,actor_principal_id)
  VALUES($1,$2,$3,'settlement',$4,$5,$6)`,[source.order_id,line.member_id,`sharing-payment:${line.id}:${source.order_id}`,source.amount_cents,line.id,`member:${actor}`]);
 for(const entry of line.offset_plan as Offset[])await client.query(`INSERT INTO sharing_recovery
  (order_id,amount_cents,received_cents,tax_adjustment_cents,reference,note,actor_id,offset_line_id,offset_cents)
  VALUES($1,$2,0,0,$3,'月结抵扣',$4,$5,$2)`,[entry.orderId,entry.amountCents,`offset:${line.id}:${entry.orderId}`,actor,line.id]);
 return updated;
}

export async function verifyRecovery(client:DbClient,actor:string,orderId:string,owner:string,input:Row){
 await assertNoWire(client,owner);
 const balance=(await client.query('SELECT * FROM sharing_recovery_balance WHERE order_id=$1 AND member_id=$2',[orderId,owner])).rows[0];
 if(!balance)fail('SHARING_RECOVERY_NOT_DUE','原单没有待回收金额');
 const amount=int(input.amountCents,'核对冲回税前佣金',1,Number(balance.outstanding));
 const received=int(input.receivedCents,'实际收回金额',0,Number(balance.cash_due));
 const tax=int(input.taxAdjustmentCents,'原单可调整税额',0,Number(balance.tax_due));
 const reference=text(input.reference,'回收流水或税务凭证号',4,160),note=text(input.note,'财务核对记录',2,500);
 if(received+tax!==amount)fail('SHARING_RECOVERY_COMPOSITION_INVALID','实收与税务调整合计须等于本次核销金额',422);
 if(!received){
  const same=await client.query(`SELECT 1 FROM sharing_settlement_allocation a JOIN sharing_settlement_line l ON l.id=a.line_id
   WHERE a.order_id=$1 AND l.state='paid' AND $2 IN (l.reviewed_by,l.paid_by)`,[orderId,actor]);
  if(same.rowCount)fail('SHARING_SECOND_REVIEW','纯税务调整请由其他财务核对凭证',403);
 }
 if(/^(offset|split|profit):/i.test(reference)||(await client.query('SELECT 1 FROM sharing_recovery WHERE upper(btrim(reference))=upper($1)',[reference])).rowCount)
  fail('SHARING_RECOVERY_DUPLICATE','该回收流水号已登记');
 return {amount,received,tax,reference,note};
}

// A real cash receipt may cover several orders of one payee. The first
// applied row owns the external reference. All other rows link back to it.
export async function allocateReceipt(client:DbClient,actor:string,owner:string,orderId:string,input:Row){
 const cash=int(input.receivedCents,'实际回收金额',1);
 if(input.amountCents!==cash||input.taxAdjustmentCents!==0)
  fail('SHARING_MULTI_CASH_ONLY','合并回款只登记实收金额，税额按原单核对',422);
 const balances=(await client.query(`SELECT * FROM sharing_recovery_balance WHERE member_id=$1 AND cash_due>0
  ORDER BY (order_id=$2) DESC,paid_at,order_id`,[owner,orderId])).rows;
 if(balances[0]?.order_id!==orderId||Number(balances[0].cash_due)>=cash)
  fail('SHARING_RECEIPT_CHANGED','原单待收已变化，请重新核对');
 const first=Number(balances[0].cash_due);
 const {reference,note}=await verifyRecovery(client,actor,orderId,owner,{...input,amountCents:first,receivedCents:first});
 let remaining=cash;
 let receipt:Row|undefined;
 for(const b of balances){
  const amount=Math.min(remaining,Number(b.cash_due));
  const result=(await client.query(`INSERT INTO sharing_recovery(order_id,amount_cents,received_cents,tax_adjustment_cents,reference,note,actor_id,receipt_parent)
   VALUES($1,$2,$2,0,$3,$4,$5,$6) RETURNING id,recorded_at`,
   [b.order_id,amount,receipt?'split:'+receipt.id+':'+b.order_id:reference,note,actor,receipt?.id??null])).rows[0];
  receipt??=result;remaining-=amount;
  if(!remaining)break;
 }
 if(remaining||!receipt)fail('SHARING_RECEIPT_EXCESS','实收超过该分享官待收金额',422);
 return {id:receipt.id,recordedAt:receipt.recorded_at,amountCents:cash,receivedCents:cash,taxAdjustmentCents:0};
}
