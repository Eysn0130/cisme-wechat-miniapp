// The relation event is the version of the effective attribution, even when a
// transfer eventually returns an order to the same member. Never accept a
// previous version, an unbound legacy tap, or a different payment-app identity.
// Keep the mutable retained/refunded amount out of the binding: the worker
// always recalculates the outstanding entitlement before reserving the order.
export function profitRequestJoins(route:'profit'|'w'){
 return `LEFT JOIN sharing_profit_consent request_consent ON request_consent.member_id=s.referrer_member_id
   AND request_consent.effective_on=${route}.effective_on AND request_consent.agreement_version=${route}.agreement_version
  LEFT JOIN LATERAL (
   SELECT min(i.id::text) AS identity_id,min(i.openid) AS openid
   FROM wechat_identity i JOIN member m ON m.id=i.member_id
   WHERE i.member_id=s.referrer_member_id AND m.status='active' AND m.registration_completed_at IS NOT NULL
    AND i.app_id=payment.app_id AND i.provider='wechat_miniprogram' AND i.adapter='wechat'
   HAVING count(*)=1
  ) request_identity ON ${route}.id IS NOT NULL
  LEFT JOIN LATERAL (
   SELECT encode(sha256(convert_to(jsonb_build_array(CASE WHEN ${route}.channel='merchant_transfer'
    THEN concat('sharing-supplement-request-v1:',extract(epoch FROM ${route}.transfer_cutoff),':',${route}.transfer_notify_url)
    ELSE 'sharing-profit-request-v1' END,
    ${route}.id,s.order_id,s.referrer_member_id,s.sharing_relation_event_id,s.sharing_visit_id,
    s.sharing_v2_intent_id,s.sharing_v2_application_version,payment.id,payment.provider_transaction_id,
    payment.app_id,payment.merchant_id,request_identity.identity_id,request_identity.openid,
    request_consent.agreement_version,request_consent.agreement_digest,
    to_char(request_consent.effective_on,'YYYY-MM-DD'))::text,'UTF8')),'hex') AS digest
   WHERE (${route}.channel='profit_sharing' OR
     (${route}.channel='merchant_transfer' AND ${route}.agreement_version='V2.0.5'))
    AND request_identity.identity_id IS NOT NULL
    AND request_consent.agreement_digest IS NOT NULL
  ) request_binding ON true
  LEFT JOIN (
   SELECT DISTINCT ON(order_id) order_id,id AS request_id,evidence_sha256 FROM sharing_profit_event
    WHERE event='MEMBER_REQUESTED' ORDER BY order_id,id DESC
  ) latest_request ON latest_request.order_id=${route}.order_id`;
}
export const requestedProfitSql='COALESCE(latest_request.evidence_sha256=request_binding.digest,false)';
