import { request } from "./api";
import { pageRead } from "./page-requests";
import { clientOperationKey,createPendingOrder } from "./orders";
import { commerceContextRevision, commerceUuid, commandSlot, forgetCommerceCommand, normalizeCommandPayload, putCommerceCommand, readCommerceCommands,
  type CommerceCommandKind, type CommandPayload, type StoredCommerceCommand } from "./commerce-command-store";

export type RecoveryScope = { group: "commission" } | { group: "order"; objectId: string };
export interface RecoveryView { key: string; kind: CommerceCommandKind; label: string; retryable: boolean; recorded: boolean }
interface Receipt { version: 1; memberId: string; kind: CommerceCommandKind; status: "recorded" | "not_observed";
  record: null | { id: string; state: string; orderId?: string; amountCents?: number; productCode?: string } }
const active = new Set<string>();
const labels: Record<CommerceCommandKind, string> = { refund: "退款申请", settlement: "结算意向", credit: "权益转换",
  "credit-cancel": "权益撤销", cancel: "取消订单", "cancel-verified": "取消订单",'points-gift':'积分礼品兑换','checkout-order':'提交订单' };
const states: Record<CommerceCommandKind, readonly string[]> = {
  refund: ["requested", "approved", "rejected"],
  settlement: ["requested", "reserved", "unknown", "processing", "succeeded", "failed", "cancelled", "rejected"],
  credit: ["available", "cancelled"], "credit-cancel": ["cancelled"], cancel: ["cancelled"], "cancel-verified": ["cancelled"],
  'points-gift':['placed','shipped','received','cancelled','return_requested','returned'],
  'checkout-order':['pending_payment','paid','cancelled','expired']
};
const changed = () => ({ code: "COMMERCE_RECOVERY_CONTEXT", title: "页面或登录状态已变化，请回到原页面核对操作结果。" });
const unresolved = () => ({ code: "COMMERCE_RECOVERY_PENDING", title: "上一笔操作尚未核实。请先核对或重试原操作，不要修改金额后另行提交。" });
function environment(): string {
  const data = getApp<IAppOption>().globalData;
  if (!data.apiBaseUrl || /[?#@]/.test(data.apiBaseUrl)) throw changed();
  return JSON.stringify([data.apiBaseUrl.replace(/\/$/, ""), data.cloudFunction ?? null]);
}
function inScope(record: StoredCommerceCommand, scope: RecoveryScope): boolean {
  return scope.group === "commission" ? ["settlement", "credit", "credit-cancel"].includes(record.kind) :
    !["settlement", "credit", "credit-cancel"].includes(record.kind) && record.objectId === scope.objectId;
}
async function owner(page: object | undefined, current: () => boolean) {
  const token = getApp<IAppOption>().globalData.sessionToken, target = environment(), revision = commerceContextRevision();
  const check = () => { if (revision !== commerceContextRevision() || !token || token !== getApp<IAppOption>().globalData.sessionToken || target !== environment() || !current()) throw changed(); };
  check();
  const options = { path: "/v1/me/profile" };
  const result = page ? await pageRead<{ id: string }>(page, options) : await request<{ id: string }>(options);
  check(); if (!result || !commerceUuid.test(result.id)) throw changed();
  return { ownerId: result.id, environment: target, check };
}
function path(command: StoredCommerceCommand): string {
  if (command.kind === "refund") return `/v1/me/orders/${command.objectId}/refund-requests`;
  if (command.kind === "settlement") return "/v1/me/commission/settlement-requests";
  if (command.kind === "credit") return "/v1/me/commission/credit-conversions";
  if (command.kind === "credit-cancel") return `/v1/me/commission/credit-conversions/${command.objectId}/cancel`;
  return `/v1/me/orders/${command.objectId}/${command.kind}`;
}
async function receipt(command: StoredCommerceCommand, page?: object): Promise<Receipt> {
  const options = { path: `/v1/me/commerce/command-receipts/${command.kind}${command.objectId ? `?objectId=${command.objectId}` : ""}`,
    idempotencyKey: command.key };
  const value = page ? await pageRead<Receipt>(page, options) : await request<Receipt>(options);
  if (!value || value.version !== 1 || value.memberId !== command.ownerId || value.kind !== command.kind ||
    !["recorded", "not_observed"].includes(value.status) || value.status === "not_observed" && value.record !== null ||
    value.status === "recorded" && (!value.record || !commerceUuid.test(value.record.id) || !states[command.kind].includes(value.record.state) ||
      command.kind === "checkout-order" && !/^[a-z0-9][a-z0-9-]{2,63}$/.test(value.record.productCode??"") ||
      command.kind === "refund" && value.record.orderId !== command.objectId ||
      command.payload?.amountCents !== undefined && value.record.amountCents !== command.payload.amountCents ||
      ["cancel", "cancel-verified", "credit-cancel"].includes(command.kind) && (value.record.id !== command.objectId || value.record.state !== "cancelled"))) {
    throw { code: "COMMERCE_RECOVERY_RECEIPT", title: "暂时无法确认原操作结果，请稍后查询，勿重复提交。" };
  }
  return value;
}

const retryAfterQuoteChange=['SHARING_TERMS_UNAVAILABLE','QUOTE_EXPIRED','QUOTE_STALE','QUOTE_NOT_FOUND','DELIVERY_ADDRESS_CHANGED','DELIVERY_ADDRESS_NOT_FOUND',
  'CATALOG_SKU_NOT_FOUND','CATALOG_PRODUCT_NOT_SELLABLE','INVENTORY_NOT_AVAILABLE','COUPON_CHANGED','COUPON_NOT_ELIGIBLE',
  'COMMERCE_QUOTE_POLICY_CHANGED','POINTS_OFFER_CHANGED','POINTS_DISCOUNT_UNAVAILABLE','POINTS_INSUFFICIENT'];
export function checkoutQuoteRejected(error:unknown){
  return retryAfterQuoteChange.includes((error as {code?:string})?.code??'');
}
const ownCheckout=(rows:StoredCommerceCommand[],context:{ownerId:string;environment:string})=>rows.find(row=>
  row.kind==='checkout-order'&&row.ownerId===context.ownerId&&row.environment===context.environment);

export async function pendingCheckoutQuote(page:object,current:()=>boolean):Promise<string|null>{
  const rows=readCommerceCommands();
  if(!rows.some(row=>row.kind==='checkout-order'&&row.environment===environment()))return null;
  const context=await owner(page,current);
  return ownCheckout(rows,context)?.objectId??null;
}

export async function submitCheckoutOrder(quoteId:string,current:()=>boolean){
  const context=await owner(undefined,current);
  const previous=ownCheckout(readCommerceCommands(),context);
  if(previous&&previous.objectId!==quoteId)throw unresolved();
  const command:StoredCommerceCommand=previous??{version:1,ownerId:context.ownerId,environment:context.environment,
    kind:'checkout-order',objectId:quoteId,key:clientOperationKey('pending-order'),payload:{},createdAt:Date.now(),dispatched:true};
  const slot=commandSlot(command);
  if(active.has(slot))throw unresolved();
  active.add(slot);
  try{
    if(previous){
      const result=await receipt(previous);context.check();
      if(result.record){forgetCommerceCommand(previous);return {id:result.record.id,productCode:result.record.productCode??null};}
    }else putCommerceCommand(command);
    context.check();
    try{
      const order=await createPendingOrder(quoteId,command.key);
      if(!commerceUuid.test(order.id))throw unresolved();
      forgetCommerceCommand(command);context.check();
      return {id:order.id,productCode:order.lines[0]?.productCode??null};
    }catch(error){
      if(checkoutQuoteRejected(error))forgetCommerceCommand(command);
      throw error;
    }
  }finally{active.delete(slot);}
}
export async function readCommerceRecovery(page: object, scope: RecoveryScope, current: () => boolean, clearRecorded=false): Promise<RecoveryView[]> {
  const candidates=readCommerceCommands().filter(row=>inScope(row,scope));
  if(!candidates.length&&clearRecorded)return [];
  const context = await owner(page, current);
  const pending = candidates.filter(row => row.ownerId === context.ownerId && row.environment === context.environment);
  const output: RecoveryView[] = [];
  for (const row of pending) {
    context.check();
    const value = active.has(commandSlot(row)) ? null : await receipt(row, page); context.check();
    const recorded = value?.status === "recorded";
    if(recorded&&clearRecorded&&!active.has(commandSlot(row)))forgetCommerceCommand(row);
    output.push({ key: row.key, kind: row.kind, recorded,
      label: recorded ? `原${labels[row.kind]}已收到，请到对应记录查看进度。` : `${labels[row.kind]}结果待核对`,
      retryable: !recorded && row.payload !== null });
  }
  return output;
}
function writeResultIsComplete(command: StoredCommerceCommand, result: unknown): boolean {
  const value = result as { id?: string; orderId?: string; amountCents?: number; state?: string; status?: string } | null;
  if (!value || !commerceUuid.test(value.id ?? "")) return false;
  if (command.kind === "refund" && value.orderId !== command.objectId) return false;
  if (["cancel", "cancel-verified", "credit-cancel"].includes(command.kind))
    return value.id === command.objectId && (value.status ?? value.state) === "cancelled";
  return states[command.kind].includes(value.state ?? "") && Number.isSafeInteger(value.amountCents) && value.amountCents === command.payload?.amountCents;
}
async function dispatch<T>(command: StoredCommerceCommand, check: () => void): Promise<{ recovered: boolean; result?: T }> {
  check();
  if (!command.payload) throw { code: "COMMERCE_RECOVERY_REDACTED", title: "退出登录前的填写内容已清除。请先查看原申请；结果仍未确认时联系客服，勿重复提交。" };
  // Persist the may-have-been-sent boundary before the transport call.
  const payload = command.payload;
  command = { ...command, dispatched: true }; putCommerceCommand(command); check();
  const result = await request<T>({ path: path(command), method: "POST", idempotencyKey: command.key, data: payload });
  // A successful HTTP envelope with missing business facts remains unknown.
  if (!writeResultIsComplete(command, result)) throw { code: "COMMERCE_RECOVERY_RESPONSE", title: "操作结果尚未确认，请先核对原操作，勿重复提交。" };
  // Retire only this owner/key even if its page has gone away. Never write any
  // payment success to the new page or delete another account's pending record.
  forgetCommerceCommand(command);
  return { recovered: false, result };
}
export async function executeCommerceCommand<T>(input: { kind: CommerceCommandKind; objectId?: string; key: string; payload: CommandPayload }, current: () => boolean): Promise<{ recovered: boolean; result?: T }> {
  const context = await owner(undefined, current); context.check();
  const candidate: StoredCommerceCommand = { version: 1, ownerId: context.ownerId, environment: context.environment,
    kind: input.kind, objectId: input.objectId ?? null, key: input.key || clientOperationKey(input.kind),
    payload: normalizeCommandPayload(input.kind, input.payload), createdAt: Date.now(), dispatched: false };
  const slot = commandSlot(candidate);
  if (active.has(slot)) throw unresolved();
  active.add(slot);
  try {
    const existing = readCommerceCommands().find(row => commandSlot(row) === slot);
    if (existing) {
      // A user's edited payload is not permission to replay a different command,
      // nor to silently replay the old amount while the new amount is displayed.
      if (existing.kind !== candidate.kind || existing.objectId !== candidate.objectId ||
        JSON.stringify(existing.payload) !== JSON.stringify(candidate.payload)) throw unresolved();
      const value = await receipt(existing); context.check();
      if (value.status === "recorded") { forgetCommerceCommand(existing); return { recovered: true }; }
      const result = await dispatch<T>(existing, context.check); context.check(); return result;
    }
    putCommerceCommand(candidate);
    const result = await dispatch<T>(candidate, context.check); context.check(); return result;
  } finally { active.delete(slot); }
}
export async function retryCommerceCommand(key: string, scope: RecoveryScope, current: () => boolean): Promise<void> {
  const context = await owner(undefined, current); context.check();
  const command = readCommerceCommands().find(row => row.ownerId === context.ownerId && row.environment === context.environment && row.key === key && inScope(row, scope));
  if (!command) throw changed();
  const slot = commandSlot(command); if (active.has(slot)) throw unresolved(); active.add(slot);
  try {
    const value = await receipt(command); context.check();
    if (value.status === "recorded") { forgetCommerceCommand(command); return; }
    await dispatch(command, context.check); context.check();
  } finally { active.delete(slot); }
}

export async function acknowledgeCommerceCommand(key: string, scope: RecoveryScope, current: () => boolean): Promise<void> {
  const context = await owner(undefined, current); context.check();
  const command = readCommerceCommands().find(row => row.ownerId === context.ownerId && row.environment === context.environment && row.key === key && inScope(row, scope));
  if (!command || active.has(commandSlot(command))) throw changed();
  const value = await receipt(command); context.check();
  if (value.status !== "recorded") throw unresolved();
  forgetCommerceCommand(command);
}
