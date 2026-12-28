import { nativeCatalogImage } from "./catalog";
import { defaultMemberAvatar } from './member-avatar';
import type { SupportSender } from './support-identity';

export interface SupportSequenceMessage {
  id: string;
  sequence: number;
  senderType: string;
  createdAt?: string;
  replyToMessageId?: string | null;
  replyExcerpt?: string;
  sender?: SupportSender;
  avatarPath?: string;
}

export type SupportHeaderTone = "ai" | "waiting" | "online" | "neutral" | "resolved";
export interface SupportHeaderInput {
  status: "ai_active" | "waiting_human" | "human_active" | "resolved";
  agentDisplayName?: string | null;
  operatorOnline?: boolean;
}

export type PresentedSupportMessage<TMessage extends SupportSequenceMessage> = TMessage & {
  displayBody: string;
  replyReferenceLabel: string;
  groupStart: boolean;
  groupEnd: boolean;
  timeSeparatorLabel: string;
  timeLabel: string;
  senderLabel: string;
  avatarKind: "ai" | "human" | "member" | "system";
  deliveryLabel: "" | "正在发送" | "已发送" | "已读" | "发送失败" | "结果待核对";
};

export interface SupportThreadState<TMessage extends SupportSequenceMessage> {
  messages: TMessage[];
  syncCursor: number;
  maxSeenSequence: number;
  readCursor: number;
}

/** Receipts and polls may finish after a newer handoff/claim response. */
export function newestSupportConversation<T extends { id: string; version: number }>(current: T | null, incoming: T | null | undefined): T | null {
  if (!incoming) return current;
  if (current?.id === incoming.id && incoming.version < current.version) return current;
  return incoming;
}

function validSequence(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}

function mergeMessages<TMessage extends SupportSequenceMessage>(current: readonly TMessage[], incoming: readonly TMessage[]): TMessage[] {
  const byId = new Map<string, TMessage>();
  for (const item of [...current, ...incoming]) {
    if (!item?.id || !validSequence(item.sequence)) continue;
    byId.set(item.id, item);
  }
  return [...byId.values()].sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
}

function maxSequence(messages: readonly SupportSequenceMessage[]): number {
  return messages.reduce((maximum, item) => Math.max(maximum, validSequence(item.sequence)), 0);
}

export function createSupportThreadState<TMessage extends SupportSequenceMessage>(messages: readonly TMessage[] = [], serverSyncCursor = 0): SupportThreadState<TMessage> {
  const normalized = mergeMessages<TMessage>([], messages);
  return {
    messages: normalized,
    syncCursor: validSequence(serverSyncCursor),
    maxSeenSequence: maxSequence(normalized),
    readCursor: 0
  };
}

export function mergeSyncPage<TMessage extends SupportSequenceMessage>(state: SupportThreadState<TMessage>, incoming: readonly TMessage[], serverSyncCursor: number): SupportThreadState<TMessage> {
  const messages = mergeMessages(state.messages, incoming);
  return {
    ...state,
    messages,
    // Only a response from the synchronization endpoint may advance this
    // watermark. Message acknowledgements are display facts, not proof that
    // every earlier server message has been observed.
    syncCursor: Math.max(state.syncCursor, validSequence(serverSyncCursor)),
    maxSeenSequence: Math.max(state.maxSeenSequence, maxSequence(messages))
  };
}

export function mergeAcknowledgement<TMessage extends SupportSequenceMessage>(state: SupportThreadState<TMessage>, acknowledgement: TMessage): SupportThreadState<TMessage> {
  const messages = mergeMessages(state.messages, [acknowledgement]);
  return { ...state, messages, maxSeenSequence: Math.max(state.maxSeenSequence, validSequence(acknowledgement.sequence)) };
}

export function mergeHistoryPage<TMessage extends SupportSequenceMessage>(state: SupportThreadState<TMessage>, history: readonly TMessage[]): SupportThreadState<TMessage> {
  const messages = mergeMessages(state.messages, history);
  return { ...state, messages, maxSeenSequence: Math.max(state.maxSeenSequence, maxSequence(messages)) };
}

export function readableSequence<TMessage extends SupportSequenceMessage>(state: SupportThreadState<TMessage>, ownSenderType: string, visible: boolean, atBottom: boolean): number | null {
  if (!visible || !atBottom) return null;
  const readable = state.messages.reduce((maximum, item) => item.senderType === ownSenderType ? maximum : Math.max(maximum, item.sequence), state.readCursor);
  return readable > state.readCursor ? readable : null;
}

