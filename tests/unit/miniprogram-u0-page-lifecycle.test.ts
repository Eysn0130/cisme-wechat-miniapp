import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQuoteClock } from "../../apps/miniprogram/services/checkout-state";
import { productEditableRevision } from "../../apps/miniprogram/services/product-draft-state";

const checkoutSku={id:"synthetic-sku",active:true,inStock:true,purchaseEnabled:true,availableQuantity:4,priceCents:1200};
const checkoutSelection={product:{publicationStatus:'published',qualificationStatus:'eligible',sellability:'purchasable',purchaseEnabled:true,inStock:true,variants:[checkoutSku]},selectedSku:checkoutSku,quantity:1};
const checkoutItem={item:{skuId:checkoutSku.id},quantity:1,unitPriceCents:1200};
const requestMock = vi.hoisted(() => vi.fn());
const flushVisitsMock = vi.hoisted(() => vi.fn());
const requireMemberAccessMock = vi.hoisted(() => vi.fn(() => true));
const retainMemberSnapshotMock = vi.hoisted(() => vi.fn(() => true));
const uploadAuthorizedMock = vi.hoisted(() => vi.fn());
const downloadPrivateMediaMock = vi.hoisted(() => vi.fn(() => ({ promise: Promise.resolve("/tmp/support-image.jpg"), abort: vi.fn() })));
vi.mock("../../apps/miniprogram/services/officer-attribution", () => ({ flushOfficerVisits: flushVisitsMock }));

vi.mock("../../apps/miniprogram/services/api", () => ({
  request: requestMock,
  requireMemberAccess: requireMemberAccessMock,
  requireHistoricalCommerceAccess: requireMemberAccessMock,
  historicalCommerceToken: () => (globalThis as any).getApp().globalData.sessionToken,
  historicalCommerceClosed: () => false,
  retainMemberSnapshot: retainMemberSnapshotMock,
  uploadAuthorized: uploadAuthorizedMock,
  downloadPrivateMedia: downloadPrivateMediaMock
}));
vi.mock("../../apps/miniprogram/services/layout", () => ({ currentChromeStyle: () => "" }));

type PageDefinition = Record<string, any> & { data: Record<string, any> };
let capturedPage: PageDefinition | null = null;
let session = "member-a";
const checkoutQuoteId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const checkoutMemberId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function mountedPage(definition: PageDefinition, overrides: Record<string, any> = {}, fields: Record<string, any> = {}) {
  const context: Record<string, any> = {
    ...definition,
    data: { ...definition.data, ...overrides },
    setData(patch: Record<string, any>, callback?: () => void) { Object.assign(this.data, patch); callback?.(); },
    ...fields
  };
  for (const [key, value] of Object.entries(definition)) if (typeof value === "function") context[key] = value;
  // A mounted product fixture starts after onShow, at the fixture's initial session revision.
  if ("editorSession" in definition && fields.visible) context.editorSession = { token: session, revision: 0 };
  return context;
}

function selectedOperatorQuestion() {
  const question = { id: "confirmed-user-question", sequence: 1, senderType: "user", body: "请帮我核对订单" };
  return {
    messages: [question], maxSeenSequence: 1, contextVersion: 0,
    humanRequest: { generation: 1, status: "human_active", anchorKnown: true, anchorMessageId: question.id, anchorSequence: 1 },
    replyTarget: { id: question.id, sequence: 1, summary: question.body, generation: 1, contextVersion: 0 }
  };
}

beforeEach(() => {
  vi.resetModules();
  requestMock.mockReset();
  flushVisitsMock.mockReset().mockResolvedValue(undefined);
  requireMemberAccessMock.mockReset();
  requireMemberAccessMock.mockReturnValue(true);
  retainMemberSnapshotMock.mockReset();
  retainMemberSnapshotMock.mockReturnValue(true);
  uploadAuthorizedMock.mockReset();
  downloadPrivateMediaMock.mockClear();
  session = "member-a";
  capturedPage = null;
  (globalThis as any).getApp = () => ({ globalData: { sessionToken: session, apiBaseUrl: "https://synthetic.invalid" } });
  (globalThis as any).Page = (definition: PageDefinition) => { capturedPage = definition; };
  const storage=new Map<string,unknown>();
  (globalThis as any).wx = {
    getStorageSync:(key:string)=>storage.get(key),setStorageSync:(key:string,value:unknown)=>storage.set(key,value),
    removeStorageSync:(key:string)=>storage.delete(key),
    nextTick: (callback: () => void) => callback(),
    createSelectorQuery: undefined,
    navigateTo: vi.fn(), redirectTo: vi.fn(), navigateBack: vi.fn(), switchTab: vi.fn(), showToast: vi.fn(),
    enableAlertBeforeUnload: vi.fn(), disableAlertBeforeUnload: vi.fn(), showModal: vi.fn()
  };
});

