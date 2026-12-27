export const CARE_MILESTONES = ["D1", "D7", "D14", "D28"] as const;
export type CareMilestone = (typeof CARE_MILESTONES)[number];
export type CarePhase = "planned" | "active" | "paused" | "terminated" | "completed";
export const CARE_PROTOCOL_STEPS = ["00", "01", "02", "03"] as const;
export type CareProtocolStep = (typeof CARE_PROTOCOL_STEPS)[number];
export const CARE_SELF_ASSESSMENTS = ["comfortable", "neutral", "attention"] as const;
export type CareSelfAssessment = (typeof CARE_SELF_ASSESSMENTS)[number];
export const DAILY_CARE_PROTOCOL_VERSION = "daily-care-v1" as const;
export interface DailyCareRecordInput {
  stepCodes: CareProtocolStep[];
  selfAssessment: CareSelfAssessment;
}
export interface DailyCareCreateInput extends DailyCareRecordInput { careDay?: string }
export interface DailyCareUpdateInput extends DailyCareRecordInput { careDay: string; expectedVersion: number }
export interface DailyCareVersionInput { expectedVersion: number }
export interface DailyCareRecordView extends DailyCareRecordInput {
  id: string;
  source: "daily";
  operationId: string;
  completedAt: string;
  timezone: "Asia/Shanghai";
  protocolVersion: string;
  careDay: string;
  version: number;
  updatedAt: string;
  deleted: boolean;
}
export interface DailyCareRecordResult { record: DailyCareRecordView; replayed: boolean; current: boolean }
export interface DailyCareRecordPage {
  items: DailyCareRecordView[];
  loadedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  serverDay: string;
  today: DailyCareRecordView | null;
  totalCount: number;
}

export type SubmissionStatus =
  | "draft"
  | "submitted"
  | "needs_changes"
  | "rejected"
  | "appealed"
  | "approved";

export type ReviewDecision = "request_changes" | "reject" | "approve";
export type AdminRole = "reviewer" | "review_lead" | "auditor" | "support" | "finance_operator" | "finance_approver";
export const CAPABILITIES = [
  "support.read", "support.reply", "support.assign",
  "commerce.product.manage", "commerce.qualification.manage", "commerce.inventory.manage", "commerce.order.read",
  "commerce.aftersale.review", "commerce.return.receive", "commerce.return.inspect",
  "commerce.fulfillment.manage", "commerce.refund.approve", "commerce.money.reconcile",
  "community.moderate", "member.support_view", "member.profile.read", "member.manage",
  "member.care.read", "member.contact.read", "member.export",
  "commission.read", "commission.rate.manage", "commission.rate.approve",
  "commission.settlement.approve", "privacy.request.manage", "editorial.manage", "community.admin_badge"
] as const;
export type Capability = (typeof CAPABILITIES)[number];
// A public publishing identity, never a synthetic member or a login principal.
export const CISME_OFFICIAL_PUBLISHER = {
  key: 'cisme-scalp-lab', id: 'fe841ebb-1db1-57de-988b-4ff1534f23e6',
  name: 'CISME头皮实验室', avatar: '/assets/cisme/cisme-scalp-lab-avatar-v1.jpg'
} as const;
export type MemberDisplayIdentity = "member" | "sharing-officer" | "administrator" | "support" | "commercial";
export type CommunityIdentityBadge = "sharing-officer" | "administrator" | "official";
export interface EditorialCard {
  id:string;title:string;excerpt:string;authorId:string;author:string;avatar:string;
  coverUrl:string|null;publishedAt:string;likeCount:number;saveCount:number;identityBadge?:CommunityIdentityBadge | undefined;
}
export interface EditorialDetail extends EditorialCard {
  version:number;body:string;media:Array<{id:string;url:string;aiUsage:'generated'|'not_declared';type?:'video';mimeType?:'video/mp4';posterUrl?:string;width?:number;height?:number;durationMs?:number}>;liked:boolean;saved:boolean;
  commentsEnabled:boolean;commentsPolicyVersion:number;commentCount:number;canModerate:boolean;
  following:boolean;isMine:boolean;canManage:boolean;interactionsEnabled:true;sourceUrl:string|null;provenanceLabel:string;
}
export interface EditorialPage { items:EditorialCard[];nextCursor:string|null }
export interface CommunityFollowingCard {
  kind: "editorial" | "formal" | "ugc"; id: string; authorId: string; author: string;
  avatar: string; avatarRevision: string | null; title: string; excerpt: string; identityBadge?: CommunityIdentityBadge | undefined;
  coverUrl: string | null; publishedAt: string; likeCount: number;
}
export interface CommunityFollowingPage { items: CommunityFollowingCard[]; nextCursor: string | null }
export interface CommunityAuthorPage extends CommunityFollowingPage {
  items: Array<CommunityFollowingCard & {hidden?: true; hiddenCoverId?: string | null}>;
  author:{id:string;accountType:'member'|'official';name:string;avatar:string;avatarRevision:string|null;membershipLabel:string;bio:string;bioRevision:number|null;identityBadge?:CommunityIdentityBadge | undefined;displayIdentity?:MemberDisplayIdentity;
    postCount:number;following:boolean;isMine:boolean;canManage:boolean;canFollow:boolean;followArticleId:string|null};
}
export interface EditorialAuthorPage extends EditorialPage {
  author:{id:string;name:string;avatar:string;postCount:number;following:boolean;isMine:boolean};
}
export type SupportConversationStatus = "ai_active" | "waiting_human" | "human_active" | "resolved";
export type SupportSenderType = "user" | "ai" | "admin" | "system";
export type SupportMessageContentType = "text" | "image" | "order" | "mixed" | "system" | "return_instruction";

