import {createHmac} from 'node:crypto';
import type {AppConfig} from '@cisme/config';
import {DomainError} from '@cisme/domain';
import {boundedWechatJson} from './boundedWechatJson.js';
import {protectedText} from './formalPaymentAuthorization.js';
import {dependencySignal} from './operationBudget.js';

type TrackingEvent = {time: string; label: string; message: string};
export type ParcelTracking = {status: 'available' | 'empty' | 'unavailable'; events: TrackingEvent[]};
type Parcel = {carrierCode?: string | null; carrierName?: string | null; trackingNumber: string | null};
type RecipientSuffix = () => Promise<string | null>;
export type ParcelLookup = (parcel: Parcel, recipientSuffix?: RecipientSuffix) => Promise<ParcelTracking>;
type MerchantScope = {customerCode:string} | {businessUnitCode:string};
type Credentials = {
  appKey: string; appSecret: string; accessToken: string; merchantScope: MerchantScope;
  expiresAt: string; userIdentity?: string;
};
const trackingPath = '/jd/tracking/query';
const algorithm = 'HMacSHA256';
const beijingOffsetMs = 8 * 3_600_000;
export const noParcelTracking: ParcelTracking = {status: 'unavailable', events: []};
const empty: ParcelTracking = {status: 'empty', events: []};

function failed(): never {
  throw new DomainError('PARCEL_TRACKING_UNAVAILABLE', '物流轨迹暂时查不到，请稍后重试', 503);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) failed();
  return value as Record<string, unknown>;
}

function credentials(file: string, now: number): Credentials | null {
  try {
    const {appKey, appSecret, accessToken, customerCode, businessUnitCode, expiresAt, userIdentity} = record(JSON.parse(protectedText(file)));
    const validCode = /^[-A-Za-z0-9_]{1,100}$/;
    const merchantScope = typeof customerCode==='string' && validCode.test(customerCode) && businessUnitCode===undefined ? {customerCode}
      : typeof businessUnitCode==='string' && validCode.test(businessUnitCode) && customerCode===undefined ? {businessUnitCode} : null;
    if (typeof appKey !== 'string' || !/^[-A-Za-z0-9_]{1,128}$/.test(appKey)
      || typeof appSecret !== 'string' || !/^[!-~]{1,256}$/.test(appSecret)
      || typeof accessToken !== 'string' || !/^[!-~]{1,4096}$/.test(accessToken)
      || !merchantScope
      || typeof expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(expiresAt)
      || !(Date.parse(expiresAt) > now)
      || userIdentity !== undefined && (typeof userIdentity !== 'string' || !/^[-A-Za-z0-9_]{1,20}$/.test(userIdentity))) return null;
    return {appKey, appSecret, accessToken, merchantScope, expiresAt, ...(userIdentity ? {userIdentity} : {})};
  } catch {
    return null;
  }
}

// JD standard tracking uses separate stage and event codes. The signed stage can
// also contain partial delivery and completed returns, each with its own code.
const stages: Record<string, string> = {
  '2013': '待揽收', '2002': '揽收中', '2003': '运输中', '2014': '运输中', '2015': '运输中',
  '2004': '派送中', '2005': '运输异常', '2007': '已拒收', '2008': '退回途中', '2012': '已取消',
};
function eventLabel(stage: string, code: string): string {
  if (stage === '2002' && (code === '200001' || code === '200058')) return '已揽收';
  if (stage === '2006') {
    if (code === '10034') return '已签收';
    if (code === '10042') return '部分签收';
    if (code === '200094') return '已退回';
  }
  if (stage === '2011' && code === '200078') return '待自提';
  if (stage === '2011' && code === '200070') return '已拒收';
  return stages[stage] ?? '物流更新';
}

function eventTime(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) failed();
  const local = value.replace(' ', 'T');
  const ms = Date.parse(`${local}+08:00`);
  if (!Number.isFinite(ms) || new Date(ms + beijingOffsetMs).toISOString().slice(0, 19) !== local) failed();
  return new Date(ms).toISOString();
}

