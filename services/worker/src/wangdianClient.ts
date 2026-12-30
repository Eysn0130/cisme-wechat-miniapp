import { createHash } from 'node:crypto';
import { DomainError } from '@cisme/domain';

export type WdtCall = (method: string, fields: Record<string, string>) => Promise<Record<string, unknown>>;

export interface WdtCredentials {
  environment: 'test' | 'production';
  sid: string;
  appkey: string;
  appsecret: string;
}

// Use the per-method Y (网页版) endpoints. Never fall back to a different
// environment or follow redirects with signed form data.
const methods = new Set([
  'trade_push', 'trade_query', 'logistics_sync_query', 'logistics_sync_ack',
  'api_goods_stock_change_query', 'api_goods_stock_change_ack', 'sales_refund_push',
  'refund_query', 'stockin_order_query_refund', 'shop', 'warehouse_query', 'goods_query',
  'vip_api_goods_query', 'stock_query', 'logistics', 'api_goodsspec_push',
  'logistics_multi_query', 'stockout_order_query_trade_cancel',
  'vip_api_refund_query', 'vip_api_trade_query'
]);
const reserved = new Set(['sid', 'appkey', 'appsecret', 'sign', 'timestamp']);
const jsonFields = new Set(['trade_list', 'api_goods_info', 'api_refund_list', 'logistics_list', 'stock_sync_list']);
const requestLimit = 1024 * 1024;
const responseLimit = 4 * 1024 * 1024;
const invalidRequest = () => new DomainError('WDT_REQUEST_INVALID', '旺店通请求参数无效', 400);
const invalidResponse = () => new DomainError('WDT_RESPONSE_INVALID', '旺店通响应无效', 502);

