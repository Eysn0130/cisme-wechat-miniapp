import {DomainError} from '@cisme/domain';
import type {DbClient} from './db.js';
import {finishPendingContentShareVisits, recordContentShareVisit} from './contentShareVisit.js';
import type {SharingOfficerService} from './sharingOfficer.js';

type Capture = {stream: string; order: number};
type Visit = {
  shareId: string;
  visitKey: string;
  capture?: Capture;
} & ({kind: 'officer'; productCode?: string} |
  {kind: 'content'; target?: {type: string; ref: string}});

function visitInput(value: unknown): Visit | undefined {
  if (!value || typeof value !== 'object') return;
  const input = value as {kind?:unknown;shareId?:unknown;visitKey?:unknown;capture?:Capture;
    productCode?:unknown;target?:{type:string;ref:string}};
  if (input.kind !== 'officer' && input.kind !== 'content') return;
  if (typeof input.shareId !== 'string' || !/^[0-9a-f]{32}$/.test(input.shareId)
    || typeof input.visitKey !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(input.visitKey)) return;
  let capture: Capture | undefined;
  if (input.capture !== undefined) {
    const value = input.capture;
    if (!value || typeof value.stream !== 'string' || !/^[a-z0-9-]{16,64}$/.test(value.stream)
      || !Number.isSafeInteger(value.order) || value.order < 1 || value.order > 2_000_000_000) return;
    capture = {stream: value.stream, order: value.order};
  }
  const base = {shareId: input.shareId, visitKey: input.visitKey, ...(capture ? {capture} : {})};
  if (input.kind === 'officer') {
    if (input.productCode !== undefined && (typeof input.productCode !== 'string' || input.productCode.length > 100)) return;
    return {...base, kind: input.kind, ...(input.productCode ? {productCode: input.productCode} : {})};
  }
  if (input.target !== undefined && (!input.target || !['invite','product','post'].includes(input.target.type)
    || typeof input.target.ref !== 'string' || input.target.ref.length < 1 || input.target.ref.length > 200)) return;
  return {...base, kind: input.kind, ...(input.target ? {target: input.target} : {})};
}

export async function recoverShareVisits(client: DbClient, officers: SharingOfficerService,
  owner: string, input: unknown, now: Date): Promise<number[]> {
  if (!Array.isArray(input) || input.length === 0) return [];
  // A draft can store its own verified receipts, while member services and
  // rewards stay behind profile confirmation.
  const account = (await client.query<{registration_completed_at: Date | null}>(
    "SELECT registration_completed_at FROM member WHERE id=$1 AND status='active' FOR UPDATE",[owner])).rows[0];
  if (!account) throw new DomainError('AUTH_REVOKED','会员账号不可用',401);
  const settled: number[] = [];
  for (const [index,value] of input.slice(0,24).entries()) {
    const visit = visitInput(value);
    if (visit?.kind === 'officer') await recoverOfficerVisit(client, officers, owner, visit);
    if (visit?.kind === 'content') await recoverContentVisit(client, owner, visit, now);
    settled.push(index);
  }
  if (account.registration_completed_at) await finishPendingContentShareVisits(client, owner, now);
  return settled;
}

/** Recover content-share receipts before the order snapshot, under the same member lock as login. */
export async function recoverCheckoutContentVisits(client: DbClient, owner: string, input: unknown, now: Date) {
  if(!Array.isArray(input)||!input.length)return;
  await client.query('SELECT id FROM member WHERE id=$1 FOR UPDATE',[owner]);
  for(const item of input.slice(0,24)){
    const visit=visitInput(item);
    if(visit?.kind==='content')await recoverContentVisit(client,owner,visit,now);
  }
  await finishPendingContentShareVisits(client,owner,now);
}

async function recoverOfficerVisit(client: DbClient, officers: SharingOfficerService, owner: string,
  visit: Extract<Visit,{kind:'officer'}>) {
  const link = (await client.query<{product_code: string; visited: boolean}>(`SELECT l.product_code,
    EXISTS(SELECT 1 FROM sharing_visit v WHERE v.share_id=l.share_id AND v.visit_key=$2) AS visited
    FROM sharing_link l WHERE l.share_id=$1`,[visit.shareId,visit.visitKey])).rows[0];
  if (!link || visit.productCode && link.product_code !== visit.productCode) return;
  if (!link.visited) {
    if (!visit.capture) return; // Older receipts can only restore an existing observation.
    try {
      const recorded = await officers.recordVisit(client,visit.shareId,visit.visitKey);
      if (!recorded.visitToken) return;
    } catch (error) {
      if (error instanceof DomainError && error.code === 'SHARING_LINK_NOT_FOUND') return;
      throw error;
    }
  }
  await client.query(`UPDATE sharing_visit SET visitor_id=$1,bound_at=COALESCE(bound_at,clock_timestamp()),
    capture_stream=COALESCE(capture_stream,$4),capture_order=COALESCE(capture_order,$5)
    WHERE share_id=$2 AND visit_key=$3 AND (visitor_id IS NULL OR visitor_id=$1)`,
  [owner,visit.shareId,visit.visitKey,visit.capture?.stream??null,visit.capture?.order??null]);
}

async function recoverContentVisit(client: DbClient, owner: string, visit: Extract<Visit,{kind:'content'}>, now: Date) {
  const link = (await client.query<{
    id: string; target_type: string; target_ref: string; state: string; expires_at: Date; visited: boolean;
  }>(`SELECT l.id,l.target_type,l.target_ref,l.state,l.expires_at,
    EXISTS(SELECT 1 FROM share_visit v WHERE v.share_link_id=l.id AND v.visit_key=$2) AS visited
    FROM share_link l WHERE l.share_id=$1 FOR UPDATE`,[visit.shareId,visit.visitKey])).rows[0];
  if (!link || link.state === 'revoked' || visit.target &&
      (visit.target.type !== link.target_type || visit.target.ref !== link.target_ref)) return;
  if (!link.visited) {
    if (!visit.capture || !visit.target || link.state !== 'active' || link.expires_at <= now) return;
    await recordContentShareVisit(client,visit.shareId,visit.visitKey,now);
  }
  await client.query(`UPDATE share_visit SET visitor_member_id=$1,
    capture_stream=COALESCE(capture_stream,$4),capture_order=COALESCE(capture_order,$5),
    identity_pending=identity_pending OR visitor_member_id IS NULL
    WHERE share_link_id=$2 AND visit_key=$3 AND (visitor_member_id IS NULL OR visitor_member_id=$1)`,
  [owner,link.id,visit.visitKey,visit.capture?.stream??null,visit.capture?.order??null]);
}
