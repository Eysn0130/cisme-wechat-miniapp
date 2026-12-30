import {nativePageTemplate} from "../helpers/native-page-template";
import { nativeCatalogImage } from "../../apps/miniprogram/services/catalog";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

async function sources(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  const chunks: string[] = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) chunks.push(await sources(path));
    else if (/\.(ts|wxml|wxss|json)$/.test(entry.name)) chunks.push(await readFile(path, "utf8"));
  }
  return chunks.join("\n");
}

async function pageStyles(directory: string): Promise<Array<{ path: string; source: string }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const styles: Array<{ path: string; source: string }> = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) styles.push(...await pageStyles(path));
    else if (entry.name.endsWith(".wxss")) styles.push({ path, source: await readFile(path, "utf8") });
  }
  return styles;
}

async function pageMarkup(directory: string): Promise<Array<{ path: string; source: string }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const markup: Array<{ path: string; source: string }> = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) markup.push(...await pageMarkup(path));
    else if (entry.name.endsWith(".wxml")) markup.push({ path, source: await readFile(path, "utf8") });
  }
  return markup;
}

// Detect property access, including optional/computed access, without treating
// a sentence ending in "document." as a browser DOM dependency.
const browserGlobalAccess = /\b(?:window|document)\s*(?:(?:\?\.)?\s*\[|(?:\?\.|\.)\s*[A-Za-z_$])/;

function buttonStartTags(source: string): string[] {
  return [...source.matchAll(/<button\b(?:[^>"']|"[^"]*"|'[^']*')*>/g)].map((match) => match[0]!);
}

function attributeValue(tag: string, name: string): string | null | undefined {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}(?:\\s*=\\s*"([^"]*)")?(?=\\s|/?>)`));
  if (!match) return undefined;
  return match[1] ?? null;
}

describe("native mini program boundary", () => {
  it("applies native keyboard behavior to text fields and their enclosing pages or components", async () => {
    const root = resolve("apps/miniprogram");
    const inputTag = /<(?:input|textarea)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;
    const markup = (await Promise.all(["pages", "components"].map(dir => pageMarkup(resolve(root, dir))))).flat();
    for (const { path, source } of markup) {
      const inputs = source.match(inputTag) ?? [];
      if (!inputs.length) continue;
      expect(source, path).toContain('capture-bind:tap="dismissNativeKeyboardOnTap"');
      for (const input of inputs) {
        expect(attributeValue(input, "data-keyboard-field"), path).toBe("input");
        expect(attributeValue(input, "hold-keyboard"), path).toBe("{{false}}");
        expect(attributeValue(input, "focus"), path).not.toBe("{{true}}");
        if (input.startsWith("<textarea")) {
          expect(attributeValue(input, "show-confirm-bar"), path).toBe("{{false}}");
          expect(attributeValue(input, "confirm-type"), path).toBe("return");
        }
      }
    }
  });
  it("keeps internal pricing rule identifiers out of the buyer checkout surface", async () => {
    const checkout = await readFile(resolve("apps/miniprogram/pages/checkout/index.wxml"), "utf8");
    expect(checkout).not.toContain("quote.pricingRuleVersion");
    expect(checkout).toContain("金额已过期，请重新确认。");
    expect(checkout).toContain('bindtap="refreshQuote"');
  });

  it("contains no React DOM, browser globals or deferred social routes", async () => {
    const source = await sources(resolve("apps/miniprogram"));
    for (const forbidden of ["react-dom", "localStorage", "pages/growth", "pages/messages", "pages/comments", "pages/search", "pages/cart", "pages/coupons"]) expect(source).not.toContain(forbidden);
    expect(source).not.toMatch(browserGlobalAccess);
    expect(source).toContain("wx.chooseMedia");
    expect(source).toContain("wx.uploadFile");
    expect(source).toContain("wx.login");
  });

  it("rejects actual browser global access rather than legal-document prose", () => {
    for (const forbidden of ["document.createElement('div')", "window.location", "document . body", "window?.location", "document['body']", 'window?.["location"]']) expect(forbidden).toMatch(browserGlobalAccess);
    expect("Never parse HTML supplied by a document. */").not.toMatch(browserGlobalAccess);
  });

  it("does not reference packaged WebP assets that can disappear on physical devices", async () => {
    const source = await sources(resolve("apps/miniprogram"));
    const legacyInputs = [...source.matchAll(/["'](\/assets\/[^"']+\.webp)["']/g)].map(match => match[1]!);
    for (const input of legacyInputs) {
      // Legacy catalog inputs must resolve to a packaged non-WebP output.
      const output = nativeCatalogImage(input);
      expect(output).not.toMatch(/\.webp$/);
      await expect(readFile(resolve("apps/miniprogram", output.slice(1)))).resolves.toBeDefined();
    }
  });

  it("keeps page WXSS free of structural and pseudo-element selectors", async () => {
    const styles = await pageStyles(resolve("apps/miniprogram/pages"));
    const unsupported = /(?:\s[>+~]\s|:(?:first|last|nth-[a-z-]+|not)\s*\(|::(?:before|after)\b|\[[^\]]+\])/g;
    const findings = styles.flatMap(({ path, source }) => [...source.matchAll(/([^{}]+)\{/g)]
      .flatMap((selectorMatch) => [...selectorMatch[1]!.matchAll(unsupported)].map((match) => `${path}:${match[0].trim()}`)));
    expect(findings).toEqual([]);
  });

  it("keeps native typography and hit targets on the frozen legibility tokens", async () => {
    const appStyle = await readFile(resolve("apps/miniprogram/app.wxss"), "utf8");
    for (const token of [
      "--cisme-text-micro: .6875rem",
      "--cisme-text-small: .75rem",
      "--cisme-text-body: .875rem",
      "--cisme-text-action: 1rem",
      "--cisme-hit-target: 44px"
    ]) expect(appStyle).toContain(token);
    expect(appStyle).toMatch(/min-height:\s*var\(--cisme-hit-target\)/);

    const styles = await pageStyles(resolve("apps/miniprogram/pages"));
    const undersized = styles.flatMap(({ path, source }) => [
      ...[...source.matchAll(/font-size:\s*(\d+)rpx/g)].map((match) => ({ path, value: Number(match[1]), rule: match[0] })),
      ...[...source.matchAll(/font:[^;{}]*?\b(\d+)rpx\b/g)].map((match) => ({ path, value: Number(match[1]), rule: match[0] }))
    ]).filter(({ value }) => value < 20);
    expect(undersized).toEqual([]);
  });

  it("overrides native disabled opacity with an explicit visual state", async () => {
    const appStyle = await readFile(resolve("apps/miniprogram/app.wxss"), "utf8");
    expect(appStyle).not.toContain(".primary[disabled]");
    expect(appStyle).toContain(".primary--disabled");
    expect(appStyle).toMatch(/\.primary--disabled\s*\{[^}]*background:\s*linear-gradient\(180deg,\s*#78528f,\s*#3e2454\)\s*!important;/s);
    expect(appStyle).toMatch(/\.primary--disabled\s*\{[^}]*opacity:\s*\.38\s*!important;/s);

    const root = resolve("apps/miniprogram/pages");
    const catalogAdd = buttonStartTags(await readFile(resolve(root, "management-catalog/index.wxml"), "utf8"))
      .filter(tag => attributeValue(tag, "bindtap") === "create");
    expect(catalogAdd).toHaveLength(1);
    expect(attributeValue(catalogAdd[0]!, "disabled")).toBe("{{loading||navigating}}");
    expect(attributeValue(catalogAdd[0]!, "class")).toContain("workbench-link {{loading||navigating ? 'control--disabled' : ''}}");
    const disabledPrimaryByFile = new Map<string, string[]>();
    for (const { path, source } of await pageMarkup(root)) {
      const tags = buttonStartTags(source)
        .filter((tag) => {
          const classValue = attributeValue(tag, "class") ?? "";
          return /(?:^|\s)primary(?:\s|$)/.test(classValue) && attributeValue(tag, "disabled") !== undefined;
        });
      if (tags.length) disabledPrimaryByFile.set(path.slice(root.length + 1), tags);
    }

    expect(Object.fromEntries([...disabledPrimaryByFile].map(([path, tags]) => [path, tags.length]))).toEqual({
      "account/index.wxml": 1,
      "aftersale/index.wxml": 1,
      "community-compose/index.wxml": 2,
      "commission/index.wxml": 2,
      "commission/components/officer-supplement/index.wxml": 1,
      "checkout/index.wxml": 4,
      "checkout/components/reward-checkout/index.wxml": 2,
      "management-points/index.wxml": 4,
      "management-product/index.wxml": 1,
      "order-detail/index.wxml": 3,
      "settings/index.wxml": 1,
      "privacy-rights/index.wxml": 1,
      "management-privacy/index.wxml": 1,
      "management-fulfillment/index.wxml": 1,
      "product/index.wxml": 2,
      "referral/index.wxml": 2,
      "rewards/index.wxml": 3,
      "management-rewards/index.wxml": 8,
      "sharing-officer/index.wxml": 13,
      "management-sharing/index.wxml": 6,
      "management-sharing/components/customer-manager/index.wxml": 1,
      "management-support-chat/index.wxml": 3,
    });

    const normalize = (expression: string) => expression.replace(/\s+/g, "");
    for (const tags of disabledPrimaryByFile.values()) {
      for (const tag of tags) {
        const classValue = attributeValue(tag, "class") ?? "";
        const disabledValue = attributeValue(tag, "disabled");
        const disabledExpression = disabledValue?.match(/^\{\{([\s\S]+)\}\}$/)?.[1];
        if (!disabledExpression || normalize(disabledExpression) === "true") {
          expect(classValue).toMatch(/(?:^|\s)primary--disabled(?:\s|$)/);
          continue;
        }
        const modifierCondition = classValue.match(/\{\{(.+?)\?\s*'primary--disabled'\s*:\s*''\}\}/)?.[1];
        expect(modifierCondition, tag).toBeDefined();
        expect(normalize(modifierCondition!), tag).toBe(normalize(disabledExpression));
      }
    }
  });

  it("registers every native button action and keeps disabled visuals in lockstep", async () => {
    const root = resolve("apps/miniprogram/pages");
    const buttons = (await pageMarkup(root)).flatMap(({ path, source }) => buttonStartTags(source).map((tag) => ({ path, tag })));
    expect(buttons.length).toBeGreaterThan(0);

    const tabView = await readFile(resolve("apps/miniprogram/custom-tab-bar/index.wxml"), "utf8");
    const tabLogic = await readFile(resolve("apps/miniprogram/custom-tab-bar/index.ts"), "utf8");
    const tabButtons = buttonStartTags(tabView);
    expect(tabButtons).toHaveLength(2);
    const publishButton = tabButtons.find((tag) => attributeValue(tag, "wx:if") === "{{communityFabMounted && communityPublisherAvailable}}")!;
    const navigationButton = tabButtons.find((tag) => attributeValue(tag, "wx:for") === "{{items}}")!;
    expect(attributeValue(publishButton, "bindtap")).toBe("activateCommunityFab");
    expect(attributeValue(publishButton, "disabled")).toBe("{{switching || externalBusy || chromeHidden}}");
    expect(attributeValue(navigationButton, "bindtap")).toBe("switchTab");
    expect(attributeValue(navigationButton, "disabled")).toBe("{{switching || externalBusy || chromeHidden}}");
    expect([...tabLogic.matchAll(/path:\s*"\/pages\//g)]).toHaveLength(4);
    expect(tabLogic).toMatch(/switchTab\s*\(/);
    expect(tabLogic).toMatch(/activateCommunityFab\s*\(/);

    const normalize = (expression: string) => expression.replace(/\s+/g, "");
    const visualModifiers = ["primary--disabled", "control--disabled", "secondary--disabled", "text-button--disabled"];
    for (const { path, tag } of buttons) {
      const disabledValue = attributeValue(tag, "disabled");
      const press = attributeValue(tag, "bindtouchstart");
      if (press) {
        for (const event of ["bindtouchend", "bindtouchcancel"]) {
          expect(attributeValue(tag, event), `${path}: ${tag}`).toBeTruthy();
        }
      }
      const hasAction = press !== undefined || attributeValue(tag, "bindtap") !== undefined || attributeValue(tag, "catchtap") !== undefined || attributeValue(tag, "open-type") !== undefined || attributeValue(tag,"form-type") === "submit";
      expect(hasAction || disabledValue !== undefined, `${path}: ${tag}`).toBe(true);
      if (disabledValue === undefined) continue;

      const classValue = attributeValue(tag, "class") ?? "";
      const disabledExpression = disabledValue?.match(/^\{\{([\s\S]+)\}\}$/)?.[1];
      if (!disabledExpression || normalize(disabledExpression) === "true") {
        expect(visualModifiers.some((modifier) => new RegExp(`(?:^|\\s)${modifier}(?:\\s|$)`).test(classValue)), `${path}: ${tag}`).toBe(true);
        continue;
      }
      const conditions = [...classValue.matchAll(/\{\{([^{}]+?)\?\s*'(primary--disabled|control--disabled|secondary--disabled|text-button--disabled)'\s*:\s*''\}\}/g)].map((match) => normalize(match[1]!));
      expect(conditions, `${path}: ${tag}`).toContain(normalize(disabledExpression));
    }
  });

  it("locks the per-route button action inventory and verifies every handler exists", async () => {
    const root = resolve("apps/miniprogram/pages");
    const expected: Record<string, string[]> = {
      "community-compose/components/community-image-editor": ["cancel", "selectImage", "editImage", "cropImage", "toggleTool", "toggleTool", "toggleTool", "toggleTool", "setCover", "removeImage", "changeFilter", "changeOverlayColor", "changeSticker", "changeSticker", "changeOverlayPosition", "confirm"],
      account: ["back", "openTerms", "openPrivacy", "openCrossBorder", "openAccountHelp", "@contact", "restartLogin", "loginTap", "browseCommunity"],
      "community-activity": ["back", "openPost", "deleteComment", "openPost", "removeSaved", "openAppealedPost", "unblock", "loadMore"],
      commission: ["back", "resolveRecovery", "loadRecovery", "showCreditForm", "closeCreditForm", "submitCredit", "cancelCredit", "moreCredits", "showForm", "closeForm", "submit", "confirmReceipt", "more"],
      "commission/components/officer-supplement": ["action","action"],
      "community-author": ["back", "back", "openSettings", "toggleFollow", "openBio", "openDrafts", "openActivity", "openPost", "openDrafts", "closeBio", "saveBio", "reloadBio"],
      "community-compose": ["back", "showMyPosts", "retryPendingImageEdit", "discardPendingImageEdit", "openComposerMediaSettings", "retryChoosingMedia", "retryLoad", "verifyWriteResult", "reloadRemoteDraft", "startNew", "openDraft", "deleteListDraft", "loadMoreList", "openPublicationResult", "returnToCommunity", "editPendingPublication", "showMyPosts", "returnToCommunity", "submitAppeal", "retryImage", "removeImage", "addContent", "selectRewardKind", "selectRewardKind", "chooseExperienceProduct", "showMyPosts", "returnToCommunity", "saveDraft", "submit"],
      "community-post": ["back", "open"],
      "community-review": ["back", "back", "openEditorialArticle", "reviewEditorial", "reviewEditorial", "reviewEditorial", "deleteEditorial", "loadMoreEditorialQueue", "back", "openGovernanceTarget", "decideGovernance", "decideGovernance", "decideGovernance", "decideGovernance", "moreGovernance", "returnToCommunity"],
      "community": ["openPointsGuide", "selectMode", "openPost", "openMyPosts", "choosePublisherSource", "choosePublisherSource", "choosePublisherSource", "openPublisherMediaSettings", "retryPublisherMedia", "closePublisherEntry"],
      home: ["openSupport", "primaryAction", "openRecords", "retryCareMutation", "closeCareSession", "retryCareMutation", "toggleCareProduct", "continueCareUsage", "advanceCareStep", "selectAssessment", "submitCareSession"],
      invite: ["back", "prepare", "@share", "copyReferralCode", "showPointsRules", "openReferralConfirm", "toggleRuleDetails", "closePointsRules"],
      legal: ["back", "privacyRights"],
      "management-member": ["back", "back", "changeMembership", "changeMembership", "openRateForm", "selectOrderMode", "selectOrderMode", "openRow", "loadMoreSection", "closeRateForm", "selectRateMode", "selectRateMode", "closeRateForm", "submitRateForm"],
      "management-members": ["back", "administratorSelect", "commercial", "openFilter", "toggleSelect", "openFields", "exportUsers", "tapPerson", "inspect", "exportUsers", "more", "close", "resetFilter", "applyFilter", "toggleField", "applyFields"],
      "management": ["back", "openSupport", "openAftersale", "openAftersale", "openAftersale", "openAftersale", "openAftersale", "openFinance", "openPrivacy", "openCatalog", "openOrders", "openAftersale", "openFinance", "openMembers", "openSharing", "openRewards", "openPoints", "openSupport", "openCommunityPosts", "openPrivacy"],
      "management-community": ["back", "search", "openEditorialComments", "openGovernance", "act", "act", "act", "onReachBottom", "closeDetail", "openOriginal"],
      "management-catalog": ["back", "create", "open", "loadMore"],
      "management-product": ["back", "keepLocalDraft", "loadRemoteDraft", "save", "qualify", "qualify", "qualify", "publication", "publication", "inventory"],
      "management-orders": ["back", "openAftersale", "openRewards", "openFulfillment", "clearDates", "loadMore"],
      "management-order-detail": ["back", "back", "copyManagedNumber", "copyDeliveryAddress", "previewCaseImage", "moreCaseImages", "decideAftersale", "openAftersale", "decideAftersale", "decideAftersale", "contactBuyer", "openAftersale", "toggleManagedTracking", "copyManagedWaybill", "reconcile", "openCorrection", "closeCorrection", "submitWithoutLogistics", "reconcile"],
      aftersale: ["back", "submit", "reconcile", "open", "next", "chooseOrderItems", "toggleCaseProducts", "copyPickupWaybill", "cancelPickup", "openChat", "copyReturnTracking", "togglePickup", "bookPickup", "toggleMail", "copyReturnAddress", "submit", "submit", "submit", "openOrder", "openChat", "clearAttention", "submit", "reconcile", "selectStage", "open", "next", "copyOrder", "openOrder", "prepareAction", "openFinance", "openChat", "closeAction", "submitPrepared"],
      "management-fulfillment": ["back", "retry", "openOrder", "next", "exportExcel", "chooseXlsx", "editImportedRows", "submit", "reconcileBatch", "newBatch", "openOrder"],
      "management-privacy": ["back", "select", "loadMore", "executeCorrection", "submit", "closeDetail"],
      "management-finance": ["back", "importBill", "importBill", "prepareCycle", "approveCycleMember", "openOrder", "decide", "decide", "decide", "operateIssue", "operateIssue", "loadMore"],
      "management-support": ["back", "dismiss", "open"],
      "management-support-chat": ["back", "openConversationMenu", "loadOlder", "toggleAftersalePreview", "openManageAftersale", "selectReplyTarget", "previewImage", "openOrder", "retrySend", "jumpToLatest", "send", "claim", "closeContext", "approveReturn", "selectReturnCase", "openManageAftersale", "sendReturnInstruction", "closeAftersales"],
      "management-points": ["back", "retryCommand", "choose", "more", "openOffer", "openOffer", "reviewSuggestion", "reviewSuggestion", "approve", "togglePolicy", "toggleHistory", "openPolicy", "feature", "close", "scanTracking", "selectCarrier", "fulfill", "propose", "close", "choosePromotion", "choosePromotion", "retryCommand", "saveOffer"],
      "points": ["back", "openRules", "openLedger", "openTask", "openCommunity", "openShop", "openInvite", "selectSource", "loadMore", "recoverGift", "recoverGift", "recoverGift", "chooseGift", "copyGiftTracking", "loadGiftTracking", "giftAction", "giftAction", "giftAction", "openSupport", "moreRedemptions", "closeRules", "closeGift", "changeGiftQuantity", "changeGiftQuantity", "chooseAddress", "openAddresses", "redeemGift", "closeSuggestion", "submitSuggestion", "toggleRule"],
      post: ["replyComment", "deleteComment", "likeComment", "loginToViewComments", "back", "openAuthor", "toggleFollow", "loadSocial", "copySource", "expandReplies", "loadMoreEditorialComments", "expandReplies", "backToCommunity", "loadSocial", "cancelReply", "sendComment", "startComment", "toggleLike", "toggleSave", "openShareDestinations", "sendComment", "toggleLike", "toggleSave", "showComments", "openShareDestinations", "openShareDestinations", "editOwn", "deleteOwn", "@share", "showTimelineGuide", "retryShare", "closeShareOverlay", "closeShareOverlay", "closeEditorialBlocks", "unblockEditorialAuthor", "loadMoreEditorialBlocks"],
      "privacy-rights": ["back", "@contact", "openHistoricalOrders", "toggleRequestForm", "openSupport", "submit", "startReply", "cancelReply", "sendReply", "viewSupplementary", "viewExport", "revokeExport", "retryExport", "changeManifestPage", "changeManifestPage", "sendManifestPage", "changePart", "changePart", "sendPart", "copyRequestId", "loadMore", "login"],
      "product": ["back", "previewGallery", "selectGallery", "toggleFulfillment", "openSku", "previewDetail", "back", "openSupport", "buy", "closeSku", "selectSku", "decrease", "increase", "confirmSku"],
      "product/reviews": ["action", "action", "loadMore", "publish"],
      "checkout": ["back", "retryLoad", "selectSku", "decrease", "increase", "editAddresses", "selectAddress", "openCoupons", "toggleFulfillment", "confirmOrder", "requestQuote", "refreshQuote", "confirmOrder", "closeCoupons", "chooseCoupon", "chooseCoupon", "back", "retryLoad"],
      orders: ["back", "open", "openShop", "loadMore"],
      "order-detail": ["back", "back", "closeSupportSheet", "openFullAftersale", "copySheetReturnInstruction", "startSheetReapply", "chooseSheetQuantity", "chooseSheetQuantity", "submitSheetAftersale", "openOrderSupport", "closeTrackingHistory", "copyReceivingAddress", "toggleAddress", "openOrderSupport", "toggleLogistics", "copyWaybill", "showTrackingHistory", "openLogistics", "confirmWechatReceipt", "confirmReceipt", "openAftersale", "copyOrderNumber", "toggleOrderInfo", "toggleFulfillment", "showRefundForm", "closeRefundForm", "submitRefund", "loadMoreRefunds", "recheckPayment", "cancel", "preparePayment"],
      "profile": ["openAccount", "openAccount", "openSettings", "openPoints", "openSupport", "openOrders", "openSharingOfficer", "openMyReferrer", "openInvite", "openCommission", "openManagement", "openRewards", "openCommunityActivity", "openSettings"],
      progress: ["returnToCommunity"],
      records: ["backRecords", "selectUsageDay", "openUsageRecord", "goHome", "authenticate", "closeUsageDetail", "openUsagePoints", "adjustUsageToday"],
      referral: ["back", "preview", "confirm"],
      settings: ["back", "copyMemberId", "openAccount", "openCareProfile", "openAddresses", "chooseAvatar", "removeAvatar", "clearBirthday", "saveProfile", "unbindPhone", "reloadProfile", "newAddress", "discardRecoveredAddressDraft", "restoreAddressDraft", "newAddress", "editAddress", "setDefaultAddress", "deleteAddress", "revoke", "openLegal", "openPrivacyRights", "openMemberManagement", "logout", "reauthenticate"],
      shop: ["openOrders", "search", "search", "openProduct"],
      submit: ["returnToCommunity"],
      support: ["back", "resumeAftersale", "loadOlder", "openAftersaleCase", "openAftersaleCase", "toggleReturnInstruction", "openHelp", "previewImage", "openOrder", "retrySend", "retryHandoff", "jumpToLatest", "requestHuman", "startNewTopic", "retryImageUpload", "removeImage", "removeOrder", "openAttachmentSheet", "send", "chooseImage", "chooseImage", "openOrderPicker", "closeAttachmentSheet", "selectOrder", "loadMoreOrders", "closeOrderPicker"],
      "checkout/components/reward-checkout": ["retryPending", "cancelPending", "openBundleSheet", "editAddresses", "selectAddress", "editSurvey", "viewClaim", "support", "viewCompleted", "confirm", "closeBundleSheet", "previewBundle", "previewBundle", "chooseBundle", "support", "confirmBundle"],
      "rewards": ["back", "openWallet", "retryPending", "cancelPending", "openVoucher", "openClaim", "support", "openRules", "support", "openClaim", "loadMoreClaims", "useCoupon", "copyTracking", "openCoupons", "cancelClaim", "openReturn", "support", "receive", "closeRules", "support", "closeReturn", "submitReturn", "closeProducts", "openCouponProduct", "support"],
      "management-order-detail/components/shipment-form": ["scan", "choose", "toggleManual", "submit"],
      "management-rewards": ["back", "reconcile", "openIssue", "openConfig", "openConfig", "openStock", "openRevoke", "loadMore", "export", "clearDates", "openExportMenu", "openBulk", "exportNext", "loadMore", "closeSheet", "reconcile", "loadProducts", "saveConfig", "saveConfig", "saveConfig", "stockDirection", "stockDirection", "saveStock", "@share", "revoke", "export", "chooseBulkFile", "@disabled", "reconcile", "toggleImportReady", "toggleImportSkipped", "closeSheet", "confirmBulk", "exportNext", "copyDelivery", "copyTracking", "changeCorrection", "changeCorrection", "operate", "operate"],
      "sharing-officer": ["back", "recover", "recover", "giftDetails", "openLinkedReferrer", "open", "open", "openAgreement", "toggleRules", "requestAllProfit", "switchAgreement", "toggleAgreement", "openAgreement", "operate", "open", "openGiftSharing", "promote", "moreProducts", "openCustomer", "more", "detail", "more", "@share", "retryGiftShare", "close", "operate", "previewReferrer", "operate", "@share", "openTimeline", "purchases", "requestProfit", "confirmFromOrder", "toggleHistory", "moreHistory", "recover", "recover", "purchaseBack", "purchaseProduct", "purchases", "closeAgreement", "agree"],
      "management-sharing/components/customer-manager": ["back", "recover", "recover", "choose", "choose", "choose", "choose", "more", "choose", "choose", "retry", "submit"],
      "management-sharing": ["back", "recover", "recover", "selectOfficer", "openPolicy", "order", "more", "close", "refreshOfficerReview", "toggleOfficerRecord", "toggleOfficerRecord", "toggleOfficerRecord", "toggleOfficerRecord", "operate", "operate", "operate", "moreHistory", "operate", "recover", "recover", "operate", "chooseDecision", "chooseDecision", "toggleQualificationActions", "openCustomers", "chooseDecision", "chooseDecision", "chooseDecision"],
      "management-members/commercial": ["back", "openGlobalRateForm", "togglePending", "reviewRate", "reviewRate", "loadMoreRates", "search", "openMember", "loadMore", "closeGlobalRateForm", "closeGlobalRateForm", "submitGlobalRateForm"],
      "management-members/detail": ["back"],
      "management-members/components/member-inspector": ["expand", "close", "selectSection", "openRelation", "openRelation", "phone", "selectSection", "openAdministrator", "management", "copyProfile", "selectSection", "openRelation", "openRelation", "selectSection", "management", "openRecord", "openRecord", "more", "closeAdministrator", "toggleAdministratorCapability", "clearAdministratorCapabilities", "saveAdministrator"],
      task: ["returnToCommunity"]
    };

    const policies=await readFile("apps/miniprogram/templates/fulfillment-policy.wxml","utf8");
    const policyTemplates=new Map([...policies.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)]
      .map(m=>[m[1]!,m[2]!] as const));
    const expandDelivery=(markup:string):string=>markup.replace(/<template\b[^>]*?\bis="(freight-strip|fulfillment-policy|return-cost)"[^>]*?\/>/g,
      (_,name:string)=>expandDelivery(policyTemplates.get(name)!));
    const recovery: Record<string,string[]> = {};
    const actual: Record<string, string[]> = {};
    for (const { path, source } of await pageMarkup(root)) {
      const relative=path.slice(root.length+1);
      const route = relative.endsWith("/index.wxml")?relative.slice(0,-11):relative.split("/")[0]!;
      // Explicit notice navigation is an action of its owning page. Include it in
      // markup order so moving a button into a component cannot hide a change.
      const actions = [...expandDelivery(nativePageTemplate(path)).matchAll(/<(?:button|read-notice)\b(?:[^>"']|"[^"]*"|'[^']*')*>/g)]
      .map(([tag]) => tag).filter(tag => tag.startsWith("<button") || attributeValue(tag, "action") !== undefined).map((tag) => {
        if (tag.startsWith("<read-notice")) return attributeValue(tag, "bind:navigate") || "@missing";
        const handler = attributeValue(tag, "bindtap") ?? attributeValue(tag, "catchtap") ?? attributeValue(tag, "bindtouchstart") ?? attributeValue(tag, "bindgetphonenumber") ?? attributeValue(tag,"bindchooseavatar") ?? (attributeValue(tag,"form-type") === "submit" ? source.match(/<form[^>]*bindsubmit="([^"]+)"/)?.[1] : undefined);
        if (handler) return handler;
        if (attributeValue(tag, "open-type") === "share") return "@share";
        if (attributeValue(tag, "open-type") === "contact") return "@contact";
        if (attributeValue(tag, "open-type") === "feedback") return "@feedback";
        if (attributeValue(tag, "disabled") !== undefined) return "@disabled";
        return "@missing";
      });
      const reads=[...source.matchAll(/<read-notice\s(?:[^>"']|"[^"]*"|'[^']*')*>/g)]
        .map(([tag])=>attributeValue(tag,"bind:recover")).filter((v):v is string=>typeof v==="string");
      if(reads.length)recovery[route]=reads;
      if (actions.length) actual[route] = actions;
    }
    expect(actual).toEqual(expected);
    // Keep silent read recovery separate from the tap inventory.
    expect(recovery).toEqual({
      "account": ["syncLegalDocuments"],
      "commission": ["retryCredits", "retryList"],
      "community": ["load", "onReachBottom"],
      "community-activity": ["retry", "loadMore"],
      "community-author": ["load", "onReachBottom"],
      "community-compose": ["refreshPublicGate"],
      "community-review": ["load", "loadGovernance"],
      "invite": ["load"],
      "legal": ["load"],
      "management-catalog": ["load"],
      "management-community": ["refresh"],
      "management-member": ["load", "retrySection"],
      "management-members/commercial": ["load"],
      "management-order-detail": ["load", "recoverCaseImages"],
      "management-order-detail/components/shipment-form": ["recoverCarriers"],
      "management-orders": ["load"],
      "management-sharing": ["moreHistory"],
      "management-support-chat": ["recoverContactCase"],
      "orders": ["load"],
      "post": ["loadFollow", "retryEditorialComments", "recoverSocialRead", "loadEditorialBlocks"],
      "privacy-rights": ["loadConsents", "loadMore"],
      "product/reviews": ["refresh"],
      "records": ["retryUsageRecords", "retryUsageRecords", "retryUsageDate"],
      "settings": ["loadAddresses"],
      "shop": ["load"],
    });
    for (const {path,source} of await pageMarkup(resolve('apps/miniprogram'))) {
      const buttons=source.match(/<button\b(?:(?!<\/button>)[\s\S])*<\/button>/g)??[];
      for(const button of buttons)expect(button,path).not.toMatch(/刷新|重试|重新加载|\/refresh\.svg/);
    }

    const composer = resolve(root, "community-compose");
    expect(await readFile(resolve(composer, "index.wxml"), "utf8")).toMatch(/<section-tabs\b[^>]*bindchange="selectDraftFilter"/);
    expect(await readFile(resolve(composer, "index.ts"), "utf8")).toContain("selectDraftFilter(");

    const component = resolve("apps/miniprogram/components/fulfillment-order-card");
    const card = buttonStartTags(await readFile(resolve(component, "index.wxml"), "utf8"))[0]!;
    expect(attributeValue(card, "bindtap")).toBe("choose");
    expect(attributeValue(card, "disabled")).toBe("{{disabled}}");
    expect(attributeValue(card, "class")).toContain("{{disabled ? 'control--disabled' : ''}}");
    expect(await readFile(resolve(component, "index.ts"), "utf8")).toContain('this.triggerEvent("choose")');
    const cardHandlers = {"management-orders": "open", "management-rewards": "openDetail"};

    for (const route of ["management-order-detail","management-rewards"]) {
      const configuration = JSON.parse(await readFile(resolve(root, route, "index.json"), "utf8"));
      expect(configuration.usingComponents["shipment-form"]).toBe("/pages/management-order-detail/components/shipment-form/index");
      const markup = await readFile(resolve(root, route, "index.wxml"), "utf8");
      const form = markup.match(/<shipment-form[\s\S]+?bind:register="registerShipment">/)?.[0];
      expect(form).toContain('bind:scan="scanTracking"');
      const logic = await readFile(resolve(root, route, "index.ts"), "utf8");
      for (const match of form!.matchAll(/bind:[a-z]+="([^"]+)"/g)) expect(logic).toContain(match[1] + "(");
    }

    const returnPath = resolve(root, "aftersale");
    const returnConfig = JSON.parse(await readFile(resolve(returnPath, "index.json"), "utf8"));
    expect(returnConfig.usingComponents["shipment-form"]).toBe("/pages/management-order-detail/components/shipment-form/index");
    const returnMarkup = await readFile(resolve(returnPath, "index.wxml"), "utf8");
    const returnForm = returnMarkup.match(/<shipment-form[^>]+>/)?.[0] ?? "";
    expect(returnForm).toContain('tracking-only="{{true}}"');
    expect(returnForm).toContain('bind:scan="scanReturnTracking"');
    expect(await readFile(resolve(returnPath, "index.ts"), "utf8")).toContain("async scanReturnTracking(");

    for (const [route, actions] of Object.entries(expected)) {
      let logic = await readFile(resolve(root, route, "index.ts"), "utf8");
      if (logic.includes("retiredTaskProofPage")) logic += await readFile(resolve("apps/miniprogram/services/retired-task-proof.ts"), "utf8");
      for (const handler of new Set(actions.filter((action) => !action.startsWith("@")))) {
        expect(logic, `${route}.${handler}`).toMatch(new RegExp(`(?:async\\s+)?${handler}\\s*\\(`));
      }
      // A native button may bind several callbacks, e.g. tap plus phone/avatar.
      // Lock its inventory above and verify every bound callback, not just tap.
      const markup = await readFile(resolve(root, route, "index.wxml"), "utf8");
      const cardHandler = cardHandlers[route as keyof typeof cardHandlers];
      if (cardHandler) {
        expect(markup).toMatch(new RegExp('<fulfillment-order-card\\b[^>]*bind:choose="' + cardHandler + '"'));
        expect(logic).toMatch(new RegExp('\\b' + cardHandler + '\\s*\\('));
      }
      for (const tag of buttonStartTags(markup)) {
        for (const event of ["bindtap", "catchtap", "bindgetphonenumber", "bindchooseavatar"]) {
          const handler = attributeValue(tag, event);
          if (handler) expect(logic, `${route}.${event}:${handler}`).toMatch(new RegExp(`(?:async\\s+)?${handler}\\s*\\(`));
        }
      }
    }
  });

  it("keeps both chat composers native, height-bounded, and honest about attachment capability", async () => {
    const memberMarkup = await readFile(resolve("apps/miniprogram/pages/support/index.wxml"), "utf8");
    const memberStyles = await readFile(resolve("apps/miniprogram/pages/support/index.wxss"), "utf8");
    const operatorMarkup = await readFile(resolve("apps/miniprogram/pages/management-support-chat/index.wxml"), "utf8");
    const operatorStyles = await readFile(resolve("apps/miniprogram/pages/management-support-chat/index.wxss"), "utf8");
    const sharedComposer = await readFile(resolve("apps/miniprogram/styles/support-chat-layout.wxss"), "utf8");

    expect(memberMarkup).not.toContain("support-plus");
    expect(memberMarkup).not.toContain(">＋<");
    expect(memberMarkup).not.toContain('bindtap="openImageSheet"');
    expect(memberMarkup).toContain('bindtap="openAttachmentSheet"');
    expect(memberMarkup).toContain('aria-label="添加附件"');
    expect(memberMarkup).toContain('/assets/icons/composer-image-plum.svg');
    expect(memberMarkup).toContain('/assets/icons/composer-paperclip-plum.svg');
    expect(memberMarkup).toContain('/assets/icons/composer-send-white.svg');
    expect(sharedComposer).toMatch(/\.support-input\s*\{[^}]*min-height:\s*var\(--cisme-hit-target\);[^}]*max-height:\s*calc\(6rem \+ 20px\);/s);
    for (const styles of [memberStyles,operatorStyles]) expect(styles).toContain('@import "../../styles/support-chat-layout.wxss"');
    for (const markup of [memberMarkup,operatorMarkup]) {
      expect(markup).toMatch(/<view class="support-composer__controls [^"]*">\s*<textarea[^>]*\/>\s*<view class="support-composer__tools"/);
      const composer = markup.match(/<textarea[^>]*\bsupport-input\b[^>]*\/>/)?.[0];
      expect(composer).toMatch(/auto-height="\{\{!composerCapped\}\}"[^>]*fixed="true"[^>]*adjust-position="\{\{false\}\}"[^>]*disable-default-padding="true"/);
      expect(composer).toContain('bindkeyboardheightchange="onKeyboardHeightChange"');
      expect(composer).toContain('show-confirm-bar="{{false}}"');
      expect(composer).toContain('focus="{{composerFocused}}"');
      expect(composer).not.toContain('hold-keyboard="true"');
      expect(markup).toContain('class="support-chat-history" bindtap="dismissComposerKeyboard"');
    }

    expect(operatorMarkup).toMatch(/class="primary support-primary operator-claim [^>]+>\s*<text class="action-label">接管会话<\/text>/);
    expect(operatorMarkup).not.toContain('bindtap="openImageSheet"');
    expect(operatorMarkup).not.toContain('bindtap="openAttachmentSheet"');
    expect(operatorMarkup).not.toContain('AI 帮写');
    expect(operatorMarkup).toContain('bindtap="openConversationMenu"');
    expect(operatorMarkup).toContain('aria-expanded="{{aftersaleExpanded}}"');
    const queueMarkup = await readFile(resolve("apps/miniprogram/pages/management-support/index.wxml"), "utf8");
    for (const markup of [memberMarkup, operatorMarkup, queueMarkup]) {
      const lists = markup.match(/<scroll-view\b[^>]*>/g) ?? [];
      expect(lists.length).toBeGreaterThan(0);
      for (const list of lists) expect(list).toContain('scroll-y enhanced show-scrollbar="{{false}}"');
    }
  });

  it("pins accepted native button geometry and truthful busy/unknown labels", async () => {
    const appStyle = await readFile(resolve("apps/miniprogram/app.wxss"), "utf8");
    const account = await readFile(resolve("apps/miniprogram/pages/account/index.wxss"), "utf8");
    const accountMarkup = await readFile(resolve("apps/miniprogram/pages/account/index.wxml"), "utf8");
    const actionStyles = await readFile(resolve("apps/miniprogram/styles/action-hierarchy.wxss"), "utf8");
    const records = await readFile(resolve("apps/miniprogram/pages/records/index.wxss"), "utf8");
    const post = await readFile(resolve("apps/miniprogram/pages/post/index.wxss"), "utf8");
    const product = await readFile(resolve("apps/miniprogram/pages/product/index.wxss"), "utf8");
    const profile = await readFile(resolve("apps/miniprogram/pages/profile/index.wxss"), "utf8");
    const points = await readFile(resolve("apps/miniprogram/pages/points/index.wxss"), "utf8");
    const customTab = await readFile(resolve("apps/miniprogram/custom-tab-bar/index.wxss"), "utf8");
    const communityCompose = await readFile(resolve("apps/miniprogram/pages/community-compose/index.wxss"), "utf8");
    const communityComposeMarkup = await readFile(resolve("apps/miniprogram/pages/community-compose/index.wxml"), "utf8");

    expect(appStyle).toMatch(/button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;[^}]*font-weight:\s*400;[^}]*line-height:\s*1\.25;/s);
    expect(appStyle).toMatch(/\.primary,\s*\.secondary\s*\{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*min-height:\s*50px;[^}]*font-family:\s*-apple-system[^}]*font-size:\s*var\(--cisme-text-action\);[^}]*line-height:\s*1\.25;/s);
    expect(appStyle).toMatch(/\.action-label\s*\{[^}]*font-size:\s*var\(--cisme-text-action\);[^}]*font-weight:\s*400;[^}]*line-height:\s*1\.25;/s);
    expect(appStyle).not.toMatch(/\.action-label\s*\{[^}]*transform:/s);
    expect(account).toContain('@import "../../styles/action-hierarchy.wxss"');
    expect(actionStyles).toMatch(/\.action-main,\.action-secondary\{[^}]*min-height:50px;/);
    expect(actionStyles).toMatch(/\.action-text\{[^}]*min-height:44px;[^}]*border:0;/);
    expect(actionStyles).toMatch(/\.action-main\.primary--disabled\{[^}]*background:#e9e1ec!important;[^}]*opacity:1!important/);
    expect(account).toMatch(/\.account-login\{[^}]*min-height:50px;/);
    expect(account).toMatch(/\.account-browse\{[^}]*min-height:44px;/);
    expect(account).toMatch(/\.account-checkbox \.wx-checkbox-input\{[^}]*width:40rpx;height:40rpx;/);
    expect(account).toMatch(/\.account-legal-entry\{[^}]*min-height:44px;[^}]*white-space:nowrap;/);
    expect(accountMarkup).not.toContain('class="account-caret"');
    expect(accountMarkup).not.toContain("同意协议后即可登录");
    expect(accountMarkup).toContain("我已阅读并同意以下条款");
    expect(accountMarkup).toContain('bindtap="openTerms"');
    expect(accountMarkup).toContain('bindtap="openPrivacy"');
    expect(account).toMatch(/\.account-agreement__label\{[^}]*min-height:44px[;}]/);
    expect(account).toMatch(/\.account-hero\{[^}]*height:100vw;/);
    expect(account).toMatch(/@media \(max-height:700px\)[\s\S]*\.account-phone-note\{margin-top:20rpx\}/);
    expect(await readFile(resolve("apps/miniprogram/pages/home/index.wxml"), "utf8")).toContain("<text class=\"care-cta__label\">{{working ? '正在提交…' : mutationState === 'unknown' ? '继续本次护理' : centerAction}}</text>");
    expect(await readFile(resolve("apps/miniprogram/pages/home/index.wxss"), "utf8")).toMatch(/\.care-cta\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
    expect(records).toContain(".cycle-button--single { grid-column:1/-1; width:100%; }");
    for (const styles of [product]) {
      expect(styles).toMatch(/\.product-buybar\{[^}]*position:fixed;[^}]*bottom:0;[^}]*safe-area-inset-bottom/);
      expect(styles).toContain("min-height:48px");
    }
    expect(customTab).toContain('font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif');
    expect(post).toMatch(/\.post-action \{[^}]*align-items:center;[^}]*justify-content:center;[^}]*min-height:44px;/);
    expect(post).toMatch(/\.post-bottom-action \{[^}]*align-items:center;[^}]*justify-content:center;[^}]*min-width:44px;[^}]*min-height:44px;/);
    expect(post).toMatch(/\.post-interaction-icon \{[^}]*width:24px;[^}]*height:24px;/);
    expect(post).toMatch(/\.post-comment-entry \{[^}]*min-height:44px;/);
    for(const selector of ["post-action","post-comment-entry"]){
      const rule=post.match(new RegExp(`\\.${selector} \\{([^}]*)\\}`))?.[1];
      const size=rule?.match(/font-size:\s*([\d.]+)(px|rem);/);
      expect(size,`${selector} default font`).toBeDefined();
      expect(Number(size![1])*(size![2]==="rem"?16:1)).toBe(selector==="post-comment-entry"?16:14);
    }
    expect(profile).toContain(".profile-row{display:flex;align-items:center");
    expect(profile).toContain(".profile-row__copy strong{color:#403545;font-size:var(--cisme-text-body);font-weight:500}");
    expect(points).toMatch(/\.points-shop \{[^}]*display:flex;[^}]*align-items:center;[^}]*justify-content:center;[^}]*min-height:44px;[^}]*font-size:var\(--cisme-text-small\);/);
    expect(customTab).toContain(".bar__item.control--disabled { color:#746979; background:transparent; opacity:.58; }");
    expect(communityCompose).toMatch(/\.composer-media__actions button\s*\{[^}]*width:44px;[^}]*height:44px;/);
    expect(communityCompose).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.composer-media--shifting,\.composer-drag-photo--dropping\s*\{\s*transition:none;/);
    expect(communityComposeMarkup).toMatch(/<scroll-view class="composer-media-scroll" scroll-x="\{\{true\}\}" scroll-left="\{\{mediaScrollLeft\}\}" bindscroll="onMediaScroll"/);
    expect(communityComposeMarkup).toContain('catchtouchmove="{{mediaDragging ? \'moveMediaDrag\' : \'\'}}"');
  });
});


it("keeps the edited reward and coupon templates balanced for the native WXML compiler", async () => {
  for(const route of ["rewards", "management-rewards", "checkout"]){
    const template=await readFile(`apps/miniprogram/pages/${route}/index.wxml`,"utf8"),stack:string[]=[];
    const tags=template.matchAll(/<(\/?)([a-zA-Z][\w:-]*)(?:"[^"]*"|'[^']*'|[^'">])*>/g);
    for(const tag of tags){const text=tag[0],closing=tag[1],name=tag[2]!;
      if(closing)expect(stack.pop(),`${route}: ${text}`).toBe(name);
      else if(!text.endsWith("/>"))stack.push(name);
      expect((text.match(/\sclass=/g)??[]).length,`${route}: duplicate class attribute`).toBeLessThanOrEqual(1);
    }
    expect(stack,route).toEqual([]);
  }
});