export interface AuthorityProjection {
  version: 1;
  capabilities: Capability[];
  managementAvailable: boolean;
}

export type CatalogQualificationStatus = "pending" | "eligible" | "blocked";
export type CatalogPublicationStatus = "draft" | "published" | "unpublished";
export interface CatalogSkuView {
  id: string;
  code: string;
  label: string;
  currency: "CNY";
  priceCents: number;
  priceVersion: number;
  stockOnHand: number;
  reservedQuantity?: number;
  availableQuantity: number;
  inventoryVersion: number;
  inStock: boolean;
  purchaseEnabled: boolean;
  active: boolean;
  sortOrder: number;
  version: number;
}
export interface CatalogProductView {
  id: string;
  productId: string;
  code: string;
  name: string;
  subtitle: string;
  description: string;
  image: string | null;
  sourceKind: "admin" | "legacy_preview" | "synthetic_test";
  qualificationStatus: CatalogQualificationStatus;
  publicationStatus: CatalogPublicationStatus;
  version: number;
  currency: "CNY";
  price: number | null;
  stockOnHand: number;
  inStock: boolean;
  purchaseEnabled: boolean;
  sellability: "purchasable" | "browse_only" | "out_of_stock";
  variants: CatalogSkuView[];
}

export type CommerceOrderStatus = "pending_payment" | "cancelled" | "expired" | "paid";
export interface FulfillmentPolicyView {
  version:string; dispatchWithinHoursAfterPaid?:number; shippingPromise:string; dispatchPromise:string; returnsPromise:string;
  returnFreight:{noReason:string;qualityWrongMissingTransport:string};
}
export interface CommerceQuoteView {
  couponId?:string;couponDiscountCents?:number;
  fulfillmentPolicy?:FulfillmentPolicyView|null;
  id: string;
  status: "active" | "consumed" | "expired";
  currency: "CNY";
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
  memberDiscountCents: number;
  shippingCents: number;
  totalCents: number;
  pricingRuleVersion: string;
  addressId: string;
  addressVersion: number;
  expiresAt: string;
  serverTime: string;
  paymentAvailable: false;
  item: { productId: string; productCode: string; productName: string; image: string | null; skuId: string; skuCode: string; skuLabel: string };
}
export interface CommerceOrderLineView {
  id: string;
  lineNumber: number;
  productCode: string;
  productName: string;
  skuCode: string;
  skuLabel: string;
  image: string | null;
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
}
export interface CommerceOrderView {
  couponId?:string;couponDiscountCents?:number;
  fulfillmentPolicy?:FulfillmentPolicyView|null;
  id: string;
  orderNumber: string;
  status: CommerceOrderStatus;
  currency: "CNY";
  subtotalCents: number;
  memberDiscountCents: number;
  shippingCents: number;
  totalCents: number;
  pricingRuleVersion: string;
  version: number;
  expiresAt: string;
  cancelledAt: string | null;
  expiredAt: string | null;
  terminalReason: string | null;
  createdAt: string;
  updatedAt: string;
  paymentAvailable: false;
  lines: CommerceOrderLineView[];
  address: Record<string, string> | null;
}
export type CommerceOrderSummaryView = Omit<CommerceOrderView, "address"> & { address: null };