describe("U0 native page lifecycle regressions", () => {
  it("turns a failed support authority read into a retryable state and rechecks authority once on retry", async () => {
    requestMock.mockRejectedValueOnce(new Error("offline"));
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, { id: "conversation-a", messages: [{ id: "private-message" }],
      canReply: true, memberContext: { id: "private-member" }, contextOpen: true });
    page.load = vi.fn(async () => page.setData({ loading: false, error: "" }));
    page.startPolling = vi.fn();
    page.measureActions = vi.fn();
    await page.onShow();
    expect(page.data).toMatchObject({ loading: false, messages: [], canReply: false,
      memberContext: null, contextOpen: false, visible: false });
    expect(page.data.error).toContain("请重试");
    expect(page.load).not.toHaveBeenCalled();
    requestMock.mockResolvedValueOnce({ version: 1, managementAvailable: true, capabilities: ["support.read", "support.reply"] });
    await page.retry();
    expect(requestMock.mock.calls.filter(([options]) => options.path === "/v1/me/authority")).toHaveLength(2);
    expect(requestMock.mock.calls.every(([options]) => ["/v1/me/authority", "/v1/me/profile"].includes(options.path))).toBe(true);
    expect(page.load).toHaveBeenCalledOnce();
    expect(page.data).toMatchObject({ loading: false, visible: true, canReply: true, error: "" });
  });

  it("clears the operator thread and stops loading when support authority is denied", async () => {
    requestMock.mockResolvedValueOnce({ version: 1, managementAvailable: true, capabilities: ["member.profile.read"] });
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, { id: "conversation-a", messages: [{ id: "private-message" }],
      canReply: true, input: "private draft", assignedToMe: true });
    await page.onShow();
    expect(page.data).toMatchObject({ loading: false, visible: false, messages: [], canReply: false,
      input: "", assignedToMe: false });
    expect(page.data.error).toContain("没有客服访问权限");
    expect(requestMock).toHaveBeenCalledOnce();
  });

  it("uses the verified historical-rights token to read owned support attachments after closure", async () => {
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const abort = vi.fn();
    downloadPrivateMediaMock.mockReturnValueOnce({ promise: new Promise(() => {}), abort });
    const messages = [{id:"message",attachments:[{id:"owned",previewPath:"/v1/me/support/media/owned"}]}];
    const page = mountedPage(capturedPage!, { closedRights:true, pageAlive:true, visible:true, messages }, { mediaDownloads: [] });
    page.downloadMedia(messages);
    expect(downloadPrivateMediaMock).toHaveBeenCalledWith("/v1/me/support/media/owned", true);
    page.abortDownloads();
    expect(abort).toHaveBeenCalledOnce();
  });
  it("drops a previous operator's finance cycle and approval keys before rechecking authority", async () => {
    requestMock.mockImplementation(() => new Promise(() => undefined));
    await vi.importActual("../../apps/miniprogram/pages/management-finance/index");
    const page = mountedPage(capturedPage!, {
      authority: { memberId: "operator-a" }, sections: [{ id: "cycles", label: "周期候选" }],
      cycle: { id: "private-cycle-a", members: [{ memberId: "private-payee-a", grossCents: 10000 }] },
      cycleDecisionKeys: { "private-cycle-a:private-payee-a": "approval-key-a" },
      items: [{ id: "private-issue-a" }], totalCount: 1, busy: true, loadingMore: true
    });
    session = "operator-b";

    page.onShow();

    expect(page.data).toMatchObject({ authority: null, sections: [], cycle: null,
      cycleDecisionKeys: {}, items: [], totalCount: 0, busy: false, loadingMore: false, loading: true });
  });
  it("shows the formal finance boundary without offering a futile retry, but permits retry after a failed read", async () => {
    const unavailableRuntime = {
      version: 2, scope: "formal_commerce", currency: "CNY", orderFlowEnabled: false,
      paymentAvailable: false, paymentOnboarding: "IN_PROGRESS",
      formalMoneyOperationsAvailable: false, formalRecoveryAvailable: false,
      isolatedMoneyOperationsAvailable: false, isolatedTransferAvailable: false,
      isolatedCreditCheckoutAvailable: false
    };
    requestMock.mockImplementation(({ path }: { path: string }) => Promise.resolve(path === "/v1/me/authority"
      ? { version: 1, capabilities: [], managementAvailable: false } : unavailableRuntime));
    await vi.importActual("../../apps/miniprogram/pages/management-finance/index");
    const page = mountedPage(capturedPage!);

    await page.establish();
    expect(page.data).toMatchObject({ formalMode: true, loading: false,
      error: "资金核对暂未开放。", errorRetryable: false });

    requestMock.mockRejectedValueOnce(new Error("offline"));
    await page.establish();
    expect(page.data).toMatchObject({ loading: false, errorRetryable: true,
      error: "资金权限暂时无法核验。" });
  });
  it("blocks retained cycle controls while the next operator's authority is being checked", async () => {
    requestMock.mockImplementation(() => new Promise(() => undefined));
    await vi.importActual("../../apps/miniprogram/pages/management-finance/index");
    const page = mountedPage(capturedPage!, {
      section: "cycles", sections: [{ id: "cycles", label: "周期候选" }],
      cycleMonth: "2026-08", latestCycleMonth: "2026-08"
    });
    session = "operator-b";

    page.onShow();
    await page.prepareCycle();
    await page.loadCycle();

    expect(page.data.sections).toEqual([]);
    expect((globalThis as any).wx.showModal).not.toHaveBeenCalled();
    expect(requestMock.mock.calls.map(([options]) => options.path)).not.toContain(
      "/v1/management/commission/settlement-cycles/prepare");
  });
  it("discards a stale finance cycle on section return and locks month edits during a submission", async () => {
    await vi.importActual("../../apps/miniprogram/pages/management-finance/index");
    const page = mountedPage(capturedPage!, {
      section:"refund",sections:[{id:"refund",label:"退款"},{id:"cycles",label:"周期候选"}],
      cycle:{id:"old-cycle",members:[{memberId:"payee",grossCents:10000}]},
      cycleMonth:"2026-08",cycleDecisionKeys:{"old-cycle:payee":"retry-key"}
    });
    page.actorToken=session;page.actorContext=(await import("../../apps/miniprogram/services/commerce-command-store")).commerceContextRevision();
    page.selectSection({currentTarget:{dataset:{section:"cycles"}}});
    expect(page.data).toMatchObject({section:"cycles",cycle:null,
      cycleDecisionKeys:{"old-cycle:payee":"retry-key"}});
    page.setData({busy:true});
    page.chooseCycleMonth({detail:{value:"2026-07"}});
    expect(page.data.cycleMonth).toBe("2026-08");
    page.setData({busy:false});
    page.chooseCycleMonth({detail:{value:"2026-07"}});
    expect(page.data).toMatchObject({cycleMonth:"2026-07",cycle:null,cycleDecisionKeys:{}});
  });
  it("scrubs checkout PII and quote facts before an unauthenticated return can render", async () => {
    retainMemberSnapshotMock.mockReturnValue(false);
    requireMemberAccessMock.mockReturnValue(false);
    session = "";
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, {
      addresses: [{ id: "private-address" }], selectedAddressId: "private-address", quote: { id: "private-quote" },
      quoteClock: { expiresAtMs: Date.now() + 10_000, serverOffsetMs: 0 }, totalYuan: "269.00", quoteKey: "quote-key", createKey: "order-key"
    }, { requestEpoch: 0, mounted: true, visible: false, countdownTimer: null });
    page.load = vi.fn();

    page.onShow();

    expect(page.data).toMatchObject({ addresses: [], selectedAddressId: "", quote: null, quoteClock: null, totalYuan: "", quoteKey: "", createKey: "" });
    expect(page.load).not.toHaveBeenCalled();
  });

  it("restarts a retained checkout countdown after background return", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const quote = { id: "q", expiresAt: "2026-09-12T00:10:00.000Z", serverTime: "2026-09-12T00:00:00.000Z" };
    const page = mountedPage(capturedPage!, { productCode:"serum", quote, quoteClock: createQuoteClock(quote.expiresAt, quote.serverTime), countdown: "" }, { requestEpoch: 0, mounted: true, visible: false, countdownTimer: null });
    page.load = vi.fn();

    page.onShow();
    expect(page.data.countdown).toBe("10:00");
    expect(page.countdownTimer).not.toBeNull();
    page.onHide();
    expect(page.countdownTimer).toBeNull();
    vi.setSystemTime(new Date("2026-09-12T00:11:00.000Z"));
    page.onShow();
    expect(page.data).toMatchObject({ countdown: "已过期", quoteExpired: true });
    expect(page.countdownTimer).toBeNull();
    vi.useRealTimers();
  });

  it("invalidates a retained quote when an edited address returns with a new version", async () => {
    const product = {
      id: "product-1", productId: "product-1", ...checkoutSelection.product, variants: [{...checkoutSku,id:"sku-1",availableQuantity:5,priceCents:26900}]
    };
    requestMock
      .mockResolvedValueOnce(product)
      .mockResolvedValueOnce({ enabled: true, addresses: [{ id: "address-1", version: 2, isDefault: true }] })
      .mockResolvedValueOnce({version:1,orderFlowEnabled:true,paymentAvailable:false,paymentOnboarding:"IN_PROGRESS",currency:"CNY",scope:"synthetic_nonproduction",isolatedMoneyOperationsAvailable:false,isolatedTransferAvailable:false,isolatedCreditCheckoutAvailable:false});
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, {
      productCode: "product-1", requestedSkuId: "sku-1", quantity: 1,
      selectedAddressId: "address-1", quote: { id: "quote-1", addressId: "address-1", addressVersion: 1, quantity: 1, item: { skuId: "sku-1" } },
      quoteClock: createQuoteClock("2026-09-12T01:00:00.000Z", "2026-09-12T00:00:00.000Z"), totalYuan: "269.00"
    }, { requestEpoch: 3, mounted: true, visible: true, countdownTimer: null });

    await page.load();

    expect(page.data).toMatchObject({ quote: null, quoteClock: null, totalYuan: "", selectedAddressId: "address-1" });
    expect(page.data.error).toBe("地址或商品已变化，请重新确认金额。");
  });

  it("retains a stale-order failure while clearing the unusable quote", async () => {
    requestMock.mockResolvedValueOnce({id:checkoutMemberId}).mockRejectedValueOnce({ code: "QUOTE_STALE" });
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, {
      ...checkoutSelection,quote: { ...checkoutItem,id: checkoutQuoteId, expiresAt: "2026-09-12T01:00:00.000Z", serverTime: "2026-09-12T00:00:00.000Z" },
      quoteClock: createQuoteClock("2026-09-12T01:00:00.000Z", "2026-09-12T00:00:00.000Z"), busy: false, loading: false, runtimeEnabled: true
    }, { requestEpoch: 4, mounted: true, visible: true, countdownTimer: null });
    page.load = vi.fn();

    await page.confirmOrder();

    expect(page.data.quote).toBeNull();
    expect(page.data.error).toBe("商品或价格有变化，请重新确认。");
    expect(page.load).toHaveBeenCalledTimes(1);
  });

  it("does not start a second order creation while the first submission is pending", async () => {
    let resolveCreate!: (value: unknown) => void;
    requestMock.mockResolvedValueOnce({id:checkoutMemberId})
      .mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, {
      ...checkoutSelection,quote: { ...checkoutItem,id: checkoutQuoteId, expiresAt: "2099-09-12T01:00:00.000Z", serverTime: "2099-09-12T00:00:00.000Z" },
      quoteClock: createQuoteClock("2099-09-12T01:00:00.000Z", "2099-09-12T00:00:00.000Z"), busy: false, loading: false, runtimeEnabled: true
    }, { requestEpoch: 5, mounted: true, visible: true, countdownTimer: null });

    const first = page.confirmOrder();
    await page.confirmOrder();
    await vi.waitFor(()=>expect(requestMock.mock.calls.filter(([options])=>options.method==="POST")).toHaveLength(1));
    resolveCreate({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",lines:[] });
    await first;
  });

  it("submits the sourced quote without waiting on client visit recovery", async () => {
    const source = { shareId: "a".repeat(32), visitKey: "synthetic-product-visit" };
    const quote = { ...checkoutItem,id: checkoutQuoteId, expiresAt: "2099-09-12T01:00:00.000Z", serverTime: "2099-09-12T00:00:00.000Z",
      subtotalCents: 1200, memberDiscountCents: 0, shippingCents: 0, totalCents: 1200, creditTenderCents: 0, cashPayableCents: 1200 };
    requestMock.mockResolvedValueOnce(quote).mockResolvedValueOnce({ id: checkoutMemberId })
      .mockResolvedValueOnce({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", lines: [] });
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, { loading: false, runtimeEnabled: true,
      ...checkoutSelection,addresses:[{id:"synthetic-address",version:1}],selectedAddressId:"synthetic-address" },
      { mounted: true, visible: true, sharingSource: source });

    await page.requestQuote();
    await page.confirmOrder();

    expect(flushVisitsMock).not.toHaveBeenCalled();
    const writes=requestMock.mock.calls.filter(([options])=>options.method==="POST").map(([options])=>options.data);
    expect(writes).toEqual([expect.objectContaining({sharingSource:source}),{quoteId:quote.id}]);
    page.onUnload();
  });

  it("unlocks a retained checkout after an in-flight request was interrupted by backgrounding", async () => {
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, {
      productCode:"serum", busy: true, navigating: true, quote: { id: "quote-1" },
      quoteClock: createQuoteClock("2099-09-12T01:00:00.000Z", "2099-09-12T00:00:00.000Z")
    }, { requestEpoch: 8, mounted: true, visible: false, countdownTimer: null });
    page.load = vi.fn();

    page.onShow();

    expect(page.data).toMatchObject({ busy: false, navigating: false });
    expect(page.load).toHaveBeenCalledTimes(1);
  });

  it("drops checkout bootstrap results that return after the page was hidden", async () => {
    const pending: Array<(value: unknown) => void> = [];
    requestMock.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, { productCode: "serum", loading: false, addresses: [], product: null }, {
      requestEpoch: 1, mounted: true, visible: true, countdownTimer: null
    });

    const load = page.load();
    await vi.waitFor(()=>expect(pending).toHaveLength(3));
    page.onHide();
    pending[0]!({ id: "product-1", variants: [] });
    pending[1]!({ enabled: true, addresses: [{ id: "private-address" }] });
    pending[2]!({ orderFlowEnabled: true });
    await load;

    expect(page.data.product).toBeNull();
    expect(page.data.addresses).toEqual([]);
  });

  it("drops a support poll that returns after the page was hidden and does not mark it read", async () => {
    let resolvePoll!: (value: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePoll = resolve; }));
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, loading: false, sending: false, conversation: { id: "c", status: "human_active" },
      messages: [{ id: "m-100", sequence: 100, senderType: "admin", body: "old" }], syncCursor: 100, maxSeenSequence: 100, readCursor: 100, atBottom: true
    }, { lifecycleEpoch: 1, pollInFlight: false, pollFailures: 0, pollTimer: null, inputRevision: 0, lastScrollTop: 0 });

    const pending = page.poll();
    page.onHide();
    resolvePoll({ messages: [{ id: "m-101", sequence: 101, senderType: "admin", body: "new" }], latestCursor: 101, conversation: page.data.conversation });
    await pending;

    expect(page.data.messages.map((item: any) => item.sequence)).toEqual([100]);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      path: "/v1/me/support/presence",
      method: "POST",
      data: { online: false, typing: false }
    }));
    expect(page.pollTimer).toBeNull();
  });

  it("keeps the member new-message notice across later empty polls while history is being read", async () => {
    requestMock
      .mockResolvedValueOnce({ messages: [{ id: "m-101", sequence: 101, senderType: "admin", body: "new" }], latestCursor: 101 })
      .mockResolvedValueOnce({ messages: [], latestCursor: 101 });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, loading: false, sending: false, conversation: { id: "c", status: "human_active" },
      messages: [{ id: "m-100", sequence: 100, senderType: "admin", body: "old" }], syncCursor: 100, maxSeenSequence: 100,
      readCursor: 100, atBottom: false, newMessagesBelow: false, anchor: ""
    }, { lifecycleEpoch: 1, pollInFlight: false, pollFailures: 0, pollTimer: null, inputRevision: 0, lastScrollTop: 50 });
    page.schedulePoll = vi.fn();
    page.markRead = vi.fn();

    await page.poll();
    expect(page.data.newMessagesBelow).toBe(true);
    expect(page.data.newMessagesBelowCount).toBe(1);
    const renderedMessages = page.data.messages;
    await page.poll();

    expect(page.data.newMessagesBelow).toBe(true);
    expect(page.data.newMessagesBelowCount).toBe(1);
    expect(page.data.anchor).toBe("");
    expect(page.data.messages).toBe(renderedMessages);
  });

  it("drops a user message acknowledgement that returns in another member session", async () => {
    let resolveSend!: (value: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSend = resolve; }));
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, loading: false, sending: false, input: "A 的私密消息",
      conversation: { id: "conversation-a", status: "human_active" }, messages: [], atBottom: true
    }, { lifecycleEpoch: 1, pollInFlight: false, pollFailures: 0, pollTimer: null, inputRevision: 0, lastScrollTop: 0 });
    page.load = vi.fn();

    const pending = page.send();
    page.onHide();
    session = "member-b";
    retainMemberSnapshotMock.mockReturnValue(false);
    page.onShow();
    page.updateInput({ detail: { value: "B 的新草稿" } });
    resolveSend({
      message: { id: "message-a", sequence: 3, senderType: "user", body: "A 的私密消息" },
      conversation: { id: "conversation-a", status: "human_active" }
    });
    await pending;

    expect(page.data.messages).toEqual([]);
    expect(page.data.input).toBe("B 的新草稿");
    expect(page.data.sending).toBe(false);
  });

  it("keeps the operator new-message notice across later empty polls while history is being read", async () => {
    const conversation = { id: "conversation-1", status: "human_active", version: 2 };
    requestMock
      .mockResolvedValueOnce({ messages: [{ id: "m-8", sequence: 8, senderType: "user", body: "new" }], latestCursor: 8, conversation })
      .mockResolvedValueOnce({ messages: [], latestCursor: 8, conversation });
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, {
      id: "conversation-1", pageAlive: true, visible: true, loading: false, busy: false, conversation,
      messages: [{ id: "m-7", sequence: 7, senderType: "user", body: "old" }], syncCursor: 7, maxSeenSequence: 7,
      readCursor: 7, atBottom: false, newMessagesBelow: false, newMessagesBelowCount: 0, anchor: ""
    }, { lifecycleEpoch: 2, pollInFlight: false, pollFailures: 0, pollTimer: null, inputRevision: 0, lastScrollTop: 50 });
    page.schedulePoll = vi.fn();
    page.markRead = vi.fn();

    await page.poll();
    expect(page.data.newMessagesBelow).toBe(true);
    expect(page.data.newMessagesBelowCount).toBe(1);
    const renderedMessages = page.data.messages;
    await page.poll();

    expect(page.data.newMessagesBelow).toBe(true);
    expect(page.data.newMessagesBelowCount).toBe(1);
    expect(page.data.anchor).toBe("");
    expect(page.data.messages).toBe(renderedMessages);
  });

  it("throttles member typing heartbeats and publishes an explicit stop on hide", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T03:00:00.000Z"));
    requestMock.mockResolvedValue({ accepted: true });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, composerFocused: true, conversation: { id: "conversation-1", status: "human_active", version: 2 },
      presence: { agentDisplayName: "小熹", operatorOnline: true, operatorTyping: false, memberOnline: true, memberTyping: false }, input: ""
    }, { lifecycleEpoch: 2, lastPresenceSentAt: 0, presenceTimer: null, pollTimer: null, mediaDownloads: [], uploadAttempt: 0, inputRevision: 0 });

    page.updateInput({ detail: { value: "第一字" } });
    page.updateInput({ detail: { value: "第一句话" } });
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ data: { online: true, typing: true } }));

    await vi.advanceTimersByTimeAsync(3_000);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ data: { online: true, typing: true } }));

    page.onHide();
    expect(requestMock).toHaveBeenCalledTimes(3);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ data: { online: false, typing: false } }));
    vi.useRealTimers();
  });

  it("does not claim that an empty member support thread is already waiting for a human", async () => {
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!);

    expect(page.headerPatch(null, page.data.presence)).toMatchObject({ statusLabel: "欢迎留言", statusTone: "neutral" });
  });

  it("allows an image or owned order to reopen a resolved member conversation", async () => {
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, { conversation: { id: "conversation-1", status: "resolved", version: 4 }, attachmentSheetOpen: false, sending: false, uploadBusy: false });

    page.openAttachmentSheet();

    expect(page.data.attachmentSheetOpen).toBe(true);
  });

  it("caps the compact member composer after four lines and shrinks again when edited", async () => {
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, { composerLineCount: 1, composerCapped: false });

    page.onComposerLineChange({ detail: { lineCount: 3 } });
    expect(page.data).toMatchObject({ composerLineCount: 3, composerCapped: false });

    page.onComposerLineChange({ detail: { lineCount: 4 } });
    expect(page.data).toMatchObject({ composerLineCount: 4, composerCapped: false });

    page.onComposerLineChange({ detail: { lineCount: 5 } });
    expect(page.data).toMatchObject({ composerLineCount: 5, composerCapped: true });

    page.onComposerLineChange({ detail: { lineCount: 2 } });
    expect(page.data).toMatchObject({ composerLineCount: 2, composerCapped: false });
  });

  it("activates member send only for trimmed, fully ready content", async () => {
    requestMock.mockResolvedValue({ accepted: true });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, { input: "", selectedImage: null, selectedOrder: null, composerSendEnabled: false });

    page.updateInput({ detail: { value: "   " } });
    expect(page.data.composerSendEnabled).toBe(false);

    page.updateInput({ detail: { value: "请帮我看看" } });
    expect(page.data.composerSendEnabled).toBe(true);

    page.setData({ selectedImage: { localPath: "/tmp/image.jpg", size: 12, mimeType: "image/jpeg", status: "failed", progress: 0, mediaId: "media", error: "失败" } });
    page.updateInput({ detail: { value: "正文仍保留" } });
    expect(page.data.composerSendEnabled).toBe(false);

    page.removeImage();
    expect(page.data.composerSendEnabled).toBe(true);
  });

  it("does not let the keyboard confirm bypass a failed-image draft", async () => {
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      input: "保留正文", sending: false, uploadBusy: false,
      selectedImage: { localPath: "/tmp/image.jpg", size: 12, mimeType: "image/jpeg", status: "failed", progress: 0, mediaId: "media-1", error: "上传失败" },
      selectedOrder: null
    });

    await page.send();

    expect(requestMock).not.toHaveBeenCalled();
    expect(page.data.input).toBe("保留正文");
  });

  it("returns the member composer to its default height after server-accepted send", async () => {
    requestMock.mockResolvedValueOnce({
      message: { id: "message-1", sequence: 1, senderType: "user", body: "发送后复位", contentType: "text", createdAt: "2026-09-12T03:00:00.000Z", attachments: [], orderCard: null, deliveryState: "server_accepted" },
      conversation: { id: "conversation-1", status: "human_active", version: 3 }
    });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, input: "发送后复位", composerSendEnabled: true, composerCapped: true, composerLineCount: 8,
      conversation: { id: "conversation-1", status: "human_active", version: 2 }, presence: {}, messages: [], maxSeenSequence: 0,
      selectedImage: null, selectedOrder: null, sending: false, uploadBusy: false
    }, { lifecycleEpoch: 1, inputRevision: 0, lastPresenceSentAt: 0 });
    page.publishPresence = vi.fn();
    page.append = vi.fn();
    page.markRead = vi.fn();
    page.startPolling = vi.fn();

    await page.send();

    expect(page.data).toMatchObject({ input: "", selectedImage: null, selectedOrder: null, composerSendEnabled: false, composerCapped: false, composerLineCount: 1, sending: false });
  });

  it("keeps the member text and image preview when a secure upload fails", async () => {
    requestMock.mockResolvedValueOnce({ mediaId: "00000000-0000-4000-8000-000000000001", url: "http://127.0.0.1/upload", method: "POST", fields: {} });
    uploadAuthorizedMock.mockRejectedValueOnce({ code: "NETWORK_ERROR" });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const image = { localPath: "/tmp/member-photo.jpg", size: 1024, mimeType: "image/jpeg", status: "ready", progress: 100, mediaId: "", error: "" };
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, input: "请看这张图片", uploadBusy: false, selectedImage: image,
      conversation: { id: "conversation-1", status: "human_active", version: 2 }
    }, { lifecycleEpoch: 3, uploadAttempt: 0, uploadAbort: null, mediaDownloads: [] });

    await page.uploadImage(image);

    expect(page.data.input).toBe("请看这张图片");
    expect(page.data.selectedImage).toMatchObject({ localPath: "/tmp/member-photo.jpg", status: "failed", mediaId: "00000000-0000-4000-8000-000000000001" });
    expect(page.data.uploadBusy).toBe(false);
    expect(page.data.error).toContain("正文仍保留");
  });

  it("aborts an in-flight member image upload on hide and leaves a retryable draft", async () => {
    let rejectUpload!: (error: unknown) => void;
    const abort = vi.fn(() => rejectUpload({ code: "UPLOAD_CANCELLED" }));
    requestMock.mockResolvedValue({ mediaId: "00000000-0000-4000-8000-000000000002", url: "http://127.0.0.1/upload", method: "POST", fields: {} });
    uploadAuthorizedMock.mockImplementationOnce((_path, _authorization, options) => {
      options.registerAbort(abort);
      return new Promise((_resolve, reject) => { rejectUpload = reject; });
    });
    await vi.importActual("../../apps/miniprogram/pages/support/index");
    const image = { localPath: "/tmp/member-photo.jpg", size: 1024, mimeType: "image/jpeg", status: "ready", progress: 100, mediaId: "", error: "" };
    const page = mountedPage(capturedPage!, {
      pageAlive: true, visible: true, input: "正文继续保留", uploadBusy: false, selectedImage: image,
      conversation: { id: "conversation-1", status: "human_active", version: 2 }
    }, { lifecycleEpoch: 3, uploadAttempt: 0, uploadAbort: null, mediaDownloads: [], pollTimer: null, presenceTimer: null, lastPresenceSentAt: 0 });

    const pending = page.uploadImage(image);
    await vi.waitFor(() => expect(page.data.uploadBusy).toBe(true));
    page.onHide();
    await pending;

    expect(abort).toHaveBeenCalledTimes(1);
    expect(page.data).toMatchObject({ uploadBusy: false, input: "正文继续保留" });
    expect(page.data.selectedImage).toMatchObject({ localPath: "/tmp/member-photo.jpg", status: "failed" });
    expect(page.data.error).toContain("刚才的图片上传已中断，图片和文字都已保留。");
  });

  it("publishes operator offline and stops typing when the assigned chat hides", async () => {
    requestMock.mockResolvedValue({ accepted: true });
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, {
      id: "conversation-1", pageAlive: true, visible: true, assignedToMe: true, input: "未发送草稿",
      conversation: { id: "conversation-1", status: "human_active", version: 2 }
    }, { lifecycleEpoch: 3, lastPresenceSentAt: 0, presenceTimer: null, pollTimer: null, mediaDownloads: [] });

    page.onHide();

    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
      path: "/v1/management/support/conversations/conversation-1/presence",
      data: { online: false, typing: false }
    }));
    expect(page.data.visible).toBe(false);
    expect(page.pollTimer).toBeNull();
  });

  it("caps and resets the operator text-only composer with the same native rules", async () => {
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, { input: "", composerSendEnabled: false, composerLineCount: 1, composerCapped: false, ...selectedOperatorQuestion() });

    page.updateInput({ detail: { value: "  " } });
    expect(page.data.composerSendEnabled).toBe(false);
    page.updateInput({ detail: { value: "人工回复" } });
    expect(page.data.composerSendEnabled).toBe(true);
    page.onComposerLineChange({ detail: { lineCount: 5 } });
    expect(page.data).toMatchObject({ composerLineCount: 5, composerCapped: true });
    page.onComposerLineChange({ detail: { lineCount: 1 } });
    expect(page.data).toMatchObject({ composerLineCount: 1, composerCapped: false });
  });

  it("publishes an operator stop before scrubbing a conversation lost to another assignee", async () => {
    const oldConversation = { id: "conversation-1", status: "human_active", version: 2 };
    const newConversation = { ...oldConversation, version: 3 };
    requestMock
      .mockResolvedValueOnce({ conversation: newConversation, assignedToMe: false, messages: [], latestCursor: 8, presence: {} })
      .mockResolvedValueOnce({ accepted: true });
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, {
      id: "conversation-1", pageAlive: true, visible: true, loading: false, busy: false, assignedToMe: true,
      conversation: oldConversation, messages: [], syncCursor: 8, maxSeenSequence: 8, readCursor: 8, atBottom: true
    }, { lifecycleEpoch: 2, pollInFlight: false, pollFailures: 0, pollTimer: null, lastPresenceSentAt: 0, presenceTimer: null, mediaDownloads: [], inputRevision: 0 });
    page.schedulePoll = vi.fn();
    page.markRead = vi.fn();

    await page.poll();

    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
      path: "/v1/management/support/conversations/conversation-1/presence",
      data: { online: false, typing: false }
    }));
    expect(page.data.assignedToMe).toBe(false);
  });

  it("keeps an operator draft and exposes retry when the server does not accept the reply", async () => {
    requestMock.mockRejectedValue({ code: "NETWORK_ERROR" });
    await vi.importActual("../../apps/miniprogram/pages/management-support-chat/index");
    const page = mountedPage(capturedPage!, {
      id: "conversation-1", pageAlive: true, visible: true, assignedToMe: true, canReply: true, busy: false,
      input: "我来帮你核对", conversation: { id: "conversation-1", status: "human_active", version: 2 }, ...selectedOperatorQuestion()
    }, { lifecycleEpoch: 4, inputRevision: 0, lastPresenceSentAt: 0 });

    await page.send();

    expect(page.data.input).toBe("我来帮你核对");
    expect(page.data.pendingMessage).toMatchObject({ body: "我来帮你核对", deliveryLabel: "结果待核对" });
    expect(page.data.sendAttempt).toMatchObject({ body: "我来帮你核对", replyToMessageId: "confirmed-user-question", expectedHumanRequestGeneration: 1, contextVersion: 0 });
    expect(page.data.error).toContain("回复是否发送成功还未确认，文字和回复对象已保留");
    expect(page.data.busy).toBe(false);
  });

  it("keeps product fields on background refresh and blocks save on a remote revision conflict", async () => {
    const base = {
      id: "product-1", productId: "product-1", code: "serum", name: "服务端名称", subtitle: "服务端副标题", description: "说明", image: "/image.jpg",
      sourceKind: "admin", qualificationStatus: "eligible", publicationStatus: "draft", version: 1, currency: "CNY", price: 26900,
      stockOnHand: 2, inStock: true, purchaseEnabled: false, sellability: "browse_only",
      variants: [{ id: "sku-1", code: "SERUM_30", label: "30ml", currency: "CNY", priceCents: 26900, priceVersion: 1, stockOnHand: 2, availableQuantity: 2, inventoryVersion: 1, inStock: true, purchaseEnabled: false, active: true, version: 1 }]
    };
    requestMock.mockResolvedValueOnce({ ...base, version: 2, name: "远端新名称", variants: [{ ...base.variants[0], version: 2, priceVersion: 2 }] });
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const page = mountedPage(capturedPage!, {
      id: "product-1", product: base, loading: false, dirty: true, name: "本地未保存名称", code: base.code, subtitle: base.subtitle,
      description: base.description, imagePath: base.image, skuCode: "SERUM_30", skuLabel: "30ml", priceYuan: "269.00",
      baseRevision: productEditableRevision(base), conflict: false, canSaveDraft: true
    }, { dirty: true, lifecycleEpoch: 1, visible: true });

    await page.load("refresh");

    expect(page.data.name).toBe("本地未保存名称");
    expect(page.data).toMatchObject({ dirty: true, conflict: true, canSaveDraft: false });
  });

  it("fetches the latest product revision after a save conflict without erasing the draft", async () => {
    const base = {
      id: "product-1", productId: "product-1", code: "serum", name: "服务端名称", subtitle: "服务端副标题", description: "说明", image: "/image.jpg",
      sourceKind: "admin", qualificationStatus: "eligible", publicationStatus: "draft", version: 1, currency: "CNY", price: 26900,
      stockOnHand: 2, inStock: true, purchaseEnabled: false, sellability: "browse_only",
      variants: [{ id: "sku-1", code: "SERUM_30", label: "30ml", currency: "CNY", priceCents: 26900, priceVersion: 1, stockOnHand: 2, availableQuantity: 2, inventoryVersion: 1, inStock: true, purchaseEnabled: false, active: true, version: 1 }]
    };
    const latest = { ...base, version: 2, name: "远端第二版", variants: [{ ...base.variants[0], version: 2, priceVersion: 2 }] };
    requestMock.mockRejectedValueOnce({ status: 409, code: "VERSION_CONFLICT" }).mockResolvedValueOnce(latest);
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const page = mountedPage(capturedPage!, {
      id: "product-1", product: base, loading: false, dirty: true, canProduct: true, name: "本地未保存名称", code: base.code,
      subtitle: base.subtitle, description: base.description, imagePath: base.image, skuCode: "SERUM_30", skuLabel: "30ml", priceYuan: "269.00",
      baseRevision: productEditableRevision(base), conflict: false, canSaveDraft: true
    }, { dirty: true, lifecycleEpoch: 2, visible: true });

    await page.save();

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock.mock.calls[0]?.[0]?.data).not.toHaveProperty("imagePath");
    expect(page.data.product.version).toBe(2);
    expect(page.data.name).toBe("本地未保存名称");
    expect(page.data).toMatchObject({ dirty: true, conflict: true, canSaveDraft: false, saving: false });
    expect(page.data.error).toContain("商品刚被更新过。请先选择保留当前草稿，或加载最新内容。");
  });

  it("drops a product save response after the editor changed sessions", async () => {
    const base = {
      id: "product-1", productId: "product-1", code: "serum", name: "A 的商品", subtitle: "副标题", description: "说明", image: "/image.jpg",
      sourceKind: "admin", qualificationStatus: "eligible", publicationStatus: "draft", version: 1, currency: "CNY", price: 26900,
      stockOnHand: 2, inStock: true, purchaseEnabled: false, sellability: "browse_only",
      variants: [{ id: "sku-1", code: "SERUM_30", label: "30ml", currency: "CNY", priceCents: 26900, priceVersion: 1, stockOnHand: 2, availableQuantity: 2, inventoryVersion: 1, inStock: true, purchaseEnabled: false, active: true, version: 1 }]
    };
    let resolveSave!: (value: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const page = mountedPage(capturedPage!, {
      id: "product-1", product: base, loading: false, dirty: true, canProduct: true, name: "A 未保存名称", code: base.code,
      subtitle: base.subtitle, description: base.description, imagePath: base.image, skuCode: "SERUM_30", skuLabel: "30ml", priceYuan: "269.00",
      baseRevision: productEditableRevision(base), conflict: false, canSaveDraft: true
    }, { dirty: true, lifecycleEpoch: 6, visible: true });

    const pending = page.save();
    page.onHide();
    session = "operator-b";
    page.clearSensitiveDraft();
    page.visible = true;
    resolveSave({ ...base, version: 2, name: "A 已保存商品" });
    await pending;

    expect(page.data.product).toBeNull();
    expect(page.data.name).toBe("");
    expect(page.data.saving).toBe(false);
  });

  it("keeps a dirty product draft visible after an ordinary save failure", async () => {
    const base = {
      id: "product-1", productId: "product-1", code: "serum", name: "服务端名称", subtitle: "副标题", description: "说明", image: "/image.jpg",
      sourceKind: "admin", qualificationStatus: "eligible", publicationStatus: "draft", version: 1, currency: "CNY", price: 26900,
      stockOnHand: 2, inStock: true, purchaseEnabled: false, sellability: "browse_only",
      variants: [{ id: "sku-1", code: "SERUM_30", label: "30ml", currency: "CNY", priceCents: 26900, priceVersion: 1, stockOnHand: 2, availableQuantity: 2, inventoryVersion: 1, inStock: true, purchaseEnabled: false, active: true, version: 1 }]
    };
    requestMock.mockRejectedValueOnce({ title: "本地网络失败" });
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const page = mountedPage(capturedPage!, {
      id: "product-1", product: base, loading: false, dirty: true, canProduct: true, name: "未保存名称", code: base.code,
      subtitle: base.subtitle, description: base.description, imagePath: base.image, skuCode: "SERUM_30", skuLabel: "30ml", priceYuan: "269.00",
      baseRevision: productEditableRevision(base), conflict: false, canSaveDraft: true
    }, { dirty: true, lifecycleEpoch: 3, visible: true });

    await page.save();

    expect(page.data.name).toBe("未保存名称");
    expect(page.data).toMatchObject({ dirty: true, saving: false, error: "本地网络失败" });
  });

  it("adopts an inventory result without erasing unrelated dirty product fields", async () => {
    const base = {
      id: "product-1", productId: "product-1", code: "serum", name: "服务端名称", subtitle: "副标题", description: "说明", image: "/image.jpg",
      sourceKind: "admin", qualificationStatus: "eligible", publicationStatus: "draft", version: 1, currency: "CNY", price: 26900,
      stockOnHand: 2, inStock: true, purchaseEnabled: false, sellability: "browse_only",
      variants: [{ id: "sku-1", code: "SERUM_30", label: "30ml", currency: "CNY", priceCents: 26900, priceVersion: 1, stockOnHand: 2, availableQuantity: 2, inventoryVersion: 1, inStock: true, purchaseEnabled: false, active: true, version: 1 }]
    };
    const adjusted = { ...base, stockOnHand: 3, variants: [{ ...base.variants[0], stockOnHand: 3, availableQuantity: 3, inventoryVersion: 2 }] };
    requestMock.mockResolvedValueOnce({}).mockResolvedValueOnce(adjusted);
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const page = mountedPage(capturedPage!, {
      id: "product-1", product: base, loading: false, dirty: true, canInventory: true, name: base.name, code: base.code,
      subtitle: "未保存副标题", description: base.description, imagePath: base.image, skuCode: "SERUM_30", skuLabel: "30ml", priceYuan: "269.00",
      baseRevision: productEditableRevision(base), conflict: false, canSaveDraft: true, stockDelta: "1", stockReason: "本地验收"
    }, { dirty: true, lifecycleEpoch: 4, visible: true });

    await page.inventory();

    expect(page.data.subtitle).toBe("未保存副标题");
    expect(page.data.product.variants[0].inventoryVersion).toBe(2);
    expect(page.data).toMatchObject({ dirty: true, saving: false, stockDelta: "", stockReason: "" });
  });
});

