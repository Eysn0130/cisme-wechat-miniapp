import type pg from 'pg';
import type {AppConfig} from '@cisme/config';
import {transaction} from './db.js';
import {DeliveryAddressService} from './deliveryAddress.js';
import {openRewardShipment} from './activityRewards.js';
import {type ParcelLookup, type ParcelTracking} from './parcelTracking.js';

import {giftAutoReceiptAt, issueReceivedGiftCoupon} from './rewardLedger.js';
const tables = ['activity_reward_claim', 'member_points_redemption'] as const;
type GiftTable = typeof tables[number];

export function signedDelivery(tracking: ParcelTracking, now: Date): Date | null {
  if (tracking.status !== 'available' || !tracking.events.length) return null;
  // The official adapter returns newest first. Conflicting events at the same
  // instant, partial delivery, returns and future observations cannot close a gift.
  const latest = tracking.events[0]!;
  const time = Date.parse(latest.time);
  if (!Number.isFinite(time) || time > now.getTime() || latest.label !== '已签收'
    || tracking.events.some(event => event.time === latest.time && event.label !== '已签收')) return null;
  return new Date(time);
}

export class JdGiftReceiptWatch {
  constructor(private pool: pg.Pool, private config: AppConfig, private lookup: ParcelLookup) {}

  async runCycle(now = new Date()) {
    const checks = await Promise.allSettled(tables.map(table => this.checkOne(table,now)));
    for (const check of checks) if (check.status === 'rejected') throw check.reason;
  }

  private async checkOne(table: GiftTable, now: Date) {
    const retry = new Date(now.getTime() + 15 * 60_000);
    const result = await this.pool.query(`WITH candidate AS (
      SELECT g.id FROM ${table} g JOIN member m ON m.id=g.member_id AND m.status='active'
      WHERE g.state='shipped' AND (g.carrier_code='JD' OR (g.carrier_code IS NULL AND g.carrier_name='京东快递'))
        AND (g.jd_next_check_at IS NULL OR g.jd_next_check_at<=$1)
      ORDER BY g.jd_next_check_at NULLS FIRST,g.id LIMIT 1 FOR UPDATE OF g SKIP LOCKED)
      UPDATE ${table} g SET jd_next_check_at=$2 FROM candidate WHERE g.id=candidate.id RETURNING g.*`, [now,retry]);
    const claim = result.rows[0];
    if (!claim) return;
    const activity = table === 'activity_reward_claim';
    const waybill = activity ? openRewardShipment(this.config,claim) : claim.tracking_number;
    if (!waybill) return;
    const tracking = await this.lookup({carrierCode:'JD',carrierName:claim.carrier_name,trackingNumber:waybill},async()=>{
      const current=(await this.pool.query(`SELECT g.encrypted_address,g.address_hmac,g.key_version
        FROM ${table} g JOIN member m ON m.id=g.member_id AND m.status='active'
        WHERE g.id=$1 AND g.member_id=$2 AND g.version=$3 AND g.state='shipped' AND g.jd_next_check_at=$4`,
        [claim.id,claim.member_id,claim.version,retry])).rows[0];
      return current?new DeliveryAddressService(this.pool,this.config).orderPhoneSuffix(claim.member_id,claim.id,
        current.encrypted_address,current.address_hmac,current.key_version):null;
    });
    if (tracking.status === 'unavailable') return;
    const observed = signedDelivery(tracking,now);
    const signed = observed && observed >= claim.created_at ? observed : null;
    const due = giftAutoReceiptAt(signed);
    const complete = due !== null && due <= now;
    const next = new Date(Math.min(now.getTime()+6*3_600_000, due && due > now ? due.getTime() : Infinity));
    await transaction(this.pool,async client => {
      const updated = await client.query(`UPDATE ${table} g SET jd_signed_at=$4,jd_next_check_at=$5,
        state=CASE WHEN $6 THEN 'received' ELSE state END,version=version+CASE WHEN $6 THEN 1 ELSE 0 END,
        updated_at=CASE WHEN $6 THEN $7 ELSE updated_at END
        ${activity ? ',received_at=CASE WHEN $6 THEN $7 ELSE received_at END' : ''}
        WHERE id=$1 AND version=$2 AND jd_next_check_at=$3 AND state='shipped'
          AND EXISTS(SELECT 1 FROM member m WHERE m.id=g.member_id AND m.status='active' FOR SHARE)
        RETURNING id`, [claim.id,claim.version,retry,signed,next,complete,now]);
      if (!updated.rowCount || !complete) return;
      if (activity) await issueReceivedGiftCoupon(client,claim.member_id,claim.id,claim.terms_snapshot.eligibleProductIds,now);
      await client.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,after_state,trace_id,created_at)
        VALUES('system:jd-gift-receipt','gift.auto_receive',$1,$2,$3,$4,$5)`,
        [table,claim.id,{signedAt:signed,automaticReceiptAt:due},'jd-gift-receipt:'+claim.id,now]);
    });
  }
}