/** Display-only identity, scoped to this conversation. Never an authority token. */
export interface SupportSenderIdentityView {
  key: string;
  displayName: string;
  profileRevision: number;
  operatorUpdatedAt: string | null;
  avatarRevision: string | null;
  avatarDataUrl?: string | null;
  redacted?: boolean;
  identityBadge?: Exclude<MemberDisplayIdentity, "member">;
}
export interface SupportAftersaleCard {
  id: string;
  orderId: string;
  orderNumberTail: string;
  kind: 'refund_only' | 'return_refund';
  requestedAt: string;
  amountCents: number;
  refundCompleted?: boolean;
  lines: Array<{lineId:string;productName:string;skuLabel:string;quantity:number}>;
}
export interface SupportMessageView {
  id: string;
  replyToMessageId?: string | null;
  replyExcerpt?: string;
  sequence: number;
  senderType: SupportSenderType;
  sender?: SupportSenderIdentityView | undefined;
  helpAction?: SupportHelpAction | undefined;
  knowledgeTitle?: string | undefined;
  body: string;
  contentType: SupportMessageContentType;
  attachments: Array<{ id: string; mimeType: "image/jpeg" | "image/png" | "image/webp"; sizeBytes: number; previewPath: string }>;
  orderCard: null | { orderId: string; orderNumberTail: string; status: CommerceOrderStatus; currency: "CNY"; totalCents: number; productName: string; productImage: string | null; itemSummary: string };
  relatedOrderId?: string;
  aftersaleCard?: SupportAftersaleCard;
  aftersaleDecision?: {caseId:string;version:number};
  returnInstruction: null | { caseId: string; version: number; recipientName: string; phone: string; region: string; address: string; freightPayer: string; instructions: string };
  deliveryState: "server_accepted" | "read";
  createdAt: string;
}

export type SupportHelpAction = "orders" | "care-records" | "points" | "invite" | "my-community" | "settings" | "sharing-officer" | "shop" | "privacy";

export interface SupportConversationView {
  id: string;
  status: SupportConversationStatus;
  priority: "normal" | "high" | "urgent";
  memberUnreadCount: number;
  teamUnreadCount: number;
  memberReadSequence: number;
  teamReadSequence: number;
  version: number;
  updatedAt: string;
}
export interface SupportPresenceView {
  serverTime: string;
  agentDisplayName: string;
  operatorOnline: boolean;
  operatorTyping: boolean;
  memberOnline: boolean;
  memberTyping: boolean;
}
export type SupportRetentionReason = "policy_pending" | "not_resolved" | "legal_hold" | "not_due" | "eligible";
export interface SupportRetentionEligibility {
  eligible: boolean;
  reason: SupportRetentionReason;
  policyCode: string;
  policyVersion: number;
  durationDays: number | null;
  eligibleAt: string | null;
  activeLegalHolds: number;
}
export interface SupportPurgeReceipt {
  conversationId: string;
  purged: true;
  messagesPurged: number;
  policyCode: string;
  policyVersion: number;
  auditTombstoneId: string;
}
export type EmergencySwitchKey = "identity" | "uploads" | "reviews" | "rewards" | "submissions" | "redemption" | "commerce" | "community";
export type ShareTargetType = "post" | "product" | "invite";
export type WorkerQueue = "outbox" | "media_cleanup";

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  trace_id?: string;
}