it.each([401,403])('revokes product editing and clears sensitive fields after a %i detail response',async status=>{
  await vi.importActual("../../apps/miniprogram/pages/management-product/index");
  const page=mountedPage(capturedPage!,{id:"prior",dirty:true,product:{productId:"prior"},
    name:"operator draft",stockReason:"not public",canProduct:true,canInventory:true,canQualify:true},
    {visible:true,lifecycleEpoch:1,dirty:true});
  requestMock.mockRejectedValueOnce({status});
  await page.load();
  expect(page.data).toMatchObject({product:null,name:"",id:"prior",stockReason:"",canProduct:false,
    canInventory:false,canQualify:false,loading:false,dirty:false,accessPending:true});
  expect(page.data.error).toBe(status===401 ? "登录状态已变化，请重新登录。" : "当前账号没有商品管理权限。");
  await page.save();await page.inventory();
  expect(requestMock).toHaveBeenCalledTimes(1);
});

it('hides the same owner draft while authority is unresolved, without losing it to a temporary outage',async()=>{
  await vi.importActual("../../apps/miniprogram/pages/management-product/index");
  const page=mountedPage(capturedPage!,{id:"prior",dirty:true,name:"local only",canProduct:true},{dirty:true});
  requestMock.mockRejectedValueOnce({status:503});
  const pending=page.onShow();
  expect(page.data).toMatchObject({loading:true,accessPending:true,canProduct:false});
  await pending;
  expect(page.data).toMatchObject({loading:false,accessPending:true,dirty:true,name:"local only",canProduct:false});
  expect(page.data.error).toBeTruthy();
  page.onHide();
  page.retryRead();
  expect(requestMock).toHaveBeenCalledTimes(1);
});

