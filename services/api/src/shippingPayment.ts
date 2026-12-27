import type pg from 'pg';
import type {DbClient} from './db.js';
import {validateShippingBinding,type ShippingBinding} from './wechatOrderShipping.js';

type Source = {orderId:string}|{orderNumber:string;transactionId:string};

// All get_order consumers must use the same applied payment. The verified
// amount view requires signed evidence for any non-cash composition.
export async function shippingPayment(db:DbClient|pg.Pool,source:Source,appId:string,merchantId:string){
  const byId='orderId' in source;
  const {rows}=await db.query(`SELECT o.id,o.member_id,o.order_number,p.payer_openid,
      i.id AS payment_inbox_id,i.provider_transaction_id,i.amount_cents,
      v.payer_total_cents,v.discount_cents
    FROM commerce_order o
    JOIN commerce_payment_attempt p ON p.order_id=o.id AND p.member_id=o.member_id AND p.out_trade_no=o.order_number
    JOIN commission_payment_inbox i ON i.order_id=o.id AND i.app_id=p.app_id AND i.merchant_id=p.merchant_id
    JOIN commerce_verified_payment_amount v ON v.payment_inbox_id=i.id
    WHERE ${byId?'o.id=$1':'o.order_number=$1'} AND p.app_id=$2 AND p.merchant_id=$3
      AND o.transaction_source_kind='verified_commerce' AND o.status='paid' AND p.state='paid' AND i.state='applied'
      AND p.currency=o.currency AND p.currency=i.currency
      AND p.amount_cents=o.total_cents-o.credit_tender_cents AND p.amount_cents=i.amount_cents
      AND v.payer_total_cents+v.discount_cents=i.amount_cents
      AND NOT EXISTS (SELECT 1 FROM commission_payment_composition_observation x WHERE x.order_id=o.id)
      AND NOT EXISTS (SELECT 1 FROM commission_payment_inbox x WHERE x.order_id=o.id AND x.state='applied' AND x.id<>i.id)`,
    [byId?source.orderId:source.orderNumber,appId,merchantId]);
  const paid=rows[0];
  if(rows.length!==1||(!byId&&source.transactionId!==paid.provider_transaction_id))return null;
  const discountCents=Number(paid.discount_cents);
  const binding:ShippingBinding={merchantId,merchantOrderNumber:paid.order_number,
    transactionId:paid.provider_transaction_id,payerOpenid:paid.payer_openid,payerTotalCents:Number(paid.payer_total_cents),
    ...(discountCents>0?{verifiedDiscount:{paymentTotalCents:Number(paid.amount_cents),discountCents}}:{})};
  try{validateShippingBinding(binding);}catch{return null;}
  return {orderId:paid.id as string,owner:paid.member_id as string,paymentInboxId:paid.payment_inbox_id as string,binding};
}
