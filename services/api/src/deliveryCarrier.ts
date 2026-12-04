import {DomainError} from '@cisme/domain';
import {boundedWechatJson} from './boundedWechatJson.js';
import {dependencySignal} from './operationBudget.js';
import {protectedText} from './formalPaymentAuthorization.js';

export type DeliveryCarrier = {id: string; name: string};

// Older gift orders only retained this exact carrier name.
export function storedCarrierCode(code:string|null|undefined,name:string|null|undefined):string|null{
  return code || (name?.normalize('NFKC').trim()==='京东快递'?'JD':null);
}

export function deliveryParcel(raw: {carrierCode?: unknown; carrierName?: unknown; trackingNumber?: unknown},
  options: {requireCode: boolean; trackingLimit: 64 | 80; problem: string}) {
  const carrierCode = typeof raw.carrierCode === 'string' ? raw.carrierCode.normalize('NFKC').trim().toUpperCase() : '';
  const carrierName = typeof raw.carrierName === 'string' ? raw.carrierName.normalize('NFKC').trim() : '';
  const trackingNumber = typeof raw.trackingNumber === 'string' ? raw.trackingNumber.normalize('NFKC').trim() : '';
  if (!carrierName || Array.from(carrierName).length > (options.requireCode ? 80 : 50)
    || /[\u0000-\u001f\u007f]/u.test(carrierName)
    || !/^[A-Za-z0-9-]{6,80}$/.test(trackingNumber) || trackingNumber.length > options.trackingLimit
    || ((options.requireCode || raw.carrierCode !== undefined) && !/^[A-Z0-9_]{2,32}$/.test(carrierCode)))
    throw new DomainError(options.problem,'请核对承运商和实际快递运单号',422);
  return {carrierCode:storedCarrierCode(carrierCode,carrierName)??'',carrierName,trackingNumber};
}

/** Autocomplete is an explicit proposal. Only names in the WeChat directory
 * can be selected, and an uncertain match must be resolved by the operator. */
export async function carrierSuggestions(credentialsFile: string | undefined, value: unknown,
  directory: () => Promise<DeliveryCarrier[]>, fetcher: typeof fetch = fetch) {
  const trackingNumber = typeof value === 'string' ? value.normalize('NFKC').trim() : '';
  if (!/^[A-Za-z0-9-]{6,64}$/.test(trackingNumber))
    throw new DomainError('SHIPMENT_TRACKING_INVALID','请填写实际快递运单号',422);
  const unavailable = {available:false,ambiguous:false,candidates:[] as DeliveryCarrier[]};
  try {
    // This domestic JD format is an editable suggestion. Use the official directory ID.
    if(/^JDX[0-9]{12}$/i.test(trackingNumber)){
      const jd=(await directory()).find(carrier=>carrier.id==='JD');
      if(jd)return {available:true,ambiguous:false,candidates:[jd]};
    }
    if(!credentialsFile)return unavailable;
    const credential = protectedText(credentialsFile);
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(credential)) return unavailable;
    const carriers = await directory();
    if (!carriers.length) return unavailable;
    const url = new URL('https://www.kuaidi100.com/autonumber/auto');
    url.search = new URLSearchParams({num:trackingNumber,key:credential}).toString();
    const response = await fetcher(url,{method:'POST',redirect:'error',signal:dependencySignal(3_500)});
    const candidates = await boundedWechatJson<unknown>(response,65_536,true);
    if (!Array.isArray(candidates) || candidates.length > 30) return unavailable;
    const names = new Set(candidates.flatMap(entry =>
      typeof entry?.name === 'string' ? [entry.name.normalize('NFKC').trim()] : []));
    const supported=carriers.filter(carrier=>names.has(carrier.name.normalize('NFKC').trim()));
    return {available:true,ambiguous:candidates.length>1||supported.length>1,candidates:supported};
  } catch {
    return unavailable;
  }
}