// https://open.wangdian.cn/Y/open/guide?path=guide_signsf
// The Y sandbox accepted ASCII-escaped JSON and rejected a raw Chinese
// payload signed with UTF-8 byte lengths. Escape each UTF-16 code unit so
// astral characters round-trip, preserving the exact decimal and ID tokens.
function asciiJson(s: string) {
  return s.replace(/[^\x00-\x7f]/g, unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Sign the exact values that will be sent, before form percent-encoding.
function signedForm(fields: Record<string, string>, secret: string) {
  // Y counts Unicode code points. ASCII JSON is its own code-point count.
  const sized = (s: string, width: number) => {
    const length = /[\uD800-\uDBFF]/.test(s) ? [...s].length : s.length;
    return String(length).padStart(width, '0') + '-' + s;
  };
  const canonical = Object.keys(fields).sort()
    .map(key => sized(key, 2) + ':' + sized(fields[key]!, 4)).join(';');
  const sign = createHash('md5').update(canonical).update(secret).digest('hex');
  const body = new URLSearchParams({ ...fields, sign }).toString();
  if (body.length > requestLimit) throw invalidRequest();
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Node 24 exposes the raw JSON token even when the parsed number was rounded.
// Never use the rounded value to acknowledge a 19-digit rec_id.
function preserveIntegers(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== 'number' || Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
  if (!context?.source || !/^-?\d+$/.test(context.source)) throw invalidResponse();
  return context.source;
}

async function boundedResponse(response: Response) {
  if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > responseLimit) {
    await response.body?.cancel();
    throw invalidResponse();
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalidResponse();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) {
        await reader.cancel();
        throw invalidResponse();
      }
      chunks.push(value);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const data: unknown = JSON.parse(text, preserveIntegers);
    if (!isRecord(data) || !Object.hasOwn(data, 'code')) throw invalidResponse();
    return data;
  } finally {
    reader.releaseLock();
  }
}

/** No automatic retries. A lost response can mean a write already succeeded.
 * A successful envelope can still contain per-row failures. */
export function createWdtClient(
  { environment, sid, appkey, appsecret }: WdtCredentials, fetcher: typeof fetch = fetch, clock = Date.now
): WdtCall {
  if ((environment !== 'test' && environment !== 'production') ||
      ![sid, appkey, appsecret].every(s => typeof s === 'string' && /^[!-~]{1,512}$/.test(s))) {
    throw new DomainError('WDT_CONFIG_INVALID', '旺店通配置无效', 500);
  }
  const base = environment === 'test' ? 'https://openapi.ali.huice.cc/openapi/' : 'https://openapi.huice.com/openapi/';
  return async (method, fields) => {
    if (!methods.has(method) || !isRecord(fields)) throw invalidRequest();
    const params: Record<string, string> = { sid, appkey, timestamp: String(Math.floor(clock() / 1000)) };
    for (const [key, value] of Object.entries(fields)) {
      if (!/^[a-z][a-z0-9_]{0,98}$/.test(key) || reserved.has(key) || typeof value !== 'string' ||
          Buffer.byteLength(value) > requestLimit) throw invalidRequest();
      params[key] = jsonFields.has(key) ? asciiJson(value) : value;
    }
    const body = signedForm(params, appsecret);
    const signal = AbortSignal.timeout(10_000);
    let response: Response;
    try {
      response = await fetcher(base + method + '.php', {
        method: 'POST', redirect: 'error', signal, credentials: 'omit',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
      });
    } catch {
      throw new DomainError('WDT_TRANSPORT_FAILED', '旺店通请求结果待核对', 502);
    }
    // Neither upstream messages nor JSON parser errors are safe to log.
    const result = await boundedResponse(response).catch(() => { throw invalidResponse(); });
    if (result.code !== 0 && result.code !== '0') {
      throw new DomainError('WDT_REQUEST_REJECTED', '旺店通未确认请求成功', 502);
    }
    return result;
  };
}

interface WdtTarget {
  shopId: string;
  shopName?: string;
  shopNo?: string;
  warehouseId?: string;
  warehouseName?: string;
  warehouseNo: string;
  warehouseType?: 0 | 2 | 3 | 4;
  extWarehouseCode?: string;
}

function onlyRow(result: Record<string, unknown>, key: string) {
  const rows = result[key];
  if ((result.code !== 0 && result.code !== '0') ||
      (result.total_count !== undefined && result.total_count !== 1 && result.total_count !== '1') ||
      !Array.isArray(rows) || rows.length !== 1 || !isRecord(rows[0])) return undefined;
  return rows[0];
}

const off = (value: unknown) => value === false || value === 0 || value === '0';
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : '';

/** Check only the configured self-owned store and warehouse. Never return
 * contacts, addresses or tokens from these ERP master-data records. */
export async function preflightWdt(call: WdtCall, target: WdtTarget) {
  const { shopId, warehouseNo, warehouseType, extWarehouseCode } = target;
  if (!/^[1-9]\d{0,9}$/.test(shopId) || !warehouseNo?.trim() || warehouseNo.length > 40 ||
      (extWarehouseCode !== undefined && !extWarehouseCode.trim())) throw invalidRequest();
  const shop = onlyRow(await call('shop', { shop_id: shopId, platform_id: '127', is_disabled: '0' }), 'shoplist');
  if (!shop || scalar(shop.shop_id) !== shopId || scalar(shop.platform_id) !== '127' ||
      (target.shopName!==undefined && shop.shop_name!==target.shopName) ||
      (target.shopNo!==undefined && scalar(shop.shop_no)!==target.shopNo) ||
      scalar(shop.auth_state) !== '1' || !off(shop.is_disabled) || !off(shop.delete_flag)) {
    throw new DomainError('WDT_SHOP_MISMATCH', '请核对旺店通自研商城店铺授权', 409);
  }
  const warehouse = onlyRow(await call('warehouse_query', { warehouse_no: warehouseNo, is_disabled: '0' }), 'warehouses');
  const actualType = scalar(warehouse?.warehouse_type);
  const warehouseId = scalar(warehouse?.warehouse_id);
  if (!warehouse || warehouse.warehouse_no !== warehouseNo || !off(warehouse.is_disabled) ||
      (target.warehouseId!==undefined && warehouseId!==target.warehouseId) ||
      (target.warehouseName!==undefined && warehouse.name!==target.warehouseName) ||
      !(/^[1-9]\d{0,19}$/.test(warehouseId) || (warehouseId === '0' && actualType === '0')) ||
      !['0', '2', '3', '4'].includes(actualType) ||
      (warehouseType !== undefined && actualType !== String(warehouseType)) ||
      (extWarehouseCode !== undefined && warehouse.ext_warehouse_code !== extWarehouseCode)) {
    throw new DomainError('WDT_WAREHOUSE_MISMATCH', '请核对旺店通仓库配置', 409);
  }
  return { shopId, warehouseNo, warehouseId, warehouseType: Number(actualType),
    ...(typeof shop.created === 'string' && /^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d$/.test(shop.created)
      ? { shopCreated: shop.created } : {}) };
}