describe("商品编辑冲突时的草稿保护", () => {
  const modal = () => (globalThis as any).wx.showModal;
  async function editor() {
    await vi.importActual("../../apps/miniprogram/pages/management-product/index");
    const product = {
      productId: "serum", version: 2, name: "最新商品名称", code: "serum", subtitle: "", description: "", image: "",
      variants: [{ id: "sku", version: 2, priceVersion: 2, priceCents: 29800, code: "serum-100", label: "100 mL" }]
    };
    return mountedPage(capturedPage!, {
      id: product.productId, product, canProduct: true, loading: false, accessPending: false,
      authority: { version: 1, managementAvailable: true, capabilities: ["commerce.product.manage"] },
      baseRevision: "serum:1:sku:1:1", dirty: true, name: "未保存名称", priceYuan: "100.00",
      conflict: true, canSaveDraft: false, error: "商品已更新"
    }, { dirty: true, lifecycleEpoch: 1, visible: true });
  }

  it("同一处冲突只弹一次，确认后才替换为已核实的商品及规格，不写入服务端", async () => {
    const page = await editor();
    modal().mockResolvedValueOnce({ confirm: true });
    const pending = page.loadRemoteDraft();
    await page.loadRemoteDraft();
    await pending;
    expect(modal()).toHaveBeenCalledTimes(1);
    expect(modal()).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("未保存的修改将无法恢复"), confirmText: "放弃草稿", cancelText: "取消"
    }));
    expect(page.data).toMatchObject({ dirty: false, conflict: false, canSaveDraft: true, name: "最新商品名称",
      priceYuan: "298.00", skuLabel: "100 mL", baseRevision: "serum:2:sku:2:2", error: "" });
    expect((globalThis as any).wx.disableAlertBeforeUnload).toHaveBeenCalledTimes(1);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("取消、系统弹窗失败后仍能保留本地修改，不重复弹窗", async () => {
    const page = await editor();
    modal().mockResolvedValueOnce({ confirm: false }).mockRejectedValueOnce(new Error("interrupted"));
    await page.loadRemoteDraft();
    await page.loadRemoteDraft();
    expect(modal()).toHaveBeenCalledTimes(2);
    expect(page.data).toMatchObject({ dirty: true, name: "未保存名称", conflict: true, canSaveDraft: false });
    page.keepLocalDraft();
    expect(page.data).toMatchObject({ dirty: true, name: "未保存名称", conflict: false, canSaveDraft: true, error: "" });
    expect((globalThis as any).wx.disableAlertBeforeUnload).not.toHaveBeenCalled();
  });

  it.each([
    "页面隐藏", "页面卸载", "会话切换", "身份上下文重建", "权限撤回", "权限核验中", "页面商品变更",
    "远端版本变更", "规格价格版本变更", "本地基线变更", "编辑后改回", "编辑值变更", "请求未完成"
  ])("确认返回时已发生%s，不覆盖当前内容", async reason => {
    const page = await editor();
    const { invalidateCommerceRecoveryContext } = await import("../../apps/miniprogram/services/commerce-command-store");
    modal().mockResolvedValueOnce({ confirm: true });
    const pending = page.loadRemoteDraft();
    switch (reason) {
      case "页面隐藏": page.onHide(); page.visible = true; break;
      case "页面卸载": page.onUnload(); break;
      case "会话切换": session = "member-b"; break;
      case "身份上下文重建": invalidateCommerceRecoveryContext(); break;
      case "权限撤回": page.data.authority.capabilities = []; break;
      case "权限核验中": page.data.accessPending = true; break;
      case "页面商品变更": page.data.id = "other"; break;
      case "远端版本变更": page.data.product.version++; break;
      case "规格价格版本变更": page.data.product.variants[0].priceVersion++; break;
      case "本地基线变更": page.data.baseRevision = "different"; break;
      case "编辑后改回": page.mark({ name: "新名字" }); page.mark({ name: "未保存名称" }); break;
      case "编辑值变更": page.data.priceYuan = "123.00"; break;
      case "请求未完成": page.data.refreshing = true; break;
    }
    const snapshot = structuredClone(page.data);
    await pending;
    expect(modal()).toHaveBeenCalledTimes(1);
    if (reason === "会话切换" || reason === "身份上下文重建") {
      expect(page.data).toMatchObject({product:null,authority:null,accessPending:true,dirty:false,name:"",canProduct:false});
      expect(page.dirty).toBe(false);
    } else {
      expect(page.data).toEqual(snapshot);
      expect(page.dirty).toBe(true);
    }
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("写入冲突后最新版本拉取失败，不把旧资料作为最新版提供", async () => {
    const page = await editor();
    page.setData({ conflict: false, canSaveDraft: true });
    requestMock.mockRejectedValueOnce({ status: 409, code: "CATALOG_VERSION_CONFLICT" }).mockRejectedValueOnce({ status: 503 });
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(page.data).toMatchObject({ latestUnavailable: true, conflict: true, dirty: true, canSaveDraft: false,
      name: "未保存名称", error: "未能读取最新商品，草稿已保留。" });
    page.keepLocalDraft();
    await page.loadRemoteDraft();
    expect(modal()).not.toHaveBeenCalled();
    expect(page.data).toMatchObject({ conflict: true, dirty: true, canSaveDraft: false, name: "未保存名称" });
    requestMock.mockResolvedValueOnce({ ...page.data.product, name: "新一版", version: 3 });
    await page.load("refresh");
    expect(page.data).toMatchObject({ latestUnavailable: false, dirty: true, name: "未保存名称" });
    modal().mockResolvedValueOnce({ confirm: true });
    await page.loadRemoteDraft();
    expect(page.data).toMatchObject({ conflict: false, dirty: false, name: "新一版" });
  });

  async function editable() {
    const page = await editor();
    page.setData({ conflict: false, canSaveDraft: true, error: "", baseRevision: productEditableRevision(page.data.product),
      code: "serum", skuLabel: "100 mL", skuCode: "serum-100", canQualify: true, canInventory: true,
      qualificationReason: "已核验", qualificationEvidence: "登记一", publicationReason: "上架原因", stockDelta: "2", stockReason: "补货" });
    return page;
  }

  it.each(["load", "save", "publication", "qualify", "inventory"])("商品页 %s 前切号不发送上位操作者的资料", async operation => {
    const page = await editable();
    session = "other-user";
    if (operation === "publication" || operation === "qualify") {
      await page[operation]({ currentTarget: { dataset: { action: "publish", status: "eligible" } } });
    } else await page[operation]();
    expect(requestMock).not.toHaveBeenCalled();
    expect(page.data.error).toBe("登录状态已变化，请重新核验。");
    expect(page.data).toMatchObject({ product:null, authority:null, name:"", accessPending:true, saving:false, loading:false,
      qualificationEvidence:"", stockReason:"", canProduct:false, canQualify:false, canInventory:false });
  });

  it.each(["load", "save", "publication", "qualify", "inventory"])("商品页 %s 回调前 AUTH_REVOKED 清空凭据，必须收起当前草稿", async operation => {
    const page = await editable();
    requestMock.mockImplementationOnce(async () => {
      session = "";
      throw {status:401,code:"AUTH_REVOKED"};
    });
    if (operation === "publication" || operation === "qualify") {
      await page[operation]({ currentTarget: { dataset: { action: "publish", status: "eligible" } } });
    } else await page[operation]();
    expect(requestMock).toHaveBeenCalledTimes(1);
    page.nameChange({detail:{value:"迟到的原昵称"}});
    page.stockReasonChange({detail:{value:"迟到的原操作"}});
    expect(page.data).toMatchObject({ product:null, authority:null, name:"", dirty:false, loading:false, saving:false,
      refreshing:false, accessPending:true, qualificationEvidence:"", publicationReason:"", stockReason:"" });
    expect(page.data.error).toBe("登录状态已变化，请重新登录。");
  });

  it("商品页凭据文本相同但身份上下文变化，不能沿用旧权限", async () => {
    const page = await editable();
    const { invalidateCommerceRecoveryContext } = await import("../../apps/miniprogram/services/commerce-command-store");
    invalidateCommerceRecoveryContext();
    await page.save();
    expect(requestMock).not.toHaveBeenCalled();
    expect(page.data).toMatchObject({ product:null, accessPending:true, dirty:false, canProduct:false });
  });

  it("上一会话被撤销的迟到回执不能擦掉重新核权后的另一份草稿", async () => {
    const page = await editable();
    let rejectOld!: (e:unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const original = page.save();
    const updated = {...page.data.product,version:4,name:"新会话商品"};
    page.onHide();
    session = "other-user";
    requestMock.mockResolvedValueOnce({version:1,managementAvailable:true,capabilities:["commerce.product.manage"]});
    requestMock.mockResolvedValueOnce(updated);
    await page.onShow();
    page.nameChange({detail:{value:"新会话未保存名称"}});
    const snapshot = structuredClone(page.data);
    rejectOld({status:401,code:"AUTH_REVOKED"});
    await original;
    expect(page.data).toEqual(snapshot);
    expect(page.data).toMatchObject({name:"新会话未保存名称",product:{version:4},dirty:true,canProduct:true,accessPending:false});
  });

  function delayedReply() {
    let finish!: (result: unknown) => void;
    requestMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    return (result: unknown) => finish(result);
  }

  it.each(["新建", "维护"])("%s时保留在途输入，接续已保存的版本和价格，下一次只更新原商品", async mode => {
    const page = await editable();
    const saved = { ...page.data.product, name: "第一次提交", version: 3 };
    if (mode === "新建") page.setData({ product: null, id: "", baseRevision: "" });
    const finish = delayedReply();
    const pending = page.save();
    expect(page.data.saving).toBe(true);
    page.nameChange({detail:{value:"后续名称"}});
    page.priceChange({detail:{value:"129.00"}});
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock.mock.calls[0]?.[0].data).toMatchObject({ name: "未保存名称", sku: {priceCents:10000} });
    finish(saved);
    await pending;
    expect(page.data).toMatchObject({ name:"后续名称", priceYuan:"129.00", id:"serum", saving:false, dirty:true,
      baseRevision:"serum:3:sku:2:2", product:{version:3, name:"第一次提交"} });
    expect((globalThis as any).wx.disableAlertBeforeUnload).not.toHaveBeenCalled();
    requestMock.mockResolvedValueOnce({ ...saved, version: 4, name: "后续名称" });
    await page.save();
    expect(requestMock.mock.calls[1]?.[0]).toMatchObject({ method:"PUT", data:{ expectedVersion:3, name:"后续名称", sku:{priceCents:12900} } });
    expect(page.data).toMatchObject({dirty:false, saving:false, product:{version:4}});
  });

  it("资质与上下架请求成功只清空当次已提交且未再改动的字段", async () => {
    const page = await editable();
    const qualify = delayedReply();
    const first = page.qualify({currentTarget:{dataset:{status:"eligible"}}});
    page.qualificationReasonChange({detail:{value:"后续核对"}});
    page.qualificationEvidenceChange({detail:{value:"登记二"}});
    qualify({...page.data.product, version:3});
    await first;
    expect(requestMock.mock.calls[0]?.[0].data).toMatchObject({reason:"已核验",evidenceRef:"登记一"});
    expect(page.data).toMatchObject({ qualificationReason:"后续核对", qualificationEvidence:"登记二" });
    const publish = delayedReply();
    const second = page.publication({currentTarget:{dataset:{action:"publish"}}});
    page.publicationReasonChange({detail:{value:"后续操作"}});
    publish({...page.data.product, version:4});
    await second;
    expect(requestMock.mock.calls[1]?.[0].data).toMatchObject({reason:"上架原因",expectedVersion:3});
    expect(page.data).toMatchObject({publicationReason:"后续操作",dirty:true,name:"未保存名称"});
    requestMock.mockResolvedValueOnce({...page.data.product, version:5});
    await page.qualify({currentTarget:{dataset:{status:"blocked"}}});
    expect(page.data).toMatchObject({qualificationReason:"",qualificationEvidence:"",publicationReason:"后续操作"});
  });

  it("库存写入后保留新数量和原因，重读发现并发商品更新时不绕过冲突", async () => {
    const page = await editable();
    const finish = delayedReply();
    requestMock.mockResolvedValueOnce({ ...page.data.product, version: 3, name:"另一位操作者更新" });
    const pending = page.inventory();
    page.stockReasonChange({detail:{value:"新原因"}});
    page.stockDeltaChange({detail:{value:"4"}});
    finish({adjustmentId:"stock"});
    await pending;
    expect(requestMock.mock.calls[0]?.[0].data).toMatchObject({delta:2, reason:"补货"});
    expect(page.data).toMatchObject({stockDelta:"4",stockReason:"新原因",conflict:true,canSaveDraft:false,name:"未保存名称"});
  });

  it("商品冲突未处理时不能从资质、上下架或库存调整绕过，明确保留后才能提交",async()=>{
    const page = await editable();
    page.setData({conflict:true,canSaveDraft:false});
    await page.save();
    await page.qualify({currentTarget:{dataset:{status:"eligible"}}});
    await page.publication({currentTarget:{dataset:{action:"publish"}}});
    await page.inventory();
    expect(requestMock).not.toHaveBeenCalled();
    page.keepLocalDraft();
    requestMock.mockResolvedValueOnce({...page.data.product,version:3});
    await page.publication({currentTarget:{dataset:{action:"publish"}}});
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(page.data).toMatchObject({publicationReason:"",dirty:true,conflict:false});
  });

  it("重复商品编码不能发起第二次创建，改为新编码后允许本人重新保存", async () => {
    const page = await editable();
    const created = { ...page.data.product, productId: "new-product", code: "different" };
    page.setData({ product:null, id:"", baseRevision:"" });
    requestMock.mockRejectedValueOnce({ status:409, code:"IDEMPOTENCY_CONFLICT" });
    await page.save();
    expect(page.data).toMatchObject({ dirty:true, name:"未保存名称", createCodeTaken:true, conflict:false, canSaveDraft:true, product:null });
    await page.save();
    page.codeChange({detail:{value:" SERUM "}});
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(1);
    page.codeChange({detail:{value:"different"}});
    requestMock.mockResolvedValueOnce(created);
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock.mock.calls[1]?.[0]).toMatchObject({method:"POST",data:{code:"different"}});
    expect(page.data).toMatchObject({ id:"new-product", createCodeTaken:false,dirty:false,conflict:false });
  });

  it.each([true,false])("普通 409 保留可编辑资料，不显示版本选择，创建模式 %s", async creating => {
    const page = await editable();
    if (creating) page.setData({ product:null, id:"", baseRevision:"" });
    requestMock.mockRejectedValueOnce({status:409,code:"CATALOG_ACTIVE_SKU_REQUIRED"});
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(page.data).toMatchObject({ conflict:false, name:"未保存名称", dirty:true, saving:false, canSaveDraft:true });
    expect(page.data.error).toBeTruthy();
  });

  it.each([2,3])("同一账号编辑被拒后只为真实版本变更提供冲突选择，本次版本 %i",async version=>{
    const page = await editable();
    requestMock.mockRejectedValueOnce({status:409,code:"IDEMPOTENCY_CONFLICT"}).mockResolvedValueOnce({...page.data.product,version});
    await page.save();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(page.data).toMatchObject({dirty:true, conflict:version===3,canSaveDraft:version===2,name:"未保存名称"});
  });
});
