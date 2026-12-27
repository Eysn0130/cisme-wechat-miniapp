import {hasOfficerSupplement,type AppConfig} from '@cisme/config';
import type {DbClient} from './db.js';
import {supplementFingerprintSql} from './sharingOfficerTransferChannel.js';
import {profitRequestJoins} from './sharingProfitRequest.js';
import {retainedCashSql} from './sharingOfficerV2.js';

type Rules=NonNullable<AppConfig['wechatOfficerTransfer']>;

// Existing transfer protocol fixtures predate the named cohort. They cannot
// authorize a deployed transfer or change a deployed application agreement.
export function legacyTransferFixture(config:AppConfig){
 const rules=config.wechatOfficerTransfer;
 return config.env==='test'&&Boolean(rules&&!rules.cohortSha256&&!rules.cohort&&!rules.cohortCount&&!rules.effectiveOn);
}
export function supplementRules(config:AppConfig){
 const rules=config.wechatOfficerTransfer;
 return hasOfficerSupplement(rules)&&rules.effectiveOn<=new Date(Date.now()+8*3600_000).toISOString().slice(0,10)?rules:null;
}

// Use the same payment fingerprint at enrollment, display and application.
// Only the boolean projection crosses the API boundary.
export function supplementScopeSql(cohort:'$5'|'$9'){
 return `w.channel='merchant_transfer' AND w.agreement_version='V2.0.5'
  AND a.prepay_id IS NOT NULL AND a.first_dispatch_started_at<w.transfer_cutoff AND o.created_at<w.transfer_cutoff
  AND payment.verified_paid_at<w.transfer_cutoff
  AND (SELECT count(*)=1 AND bool_and(pin.evidence_sha256=encode(sha256(convert_to(
    array_to_string(${cohort}::text[],chr(10)),'UTF8')),'hex')) FROM sharing_profit_event pin
    WHERE pin.order_id=w.order_id AND pin.event='SUPPLEMENT_COHORT_PINNED')
  AND (SELECT count(*)=1 FROM sharing_profit_event enrollment WHERE enrollment.order_id=w.order_id
    AND enrollment.event='HISTORICAL_TRANSFER_ROUTED' AND enrollment.evidence_sha256=ANY(${cohort}::text[])
    AND enrollment.evidence_sha256=(${supplementFingerprintSql}))`;
}

export async function supplementMembership(client:DbClient,config:AppConfig,actor:string,principalId?:string){
 const rules=supplementRules(config);
 const profile=config.env==='test'?config.commerce.simulatedPayment??config.commerce.formalProtocol:config.commerce.formalProtocol;
 if(!rules||!profile||!principalId||profile.appId!==config.wechat.appId)return null;
 const {rows}=await client.query(`SELECT w.order_id,w.state='processing' AS processing,w.state='waiting' AND ${retainedCashSql}>0 AS pending,
    request_consent.agreement_digest
   FROM sharing_profit_order w JOIN effective_commission_order_snapshot s ON s.order_id=w.order_id
   JOIN commerce_order o ON o.id=w.order_id AND o.member_id=s.buyer_member_id AND o.status='paid'
   JOIN commission_payment_inbox payment ON payment.order_id=o.id AND payment.state='applied'
   JOIN commerce_verified_payment_amount amounts ON amounts.payment_inbox_id=payment.id
   JOIN commerce_payment_attempt a ON a.order_id=o.id AND a.member_id=o.member_id AND a.state='paid'
    AND a.app_id=payment.app_id AND a.merchant_id=payment.merchant_id AND a.out_trade_no=o.order_number
    AND a.amount_cents=payment.amount_cents AND a.currency=payment.currency
   ${profitRequestJoins('w')}
   WHERE s.referrer_member_id=$1 AND s.buyer_member_id<>$1 AND s.program='sharing_officer'
    AND s.source_kind='verified_commerce' AND s.basis_points=3000 AND payment.app_id=$2 AND payment.merchant_id=$3
    AND ('wechat_miniprogram:'||request_identity.identity_id)=$4 AND request_identity.openid<>a.payer_openid
    AND ${supplementScopeSql('$5')} AND w.transfer_cutoff=$6::timestamptz AND w.effective_on=$7::date`,
   [actor,profile.appId,profile.merchantId,principalId,rules.cohort,rules.cutoff,rules.effectiveOn]);
 if(!rows.length)return null;
 return {effectiveOn:rules.effectiveOn,remaining:rows.filter(row=>row.pending||row.processing).length,orders:new Set<string>(rows.map(row=>row.order_id)),
  pending:rows.some(row=>row.pending),digest:rows[0].agreement_digest};
}

// Reserve previous attempts until reconciliation, including across midnight.
export async function transferDailyBalance(client:DbClient,rules:Rules,actor:string,ownOrder:string|null=null){
 const used=(await client.query(`SELECT COALESCE(sum(net_cents),0) AS total,
   COALESCE(sum(net_cents) FILTER(WHERE member_id=$2),0) AS personal FROM sharing_profit_order
   WHERE channel='merchant_transfer' AND order_id IS DISTINCT FROM $1::uuid AND (state='processing' OR
    (state='paid' AND (paid_at AT TIME ZONE 'Asia/Shanghai')::date>=(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date))`,
   [ownOrder,actor])).rows[0];
 return Math.max(0,Math.min(rules.dailyCents-Number(used.total),rules.perUserDailyCents-Number(used.personal)));
}
