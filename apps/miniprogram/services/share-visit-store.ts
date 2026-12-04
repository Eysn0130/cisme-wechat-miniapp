export type ShareTarget = "post" | "product" | "invite";

interface ShareVisit {
  origin: string;
  shareId: string;
  visitKey: string;
  memberId?: string;
  awaitingIdentity?: true;
  capture?: {stream: string; order: number};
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
const captureStorage = "cisme.share-visit-capture";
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

export function newShareVisit(shareId: string, forCheckout = false): ShareVisit {
  const memberId = shareVisitMember();
  const origin = shareVisitOrigin();
  let capture: ShareVisit["capture"];
  try {
    const previous = wx.getStorageSync?.<{origin: string; stream: string; order: number}>(captureStorage);
    capture = previous?.origin === origin && previous.order < 2_000_000_000
      ? {stream: previous.stream, order: previous.order + 1}
      : {stream: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2).padEnd(10,'0')}`, order: 1};
    wx.setStorageSync(captureStorage,{origin,...capture});
  } catch (error) {
    if (!forCheckout) throw error;
    capture = undefined;
  }
  return {
    origin, shareId, ...(capture?{capture}:{}),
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

export function checkoutContentShareReceipts() {
  return contentVisits().filter(visit=>canRecoverShareVisit(visit)&&(visit.capture||visit.recorded)).slice(0,24)
    .map(({shareId,visitKey,capture,target})=>({kind:'content',shareId,visitKey,capture,target}));
}

export function shareRecoveryEntries(forLogin = false) {
  return [officerVisitStorage,contentVisitStorage].flatMap(key =>
    visitList(key).filter(entry=>entry && canRecoverShareVisit(entry) &&
      (!forLogin || !entry.memberId) && Boolean(entry.capture)).map(entry=>{
      const base = {shareId:entry.shareId,visitKey:entry.visitKey,capture:entry.capture};
      const payload = key===officerVisitStorage
        ? {...base,kind:'officer',productCode:(entry as OfficerVisit).productCode}
        : {...base,kind:'content',target:(entry as ContentVisit).target};
      return {key,entry,payload};
    })).sort((a,b)=>a.entry.capture!.order-b.entry.capture!.order).slice(0,24);
}

export function acknowledgeShareRecovery(sent: ReturnType<typeof shareRecoveryEntries>, settled: number[]) {
  const acknowledged=new Set(settled);
  for(const key of [officerVisitStorage,contentVisitStorage]) {
    const finished=sent.filter((item,index)=>item.key===key && acknowledged.has(index));
    if(finished.length)wx.setStorageSync(key,visitList(key).filter(entry=>!finished.some(item=>sameShareVisit(item.entry,entry))));
  }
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
  if(!allowAnonymousRecovery)wx.removeStorageSync?.(captureStorage);
  const origin = shareVisitOrigin();
  for (const key of [officerVisitStorage, contentVisitStorage]) {
    const visits = visitList(key);
    const kept = visits.filter(visit => visit && (visit.origin !== origin || visit.memberId || allowAnonymousRecovery && visit.awaitingIdentity));
    if (kept.length !== visits.length) wx.setStorageSync(key, kept);
  }
}
