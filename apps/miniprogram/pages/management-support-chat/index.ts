import { transientReadFailure } from "../../services/read-recovery";
import { readSupportImages } from "../../services/support-media-read";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { SupportIdentityCache, supportOwnIdentity, type SupportSender } from '../../services/support-identity';
import { stageSupportRecovery, takeSupportRecovery } from '../../services/support-draft-handoff';
import { defaultMemberAvatar } from '../../services/member-avatar';
import { memberIdentity } from '../../services/member-identity';
import { pageRead, cancelPageReads } from "../../services/page-requests";
import { requestEnvironment } from "../../services/session-rejection";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { authorityProjection, hasCapability } from "../../services/authority";
import { downloadPrivateMedia, request, retainMemberSnapshot } from "../../services/api";
import { centsToYuan } from "../../services/commerce";
import { clientOperationKey } from "../../services/orders";
import { currentChromeStyle } from "../../services/layout";
import { setSupportComposerLayout, updateSupportComposerLines } from "../../services/support-composer-layout";
import {
  createSupportThreadState,
  mergeAcknowledgement,
  mergeHistoryPage,
  mergeSyncPage,
  newestSupportConversation,
  presentSupportMessages,
  readableSequence,
  supportMessageSetDataPatch,
  supportOrderStatusLabel,
  supportPollDelay,
  withReadCursor,
  type PresentedSupportMessage,
  type SupportThreadState
} from "../../services/support-thread-state";

type Attachment = { id: string; mimeType: string; sizeBytes: number; previewPath: string; localPath?: string; previewFailed?: boolean };
type OrderCard = { orderId: string; orderNumberTail: string; status: string; currency: "CNY"; totalCents: number; productName: string; productImage: string | null; itemSummary: string; statusLabel?: string; totalYuan?: string };
type RawMessage = { id: string; sequence: number; senderType: "user" | "ai" | "admin" | "system"; body: string; contentType?: string; createdAt?: string; attachments?: Attachment[]; orderCard?: OrderCard | null;
  replyToMessageId?: string | null; sender?: SupportSender; avatarPath?: string;
  aftersaleCard?:{id:string};
  aftersaleDecision?:{caseId:string};
  returnInstruction?:{caseId:string;version:number;recipientName:string;phone:string;region:string;address:string;freightPayer:string;instructions:string}|null;
  deliveryState?: "server_accepted" | "read" };
type Message = PresentedSupportMessage<RawMessage>;
type Conversation = { id: string; status: "ai_active" | "waiting_human" | "human_active" | "resolved"; version: number; memberReadSequence?: number; teamReadSequence?: number };
type Presence = { agentDisplayName: string; operatorOnline: boolean; operatorTyping: boolean; memberOnline: boolean; memberTyping: boolean; serverTime: string };
type HumanRequest = { generation: number; status: "waiting_human" | "human_active"; anchorKnown: boolean; anchorMessageId: string | null; anchorSequence: number | null; anchorSummary: string | null };
type ReplyTarget = { id: string; sequence: number | null; summary: string; generation: number; contextVersion: number; aftersale?:true };
type SendAttempt = { id: string; body: string; replyToMessageId: string|null; aftersaleCaseId?:string; expectedHumanRequestGeneration: number; contextVersion: number };
type OperatorRecovery = { environment: string; expiresAt: number; contextStart: number; conversationId: string; contextVersion: number; humanGeneration: number; input: string; replyTarget: ReplyTarget | null; attempt: SendAttempt | null };
type AftersaleCase = {id:string;state:string;kind:string;version:number;orderId:string;orderNumber?:string;canReview?:boolean;returnDestination:null|{version:number};claimBasis:string;
  reason?:string;amountCents?:number;resolved?:boolean;fulfillment?:{state:string};lines?:Array<{productName:string;quantity:number}>};
type AftersalePreview = {id:string;label:string;orderNumberTail:string;summary:string;amount:string;reason:string};
type ReturnForm = {recipientName:string;phone:string;region:string;address:string;freightPayer:string;instructions:string};

const emptyPresence: Presence = { agentDisplayName: "CISME 客服", operatorOnline: false, operatorTyping: false, memberOnline: false, memberTyping: false, serverTime: "" };
function sessionToken(): string { return getApp<IAppOption>().globalData.sessionToken; }