export interface Principal {
  id: string;
  memberId?: string;
  roles: AdminRole[];
  adapter: "wechat" | "dev" | "admin";
}

export interface CareRecordView {
  milestone: CareMilestone;
  completedAt: string;
  protocolVersion: string;
  stepCodes: CareProtocolStep[];
  selfAssessment: CareSelfAssessment | null;
}

export interface CareCycleArchiveView {
  id: string;
  phase: CarePhase;
  startedOn: string | null;
  timezone: string;
  protocolVersion: string;
  completed: CareMilestone[];
  due: CareMilestone | null;
  next: CareMilestone | null;
  version: number;
  scheduleOffsetDays: number;
  pausePolicy: { enabled: boolean; maxDays: number; version: string | null };
  records: CareRecordView[];
}

export interface CareCycleView extends CareCycleArchiveView {
  history?: CareCycleArchiveView[];
}

export interface CareVersionCommandInput {
  expectedVersion: number;
}

export interface CareUsageInput { products: Array<'net_run'|'net_xie'|'essence'>; note?: string; serverDay: string; expectedVersion?: number }

export interface CareMilestoneCommandInput extends CareVersionCommandInput {
  dailyUsage?: CareUsageInput;
  stepCodes: CareProtocolStep[];
  selfAssessment: CareSelfAssessment;
}

export interface TaskClaimView {
  id: string;
  taskId: string;
  submissionId: string;
  claimedAt: string;
}

export interface UploadAuthorization {
  mediaId: string;
  method: "POST" | "PUT";
  url: string;
  fields: Record<string, string>;
  headers?: Record<string, string>;
  expiresAt: string;
}

export interface ReviewResult {
  submissionId: string;
  status: SubmissionStatus;
  version: number;
  rewardClaimId?: string;
  pointsGrantId?: string;
}

export const EVENT_TYPES = [
  "identity.accepted.v1",
  "qualification.recorded.v1",
  "care.cycle.planned.v1",
  "care.cycle.activated.v1",
  "care.cycle.paused.v1",
  "care.cycle.resumed.v1",
  "care.cycle.terminated.v1",
  "care.milestone.completed.v1",
  "eligibility.decided.v1",
  "task.claimed.v1",
  "submission.submitted.v1",
  "submission.reviewed.v1",
  "submission.publication.approved.v1",
  "reward.grant.created.v1",
  "points.grant.unfrozen.v1",
  "points.grant.expired.v1",
  "points.grant.reversed.v1",
  "consent.revocation.requested.v1",
  "share.identity.attributed.v1",
  "support.message.created.v1",
  "support.conversation.handoff_requested.v1",
  "support.conversation.claimed.v1",
  "support.conversation.resolved.v1",
  "support.conversation.purged.v1",
  "catalog.product.changed.v1",
  "catalog.product.qualified.v1",
  "catalog.product.publication_changed.v1",
  "catalog.inventory.adjusted.v1",
  "commerce.order.created.v1",
  "commerce.order.cancelled.v1",
  "commerce.order.paid.v1",
  "commerce.order.expired.v1"
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type EventDeliveryPolicy = "consumer" | "audit_only";
export const EVENT_DELIVERY_POLICIES: Readonly<Record<EventType, EventDeliveryPolicy>> = Object.freeze(Object.fromEntries(
  EVENT_TYPES.map((eventType) => [eventType, eventType === "submission.publication.approved.v1" ? "consumer" : "audit_only"])
) as Record<EventType, EventDeliveryPolicy>);

export interface OutboxEvent<T = Record<string, unknown>> {
  id: string;
  eventType: EventType;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  businessKey: string;
  occurredAt: string;
  payload: T;
}
export { sharingOfficerAgreement, sharingOfficerProfitAgreement, sharingOfficerWalletAgreement } from "./sharingOfficerAgreement.js";
