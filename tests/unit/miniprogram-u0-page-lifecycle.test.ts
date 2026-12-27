import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQuoteClock } from "../../apps/miniprogram/services/checkout-state";
import { productEditableRevision } from "../../apps/miniprogram/services/product-draft-state";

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
    const page = mountedPage(capturedPage!, { closedRights: true }, { mediaDownloads: [] });
    page.downloadMedia([{ id: "message", attachments: [{ id: "image", previewPath: "/v1/me/support/media/owned" }] }]);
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
      id: "product-1", productId: "product-1", variants: [{ id: "sku-1", active: true, availableQuantity: 5, priceCents: 26900 }]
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
      quote: { id: checkoutQuoteId, expiresAt: "2026-09-12T01:00:00.000Z", serverTime: "2026-09-12T00:00:00.000Z" },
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
      quote: { id: checkoutQuoteId, expiresAt: "2099-09-12T01:00:00.000Z", serverTime: "2099-09-12T00:00:00.000Z" },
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
    const quote = { id: checkoutQuoteId, expiresAt: "2099-09-12T01:00:00.000Z", serverTime: "2099-09-12T00:00:00.000Z",
      subtotalCents: 1200, memberDiscountCents: 0, shippingCents: 0, totalCents: 1200, creditTenderCents: 0, cashPayableCents: 1200 };
    requestMock.mockResolvedValueOnce(quote).mockResolvedValueOnce({ id: checkoutMemberId })
      .mockResolvedValueOnce({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", lines: [] });
    await vi.importActual("../../apps/miniprogram/pages/checkout/index");
    const page = mountedPage(capturedPage!, { loading: false, runtimeEnabled: true,
      selectedSku: {id:"synthetic-sku",priceCents:1200},addresses:[{id:"synthetic-address",version:1}],selectedAddressId:"synthetic-address" },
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