function tracks(result: Record<string, unknown>, waybill: string): ParcelTracking {
  if (result.code === 2010) return empty;
  if (result.code === 2001 || result.code === 2100 || result.code === 2102) return noParcelTracking;
  if (result.code !== 1000 || !Array.isArray(result.data)) failed();
  const events = new Map<string, TrackingEvent>();
  let count = 0;
  for (const group of result.data) {
    const {trackings} = record(group);
    if (!Array.isArray(trackings)) failed();
    for (const rawEvent of trackings) {
      const {waybillNo, operationType, operationCode, operationTime, remark} = record(rawEvent);
      if (++count > 200 || typeof waybillNo !== 'string' || !/^[A-Za-z0-9-]{6,80}$/.test(waybillNo) || waybillNo.toUpperCase() !== waybill
        || typeof operationType !== 'string' || !/^\d{1,20}$/.test(operationType)
        || typeof operationCode !== 'string' || !/^\d{1,20}$/.test(operationCode)
        || (remark != null && typeof remark !== 'string')) failed();
      const time = eventTime(operationTime);
      const label = eventLabel(operationType, operationCode);
      const message = typeof remark === 'string' ? remark.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : '';
      events.set(JSON.stringify([time, operationType, operationCode, message]), {time, label, message});
    }
  }
  return events.size ? {status: 'available', events: [...events.values()].sort((a, b) => b.time.localeCompare(a.time))} : empty;
}

async function requestTracks(config: Credentials, referenceNumber: string, scope: MerchantScope | {phone:string},
  fetcher: typeof fetch, now: number): Promise<Record<string,unknown>> {
  const {appKey, appSecret, accessToken, userIdentity} = config;
  const body = JSON.stringify([{referenceNumber, referenceType: '20000', ...scope, scope: 0,
    ...(userIdentity ? {userIdentity} : {})}]);
  const timestamp = new Date(now + beijingOffsetMs).toISOString().slice(0, 19).replace('T', ' ');
  const sign = createHmac('sha256', appSecret).update(
    `${appSecret}access_token${accessToken}app_key${appKey}method${trackingPath}param_json${body}timestamp${timestamp}v2.0${appSecret}`
  ).digest('base64');
  const url = new URL(trackingPath, 'https://api.jdl.com');
  url.search = new URLSearchParams({'LOP-DN': 'Tracking_JD', app_key: appKey, access_token: accessToken,
    timestamp, v: '2.0', sign, algorithm}).toString();
  try {
    const response = await fetcher(url, {
      method: 'POST', headers: {'Content-Type': 'application/json;charset=UTF-8'}, body,
      redirect: 'error', signal: dependencySignal(5_000),
    });
    const envelope = record(await boundedWechatJson<unknown>(response));
    return 'content' in envelope ? record(envelope.content) : envelope;
  } catch { failed(); }
}

export async function queryJdTracking(file: string | undefined, waybill: string,
  fetcher: typeof fetch = fetch, clock = Date.now, recipientSuffix?: RecipientSuffix): Promise<ParcelTracking> {
  if (!file || !/^[A-Za-z0-9-]{6,80}$/.test(waybill)) return noParcelTracking;
  const referenceNumber = waybill.toUpperCase();
  const now = clock(), config = credentials(file,now);
  if (!config) return noParcelTracking;
  const stillAuthorized = () => JSON.stringify(credentials(file,clock())) === JSON.stringify(config);
  let result = await requestTracks(config,referenceNumber,config.merchantScope,fetcher,now);
  if (!stillAuthorized()) return noParcelTracking;
  if (result.code === 2102 && recipientSuffix) {
    const phone = await recipientSuffix();
    if (!phone || !/^\d{4}$/.test(phone) || !stillAuthorized()) return noParcelTracking;
    result = await requestTracks(config,referenceNumber,{phone},fetcher,clock());
    if (!stillAuthorized()) return noParcelTracking;
  }
  return tracks(result,referenceNumber);
}

export function parcelTracking(config: AppConfig): ParcelLookup {
  const file = config.env === 'production' ? config.commerce.jdTrackingFile : undefined;
  return async ({carrierCode, carrierName, trackingNumber}, recipientSuffix) => {
    const jd = carrierCode === 'JD' || (!carrierCode && carrierName === '京东快递');
    return jd && trackingNumber ? queryJdTracking(file, trackingNumber, fetch, Date.now, recipientSuffix) : noParcelTracking;
  };
}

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