Page({
  dismissNativeKeyboardOnTap,
  identityCache: null as SupportIdentityCache | null,
  pendingRecovery: null as OperatorRecovery | null,
  recoveryOwner: "",
  recoveryRevision: -1,
  viewOwner: "",
  viewEnvironment: "",
  restoredAttempt: null as {id:string;expiresAt:number}|null,
  readRevision:commerceContextRevision(),
  contactCaseId:"",
  contactRead:0,contactRetryScope:"",
  contactCase:null as AftersaleCase|null,
  pollTimer: null as ReturnType<typeof setTimeout> | null,
  pollInFlight: false,
  pollFailures: 0,
  lifecycleEpoch: 0,
  aftersaleRead: 0,
  inputRevision: 0,
  lastScrollTop: 0,
  bottomScrollTop: 0,
  composerLayoutRevision: 0,
  lastActivityAt: 0,
  lastPresenceSentAt: 0,
  presenceTimer: null as ReturnType<typeof setTimeout> | null,
  mediaDownloads: [] as Array<() => void>,
  data: {
    ownAvatar: defaultMemberAvatar, ownDisplayName: "CISME 会员", ownBadge: "", memberAvatar: defaultMemberAvatar, memberBadge: "", agentAvatar: defaultMemberAvatar, agentBadge: "", identityMemberKey: "", identityAgentKey: "",
    chromeStyle: currentChromeStyle(),
    id: "",
    memberDisplayName: "CISME 会员",
    statusLabel: "正在加载",
    statusTone: "neutral",
    conversation: null as Conversation | null,
    presence: emptyPresence,
    messages: [] as Message[],
    syncCursor: 0,
    maxSeenSequence: 0,
    readCursor: 0,
    olderCursor: null as number | null,
    contextStartSequence: 0,
    contextVersion: 0,
    humanRequest: null as HumanRequest | null,
    humanIssueSummary: "",
    replyTarget: null as ReplyTarget | null,
    replyTargetNeedsRefresh: false,
    assignedToMe: false,
    canAssign: false,
    canReply: false,
    canReturnToQueue: false,
    accessDenied: false,
    canViewContext: false,
    canManageAftersale:false,aftersaleLoaded:false,aftersaleCases:[] as AftersaleCase[],aftersaleOpen:false,aftersaleError:"",returnFormCaseId:"",
    aftersalePreview:null as AftersalePreview|null,aftersaleExpanded:false,caseContact:false,contactCaseUnavailable:false,contactRetryable:false,contactChecking:false,
    returnForm:{recipientName:"",phone:"",region:"",address:"",freightPayer:"",instructions:""} as ReturnForm,
    freightOptions:['商家承担','用户承担'],
    returnAttempt:null as {key:string;caseId:string;payload:Record<string,unknown>}|null,
    input: "",
    sendAttempt: null as SendAttempt | null,
    pendingMessage: null as Message | null,
    loading: true,
    loadingOlder: false,
    busy: false,
    error: "",
    anchor: "",
    contextOpen: false,
    memberContext: null as any,
    pageAlive: false,
    visible: false,
    atBottom: true,
    newMessagesBelow: false,
    newMessagesBelowCount: 0,
    composerFocused: false,
    keyboardHeight: 0,
    composerCapped: false,
    composerLineCount: 1,
    composerSendEnabled: false
  },

  onLoad(query: Record<string, string | undefined>) {
    this.data.pageAlive = true;
    this.contactCaseId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.caseId??'')?query.caseId!:'';
    this.setData({ id: query.id || "",caseContact:Boolean(this.contactCaseId) });
  },
  recoveryKey(){return `operator:${this.data.id}${this.contactCaseId?`:${this.contactCaseId}`:''}`;},
  onResize() {
    this.setData({ chromeStyle: currentChromeStyle() });
  },
  async onShow() {
    this.stopPolling();
    const revision=commerceContextRevision(), environment=requestEnvironment();
    const switched=this.viewOwner && (this.viewOwner!==sessionToken() || this.viewEnvironment!==environment || this.readRevision!==revision);
    this.viewEnvironment=environment;
    this.readRevision=revision;
    this.lifecycleEpoch += 1;
    const epoch = this.lifecycleEpoch;
    this.data.pageAlive = true;
    this.data.visible = true;
    this.lastActivityAt = Date.now();
    const preserve = retainMemberSnapshot(this);
    const ownerToken = sessionToken();
    this.viewOwner = ownerToken;
    if (this.recoveryOwner && (this.recoveryOwner !== ownerToken || this.recoveryRevision !== this.readRevision)) this.pendingRecovery = null;
    if (switched) {
      this.pendingRecovery=null;
      takeSupportRecovery(ownerToken,revision,this.recoveryKey());
    }
    if (!preserve || switched) {
      this.inputRevision += 1;
      this.clearSensitiveThread();
    }
    this.setData({ loading: true, busy: false, accessDenied: false,
      ...(!this.data.conversation ? { statusLabel: "正在加载", statusTone: "neutral", error: "" } : {}) });
    try {
      const authority = await authorityProjection(this);
      if (!this.owns(epoch, ownerToken)) return;
      if (authority.version !== 1 || !authority.managementAvailable || !hasCapability(authority, "support.read")) {
        this.rejectRead({status:403}, epoch, ownerToken);
        return;
      }
      const canAssign = hasCapability(authority, "support.assign");
      const canReply = hasCapability(authority, "support.reply");
      const canViewContext = hasCapability(authority, "member.support_view");
      const canManageAftersale = hasCapability(authority,"commerce.aftersale.review");
      if (!canReply) {
        this.inputRevision += 1;
        this.pendingRecovery = null;
        this.setData({ input: "", sendAttempt: null, pendingMessage: null, composerCapped: false, composerLineCount: 1, composerSendEnabled: false });
      }
      this.setData({ canAssign, canReply, canViewContext,canManageAftersale,
        ...(!canViewContext ? { contextOpen: false, memberContext: null } : {}),
        ...(!canManageAftersale?{aftersaleOpen:false,aftersaleLoaded:false,aftersaleCases:[],aftersalePreview:null,aftersaleExpanded:false,returnFormCaseId:"",returnAttempt:null}:{}) });
      const recovered = takeSupportRecovery<OperatorRecovery>(ownerToken, this.readRevision, this.recoveryKey());
      if (canReply && recovered) { this.pendingRecovery = recovered; this.recoveryOwner = ownerToken; this.recoveryRevision = this.readRevision; }
      const contactRead=this.contactCaseId?this.loadContactCase(epoch,ownerToken):null;
      void this.loadOwnIdentity();
      if (this.data.conversation && !this.pollInFlight) await this.poll(true);
      else await this.load();
      if (this.owns(epoch, ownerToken)) {
        if(canManageAftersale)void this.loadAftersales();
        this.startPolling();
      }
      await contactRead;
      if(this.owns(epoch,ownerToken)&&this.data.contactRetryable&&this.data.conversation?.id===this.data.id)
        this.contactRetryScope=this.contactScope();
      if (this.owns(epoch, ownerToken) && !this.data.error && this.data.conversation
        && (!this.contactCaseId || this.contactCase)) this.restoreRecovery();
    } catch (error) {
      if (!this.rejectRead(error, epoch, ownerToken) && this.owns(epoch, ownerToken)) {
        if (this.data.sendAttempt) this.parkReply();
        this.clearSensitiveThread();
        this.data.visible = false;
        this.setData({ loading:false, error:"暂时无法核验客服权限，请重试。" });
      }
    } finally {
      if (this.lifecycleEpoch===epoch && this.data.pageAlive) this.dropChangedOwner();
    }
  },
  dropChangedOwner() {
    if (!this.viewOwner || (this.viewOwner===sessionToken() && this.readRevision===commerceContextRevision()
      && this.viewEnvironment===requestEnvironment())) return false;
    this.stopPolling();
    this.pendingRecovery=null;
    takeSupportRecovery(sessionToken(),commerceContextRevision(),this.recoveryKey());
    this.clearSensitiveThread();
    this.data.visible=false;
    this.setData({loading:false,accessDenied:true,error:"登录已变化，请返回列表。"});
    return true;
  },
  onHide() {
    cancelPageReads(this);
    void this.publishPresence(false, false, true);
    if (this.data.sendAttempt) this.setData({ busy: false, pendingMessage: this.pendingFrom(this.data.sendAttempt, "unknown"),
      error: "回复是否发送成功还未确认，文字和回复对象已保留，请重试核对。" });
    this.data.visible = false;
    this.lifecycleEpoch += 1;
    this.stopPolling();
    this.clearPresenceTimer();
    this.abortDownloads();
    this.setData({ composerFocused: false, keyboardHeight: 0 });
  },
  parkReply() {
    const {conversation,contextVersion,contextStartSequence,humanRequest,input,replyTarget,sendAttempt:attempt}=this.data;
    if (!this.viewOwner || sessionToken()!==this.viewOwner || this.readRevision!==commerceContextRevision()
      || this.viewEnvironment!==requestEnvironment() || !conversation || conversation.id!==this.data.id
      || !this.data.canReply || !this.data.assignedToMe || conversation.status!=="human_active" || !(input.trim()||attempt)) return;
    if (attempt && (!replyTarget || attempt.expectedHumanRequestGeneration!==(humanRequest?.generation??0)
      || replyTarget.generation!==attempt.expectedHumanRequestGeneration || replyTarget.contextVersion!==contextVersion
      || attempt.contextVersion!==contextVersion || this.data.replyTargetNeedsRefresh)) return;
    // A second outage must not restart the ten-minute in-memory handoff.
    const expiresAt=attempt && this.restoredAttempt?.id===attempt.id ? this.restoredAttempt.expiresAt : Date.now()+10*60_000;
    if (expiresAt>Date.now()) stageSupportRecovery<OperatorRecovery>(this.viewOwner,this.readRevision,this.recoveryKey(),{
      environment:this.viewEnvironment,expiresAt,contextStart:contextStartSequence,conversationId:conversation.id,
      contextVersion,humanGeneration:humanRequest?.generation??0,input,replyTarget,attempt });
  },
  onUnload() { cancelPageReads(this);
    if (this.pendingRecovery && this.pendingRecovery.expiresAt>Date.now() && this.recoveryOwner===sessionToken()
      && this.recoveryRevision===commerceContextRevision() && this.pendingRecovery.environment===requestEnvironment())
      stageSupportRecovery(this.recoveryOwner,this.recoveryRevision,this.recoveryKey(),this.pendingRecovery);
    else this.parkReply();
    void this.publishPresence(false, false, true);
    this.data.pageAlive = false;
    this.data.visible = false;
    this.lifecycleEpoch += 1;
    this.stopPolling();
    this.clearPresenceTimer();
    this.abortDownloads();
  },

  owns(epoch: number, ownerToken: string) {
    return this.data.pageAlive && this.data.visible && this.lifecycleEpoch === epoch && sessionToken() === ownerToken && this.readRevision === commerceContextRevision()
      && (!this.viewEnvironment || this.viewEnvironment === requestEnvironment());
  },
  abortDownloads() {
    const downloads = this.mediaDownloads ?? [];
    this.mediaDownloads = [];
    for (const abort of downloads) abort();
  },
  clearPresenceTimer() {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
  },
  clearSensitiveThread() {
    this.contactRead++;this.contactRetryScope="";
    this.restoredAttempt=null;
    this.contactCase=null;
    this.identityCache?.reset();
    this.setData({ ownAvatar: defaultMemberAvatar, ownDisplayName: "CISME 会员", ownBadge: "", memberAvatar: defaultMemberAvatar, memberBadge: "", agentAvatar: defaultMemberAvatar, agentBadge: "", identityMemberKey: "", identityAgentKey: "" });
    this.clearPresenceTimer();
    this.abortDownloads();
    this.setData({
      memberDisplayName: "CISME 会员",
      statusLabel: "",
      statusTone: "neutral",
      conversation: null,
      presence: emptyPresence,
      messages: [],
      syncCursor: 0,
      maxSeenSequence: 0,
      readCursor: 0,
      olderCursor: null,
      contextStartSequence: 0,
      contextVersion: 0,
      humanRequest: null,
      humanIssueSummary: "",
      replyTarget: null,
      replyTargetNeedsRefresh: false,
      assignedToMe: false,
      canAssign: false,
      canReply: false,
      canReturnToQueue: false,
      canViewContext: false,
      canManageAftersale:false,aftersaleLoaded:false,aftersaleCases:[],aftersalePreview:null,aftersaleExpanded:false,contactCaseUnavailable:false,contactRetryable:false,contactChecking:false,aftersaleOpen:false,aftersaleError:"",returnFormCaseId:"",
      returnForm:{recipientName:"",phone:"",region:"",address:"",freightPayer:"",instructions:""},returnAttempt:null,
      input: "",
      sendAttempt: null,
      pendingMessage: null,
      contextOpen: false,
      memberContext: null,
      anchor: "",
      atBottom: true,
      newMessagesBelow: false,
      newMessagesBelowCount: 0,
      busy: false,
      composerFocused: false,
      keyboardHeight: 0,
      composerCapped: false,
      composerLineCount: 1,
      composerSendEnabled: false
    });
  },
  rejectRead(error: unknown, epoch: number, token: string): boolean {
    const status = (error as {status?:number})?.status;
    if (![401,403,404].includes(status ?? 0) || !this.data.pageAlive || !this.data.visible || epoch !== this.lifecycleEpoch
      || sessionToken() !== token && !(status === 401 && !sessionToken())) return false;
    this.stopPolling();
    this.pendingRecovery = null;
    takeSupportRecovery(token, this.readRevision, this.recoveryKey());
    this.clearSensitiveThread();
    this.data.visible = false;
    this.setData({ loading: false, accessDenied: true, error: status === 403 ? "当前账号没有客服访问权限，请返回管理中心。" : "客服访问权限或会话已变化，请返回列表。" });
    return true;
  },
  restoreRecovery() {
    const saved=this.pendingRecovery,conversation=this.data.conversation;
    if(!saved||!conversation)return;
    this.pendingRecovery=null;
    const {attempt,replyTarget:target,humanGeneration:g,contextVersion:v}=saved;
    if(this.recoveryOwner!==sessionToken() || this.recoveryRevision!==commerceContextRevision()
      || saved.environment!==requestEnvironment() || !(saved.expiresAt>Date.now())
      || !this.data.canReply || !this.data.assignedToMe || conversation.status!=="human_active"
      || this.data.input || this.data.sendAttempt || this.data.replyTargetNeedsRefresh) return;
    if(saved.conversationId!==conversation.id || conversation.id!==this.data.id || v!==this.data.contextVersion
      || saved.contextStart!==this.data.contextStartSequence || g!==(this.data.humanRequest?.generation??0)
      || (target && (target.generation!==g || target.contextVersion!==v
        || (target.aftersale ? target.id!==this.contactCase?.id : !!this.contactCaseId)))
      || (attempt && (!target || attempt.contextVersion!==v || attempt.expectedHumanRequestGeneration!==g
        || attempt.body!==saved.input.trim() || (target.aftersale ? attempt.aftersaleCaseId!==target.id : attempt.replyToMessageId!==target.id)))) {
      this.setData({error:"聊天已更新，原草稿或待核对回复不再属于当前对话。"});return;
    }
    this.restoredAttempt=attempt?{id:attempt.id,expiresAt:saved.expiresAt}:null;
    this.setData({input:saved.input,sendAttempt:attempt,replyTarget:target,
      composerSendEnabled:!attempt&&Boolean(saved.input.trim()&&target),
      ...(attempt?{pendingMessage:this.pendingFrom(attempt,'unknown'),error:"回复是否发送成功还未确认，请核对原回复。"}:{})});
  },
  identityPage(page: any) {
    const epoch = this.lifecycleEpoch, token = sessionToken();
    if (!this.identityCache) this.identityCache = new SupportIdentityCache();
    const cache = this.identityCache;
    const changed = () => {
      if (!this.owns(epoch, token) || this.identityCache !== cache) return;
      this.applyThreadState(this.threadState(), { memberAvatar: cache.avatar(cache.memberKey), memberBadge: cache.badge(cache.memberKey), agentAvatar: cache.avatar(cache.agentKey), agentBadge: cache.badge(cache.agentKey) });
    };
    cache.absorb(page, changed);
    for (const message of page.messages ?? []) cache.accept(message.sender, changed);
    this.setData({ memberAvatar: cache.avatar(cache.memberKey), memberBadge: cache.badge(cache.memberKey), agentAvatar: cache.avatar(cache.agentKey), agentBadge: cache.badge(cache.agentKey), identityMemberKey: cache.memberKey, identityAgentKey: cache.agentKey, memberDisplayName: cache.name(cache.memberKey) || page.memberDisplayName || this.data.memberDisplayName });
  },
  async loadOwnIdentity() {
    const epoch = this.lifecycleEpoch, token = sessionToken();
    const current = () => this.owns(epoch, token);
    const cached = memberIdentity();
    this.setData({ ownAvatar: cached?.avatarUrl || defaultMemberAvatar, ownDisplayName: cached?.display_name || 'CISME 会员' });
    const identity = await supportOwnIdentity(current);
    if (current() && identity) this.setData({ ownAvatar: identity.avatarUrl || defaultMemberAvatar, ownDisplayName: identity.display_name,
      ...(identity.identityBadge !== undefined ? { ownBadge: identity.identityBadge } : {}) });
  },
  onAvatarError(event: WechatMiniprogram.TouchEvent) {
    if (event.currentTarget.dataset.ai) return;
    const key = event.currentTarget.dataset.key as string | undefined;
    if (key) { this.identityCache?.fail(key); this.applyThreadState(this.threadState(), {
      memberAvatar: this.identityCache?.avatar(this.identityCache.memberKey), agentAvatar: this.identityCache?.avatar(this.identityCache.agentKey) }); }
    else this.setData({ ownAvatar: defaultMemberAvatar });
  },
  threadState(): SupportThreadState<Message> {
    return { messages: this.data.messages, syncCursor: this.data.syncCursor, maxSeenSequence: this.data.maxSeenSequence, readCursor: this.data.readCursor };
  },
  topicMetadata(page: {conversation?:Conversation|null;contextStartSequence?:unknown;contextVersion?:unknown}) {
    const same = page.conversation?.id === this.data.conversation?.id;
    const version = Number(page.contextVersion ?? 0), boundary = Number(page.contextStartSequence ?? 0);
    const contextVersion = Number.isSafeInteger(version) && version >= 0 ? version : 0;
    const contextStartSequence = Number.isSafeInteger(boundary) && boundary >= 0 ? boundary : 0;
    return { contextVersion, contextStartSequence,
      stale: same && contextVersion < this.data.contextVersion,
      changed: Boolean(this.data.conversation && (!same || contextVersion > this.data.contextVersion || contextStartSequence > this.data.contextStartSequence)) };
  },
  clearRetiredTopic() {
    this.clearPresenceTimer(); this.abortDownloads(); this.inputRevision += 1;
    this.lastScrollTop = 0; this.bottomScrollTop = 0; this.lastPresenceSentAt = 0;
    this.setData({ input: "", sendAttempt: null, pendingMessage: null, replyTarget: null, humanIssueSummary: "", composerCapped: false, composerLineCount: 1, composerSendEnabled: false,
      presence: emptyPresence, olderCursor: null, loadingOlder: false, anchor: "", atBottom: true, newMessagesBelow: false, newMessagesBelowCount: 0 });
  },
  questionSummary(message: RawMessage | undefined) {
    return (message?.body?.trim() || (message?.attachments?.length ? "图片咨询" : message?.orderCard ? "订单咨询" : "人工申请中的问题")).slice(0, 80);
  },
  humanRequestFrom(page: { humanRequest?: unknown }): HumanRequest | null {
    const value = page.humanRequest as Partial<HumanRequest> | null | undefined;
    if (!value || !Number.isSafeInteger(value.generation) || Number(value.generation) < 0
      || value.status !== "waiting_human" && value.status !== "human_active") return null;
    return { generation: Number(value.generation), status: value.status, anchorKnown: value.anchorKnown === true,
      anchorMessageId: typeof value.anchorMessageId === "string" ? value.anchorMessageId : null,
      anchorSequence: Number.isSafeInteger(value.anchorSequence) && Number(value.anchorSequence) > 0 ? Number(value.anchorSequence) : null,
      anchorSummary: value.anchorKnown === true && typeof value.anchorSummary === "string" ? value.anchorSummary.trim() || null : null };
  },
  staleHumanRequest(page: { humanRequest?: unknown }) {
    const incoming = this.humanRequestFrom(page);
    return Boolean(incoming && this.data.humanRequest && incoming.generation < this.data.humanRequest.generation);
  },
  olderConversationMetadata(page: { conversation?: Conversation | null }) {
    const current = this.data.conversation, incoming = page.conversation;
    return Boolean(current && incoming?.id === current.id && incoming.version < current.version);
  },
  mergeOlderConversationMessages(page: { messages?: RawMessage[]; latestCursor?: number }) {
    this.identityPage(page);
    const incoming = this.normalize(page.messages || []).filter(item => item.sequence > this.data.contextStartSequence);
    const knownIds = new Set(this.data.messages.map(item => item.id));
    const freshCount = incoming.filter(item => !knownIds.has(item.id)).length;
    const state = mergeSyncPage(this.threadState(), this.present(incoming), page.latestCursor ?? this.data.syncCursor);
    const newest = state.messages[state.messages.length - 1];
    this.applyThreadState(state, { loading: false, ...this.headerPatch(this.data.conversation, this.data.presence, this.data.assignedToMe),
      anchor: freshCount && this.data.atBottom && newest ? `operator-${newest.sequence}` : this.data.anchor,
      newMessagesBelowCount: this.data.atBottom ? 0 : this.data.newMessagesBelowCount + freshCount,
      newMessagesBelow: this.data.atBottom ? false : this.data.newMessagesBelow || freshCount > 0 });
    if (incoming.length) this.downloadMedia(incoming);
  },
  replyContextPatch(page: { humanRequest?: unknown }, messages: readonly RawMessage[], contextVersion: number, topicChanged = false, verifiesTarget = false): Record<string, unknown> {
    const humanRequest = this.humanRequestFrom(page), generation = humanRequest?.generation ?? 0;
    const original = humanRequest?.anchorMessageId ? messages.find(item => item.id === humanRequest.anchorMessageId && item.senderType === "user") : undefined;
    const humanIssueSummary = humanRequest?.anchorSummary || (original ? this.questionSummary(original) : "");
    const changed = topicChanged || Boolean(this.data.humanRequest && generation !== this.data.humanRequest.generation)
      || Boolean(this.data.replyTarget && (this.data.replyTarget.generation !== generation || this.data.replyTarget.contextVersion !== contextVersion));
    if (changed) {
      this.inputRevision += 1;
      return { humanRequest, humanIssueSummary, replyTarget: null, replyTargetNeedsRefresh: true, input: "", sendAttempt: null, pendingMessage: null,
        composerCapped: false, composerLineCount: 1, composerSendEnabled: false, error: "人工事项已变化，正在核对回复对象。" };
    }
    // Only a current read started after the conflict may unlock the composer.
    // Older history or an unrelated sale-case response cannot establish a reply target.
    const checking = this.data.replyTargetNeedsRefresh;
    if (checking && !verifiesTarget) return { humanRequest, humanIssueSummary, replyTarget: null, composerSendEnabled: false };
    const verified = checking ? {replyTargetNeedsRefresh:false,error:""} : {};
    if (!this.contactCaseId && !this.data.replyTarget && this.data.input.trim() && !this.data.sendAttempt) {
      return {...verified,humanRequest,humanIssueSummary,replyTarget:null,composerSendEnabled:false,
        ...(checking?{error:"草稿已保留，请重新选择回复对象。"}:{})};
    }
    if(this.contactCaseId){
      const row=this.contactCase;
      const replyTarget:ReplyTarget|null=row?{id:row.id,sequence:null,summary:`订单尾号 ${row.orderNumber!.slice(-4)}`,
        generation,contextVersion,aftersale:true}:null;
      return {...verified,humanRequest,humanIssueSummary,replyTarget,composerSendEnabled:Boolean(this.data.input.trim()&&replyTarget)};
    }
    let replyTarget = this.data.replyTarget;
    if (!replyTarget && humanRequest?.anchorKnown && humanRequest.anchorMessageId) {
      const question = messages.find(item => item.id === humanRequest.anchorMessageId && item.senderType === "user");
      replyTarget = { id: humanRequest.anchorMessageId, sequence: humanRequest.anchorSequence,
        summary: humanRequest.anchorSummary || this.questionSummary(question), generation, contextVersion };
    } else if (replyTarget) {
      const question = messages.find(item => item.id === replyTarget!.id && item.senderType === "user");
      if (question) replyTarget = { ...replyTarget, summary: this.questionSummary(question) };
      else if (replyTarget.id === humanRequest?.anchorMessageId && humanRequest.anchorSummary) replyTarget = { ...replyTarget, summary: humanRequest.anchorSummary };
    }
    return { ...verified, humanRequest, humanIssueSummary, replyTarget, composerSendEnabled: Boolean(this.data.input.trim() && replyTarget) };
  },
  async selectReplyTarget(event: WechatMiniprogram.TouchEvent) {
    if (this.contactCaseId || !this.data.canReply || !this.data.assignedToMe || this.data.busy || this.data.sendAttempt || this.data.conversation?.status !== "human_active") return;
    if (this.data.replyTargetNeedsRefresh) { wx.showToast({ title: "正在核对回复对象", icon: "none" }); return; }
    const id = String(event.currentTarget.dataset.id ?? "");
    const message = this.data.messages.find(item => item.id === id && item.senderType === "user" && item.sequence > this.data.contextStartSequence);
    if (!message || this.data.replyTarget?.id === id) return;
    if (this.data.input.trim()) {
      const epoch = this.lifecycleEpoch, token = sessionToken(), revision = this.inputRevision;
      const generation = this.data.humanRequest?.generation ?? 0, contextVersion = this.data.contextVersion;
      let answer: WechatMiniprogram.ShowModalSuccessCallbackResult;
      try { answer = await wx.showModal({ title: "更换回复问题？", content: "当前未发送的回复会清空，请针对新选择的问题重新填写。", confirmText: "更换问题" }); }
      catch { if (this.owns(epoch, token)) this.setData({ error: "确认窗口暂时无法打开，回复问题和草稿已保留，请重试。" }); return; }
      if (!answer.confirm || !this.owns(epoch, token) || this.data.busy || this.data.sendAttempt || revision !== this.inputRevision
        || generation !== (this.data.humanRequest?.generation ?? 0) || contextVersion !== this.data.contextVersion || this.data.replyTargetNeedsRefresh) return;
    }
    this.inputRevision += 1;
    this.setData({ replyTarget: { id, sequence: message.sequence, summary: this.questionSummary(message),
      generation: this.data.humanRequest?.generation ?? 0, contextVersion: this.data.contextVersion }, input: "", composerSendEnabled: false,
      composerCapped: false, composerLineCount: 1, error: "" });
  },
  async openOriginalIssue() {
    const epoch = this.lifecycleEpoch, token = sessionToken();
    if (!this.owns(epoch, token) || !this.data.assignedToMe || !this.data.canReply
      || this.data.conversation?.status !== "human_active" || !this.data.humanRequest?.anchorKnown) return;
    try {
      await wx.showModal({ title: "人工申请的原问题", content: this.data.humanIssueSummary || "请查看更早的消息。",
        showCancel: false, confirmText: "知道了" });
    } catch {
      if (this.owns(epoch, token)) wx.showToast({ title: "暂时无法打开原问题", icon: "none" });
    }
  },
  present(messages: readonly RawMessage[], conversation?: Conversation | null, presence?: Presence, memberDisplayName?: string): Message[] {
    const activeConversation = conversation === undefined ? this.data.conversation : conversation;
    const activePresence = presence ?? this.data.presence ?? emptyPresence;
    const activeMemberName = this.identityCache?.name(this.identityCache.memberKey) || memberDisplayName || this.data.memberDisplayName;
    const identityEpoch = this.lifecycleEpoch, identityToken = sessionToken(), cache = this.identityCache;
    return presentSupportMessages(messages.map(item => {
      this.identityCache?.accept(item.sender, () => { if (this.owns(identityEpoch, identityToken) && cache === this.identityCache) this.applyThreadState(this.threadState()); });
      return this.identityCache?.resolve(item) ?? item;
    }), {
      ownSenderType: "admin", conversationStatus: activeConversation?.status,
      counterpartyReadSequence: activeConversation?.memberReadSequence ?? 0,
      memberDisplayName: activeMemberName,
      agentDisplayName: activePresence.agentDisplayName
    });
  },
  headerPatch(conversation: Conversation | null, presence: Presence, assignedToMe?: boolean) {
    const owned = assignedToMe ?? this.data.assignedToMe;
    if (!conversation) return { statusLabel: "", statusTone: "neutral", presence };
    if (conversation.status === "waiting_human") return { statusLabel: "等待接管", statusTone: "waiting", presence };
    if (conversation.status === "ai_active") return { statusLabel: "AI 助手处理中", statusTone: "ai", presence };
    if (conversation.status === "resolved") return { statusLabel: "本次服务已结束", statusTone: "resolved", presence };
    if (!owned) return { statusLabel: "其他客服处理中", statusTone: "neutral", presence };
    return { statusLabel: presence.memberOnline ? "处理中 · 会员在线" : "处理中 · 会员未在线", statusTone: presence.memberOnline ? "online" : "neutral", presence };
  },
  applyThreadState(state: SupportThreadState<Message>, patch: Record<string, unknown> = {}) {
    const conversation = (patch.conversation as Conversation | undefined) ?? this.data.conversation;
    const presence = (patch.presence as Presence | undefined) ?? this.data.presence;
    const memberDisplayName = (patch.memberDisplayName as string | undefined) ?? this.data.memberDisplayName;
    const messages = this.present(state.messages, conversation, presence, memberDisplayName);
    const messagePatch = supportMessageSetDataPatch(this.data.messages, messages);
    this.setData({ ...messagePatch, syncCursor: state.syncCursor, maxSeenSequence: state.maxSeenSequence, readCursor: state.readCursor, ...patch });
    if (Object.keys(messagePatch).length) this.data.messages = messages;
  },
  onComposerLineChange(event: WechatMiniprogram.TextareaLineChange) {
    updateSupportComposerLines(this, event.detail.lineCount);
  },
  onKeyboardHeightChange(event: WechatMiniprogram.TextareaKeyboardHeightChange) {
    if (!this.data.visible || !this.data.composerFocused) return;
    const keyboardHeight = Math.max(0, Number(event.detail.height) || 0);
    if (keyboardHeight === this.data.keyboardHeight) return;
    setSupportComposerLayout(this, { keyboardHeight });
  },
  onComposerFocus(event: WechatMiniprogram.TextareaFocus) {
    if (!this.data.visible) return;
    this.lastActivityAt = Date.now();
    setSupportComposerLayout(this, { composerFocused: true, keyboardHeight: Math.max(0, Number(event.detail.height) || 0) });
    void this.publishPresence(true, Boolean(this.data.input.trim()));
  },
  onComposerBlur() {
    if (!this.data.composerFocused && !this.data.keyboardHeight) return;
    setSupportComposerLayout(this, { composerFocused: false, keyboardHeight: 0 });
    this.clearPresenceTimer();
    if (this.data.visible) void this.publishPresence(true, false, true);
  },
  dismissComposerKeyboard() {
    if (!this.data.composerFocused && !this.data.keyboardHeight) return;
    this.onComposerBlur();
    if (typeof wx.hideKeyboard === "function") wx.hideKeyboard({ fail: () => {} });
  },
  activePolling() {
    return this.data.presence.memberTyping || Date.now() - this.lastActivityAt < 30_000;
  },
  startPolling() {
    this.pollFailures = 0;
    this.schedulePoll();
  },
  schedulePoll() {
    this.stopPolling();
    if (!this.data.pageAlive || !this.data.visible || this.data.accessDenied || !this.data.conversation) return;
    this.pollTimer = setTimeout(() => void this.poll(), supportPollDelay(this.pollFailures, this.activePolling()));
  },
  stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  },
  normalize(messages: RawMessage[]) {
    return messages.map((item) => ({
      ...item,
      attachments: item.attachments ?? [],
      orderCard: item.orderCard ? {
        ...item.orderCard,
        statusLabel: supportOrderStatusLabel(item.orderCard.status),
        totalYuan: centsToYuan(item.orderCard.totalCents)
      } : null
    }));
  },

  async load() {
    if (!this.data.id) {
      this.setData({ loading: false, statusLabel: "", statusTone: "neutral", error: "未找到这次会话，请返回客服列表重新进入。" });
      return;
    }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const verifiesTarget = this.data.replyTargetNeedsRefresh;
    this.setData({ loading: true, error: "",
      ...(!this.data.conversation ? { statusLabel: "正在加载", statusTone: "neutral" } : {}) });
    try {
      const page = await pageRead<any>(this,{ path: `/v1/management/support/conversations/${this.data.id}/messages`, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken)) return;
      if(page.conversation?.id!==this.data.id)throw Error("Invalid support conversation");
      const topic = this.topicMetadata(page);
      if (topic.stale) { this.setData({ loading: false }); return; }
      if (!topic.changed && this.olderConversationMetadata(page)) { this.mergeOlderConversationMessages(page); await this.markRead(); return; }
      if (this.staleHumanRequest(page)) { this.setData({ loading: false }); return; }
      this.identityPage(page);
      const memberDisplayName = this.identityCache?.name(this.identityCache.memberKey) || page.memberDisplayName || "CISME 会员";
      const conversation = newestSupportConversation(this.data.conversation, page.conversation) as Conversation;
      const assignedToMe = page.assignedToMe === true;
      const presence = { ...emptyPresence, ...(page.presence ?? {}) } as Presence;
      const raw = this.normalize(page.messages || []).filter(item => item.sequence > topic.contextStartSequence);
      const messages = this.present(raw, conversation, presence, memberDisplayName);
      const state = createSupportThreadState(messages, page.latestCursor || 0);
      if (topic.changed) this.clearRetiredTopic();
      this.applyThreadState(state, {
        memberDisplayName,
        conversation,
        assignedToMe,
        canReturnToQueue: page.canReturnToQueue === true,
        olderCursor: page.olderCursor ?? null,
        contextStartSequence: topic.contextStartSequence,
        contextVersion: topic.contextVersion,
        loading: false,
        atBottom: true,
        newMessagesBelow: false,
        newMessagesBelowCount: 0,
        anchor: messages.length ? `operator-${messages[messages.length - 1]!.sequence}` : "",
        ...this.replyContextPatch(page, messages, topic.contextVersion, topic.changed, verifiesTarget),
        ...this.headerPatch(conversation, presence, assignedToMe)
      });
      this.downloadMedia(raw);
      await this.markRead();
      if (assignedToMe && conversation.status === "human_active") void this.publishPresence(true, Boolean(this.data.input.trim()), true);
    } catch (error) {
      if (!this.rejectRead(error, epoch, ownerToken) && this.owns(epoch, ownerToken)) this.setData({ loading: false, statusLabel: "", statusTone: "neutral", error: "会话暂时无法同步，可返回列表。" });
    }
  },
  async loadAftersales(){
    if(!this.data.canManageAftersale||!this.data.visible||!this.data.id)return;
    const epoch=this.lifecycleEpoch,token=sessionToken(),attempt=++this.aftersaleRead;
    this.setData({aftersaleLoaded:false});
    try{
      const page=await pageRead<{items:AftersaleCase[]}>(this,{path:`/v1/management/support/conversations/${this.data.id}/aftersales`});
      if(!this.owns(epoch,token)||attempt!==this.aftersaleRead||!this.data.canManageAftersale)return;
      const current=this.contactCaseId?page.items.find(row=>row.id===this.contactCaseId)
        :page.items.find(row=>!row.resolved&&!['rejected','cancelled'].includes(row.state));
      const aftersalePreview:AftersalePreview|null=current?{
        id:current.id,label:current.kind==='return_refund'&&current.fulfillment?.state==='shipped'?'退货退款申请':'退款申请',
        orderNumberTail:current.orderNumber?.slice(-4)??"",summary:current.lines?.map(item=>`${item.productName} × ${item.quantity}`).join("、")??"",
        amount:centsToYuan(current.amountCents??-1),reason:current.reason??""
      }:null;
      this.setData({aftersaleLoaded:true,aftersaleCases:page.items,aftersalePreview,aftersaleError:"",
        aftersaleExpanded:Boolean(aftersalePreview&&this.data.aftersalePreview?.id===aftersalePreview.id&&this.data.aftersaleExpanded)});
    }catch(error){if(this.owns(epoch,token)){
      if([401,403].includes((error as {status?:number})?.status??0))this.setData({canManageAftersale:false,aftersaleLoaded:false,aftersaleCases:[],aftersalePreview:null,aftersaleExpanded:false,aftersaleOpen:false,returnFormCaseId:"",returnAttempt:null});
      else if(attempt===this.aftersaleRead&&this.data.canManageAftersale)this.setData({aftersaleLoaded:false,aftersaleError:"暂时无法核对售后记录。"});
    }}
  },
  contactScope(){
    const d=this.data;
    return JSON.stringify([this.lifecycleEpoch,d.id,this.contactCaseId,d.conversation?.id,d.contextVersion,
      d.contextStartSequence,d.humanRequest?.generation,d.assignedToMe]);
  },
  async recoverContactCase(){
    const d=this.data,epoch=this.lifecycleEpoch,token=this.viewOwner,scope=this.contactRetryScope;
    if(!scope||scope!==this.contactScope()||!token||!this.owns(epoch,token)||!d.contactCaseUnavailable||
      !d.contactRetryable||d.loading||d.busy||d.accessDenied||!d.canManageAftersale||!d.canReply||
      !this.contactCaseId||!d.conversation||d.id!==d.conversation.id)return;
    // Recheck this exact case only. Do not restart thread polling, receipts or presence.
    await this.loadContactCase(epoch,token,scope);
    if(this.owns(epoch,token)&&scope===this.contactScope()&&this.contactCase&&!this.data.error)this.restoreRecovery();
  },
  async loadContactCase(epoch:number,token:string,scope=""){
    const caseId=this.contactCaseId,id=this.data.id,attempt=++this.contactRead;
    this.contactCase=null;this.contactRetryScope="";
    this.setData({contactCaseUnavailable:Boolean(scope),contactRetryable:false,contactChecking:!!scope,composerSendEnabled:false});
    if(!id||!caseId||!this.data.canManageAftersale||!this.data.canReply)return;
    const current=()=>this.owns(epoch,token)&&attempt===this.contactRead&&this.contactCaseId===caseId&&this.data.id===id&&
      this.data.canManageAftersale&&this.data.canReply&&!this.data.accessDenied&&(!scope||this.contactScope()===scope);
    try{
      const page=await pageRead<{items:AftersaleCase[]}>(this,{
        path:`/v1/management/support/conversations/${id}/aftersales?caseId=${caseId}`
      });
      if(!current())return;
      const row=page.items.find(item=>item.id===caseId&&item.canReview!==false&&item.orderNumber);
      if(!row){this.setData({contactCaseUnavailable:true});return;}
      this.contactCase=row;
      this.setData({contactCaseUnavailable:false,...(this.data.conversation?
        this.replyContextPatch({humanRequest:this.data.humanRequest},this.data.messages,this.data.contextVersion):{})});
    }catch(error){
      if(!current())return;
      const contactRetryable=transientReadFailure(error);
      if(scope&&contactRetryable)this.contactRetryScope=scope;
      this.setData({contactCaseUnavailable:true,contactRetryable});
    }finally{
      if(scope&&attempt===this.contactRead&&this.owns(epoch,token))this.setData({contactChecking:false});
    }
  },
  toggleAftersalePreview(){
    if(this.data.aftersalePreview)this.setData({aftersaleExpanded:!this.data.aftersaleExpanded});
  },
  async openConversationMenu(){
    const epoch=this.lifecycleEpoch,token=sessionToken(),conversation=this.data.conversation;
    if(!conversation||!this.owns(epoch,token)||this.data.loading||this.data.busy)return;
    const actions:Array<{label:string;run:()=>void|Promise<void>}>=[];
    const canHandle=this.data.assignedToMe&&this.data.canReply&&conversation.status==="human_active";
    if(this.data.canViewContext)actions.push({label:"会员信息",run:()=>this.openContext()});
    if(this.data.canManageAftersale&&(this.data.aftersaleCases.length||this.data.aftersaleError))
      actions.push({label:"售后记录",run:()=>this.openAftersales()});
    if(canHandle&&!this.contactCaseId&&this.data.humanRequest?.anchorKnown)
      actions.push({label:"查看原问题",run:()=>this.openOriginalIssue()});
    if(this.data.canReturnToQueue&&!this.data.sendAttempt)
      actions.push({label:"交回会话",run:()=>this.returnToQueue()});
    if(canHandle&&!this.data.sendAttempt&&(!this.contactCaseId||this.contactCase))
      actions.push({label:"结束会话",run:()=>this.resolve()});
    if(!actions.length)return;
    try{
      const result=await wx.showActionSheet({itemList:actions.map(action=>action.label)});
      if(this.owns(epoch,token)&&this.data.conversation?.id===conversation.id)
        await actions[result.tapIndex]?.run();
    }catch{/* The operator may dismiss the native action sheet. */}
  },
  openAftersales(){if(this.data.canManageAftersale&&!this.data.busy){this.setData({aftersaleOpen:true,contextOpen:false});void this.loadAftersales();}},
  closeAftersales(){if(!this.data.busy)this.setData({aftersaleOpen:false});},
  openManageAftersale(event:WechatMiniprogram.TouchEvent){
    const id=String(event.currentTarget.dataset.id??'');
    if(!this.data.canManageAftersale||!this.data.visible||this.data.busy||!this.data.aftersaleCases.some(item=>item.id===id))return;
    wx.navigateTo({url:`/pages/aftersale/index?mode=management&caseId=${id}`});
  },
  selectReturnCase(event:WechatMiniprogram.TouchEvent){
    if(!this.data.assignedToMe||this.data.busy||this.data.returnAttempt)return;
    const id=String(event.currentTarget.dataset.id??""),row=this.data.aftersaleCases.find(item=>item.id===id);
    if(!row||!['awaiting_instruction','awaiting_return'].includes(row.state))return;
    this.setData({returnFormCaseId:id,aftersaleError:"",returnForm:{recipientName:"",phone:"",region:"",address:"",freightPayer:"",instructions:""}});
  },
  editReturnField(event:WechatMiniprogram.Input){
    if(!this.data.assignedToMe||this.data.busy||this.data.returnAttempt)return;
    const field=String(event.currentTarget.dataset.field??"");
    if(!['recipientName','phone','region','address','instructions'].includes(field))return;
    this.setData({[`returnForm.${field}`]:event.detail.value});
  },
  chooseFreight(event:WechatMiniprogram.PickerChange){
    if(this.data.assignedToMe&&!this.data.busy&&!this.data.returnAttempt)this.setData({'returnForm.freightPayer':String(event.detail.value)==='0'?'merchant':'member'});
  },
  async approveReturn(event:WechatMiniprogram.TouchEvent){
    const id=String(event.currentTarget.dataset.id??""),row=this.data.aftersaleCases.find(item=>item.id===id);
    if(!row||row.state!=='requested'||row.kind!=='return_refund')return;
    const epoch=this.lifecycleEpoch,token=sessionToken();
    let decision:WechatMiniprogram.ShowModalSuccessCallbackResult;
    try{decision=await wx.showModal({title:'确认需寄回核对？',content:'这只记录退货处理决定。发送本案真实收件信息后，才会请用户寄回。',confirmText:'确认处理'});}
    catch{if(this.owns(epoch,token))this.setData({aftersaleError:'确认窗口暂时无法打开，原处理状态已保留，请重试。'});return;}
    if(!decision.confirm||!this.owns(epoch,token))return;
    await this.runAftersaleAction(row,{action:'approve_return',expectedVersion:row.version,note:'已确认本案需寄回核对，待发送收件指引'});
  },
  async sendReturnInstruction(){
    if(!this.data.assignedToMe||!this.data.canManageAftersale||this.data.busy)return;
    const row=this.data.aftersaleCases.find(item=>item.id===this.data.returnFormCaseId);
    if(!row||!['awaiting_instruction','awaiting_return'].includes(row.state))return;
    if(this.data.returnAttempt){await this.runAftersaleAction(row,this.data.returnAttempt.payload);return;}
    const form=this.data.returnForm;
    if(!form.recipientName.trim()||!/^\+?[0-9-]{7,20}$/.test(form.phone.trim())||!form.region.trim()||!form.address.trim()||!form.freightPayer){
      this.setData({aftersaleError:'请完整填写收件人、电话、地区、地址和运费承担。'});return;
    }
    const payer=form.freightPayer==='merchant'?'商家':'用户';
    const epoch=this.lifecycleEpoch,token=sessionToken();
    let decision:WechatMiniprogram.ShowModalSuccessCallbackResult;
    try{decision=await wx.showModal({title:row.state==='awaiting_return'?'发送新版本退货指引？':'发送本案退货指引？',
      content:`${form.recipientName} · ${form.phone}\n${form.region} ${form.address}\n运费：${payer}承担。发送后会保留这一版指引，修改时需再发送新版本。`,confirmText:'确认发送'});}
    catch{if(this.owns(epoch,token))this.setData({aftersaleError:'确认窗口暂时无法打开，收件指引草稿已保留，请重试。'});return;}
    if(!decision.confirm||!this.owns(epoch,token))return;
    await this.runAftersaleAction(row,{action:'send_return_instruction',expectedVersion:row.version,note:'本案退货收件信息和运费承担已核对并发送',
      recipientName:form.recipientName.trim(),phone:form.phone.trim(),region:form.region.trim(),address:form.address.trim(),
      freightPayer:form.freightPayer,instructions:form.instructions.trim()});
  },
  async runAftersaleAction(row:AftersaleCase,payload:Record<string,unknown>){
    if(!this.data.assignedToMe||!this.data.canManageAftersale||this.data.busy||!this.data.visible)return;
    const attempt=this.data.returnAttempt??{key:clientOperationKey('aftersale-chat'),caseId:row.id,payload};
    if(attempt.caseId!==row.id)return;
    const epoch=this.lifecycleEpoch,token=sessionToken();this.setData({busy:true,aftersaleError:'',returnAttempt:attempt});
    try{
      await request({path:`/v1/management/support/conversations/${this.data.id}/aftersales/${row.id}/actions`,method:'POST',
        idempotencyKey:attempt.key,data:attempt.payload,cacheTags:['support']});
      if(!this.owns(epoch,token))return;
      this.setData({returnAttempt:null,returnFormCaseId:'',returnForm:{recipientName:'',phone:'',region:'',address:'',freightPayer:'',instructions:''}});
      await Promise.all([this.loadAftersales(),this.load()]);
    }catch(error){if(this.owns(epoch,token))this.setData({aftersaleError:[401,403,409,422].includes((error as {status?:number})?.status??0)
      ?'售后记录或权限已变化，请核对原请求。':'提交结果未核实；可用原请求重试，避免重复发送。'});
    }finally{if(this.owns(epoch,token))this.setData({busy:false});}
  },
  async poll(revalidating = false) {
    if (this.pollInFlight || !this.data.pageAlive || !this.data.visible || (this.data.loading && !revalidating) || this.data.busy || !this.data.conversation) {
      this.schedulePoll();
      return;
    }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const after = this.data.syncCursor;
    const verifiesTarget = this.data.replyTargetNeedsRefresh;
    this.pollInFlight = true;
    try {
      const page = await pageRead<any>(this,{ path: `/v1/management/support/conversations/${this.data.id}/messages?after=${after}&limit=50`, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken)) return;
      if(page.conversation?.id!==this.data.id)throw Error("Invalid support conversation");
      const topic = this.topicMetadata(page);
      if (topic.stale) return;
      if (!topic.changed && this.olderConversationMetadata(page)) { this.mergeOlderConversationMessages(page); if (revalidating || this.pollFailures) this.downloadMedia(this.data.messages); this.pollFailures = 0; await this.markRead(); return; }
      if (this.staleHumanRequest(page)) return;
      this.identityPage(page);
      const conversation = newestSupportConversation(this.data.conversation, page.conversation) as Conversation;
      const presence = { ...emptyPresence, ...(page.presence ?? (topic.changed ? emptyPresence : this.data.presence)) } as Presence;
      const incoming = this.normalize(page.messages || []).filter(item => item.sequence > topic.contextStartSequence);
      const knownIds = new Set(this.data.messages.map((item) => item.id));
      const freshCount = incoming.filter((item) => !knownIds.has(item.id)).length;
      const assignedToMe = page.assignedToMe === undefined ? this.data.assignedToMe : page.assignedToMe === true;
      const lostAssignment = this.data.assignedToMe && !assignedToMe;
      if (lostAssignment) {
        void this.publishPresence(false, false, true);
        this.clearPresenceTimer();
        this.inputRevision += 1;
      }
      const state = mergeSyncPage(topic.changed ? createSupportThreadState<Message>([], topic.contextStartSequence) : this.threadState(), this.present(incoming, conversation, presence), page.latestCursor ?? after);
      const newest = state.messages[state.messages.length - 1];
      const shouldFollow = this.data.atBottom;
      if (freshCount || presence.memberTyping) this.lastActivityAt = Date.now();
      if (topic.changed) this.clearRetiredTopic();
      this.applyThreadState(state, {
        conversation,
        contextStartSequence: topic.contextStartSequence, contextVersion: topic.contextVersion,
        ...(topic.changed ? { olderCursor: page.olderCursor ?? null, atBottom: true } : {}),
        assignedToMe,
        canReturnToQueue: page.canReturnToQueue === true,
        ...this.replyContextPatch(page, state.messages, topic.contextVersion, topic.changed, verifiesTarget),
        ...(lostAssignment ? { composerSendEnabled: false } : {}),
        ...this.headerPatch(conversation, presence, assignedToMe),
        anchor: topic.changed ? newest ? `operator-${newest.sequence}` : "" : freshCount && shouldFollow && newest ? `operator-${newest.sequence}` : this.data.anchor,
        newMessagesBelowCount: shouldFollow || topic.changed ? 0 : (this.data.newMessagesBelowCount ?? 0) + freshCount,
        newMessagesBelow: shouldFollow || topic.changed ? false : this.data.newMessagesBelow || freshCount > 0
      });
      // A successful empty sync can follow onHide aborting an older attachment.
      if (revalidating || this.pollFailures) this.downloadMedia(this.data.messages);
      else if (incoming.length) this.downloadMedia(incoming);
      if (freshCount&&incoming.some(item=>item.aftersaleCard||item.aftersaleDecision||item.returnInstruction))void this.loadAftersales();
      this.pollFailures = 0;
      if (this.data.error === "消息同步中断，请检查网络。") this.setData({ error: "" });
      await this.markRead();
      if (assignedToMe && conversation.status === "human_active") void this.publishPresence(true, Boolean(this.data.input.trim()));
    } catch (error) {
      if (!this.rejectRead(error, epoch, ownerToken)) {
        this.pollFailures += 1;
        if (this.owns(epoch, ownerToken) && (revalidating || this.pollFailures >= 2) && !this.data.error)
          this.setData({ error: "消息同步中断，请检查网络。" });
      }
    } finally {
      this.pollInFlight = false;
      if (revalidating && this.owns(epoch, ownerToken)) this.setData({ loading: false });
      this.schedulePoll();
    }
  },
  async loadOlder() {
    if (this.data.loadingOlder || this.data.olderCursor === null) return;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const contextVersion = this.data.contextVersion, boundary = this.data.contextStartSequence;
    const preserve = this.data.messages[0]?.sequence;
    this.setData({ loadingOlder: true, atBottom: false });
    try {
      const page = await pageRead<any>(this,{ path: `/v1/management/support/conversations/${this.data.id}/messages?before=${this.data.olderCursor}&limit=50`, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken) || contextVersion !== this.data.contextVersion || boundary !== this.data.contextStartSequence) return;
      const topic = this.topicMetadata(page);
      const olderMetadata = this.olderConversationMetadata(page);
      if (topic.stale || !olderMetadata && this.staleHumanRequest(page)) return;
      if (topic.changed) { await this.load(); return; }
      this.identityPage(page);
      const older = this.normalize(page.messages || []).filter(item => item.sequence > boundary);
      const state = mergeHistoryPage(this.threadState(), this.present(older));
      this.applyThreadState(state, { olderCursor: page.olderCursor ?? null, anchor: preserve ? `operator-${preserve}` : "",
        ...(!olderMetadata ? this.replyContextPatch(page, state.messages, topic.contextVersion) : {}) });
      this.downloadMedia(older);
    } catch (error) {
      if (!this.rejectRead(error, epoch, ownerToken) && this.owns(epoch, ownerToken)) wx.showToast({ title: "更早消息暂时无法加载", icon: "none" });
    } finally {
      if (this.data.pageAlive && this.data.visible && this.lifecycleEpoch === epoch) this.setData({ loadingOlder: false });
    }
  },
  onThreadScroll(event: WechatMiniprogram.ScrollViewScroll) {
    const top = Number(event.detail.scrollTop) || 0;
    if (this.data.atBottom) {
      this.bottomScrollTop = Math.max(this.bottomScrollTop, top);
      if (top + 8 < this.bottomScrollTop) this.setData({ atBottom: false, anchor: "" });
    }
    this.lastScrollTop = top;
  },
  onThreadBottom() {
    this.bottomScrollTop = this.lastScrollTop;
    if (!this.data.atBottom || this.data.newMessagesBelowCount) this.setData({ atBottom: true, newMessagesBelow: false, newMessagesBelowCount: 0 });
    void this.markRead();
  },
  jumpToLatest() {
    const newest = this.data.messages[this.data.messages.length - 1];
    this.setData({ atBottom: true, newMessagesBelow: false, newMessagesBelowCount: 0, anchor: newest ? `operator-${newest.sequence}` : "" });
    wx.nextTick(() => void this.markRead());
  },
  append(fresh: RawMessage[]) {
    let state = this.threadState();
    for (const item of this.present(fresh)) state = mergeAcknowledgement(state, item);
    const newest = state.messages[state.messages.length - 1];
    this.applyThreadState(state, {
      anchor: this.data.atBottom && newest ? `operator-${newest.sequence}` : this.data.anchor,
      newMessagesBelow: !this.data.atBottom,
      newMessagesBelowCount: this.data.atBottom ? 0 : (this.data.newMessagesBelowCount ?? 0) + fresh.length
    });
  },
  async markRead() {
    const candidate = readableSequence(this.threadState(), "admin", this.data.visible, this.data.atBottom);
    if (candidate === null) return;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const contextVersion = this.data.contextVersion;
    try {
      await request({ path: `/v1/management/support/conversations/${this.data.id}/read`, method: "POST", data: { lastSeenSequence: candidate }, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken) || contextVersion !== this.data.contextVersion) return;
      this.applyThreadState(withReadCursor(this.threadState(), candidate));
    } catch {}
  },
  async publishPresence(online: boolean, typing: boolean, force = false) {
    if (!this.data.conversation || !this.data.assignedToMe || this.data.conversation.status !== "human_active") return;
    const elapsed = Date.now() - this.lastPresenceSentAt;
    if (!force && elapsed < 3_000) {
      this.clearPresenceTimer();
      this.presenceTimer = setTimeout(() => {
        this.presenceTimer = null;
        if (this.data.visible) void this.publishPresence(true, Boolean(this.data.input.trim()), true);
      }, 3_000 - elapsed);
      return;
    }
    this.lastPresenceSentAt = Date.now();
    try {
      await request({ path: `/v1/management/support/conversations/${this.data.id}/presence`, method: "POST", data: { online, typing: typing && this.data.composerFocused }, cacheTags: ["support"] });
    } catch {}
  },

  async claim() {
    if (!this.data.canAssign || !this.data.canReply || this.data.busy || !this.data.conversation || this.data.conversation.status !== "waiting_human") return;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    let claimed = false;
    this.setData({ busy: true, error: "" });
    try {
      const conversation = await request<Conversation>({ path: `/v1/management/support/conversations/${this.data.id}/claim`, method: "POST", data: { expectedVersion: this.data.conversation.version }, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken)) return;
      claimed = true;
      this.setData({ conversation, assignedToMe: true, ...this.headerPatch(conversation, this.data.presence, true) });
    } catch {
      if (this.owns(epoch, ownerToken)) this.setData({ error: "未能接管，请核对当前接待人。" });
    } finally {
      if (this.owns(epoch, ownerToken)) this.setData({ busy: false });
    }
    if (claimed && this.owns(epoch, ownerToken)) {
      await this.load();
      this.startPolling();
    }
  },
  async returnToQueue() {
    const current = this.data.conversation;
    if (!current || current.status !== "human_active" || !this.data.canReturnToQueue || this.data.busy || this.data.sendAttempt) return;
    const epoch = this.lifecycleEpoch, token = sessionToken(), revision = this.inputRevision;
    const id = current.id, expectedVersion = current.version, contextVersion = this.data.contextVersion;
    let submitted = false;
    try {
      const result = await wx.showModal({ title: "交回待接待？", content: this.data.input.trim()
        ? "会话将回到待接待，当前页面保留未发送的草稿。" : "会话将回到待接待，其他有权限的客服可继续接待。", confirmText: "交回" });
      if (!result.confirm || !this.owns(epoch, token)) return;
      if (this.data.busy || this.data.sendAttempt || !this.data.canReturnToQueue || this.data.conversation?.id !== id
        || this.data.conversation.version !== expectedVersion || this.data.contextVersion !== contextVersion || this.inputRevision !== revision) {
        this.setData({ error: "会话已变化，请核对后再交回。" }); return;
      }
      this.setData({ busy: true, error: "" }); submitted = true;
      const conversation = await request<Conversation>({ path: `/v1/management/support/conversations/${id}/return-to-queue`, method: "POST", data: { expectedVersion }, cacheTags: ["support"] });
      if (!this.owns(epoch, token) || this.data.contextVersion !== contextVersion || this.data.conversation?.id !== id) return;
      const latest = newestSupportConversation(this.data.conversation, conversation) as Conversation;
      if (latest === conversation && conversation.status === "waiting_human") {
        this.clearPresenceTimer();
        this.setData({ conversation, assignedToMe: false, canReturnToQueue: false, composerSendEnabled: false,
          ...this.headerPatch(conversation, emptyPresence, false) });
      }
      await this.load();
    } catch {
      if (this.owns(epoch, token)) {
        if (submitted) {
          await this.load();
          if (this.owns(epoch, token)) this.setData({ error: "交回结果请以当前会话状态为准，未发送的草稿已保留。" });
        } else this.setData({ error: "确认窗口暂时无法打开，草稿已保留，请重试。" });
      }
    } finally {
      if (submitted && this.owns(epoch, token)) this.setData({ busy: false });
    }
  },
  updateInput(event: WechatMiniprogram.TextareaInput) {
    if (this.data.busy || this.data.sendAttempt) return;
    this.inputRevision += 1;
    this.lastActivityAt = Date.now();
    const input = event.detail.value;
    this.setData({
      input,
      composerSendEnabled: Boolean(input.trim() && this.data.replyTarget && !this.data.replyTargetNeedsRefresh),
      sendAttempt: null,
      pendingMessage: null
    });
    void this.publishPresence(true, Boolean(input.trim()), !input.trim());
  },
  pendingFrom(attempt: SendAttempt, state: "pending" | "unknown"): Message {
    const raw = {
      id: `local-${attempt.id}`,
      sequence: this.data.maxSeenSequence + 1,
      senderType: "admin" as const,
      body: attempt.body,
      replyToMessageId: attempt.replyToMessageId,
      ...(this.data.replyTarget&&!attempt.aftersaleCaseId&&this.data.replyTarget.id===attempt.replyToMessageId ? { replyExcerpt: this.data.replyTarget.summary } : {}),
      contentType: "text",
      createdAt: new Date().toISOString(),
      attachments: [],
      orderCard: null,
      deliveryState: "server_accepted" as const,
      localState: state
    };
    return this.present([raw])[0]! as Message;
  },
  async send() {
    const previous = this.data.sendAttempt;
    const body = previous?.body ?? this.data.input.trim();
    if (!body || this.dropChangedOwner() || !this.data.visible || (previous && this.data.loading) || !this.data.canReply || this.data.busy
      || !this.data.assignedToMe || this.data.conversation?.status!=="human_active"
      || (this.contactCaseId&&(!this.contactCase||previous&&previous.aftersaleCaseId!==this.contactCase.id))) return;
    const target = this.data.replyTarget;
    if (!previous && (!target || this.data.replyTargetNeedsRefresh || target.contextVersion !== this.data.contextVersion || target.generation !== (this.data.humanRequest?.generation ?? 0))) {
      this.setData({ composerSendEnabled: false, error: this.data.replyTargetNeedsRefresh ? "人工事项已变化，正在核对回复对象。" : "请先点选要回复的用户消息。" }); return;
    }
    const draftRevision = this.inputRevision;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const contextVersion = this.data.contextVersion;
    const sendAttempt = previous ?? { id: `wx-agent-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`, body,
      replyToMessageId:target!.aftersale?null:target!.id,...(target!.aftersale?{aftersaleCaseId:target!.id}:{}),
      expectedHumanRequestGeneration: target!.generation, contextVersion: target!.contextVersion };
    this.lastActivityAt = Date.now();
    this.setData({ busy: true, error: "", sendAttempt, pendingMessage: this.pendingFrom(sendAttempt, "pending") });
    void this.publishPresence(true, false, true);
    try {
      const result = await request<any>({ path: `/v1/management/support/conversations/${this.data.id}/messages`, method: "POST", data: { body, clientMessageId: sendAttempt.id,
        replyToMessageId: sendAttempt.replyToMessageId, ...(sendAttempt.aftersaleCaseId?{aftersaleCaseId:sendAttempt.aftersaleCaseId}:{}),
        expectedHumanRequestGeneration: sendAttempt.expectedHumanRequestGeneration, contextVersion: sendAttempt.contextVersion }, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken) || contextVersion !== this.data.contextVersion || this.data.sendAttempt?.id !== sendAttempt.id) return;
      if (result.contextSyncRequired) {
        const clearDraft = this.inputRevision === draftRevision && this.data.input.trim() === body;
        if (clearDraft) this.inputRevision += 1;
        this.setData({ sendAttempt: null, pendingMessage: null, ...(clearDraft ? { input: "", composerCapped: false, composerLineCount: 1, composerSendEnabled: false } : {}) });
        await this.load(); return;
      }
      const topic = this.topicMetadata(result);
      if (topic.stale) { this.setData({ sendAttempt: null, pendingMessage: null }); return; }
      if (topic.changed) { this.clearRetiredTopic(); await this.load(); return; }
      const normalized = this.normalize([result.message]).filter(item => item.sequence > topic.contextStartSequence);
      if (normalized.length && !this.data.messages.some((item) => item.id === result.message.id)) this.append(normalized);
      const clearDraft = this.inputRevision === draftRevision && this.data.input.trim() === body;
      const conversation = newestSupportConversation(this.data.conversation, result.conversation) as Conversation;
      this.setData({
        ...(clearDraft ? { input: "", sendAttempt: null, composerCapped: false, composerLineCount: 1, composerSendEnabled: false } : {}),
        pendingMessage: null,
        conversation,
        contextStartSequence: topic.contextStartSequence, contextVersion: topic.contextVersion,
        ...this.headerPatch(conversation, this.data.presence, this.data.assignedToMe)
      });
      if (clearDraft) this.inputRevision += 1;
      await this.markRead();
    } catch (error) {
      if (this.rejectRead(error,epoch,ownerToken)) return;
      if (this.owns(epoch, ownerToken) && contextVersion === this.data.contextVersion && this.data.sendAttempt?.id === sendAttempt.id) {
        if ((error as {code?:string})?.code === "SUPPORT_ASSIGNMENT_REQUIRED") {
          this.setData({ sendAttempt: null, pendingMessage: null, composerSendEnabled: false, error: "当前接待人已变化，原回复未发送，草稿已保留。" });
        } else if (["SUPPORT_HUMAN_REQUEST_CHANGED", "SUPPORT_REPLY_TARGET_INVALID"].includes(String((error as {code?:string})?.code))) {
          this.setData({sendAttempt:null,pendingMessage:null,replyTarget:null,replyTargetNeedsRefresh:true,composerSendEnabled:false,
            error:"人工事项已变化，原回复未发送，草稿已保留。"});
        } else if ((error as {code?:string})?.code === "SUPPORT_CONTEXT_CHANGED") {
          this.clearRetiredTopic(); this.setData({ replyTargetNeedsRefresh: true, error: "人工事项已变化，原回复未发送。" });
        } else {
          const status = (error as {status?:number})?.status;
          if (status && status >= 400 && status < 500 && status !== 408 && status !== 429)
            this.setData({ sendAttempt: null, pendingMessage: null, error: "回复未发送，请核对问题后重试。" });
          else this.setData({ error: "回复是否发送成功还未确认，文字和回复对象已保留，请重试核对。", pendingMessage: this.pendingFrom(sendAttempt, "unknown") });
        }
      }
    } finally {
      if (this.owns(epoch, ownerToken)) this.setData({ busy: false });
    }
  },
  retrySend() { void this.send(); },
  async resolve() {
    if (!this.data.canReply || !this.data.assignedToMe || this.data.busy || this.data.conversation?.status !== "human_active") return;
    if (this.data.sendAttempt) { this.setData({ error: "请先核对上条回复，再结束人工事项。" }); return; }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const conversationId = this.data.conversation.id, expectedVersion = this.data.conversation.version, contextVersion = this.data.contextVersion;
    const humanGeneration = this.data.humanRequest?.generation ?? 0;
    const draftWarning = this.data.input.trim() ? "当前未发送的回复草稿会清除。" : "";
    let submitted = false;
    try {
      const decision = await wx.showModal({ title: "确认解决这次问题？", content: `${draftWarning}会话历史会保留。用户再次发送消息时会重新开启咨询。`, confirmText: "确认解决" });
      if (!decision.confirm || !this.owns(epoch, ownerToken)) return;
      if (this.data.busy || this.data.sendAttempt || !this.data.canReply || !this.data.assignedToMe || this.data.conversation?.status !== "human_active"
        || this.data.conversation.id !== conversationId || this.data.conversation.version !== expectedVersion
        || this.data.contextVersion !== contextVersion || (this.data.humanRequest?.generation ?? 0) !== humanGeneration) {
        this.setData({ error: "会话已变化，请核对后再确认解决。" }); return;
      }
      this.setData({ busy: true, error: "" }); submitted = true;
      const conversation = await request<Conversation>({ path: `/v1/management/support/conversations/${conversationId}/resolve`, method: "POST", data: { expectedVersion }, cacheTags: ["support"] });
      if (!this.owns(epoch, ownerToken)) return;
      if (conversation.id !== conversationId || conversation.status !== "resolved"
        || this.data.conversation?.id !== conversationId || this.data.contextVersion !== contextVersion
        || (this.data.humanRequest?.generation ?? 0) !== humanGeneration
        || newestSupportConversation(this.data.conversation, conversation) !== conversation) {
        await this.load(); return;
      }
      this.clearPresenceTimer();
      this.inputRevision += 1;
      this.setData({ conversation, assignedToMe: false, humanRequest: null, humanIssueSummary: "", replyTarget: null, replyTargetNeedsRefresh: false,
        input: "", sendAttempt: null, pendingMessage: null, composerCapped: false, composerLineCount: 1, composerSendEnabled: false, ...this.headerPatch(conversation, emptyPresence, false) });
    } catch (error) {
      if (this.owns(epoch, ownerToken)) this.setData({ error: !submitted ? "确认窗口暂时无法打开，人工接待和草稿已保留，请重试。"
        : (error as {code?:string})?.code === "AFTERSALE_CASE_ACTIVE"
          ? this.data.canManageAftersale ? "本会话有待处理售后，请先处理售后记录。" : "本会话有待处理售后，请联系有售后权限的同事处理。"
          : "结束结果待确认，请核对会话状态。" });
    } finally {
      if (submitted && this.owns(epoch, ownerToken)) this.setData({ busy: false });
    }
  },
  async openContext() {
    if (!this.data.canViewContext || this.data.busy) return;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    this.setData({ busy: true, error: "" });
    try {
      const memberContext = await request<any>({ path: `/v1/management/support/conversations/${this.data.id}/member-context`, method: "POST", data: {}, cacheTags: ["support"] });
      if (this.owns(epoch, ownerToken)) this.setData({ memberContext, contextOpen: true });
    } catch {
      if (this.owns(epoch, ownerToken)) this.setData({ error: "必要用户信息暂时无法读取或当前账号无权限。" });
    } finally {
      if (this.owns(epoch, ownerToken)) this.setData({ busy: false });
    }
  },
  closeContext() { this.setData({ contextOpen: false }); },
  stopPropagation() {},

  downloadMedia(messages: readonly RawMessage[]) {
    const epoch = this.lifecycleEpoch, token = sessionToken(), version = this.data.contextVersion;
    const conversationId = this.data.id;
    this.mediaDownloads ??= [];
    readSupportImages(this, messages,
      () => this.owns(epoch, token) && !this.data.accessDenied && /^[a-z0-9_-]+$/i.test(conversationId) && conversationId === this.data.id && version === this.data.contextVersion,
      path => downloadPrivateMedia(path), `/v1/management/support/conversations/${conversationId}/media/`);
  },
  previewImage(event: WechatMiniprogram.TouchEvent) {
    const token=sessionToken();
    if (this.viewOwner !== token || !this.owns(this.lifecycleEpoch, token)) return;
    const id = String(event.currentTarget.dataset.mediaId ?? "");
    const message = this.data.messages.find(item => item.attachments?.some(media => media.id === id));
    const file = message?.attachments?.find(media => media.id === id);
    if (!file || !message) return;
    const current = file.localPath;
    if (!current) return;
    const attachments = this.data.messages.flatMap(item => item.attachments ?? []).filter(media => media.localPath);
    wx.previewImage({ current, urls: attachments.map((attachment) => attachment.localPath!) });
  },
  openOrder(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id ?? "");
    if (id) wx.navigateTo({ url: `/pages/management-order-detail/index?id=${encodeURIComponent(id)}` });
  },
  retry() {
    if(!this.data.pageAlive||this.dropChangedOwner()||this.data.busy||this.data.loading||this.data.accessDenied||
      !this.data.id||!this.viewOwner||this.viewOwner!==sessionToken())return;
    return this.onShow();
  },
  back() {
    wx.navigateBack({ fail: () => wx.redirectTo({ url: "/pages/management-support/index" }) });
  }
});