export function withReadCursor<TMessage extends SupportSequenceMessage>(state: SupportThreadState<TMessage>, sequence: number): SupportThreadState<TMessage> {
  return { ...state, readCursor: Math.max(state.readCursor, validSequence(sequence)) };
}

function parsedTime(value: string | undefined): number | null {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

function shiftedDate(time: number, timezoneOffsetMinutes: number): Date {
  return new Date(time - timezoneOffsetMinutes * 60_000);
}

function dateKey(time: number, timezoneOffsetMinutes: number): string {
  const date = shiftedDate(time, timezoneOffsetMinutes);
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`;
}

function clockLabel(time: number, timezoneOffsetMinutes: number): string {
  const date = shiftedDate(time, timezoneOffsetMinutes);
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

function separatorLabel(time: number, now: Date, timezoneOffsetMinutes: number): string {
  const key = dateKey(time, timezoneOffsetMinutes);
  const today = dateKey(now.getTime(), timezoneOffsetMinutes);
  const yesterday = dateKey(now.getTime() - 86_400_000, timezoneOffsetMinutes);
  const date = shiftedDate(time, timezoneOffsetMinutes);
  const day = key === today ? "今天" : key === yesterday ? "昨天" : `${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
  return `${day} ${clockLabel(time, timezoneOffsetMinutes)}`;
}

function sameMessageGroup(left: SupportSequenceMessage | undefined, right: SupportSequenceMessage | undefined): boolean {
  if (!left || !right || left.senderType === "system" || right.senderType === "system" || left.senderType !== right.senderType) return false;
  if (left.sender?.key !== right.sender?.key || left.senderType === 'admin' && !left.sender?.key) return false;
  const leftTime = parsedTime(left.createdAt);
  const rightTime = parsedTime(right.createdAt);
  return leftTime !== null && rightTime !== null && rightTime >= leftTime && rightTime - leftTime <= 5 * 60_000;
}

function displayBody(item:SupportSequenceMessage, reader:string, status?:string):string {
  const body=String((item as SupportSequenceMessage&{body?:string}).body??'');
  // Keep the immutable message, timestamp and sequence. Once handed off, a
  // historical fallback must not ask either reader to request staff again.
  if (item.senderType === "system" && (status === "waiting_human" || status === "human_active" || status === "resolved")) {
    if (body === "暂时无法获取 AI 回复。可以稍后再问，或点「申请人工」。") return "这条消息未获自动回复。";
    if (body === "目前没有足够资料确认这件事。可以点「申请人工」继续核对。") return "自动回复未能确认这件事。";
  }
  return reader!=='admin'&&item.senderType==='system'&&/^售后申请已收到 · 编号 [0-9a-f-]{36}。客服将按本案处理。$/i.test(body)
    ?'售后申请已收到，客服会继续处理。':body;
}

function replyQuestionSummary(item: SupportSequenceMessage): string {
  const content = item as SupportSequenceMessage & {body?: string; attachments?: unknown[]; orderCard?: unknown};
  const body = typeof content.body === "string" ? content.body.replace(/\s+/g, " ").trim() : "";
  if (body) {
    const characters = Array.from(body);
    return characters.length > 80 ? `${characters.slice(0, 80).join("")}…` : body;
  }
  return content.attachments?.length ? "图片咨询" : content.orderCard ? "订单咨询" : "";
}

function isChatMessage(item: SupportSequenceMessage): boolean {
  return Boolean(item.id) && ["user", "ai", "admin"].includes(item.senderType) && validSequence(item.sequence) > 0 && Boolean(replyQuestionSummary(item));
}

export function presentSupportMessages<TMessage extends SupportSequenceMessage>(messages: readonly TMessage[], options: {
  ownSenderType: string;
  conversationStatus?: "ai_active" | "waiting_human" | "human_active" | "resolved" | undefined;
  counterpartyReadSequence?: number;
  memberDisplayName?: string;
  agentDisplayName?: string;
  now?: Date;
  timezoneOffsetMinutes?: number;
}): Array<PresentedSupportMessage<TMessage>> {
  const now = options.now ?? new Date();
  const timezoneOffsetMinutes = options.timezoneOffsetMinutes ?? now.getTimezoneOffset();
  const counterpartyReadSequence = validSequence(options.counterpartyReadSequence);
  const loadedQuestions = new Map(messages.filter(item => item.senderType === "user" && isChatMessage(item)).map(item => [item.id, item]));
  let previousChat: TMessage | undefined;
  return messages.map((item, index) => {
    const previous = messages[index - 1];
    const next = messages[index + 1];
    const time = parsedTime(item.createdAt);
    const previousTime = parsedTime(previous?.createdAt);
    const needsSeparator = time !== null && (!previous || previousTime === null || dateKey(time, timezoneOffsetMinutes) !== dateKey(previousTime, timezoneOffsetMinutes) || time - previousTime > 5 * 60_000);
    const senderLabel = item.senderType === "user" ? item.sender?.displayName || options.memberDisplayName || "CISME 会员"
      : item.senderType === "admin" ? `${item.sender?.displayName || "CISME 客服"} · 人工客服`
      : item.senderType === "ai" ? "CISME AI 客服" : "";
    const localState = (item as TMessage & { localState?: string }).localState;
    const deliveryLabel = item.senderType !== options.ownSenderType ? ""
      : localState === "pending" ? "正在发送"
      : localState === "failed" ? "发送失败"
      : localState === "unknown" ? "结果待核对"
      : item.sequence <= counterpartyReadSequence ? "已读" : "已发送";
    const orderCard = (item as TMessage & {orderCard?:{productImage?:string|null}|null}).orderCard;
    const question = item.replyToMessageId ? loadedQuestions.get(item.replyToMessageId) : undefined;
    const replyExcerpt = question && question.sequence < item.sequence && (item.senderType === "admin" || question.id !== previousChat?.id)
      ? replyQuestionSummary(question)
      : !question && item.senderType === "admin" && item.replyToMessageId ? item.replyExcerpt : "";
    const replyReferenceLabel = replyExcerpt ? `回复：${replyExcerpt}` : "";
    if (isChatMessage(item)) previousChat = item;
    const { avatarDataUrl: _rawAvatar, ...sender } = item.sender ?? {};
    const avatarPath = typeof item.avatarPath === 'string' && /^(wxfile:\/\/|http:\/\/usr\/|\/assets\/)/.test(item.avatarPath) ? item.avatarPath : defaultMemberAvatar;
    return {
      ...item, ...(item.sender ? {sender: sender as SupportSender} : {}), avatarPath,
      ...(orderCard ? {orderCard:{...orderCard,productImage:nativeCatalogImage(orderCard.productImage)}} : {}),
      displayBody:displayBody(item,options.ownSenderType,options.conversationStatus),
      replyReferenceLabel,
      groupStart: !sameMessageGroup(previous, item),
      groupEnd: !sameMessageGroup(item, next),
      timeSeparatorLabel: needsSeparator && time !== null ? separatorLabel(time, now, timezoneOffsetMinutes) : "",
      timeLabel: time === null ? "" : clockLabel(time, timezoneOffsetMinutes),
      senderLabel,
      avatarKind: item.senderType === "admin" ? "human" : item.senderType === "ai" ? "ai" : item.senderType === "user" ? "member" : "system",
      deliveryLabel
    };
  });
}

const orderStatusLabels = new Map([
  ["pending_payment", "待支付"],
  ["paid", "已付款"],
  ["shipped", "已发货"],
  ["delivered", "已签收"],
  ["completed", "已完成"],
  ["cancelled", "已取消"],
  ["expired", "已超时"]
]);

export function supportOrderStatusLabel(status: string): string {
  return orderStatusLabels.get(status) ?? "状态待更新";
}

export function supportHeaderPresentation(input: SupportHeaderInput): { tone: SupportHeaderTone; label: string } {
  if (input.status === "ai_active") return { tone: "ai", label: "CISME AI 客服" };
  if (input.status === "waiting_human") return { tone: "waiting", label: "等待人工客服" };
  if (input.status === "resolved") return { tone: "resolved", label: "本次服务已结束" };
  if (input.operatorOnline) return { tone: "online", label: `${input.agentDisplayName || "CISME 客服"} · 人工客服已接入` };
  return { tone: "neutral", label: "人工客服处理中" };
}

export function supportMessageSetDataPatch<TMessage extends SupportSequenceMessage>(current: readonly TMessage[], next: readonly TMessage[], field = "messages"): Record<string, unknown> {
  const appendOnly = next.length >= current.length && current.every((item, index) => next[index]?.id === item.id);
  if (!appendOnly) return { [field]: next };
  const patch: Record<string, unknown> = {};
  for (let index = 0; index < next.length; index += 1) {
    if (index >= current.length || JSON.stringify(current[index]) !== JSON.stringify(next[index])) patch[`${field}[${index}]`] = next[index];
  }
  return patch;
}

export function supportPollDelay(failureCount: number, active = false): number {
  const failures = Math.max(0, Math.floor(Number(failureCount) || 0));
  if (!failures) return active ? 2_000 : 5_000;
  const bounded = Math.min(3, failures - 1);
  return Math.min(30_000, 5_000 * 2 ** bounded);
}
