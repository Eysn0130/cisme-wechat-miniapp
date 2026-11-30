import {randomUUID} from 'node:crypto';
import {DomainError} from '@cisme/domain';
import type {DbClient} from './db.js';
import {captureValidContentShare} from './memberPointsTasks.js';
import {activePointPolicy} from './pointsLedger.js';
import {enqueue} from './outbox.js';

export async function recordContentShareVisit(client: DbClient, shareId: string, normalizedVisitKey: string, now: Date) {
  const link = await client.query<{ id: string; state: string; expires_at: Date }>("SELECT id, state, expires_at FROM share_link WHERE share_id=$1 FOR UPDATE", [shareId]);
  const row = link.rows[0];
  if (!row || row.state !== "active" || row.expires_at.getTime() <= now.getTime()) {
    if (row?.state === "active") await client.query("UPDATE share_link SET state='expired' WHERE id=$1", [row.id]);
    throw new DomainError("SHARE_NOT_FOUND", "Share link is invalid or expired", 404);
  }
  const visit = await client.query<{ id: string }>(`INSERT INTO share_visit(id, share_link_id, visit_key, first_seen_at, last_seen_at)
    VALUES ($1,$2,$3,$4,$4)
    ON CONFLICT (share_link_id, visit_key) DO UPDATE SET last_seen_at=GREATEST(share_visit.last_seen_at, EXCLUDED.last_seen_at)
    RETURNING id`, [randomUUID(), row.id, normalizedVisitKey, now]);
  return { visitId: visit.rows[0]!.id, shareId, recorded: true };
}

export async function attributeContentShareVisit(client: DbClient, owner: string, shareId: string, visitKey: string, now: Date) {
  const visit = await client.query<{ target_type:string;target_ref:string;visit_id: string; sharer_member_id: string; visitor_member_id: string | null; first_seen_at: Date; state: string }>(`SELECT sl.target_type,sl.target_ref,sv.id AS visit_id, sl.member_id AS sharer_member_id, sv.visitor_member_id, sv.first_seen_at, sl.state
    FROM share_visit sv JOIN share_link sl ON sl.id=sv.share_link_id
    WHERE sl.share_id=$1 AND sv.visit_key=$2 FOR UPDATE OF sv`, [shareId, visitKey]);
  const row = visit.rows[0];
  if (!row) throw new DomainError("SHARE_VISIT_NOT_FOUND", "Share visit must be recorded before attribution", 404);
  if (row.visitor_member_id && row.visitor_member_id !== owner) throw new DomainError("SHARE_VISIT_ALREADY_BOUND", "This visit belongs to another member", 409);
  if (row.state === "revoked" || now.getTime() < row.first_seen_at.getTime() || now.getTime() - row.first_seen_at.getTime() > 30 * 86400_000) return { shareId, credited: false, reason: "ATTRIBUTION_WINDOW_EXPIRED" };
  await client.query("UPDATE share_visit SET visitor_member_id=COALESCE(visitor_member_id,$1), last_seen_at=GREATEST(last_seen_at,$2), identity_pending=false WHERE id=$3", [owner, now, row.visit_id]);
  if (row.sharer_member_id === owner) return { shareId, credited: false, reason: "SELF_ATTRIBUTION" };
  await captureValidContentShare(client,row,owner,now);
  const attributionId = randomUUID();
  const created = await client.query<{ id: string }>(`INSERT INTO share_attribution(id, share_visit_id, sharer_member_id, converted_member_id, conversion_type, occurred_at)
    VALUES ($1,$2,$3,$4,'identity',$5)
    ON CONFLICT (converted_member_id, conversion_type) DO NOTHING
    RETURNING id`, [attributionId, row.visit_id, row.sharer_member_id, owner, now]);
  if (!created.rows[0]) {
    const existing = await client.query<{ share_visit_id: string }>("SELECT share_visit_id FROM share_attribution WHERE converted_member_id=$1 AND conversion_type='identity'", [owner]);
    return { shareId, credited: existing.rows[0]?.share_visit_id === row.visit_id, reason: existing.rows[0]?.share_visit_id === row.visit_id ? "ALREADY_RECORDED" : "FIRST_TOUCH_ALREADY_RECORDED" };
  }
  await enqueue(client, {
    eventType: "share.identity.attributed.v1", aggregateType: "share_attribution", aggregateId: attributionId, aggregateVersion: 1,
    businessKey: `share:${shareId}:identity:${owner}`, payload: { shareId, shareVisitId: row.visit_id, sharerMemberId: row.sharer_member_id, convertedMemberId: owner }, occurredAt: now
  });
  const registered=(await client.query<{created_at:Date}>('SELECT registration_completed_at AS created_at FROM member WHERE id=$1',[owner])).rows[0];
  if((row.target_type==='invite'||(await activePointPolicy(client,now))?.rules.taskVersion===2)&&registered&&registered.created_at>=row.first_seen_at&&registered.created_at<=now&&await activePointPolicy(client,registered.created_at))
    await client.query(`INSERT INTO member_points_referral(member_id,referrer_member_id,share_attribution_id,created_at)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[owner,row.sharer_member_id,attributionId,now]);
  return { shareId, credited: true, attributionId };
}

export async function finishPendingContentShareVisits(client: DbClient, owner: string, now: Date) {
  const pending = await client.query<{share_id: string; visit_key: string}>(`SELECT l.share_id,v.visit_key
    FROM share_visit v JOIN share_link l ON l.id=v.share_link_id
    WHERE v.visitor_member_id=$1 AND v.identity_pending
    ORDER BY min(v.first_seen_at) OVER(PARTITION BY COALESCE(v.capture_stream,v.id::text)),
      COALESCE(v.capture_stream,v.id::text),v.capture_order,v.id`,[owner]);
  for (const visit of pending.rows) {
    await attributeContentShareVisit(client,owner,visit.share_id,visit.visit_key,now);
  }
  // Expired or revoked links keep their observation, without issuing rewards.
  if (pending.rows.length) await client.query('UPDATE share_visit SET identity_pending=false WHERE visitor_member_id=$1 AND identity_pending',[owner]);
}
