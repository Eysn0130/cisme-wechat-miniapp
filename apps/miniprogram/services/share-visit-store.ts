export type ShareTarget = "post" | "product" | "invite";

interface ShareVisit {
  origin: string;
  shareId: string;
  visitKey: string;
  memberId?: string;
  awaitingIdentity?: true;
}

export interface OfficerVisit extends ShareVisit {
  productCode?: string;
  token?: string;
}

export interface ContentVisit extends ShareVisit {
  target?: { type: ShareTarget; ref: string };
  recorded?: true;
}

export const officerVisitStorage = "cisme.officer-visits.v1";
export const contentVisitStorage = "cisme.pendingShareAttribution";
let owner: { session: string; origin: string; memberId: string } | undefined;

export function shareVisitOrigin(): string {
  const data = getApp<IAppOption>().globalData;
  return JSON.stringify([data.apiBaseUrl, data.cloudFunction ?? null]);
}

function shareVisitMember(): string | undefined {
  if (owner?.session === getApp<IAppOption>().globalData.sessionToken && owner?.origin === shareVisitOrigin()) {
    return owner.memberId;
  }
}

export function newShareVisit(shareId: string): ShareVisit {
  const memberId = shareVisitMember();
  return {
    origin: shareVisitOrigin(), shareId,
    visitKey: `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`,
    ...(memberId ? { memberId } : { awaitingIdentity: true })
  };
}

export function canRecoverShareVisit(visit: ShareVisit): boolean {
  return visit.origin === shareVisitOrigin() && (!visit.memberId || visit.memberId === shareVisitMember());
}

export function sameShareVisit(a: ShareVisit, b: ShareVisit): boolean {
  return a.origin === b.origin && a.shareId === b.shareId && a.visitKey === b.visitKey;
}

function visitList(key: string): ShareVisit[] {
  const saved = wx.getStorageSync?.<ShareVisit[] | { shareId: string; visitKey: string }>(key);
  if (Array.isArray(saved)) return saved;
  // The previous content-share path kept one already-recorded visit.
  if (key === contentVisitStorage && saved?.shareId && saved?.visitKey) {
    return [{ ...saved, origin: shareVisitOrigin(), recorded: true } as ContentVisit];
  }
  return [];
}

export function contentVisits(): ContentVisit[] {
  return visitList(contentVisitStorage).filter(visit =>
    visit && /^[a-f0-9]{32}$/.test(visit.shareId) && typeof visit.visitKey === "string"
      && visit.visitKey.length >= 16 && visit.visitKey.length <= 100);
}

export function identifyShareVisitor(session: string, memberId: string): void {
  if (!session || typeof memberId !== "string" || !memberId || session !== getApp<IAppOption>().globalData.sessionToken) return;
  const origin = shareVisitOrigin();
  if (owner?.session === session && owner.origin === origin && owner.memberId !== memberId) return;
  owner = { session, origin, memberId };
  for (const key of [officerVisitStorage, contentVisitStorage]) {
    const visits = visitList(key);
    if (visits.some(visit => visit?.origin === origin && !visit.memberId)) {
      wx.setStorageSync(key, visits.map(visit => {
        if (!visit || visit.origin !== origin || visit.memberId) return visit;
        return { ...visit, memberId, awaitingIdentity: undefined };
      }));
    }
  }
}

export function releaseShareVisitSession(allowAnonymousRecovery: boolean): void {
  owner = undefined;
  const origin = shareVisitOrigin();
  for (const key of [officerVisitStorage, contentVisitStorage]) {
    const visits = visitList(key);
    const kept = visits.filter(visit => visit && (visit.origin !== origin || visit.memberId || allowAnonymousRecovery && visit.awaitingIdentity));
    if (kept.length !== visits.length) wx.setStorageSync(key, kept);
  }
}
