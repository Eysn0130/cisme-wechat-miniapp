import {flushOfficerVisits} from './officer-attribution';
import { request } from "./api";
import {
  canRecoverShareVisit, contentVisitStorage, contentVisits, newShareVisit, sameShareVisit, shareVisitOrigin,
  type ContentVisit, type ShareTarget
} from "./share-visit-store";

const recording = new Map<string, Promise<void>>();
let flushing: { token: string; origin: string; task: Promise<void> } | undefined;

function validShareId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

function discardVisit(visit: ContentVisit): void {
  wx.setStorageSync(contentVisitStorage, contentVisits().filter(saved => !sameShareVisit(saved, visit)));
}

async function recordContentVisit(visit: ContentVisit): Promise<void> {
  if (visit.recorded || !visit.target) return;
  const key = visit.origin + visit.visitKey;
  const previous = recording.get(key);
  if (previous) return previous;
  const task = (async () => {
    try {
      const path = `/v1/shares/${visit.shareId}`;
      const resolved = await request<{ targetType: ShareTarget; targetRef: string }>({ path, authMode: "public" });
      const saved = contentVisits().find(entry => sameShareVisit(entry, visit));
      if (!saved || !canRecoverShareVisit(saved)) return;
      if (resolved.targetType !== visit.target?.type || resolved.targetRef !== visit.target?.ref) {
        discardVisit(visit);
        return;
      }
      await request({ path: path + "/visits", method: "POST", authMode: "public", data: { visitKey: visit.visitKey } });
      if (visit.origin === shareVisitOrigin()) {
        wx.setStorageSync(contentVisitStorage, contentVisits().map(saved =>
          sameShareVisit(saved, visit) ? { ...saved, recorded: true } : saved));
      }
    } catch (error) {
      if ((error as { code?: string })?.code !== "SHARE_NOT_FOUND") throw error;
      discardVisit(visit);
    }
  })();
  recording.set(key, task);
  try {
    await task;
  } finally {
    recording.delete(key);
  }
}

export async function registerIncomingShare(shareId: string | undefined, targetType: ShareTarget, targetRef: string): Promise<void> {
  if (!shareId || !validShareId(shareId) || !targetRef) return;
  try {
    const visit: ContentVisit = { ...newShareVisit(shareId), target: { type: targetType, ref: targetRef } };
    wx.setStorageSync(contentVisitStorage, [...contentVisits(), visit]);
    await recordContentVisit(visit);
    if (getApp<IAppOption>().globalData.sessionToken) await attributePendingShare();
  } catch {
    // Attribution must never block the shared content. The server remains authoritative.
  }
}

export async function attributePendingShare(): Promise<void> {
  try{await flushOfficerVisits();}catch{/* Checkout retries before placing an order. */}
  const token = getApp<IAppOption>()?.globalData.sessionToken;
  if (!token) return;
  const origin = shareVisitOrigin();
  if (flushing?.token === token && flushing.origin === origin) return flushing.task;
  const isCurrent = () => token === getApp<IAppOption>().globalData.sessionToken && origin === shareVisitOrigin();
  const task = (async () => {
    for (;;) {
      const entry = contentVisits().find(canRecoverShareVisit);
      if (!entry || !isCurrent()) return;
      try {
        await recordContentVisit(entry);
        if (!isCurrent()) return;
        const saved = contentVisits().find(visit => sameShareVisit(visit, entry));
        if (!saved) continue;
        if (!saved.recorded || !canRecoverShareVisit(saved)) return;
        await request({
          path: `/v1/shares/${saved.shareId}/attributions/identity`, method: "POST", authMode: "optional",
          data: { visitKey: saved.visitKey }
        });
      } catch (error) {
        // A legacy unverified visit may belong to another member or an old environment.
        if (!["SHARE_VISIT_ALREADY_BOUND", "SHARE_VISIT_NOT_FOUND"].includes((error as { code?: string })?.code ?? "")) return;
      }
      if (!isCurrent()) return;
      discardVisit(entry);
    }
  })();
  flushing = { token, origin, task };
  try {
    await task;
  } finally {
    if (flushing?.task === task) flushing = undefined;
  }
}

export async function prepareShareDetails(targetType: ShareTarget, targetRef: string): Promise<{shareId:string;officerShareId?:string|null}|null> {
  if (!getApp<IAppOption>().globalData.sessionToken || !targetRef) return null;
  try {
    const link = await request<{ shareId: string; officerShareId?:string|null }>({
      path: "/v1/shares",
      method: "POST",
      authMode: "optional",
      idempotencyKey: `share-${targetType}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      data: { targetType, targetRef }
    });
    return link;
  } catch {
    return null;
  }
}

export async function prepareShareLink(targetType:ShareTarget,targetRef:string):Promise<string>{return (await prepareShareDetails(targetType,targetRef))?.shareId??"";}
