import { checkoutAddressView } from "./address-view";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {validateRuntime} from "../../services/commerce-runtime";
import {catalogEdition,catalogSkuLabel,nativeCatalogImage} from "../../services/catalog";
import { requireMemberAccess, resumeAuthentication, retainMemberSnapshot } from "../../services/api";
import { catalogDetail, centsToYuan, type CatalogProduct, type CatalogSku } from "../../services/commerce";
import {
  clearCheckoutPrivateState,
  createQuoteClock,
  invalidateCheckoutQuote,
  quoteClockView,
  requestStillOwned,
  type QuoteClock
} from "../../services/checkout-state";
import { clientOperationKey, createCheckoutQuote, isolatedCreditSummary, memberAddresses, orderRuntimeStatus, type CheckoutQuote } from "../../services/orders";
import { pendingCheckoutQuote, submitCheckoutOrder, checkoutQuoteRejected } from '../../services/commerce-command-recovery';
import { currentChromeStyle } from "../../services/layout";
import {eligibleCoupons,rewardExpiry,type EligibleCoupon} from '../../services/rewards';
import {cancelPageReads} from '../../services/page-requests';
import {bindQualificationOrder} from '../../services/sharing-qualification-purchase';

function problemCopy(error: unknown): string {
  const problem = error as { code?: string; title?: string };
  const known: Record<string, string> = {
    AUTH_REQUIRED: "登录已过期，请重新登录后继续。", AUTHENTICATION_REQUIRED: "请先登录，再继续确认订单。",
    SHARING_TERMS_UNAVAILABLE: "推广订单暂时无法结算，未创建订单，请稍后再试。",
    CATALOG_READ_UNAVAILABLE: "商品资料暂时无法加载，请稍后重试。",
    INVENTORY_NOT_AVAILABLE: "库存不足，请调整数量后重新确认。", QUOTE_STALE: "商品或价格有变化，请重新确认。",
    QUOTE_EXPIRED: "费用已过期，请重新确认。", DELIVERY_ADDRESS_CHANGED: "收货地址有变化，请重新选择并确认费用。",
    DELIVERY_ADDRESS_NOT_FOUND:"地址已失效，请重新选择。",
    DELIVERY_REGION_UNSUPPORTED:"该地址暂不支持配送，请更换地址。",
    CATALOG_PRODUCT_NOT_SELLABLE: "商品当前不可售，请返回商城选择。", COMMERCE_ORDER_FLOW_DISABLED: "下单暂未开放，可先查看商品。",
    CREDIT_CHECKOUT_INSUFFICIENT:"可用测试购物权益已变化，请重新确认费用。",
    CREDIT_CASH_COMPONENT_REQUIRED:"测试订单仍需保留至少 ¥0.01 的模拟支付金额。",
    POINTS_AMOUNT_INVALID:"可用积分已变化，请重新确认金额。",
    POINTS_OFFER_CHANGED:"积分抵扣已变化，请重新确认金额。",
    POINTS_INSUFFICIENT:"积分不足，可选择不用积分继续。",
    POINTS_DISCOUNT_UNAVAILABLE:"可抵扣积分已变化，可选择不用积分继续。",
    POINTS_DISCOUNT_TOO_SMALL:"本单积分暂不能抵扣，可选择不用积分。",
    POINTS_CREDIT_COMBINATION_UNSUPPORTED:"积分和购物权益不能同时使用。"
    ,COUPON_NOT_ELIGIBLE:'这张优惠券当前不可用，请重新选择。',COUPON_CHANGED:'优惠券已更新，请重新选择。'
  };
  return known[problem.code ?? ""] ?? "操作未完成，请重试或联系客服。";
}

// Product inStock reflects only the first active SKU. A different sellable
// variant must remain selectable even if the default variant is sold out.
function sellable(product: CatalogProduct, sku: CatalogSku, quantity=1): boolean {
  const first=product.variants.find(item=>item.active);
  return product.publicationStatus==="published" && product.qualificationStatus==="eligible" &&
    product.purchaseEnabled===true && product.sellability==="purchasable" &&
    (product.inStock===true || (first?.inStock===false && first.id!==sku.id)) &&
    sku.active===true && sku.purchaseEnabled===true && sku.inStock===true &&
    Number.isSafeInteger(sku.availableQuantity) && Number.isSafeInteger(quantity) &&
    quantity>=1 && quantity<=99 && sku.availableQuantity>=quantity;
}

function currentSessionToken(): string { return getApp<IAppOption>().globalData.sessionToken; }
function validProductCode(value: string): boolean { return /^[a-z0-9][a-z0-9-]{2,63}$/.test(value); }
function creditCents(value:string){const parts=/^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(value.trim());
  return parts?Number(parts[1])*100+Number((parts[2]??"").padEnd(2,"0")):NaN;}

Page({
  dismissNativeKeyboardOnTap,
  countdownTimer: null as ReturnType<typeof setInterval> | null,
  requestEpoch: 0,
  loadAttempt: 0,
  couponAttempt:0,
  qualificationKey:'',
  incomingCouponId:'',incomingCouponToken:'',
  mounted: false,
  visible: false,
  data: {
    v4Freight:false,
    rewardMode:false,rewardVoucherId:'',rewardActive:false,rewardBusy:false,rewardFromCare:false,
    couponId:'',eligibleCoupons:[] as EligibleCoupon[],couponSheetOpen:false,couponState:'idle' as 'idle'|'loading'|'ready'|'error',couponError:'',couponLabel:'不使用优惠券',couponDiscountYuan:'',pointsDiscountYuan:'',
    pointsInput:0,
    pointsMaximum:null as number|null,
    fulfillmentOpen:false,
    chromeStyle: currentChromeStyle(), productCode: "", requestedSkuId: "", quantity: 1, product: null as CatalogProduct | null,
    selectedSku: null as CatalogSku | null, addresses: [] as ReturnType<typeof checkoutAddressView>[], selectedAddressId: "", runtimeEnabled: false,
    formalPayment:false,isolatedPayment:false,creditEnabled:false,creditAvailableCents:0,creditAvailableYuan:"0.00",
    creditInput:"",creditReadError:"",
    loading: true, busy: false, navigating: false, authenticationRequired: false, missingProduct: false,
    error: "", syncError: "", quote: null as CheckoutQuote | null, quoteView:null as CheckoutQuote|null,
    quoteClock: null as QuoteClock | null, quoteExpired: false, unitPriceYuan: "", subtotalYuan: "", discountYuan: "",
    shippingYuan: "", totalYuan: "",creditYuan:"",cashYuan:"",
    countdown: "", quoteKey: "", sessionToken: "", recoveryQuoteId:""
  },
  onResize() { this.setData({ chromeStyle: currentChromeStyle() }); },
  sharingSource:null as {shareId:string;visitKey:string}|null,
  onLoad(query: Record<string, string | undefined>) {
    this.mounted = true;
    this.qualificationKey=query.sharingQualification??'';
    this.sharingSource = /^[a-f0-9]{32}$/.test(query.officerShare??'') && /^[A-Za-z0-9_-]{16,160}$/.test(query.officerVisit??'')
      ? {shareId:query.officerShare!,visitKey:query.officerVisit!}
      : null;
    if(/^[a-f0-9-]{36}$/i.test(query.rewardVoucher??'')){this.setData({rewardMode:true,rewardVoucherId:query.rewardVoucher!,rewardFromCare:query.from==='care',loading:false});return;}
    const requestedQuantity = Number(query.quantity);
    const quantity = Number.isSafeInteger(requestedQuantity) ? Math.max(1, Math.min(99, requestedQuantity)) : 1;
    this.incomingCouponId=/^[0-9a-f-]{36}$/i.test(query.coupon??'')?query.coupon!:'';this.incomingCouponToken=currentSessionToken();
    this.setData({ productCode: query.product ?? "", requestedSkuId: query.sku ?? "", quantity });
  },
  onShow() {
    this.visible = true;
    this.requestEpoch += 1;
    if(this.data.rewardMode){const ready=requireMemberAccess(`/pages/checkout/index?rewardVoucher=${this.data.rewardVoucherId}${this.data.rewardFromCare?'&from=care':''}`);this.setData({rewardActive:ready,rewardBusy:false,authenticationRequired:!ready});return;}
    // A request that was interrupted by backgrounding is no longer allowed to
    // own this page epoch. Unlock the controls so the same retained
    // idempotency key can be retried safely.
    this.setData({ navigating: false, busy: false, authenticationRequired: false, missingProduct: false });
    const token = currentSessionToken();
    const preserve = retainMemberSnapshot(this);
    if (!preserve) {
      this.stopCountdown();
      const incoming=this.incomingCouponToken===token?this.incomingCouponId:'';this.incomingCouponId='';this.incomingCouponToken='';
      this.setData({ ...clearCheckoutPrivateState(this.data), syncError: "", quoteExpired: false, sessionToken: token,recoveryQuoteId:"",...(incoming?{couponId:incoming,couponLabel:'− ¥20.00',couponState:'loading' as const}:{}) });
    } else {
      this.setData({ sessionToken: token });
      if(!this.data.quote&&this.data.quoteView)this.invalidateQuote();
      if (this.data.quote && this.data.quoteClock) this.startCountdown(this.data.quoteClock);
    }
    if (!validProductCode(this.data.productCode)) { this.showMissingProduct(); return; }
    if (!requireMemberAccess()) { this.showLoginRequired(); this.visible = false; return; }
    void this.load();
  },
  onHide() { if(this.data.rewardMode)this.setData({rewardActive:false,rewardBusy:false});this.visible = false; this.requestEpoch += 1; this.couponAttempt++;cancelPageReads(this);this.stopCountdown(); },
  onUnload() { this.mounted = false; this.visible = false; this.requestEpoch += 1;this.couponAttempt++;cancelPageReads(this);this.stopCountdown(); },
  ownership() { return { mounted: this.mounted, visible: this.visible, epoch: this.requestEpoch, sessionToken: currentSessionToken() }; },
  showMissingProduct() {
    this.stopCountdown();
    this.setData({ ...clearCheckoutPrivateState(this.data), product: null, selectedSku: null,
      loading: false, busy: false, missingProduct: true, authenticationRequired: false,recoveryQuoteId:"",
      syncError: "请先选择商品，再确认订单。" });
  },
  showLoginRequired() {
    this.requestEpoch += 1;
    this.loadAttempt += 1;
    this.stopCountdown();
    this.setData({ ...clearCheckoutPrivateState(this.data), loading: false, busy: false, navigating: false,
      authenticationRequired: true, missingProduct: false, recoveryQuoteId:"",syncError: "登录已过期，请重新登录后继续。" });
  },
  authenticationFailure(error: unknown, epoch: number, token: string) {
    const problem = error as { code?: string; status?: number };
    const required = problem?.status === 401 || ["AUTH_REQUIRED", "AUTHENTICATION_REQUIRED"].includes(problem?.code ?? "");
    if (!required || !this.mounted || !this.visible || epoch !== this.requestEpoch ||
      currentSessionToken() && currentSessionToken() !== token) return false;
    this.showLoginRequired();
    return true;
  },
  stopCountdown() { if (this.countdownTimer) { clearInterval(this.countdownTimer); this.countdownTimer = null; } },
  tickCountdown() {
    const clock = this.data.quoteClock;
    if (!this.data.quote || !clock) { this.setData({ countdown: "", quoteExpired: false }); return; }
    const view = quoteClockView(clock);
    this.setData({ countdown: view.label, quoteExpired: view.expired });
    if (view.expired) this.stopCountdown();
  },
  startCountdown(clock: QuoteClock) {
    this.stopCountdown();
    this.tickCountdown();
    if (!quoteClockView(clock).expired && this.visible) this.countdownTimer = setInterval(() => this.tickCountdown(), 1_000);
  },
  rewardBusyChanged(event:WechatMiniprogram.CustomEvent<{busy:boolean}>){if(this.mounted&&this.visible&&this.data.rewardMode)this.setData({rewardBusy:event.detail.busy});},
  rewardCompleted(event:WechatMiniprogram.CustomEvent<{id:string;owner:string}>){const child=this.selectComponent?.('#reward-checkout') as {data:{memberId?:string};navigationFailed?:()=>void}|null;if(!this.mounted||!this.visible||!this.data.rewardMode||!this.data.rewardActive||child?.data.memberId!==event.detail.owner||!/^[a-f0-9-]{36}$/i.test(event.detail.id))return;wx.redirectTo({url:`/pages/rewards/index?claim=${event.detail.id}`,fail:()=>{if(this.mounted&&this.visible&&this.data.rewardMode){this.setData({rewardBusy:false});child?.navigationFailed?.();}}});},
  async load() {
    if(this.data.rewardMode){this.selectComponent?.('#reward-checkout')?.load?.();return;}
    if (this.data.busy) return;
    if (!validProductCode(this.data.productCode)) { this.showMissingProduct(); return; }
    if (!currentSessionToken()) { this.showLoginRequired(); return; }
    const attempt = ++this.loadAttempt;
    const epoch = this.requestEpoch;
    const ownerToken = currentSessionToken();
    this.setData({ loading: true, syncError: "", authenticationRequired: false, missingProduct: false });
    try {
      const currentLoad=()=>requestStillOwned(this.ownership(),epoch,ownerToken)&&attempt===this.loadAttempt;
      const recovery=await pendingCheckoutQuote(this,currentLoad);
      if(!currentLoad())return;
      if(recovery){this.stopCountdown();this.setData({recoveryQuoteId:recovery,loading:false,error:"上一笔订单结果待确认。"});return;}
      this.setData({recoveryQuoteId:""});
      // A public catalog failure must not be mistaken for an expired member session.
      const productRead = catalogDetail(this.data.productCode).catch(error => {
        throw {code:error?.status===404||error?.code==="CATALOG_PRODUCT_NOT_FOUND"?"CATALOG_PRODUCT_NOT_SELLABLE":"CATALOG_READ_UNAVAILABLE"};
      });
      const [rawProduct, addressBook, runtimeResponse] = await Promise.all([productRead, memberAddresses(), orderRuntimeStatus()]);
      const product={...rawProduct,image:nativeCatalogImage(rawProduct.image),
        variants:rawProduct.variants.map(sku=>({...sku,purchaseEnabled:sellable(rawProduct,sku),label:catalogSkuLabel(rawProduct.name,sku.label)||sku.label}))};
      const runtime=validateRuntime(runtimeResponse);
      const credit=runtime.isolatedCreditCheckoutAvailable?await isolatedCreditSummary().catch(()=>null):null;
      if (!requestStillOwned(this.ownership(), epoch, ownerToken) || attempt !== this.loadAttempt) return;
      const requested=this.data.requestedSkuId;
      const candidate=requested?product.variants.find(item=>item.id===requested):product.variants.find(item=>item.purchaseEnabled);
      const selected=candidate?.purchaseEnabled?candidate:null;
      const effectiveQuantity = selected ? Math.min(this.data.quantity,selected.availableQuantity) : this.data.quantity;
      const changedSku=selected?"":product.sellability==="out_of_stock"||candidate?.inStock===false||candidate?.availableQuantity===0
        ?"当前缺货，请选择其他规格或商品。":requested?"原规格暂不可用，请重新选择。":"商品当前不可售，请返回商城选择。";
      const changedQuantity=selected&&effectiveQuantity!==this.data.quantity?'库存已变化，请确认当前数量。':'';
      const addresses = addressBook.addresses.map(checkoutAddressView);
      const current = addresses.find((item) => item.id === this.data.selectedAddressId);
      const preferred = current ?? addresses.find((item) => item.isDefault) ?? addresses[0] ?? null;
      const quoteAddress = this.data.quote ? addresses.find((item) => item.id === this.data.quote!.addressId) : null;
      // A quote may have reached the server before the page was hidden. Reuse its
      // key only while the checkout inputs and displayed unit price still match.
      const retryMatches = !this.data.quoteKey || Boolean(
        selected && selected.id===this.data.selectedSku?.id && selected.priceCents===this.data.selectedSku.priceCents &&
        effectiveQuantity===this.data.quantity && current &&
        current.version===this.data.addresses.find(item=>item.id===current.id)?.version &&
        (!this.data.creditInput||credit)
      );
      const quoteStillMatches = !changedQuantity && (!this.data.quote ? retryMatches : Boolean(
        selected && quoteAddress &&
        selected.id === this.data.quote.item?.skuId &&
        selected.priceCents===this.data.quote.unitPriceCents &&
        effectiveQuantity === this.data.quote.quantity &&
        (this.data.quote.pointsSpent??0)===this.data.pointsInput &&
        (this.data.quote.couponId??'')===this.data.couponId &&
        (this.data.quote.creditTenderCents===0||credit!==null)&&
        this.data.quote.creditTenderCents===(this.data.creditInput?creditCents(this.data.creditInput):0) &&
        quoteAddress.version === this.data.quote.addressVersion &&
        preferred?.id === quoteAddress.id
      ));
      const publicPatch = {
        product, selectedSku: selected, requestedSkuId: requested || selected?.id || "",
        quantity: effectiveQuantity,
        addresses, selectedAddressId: preferred?.id ?? "", runtimeEnabled: runtime.orderFlowEnabled,
        isolatedPayment:runtime.isolatedMoneyOperationsAvailable,formalPayment:runtime.scope==="formal_commerce"&&runtime.paymentAvailable,
        creditEnabled:runtime.isolatedCreditCheckoutAvailable&&credit!==null,
        creditAvailableCents:credit?.checkoutAvailableCents??0,
        creditAvailableYuan:centsToYuan(credit?.checkoutAvailableCents??0),
        creditInput:credit?this.data.creditInput:"",
        creditReadError:runtime.isolatedCreditCheckoutAvailable&&!credit?"测试购物权益暂时无法使用，可不使用权益继续。":"",
        unitPriceYuan: selected ? centsToYuan(selected.priceCents) : "", loading: false,
        syncError: addressBook.enabled ? "" : "收货地址暂时无法使用，请稍后重试。"
      };
      if (!selected) {
        this.couponAttempt++;
        this.invalidateQuote({...publicPatch,couponSheetOpen:false,eligibleCoupons:[],couponState:"idle",couponError:""});
        this.setData({error:runtime.orderFlowEnabled?changedSku:""});
        return;
      }
      if (!quoteStillMatches) {
        this.stopCountdown();
        this.setData({ ...invalidateCheckoutQuote(this.data, {...publicPatch,pointsInput:0,pointsMaximum:null,fulfillmentOpen:false}, true), quoteExpired: false, error: changedQuantity||"地址或商品已变化，请重新确认金额。" });
      } else {
        this.setData({...publicPatch,...(this.data.selectedSku?{}:{error:""})});
        if (this.data.quote && this.data.quoteClock) this.startCountdown(this.data.quoteClock);
      }
      void this.loadCoupons();
    } catch (error) {
      if (attempt === this.loadAttempt && this.authenticationFailure(error, epoch, ownerToken)) return;
      if (requestStillOwned(this.ownership(), epoch, ownerToken) && attempt === this.loadAttempt) {
        this.couponAttempt++;
        if(!this.data.recoveryQuoteId)this.invalidateQuote({couponSheetOpen:false,
          ...((error as {code?:string})?.code==="CATALOG_PRODUCT_NOT_SELLABLE"?{selectedSku:null,product:null}:{})});
        this.setData({ loading: false, syncError: problemCopy(error) });
      }
    }
  },
  invalidateQuote(patch: WechatMiniprogram.IAnyObject = {}, preserveError = false) {
    this.stopCountdown();
    this.setData({ ...invalidateCheckoutQuote(this.data, {pointsInput:0,pointsMaximum:null,fulfillmentOpen:false,...patch}, preserveError), quoteExpired: false });
  },
  checkoutBlocked(changingSku=false) {
    return this.data.busy || this.data.loading || this.data.navigating || Boolean(this.data.recoveryQuoteId) ||
      Boolean(this.data.syncError) || !changingSku&&Boolean(this.data.couponId)&&this.data.couponState!=="ready";
  },
  async retryLoad() {
    if(this.data.rewardMode){if(!currentSessionToken()){resumeAuthentication(`/pages/checkout/index?rewardVoucher=${this.data.rewardVoucherId}${this.data.rewardFromCare?'&from=care':''}`);return;}this.setData({rewardActive:true,authenticationRequired:false});this.selectComponent?.('#reward-checkout')?.load?.();return;}
    if (!this.mounted || this.data.busy || this.data.loading || this.data.navigating) return;
    if (this.data.missingProduct) {
      this.setData({ navigating: true });
      wx.switchTab({ url: "/pages/shop/index", fail: () => {
        this.setData({ navigating: false });
        wx.showToast({ title: "商城暂时无法打开，请重试", icon: "none" });
      } });
      return;
    }
    if (this.data.authenticationRequired || !currentSessionToken()) {
      const query = `product=${encodeURIComponent(this.data.productCode)}&sku=${encodeURIComponent(this.data.requestedSkuId)}&quantity=${this.data.quantity}`;
      // Preserve only the validated link that brought this product to checkout.
      // Identity and ownership of the visit are rechecked by the server.
      const source=this.sharingSource;
      const visit=source?`&officerShare=${encodeURIComponent(source.shareId)}&officerVisit=${encodeURIComponent(source.visitKey)}`:'';
      resumeAuthentication(`/pages/checkout/index?${query}${visit}`);
      return;
    }
    await this.load();
  },
  selectSku(event: WechatMiniprogram.TouchEvent) {
    if (this.checkoutBlocked(true)) return;
    const sku = this.data.product?.variants.find((item) => item.id === String(event.currentTarget.dataset.id));
    if (!sku || !this.data.product || !sellable(this.data.product,sku)) return;
    this.invalidateQuote({ selectedSku: sku, requestedSkuId: sku.id, quantity: Math.min(this.data.quantity,sku.availableQuantity), unitPriceYuan: centsToYuan(sku.priceCents) });
    void this.loadCoupons();
  },
  decrease() { if (!this.checkoutBlocked() && this.data.quantity > 1) {this.invalidateQuote({ quantity: this.data.quantity - 1 });void this.loadCoupons();} },
  increase() {
    const maximum = Math.min(99, this.data.selectedSku?.availableQuantity ?? 0);
    if (!this.checkoutBlocked() && this.data.quantity < maximum) {this.invalidateQuote({ quantity: this.data.quantity + 1 });void this.loadCoupons();}
  },
  selectAddress(event: WechatMiniprogram.TouchEvent) { if (!this.checkoutBlocked()) this.invalidateQuote({ selectedAddressId: String(event.currentTarget.dataset.id ?? "") }); },
  editCredit(event:WechatMiniprogram.Input){if(!this.checkoutBlocked()&&this.data.creditEnabled)
    this.invalidateQuote({creditInput:event.detail.value});},
  editAddresses() {
    if (this.data.busy || this.data.navigating) return;
    this.setData({ navigating: true });
    wx.navigateTo({ url: "/pages/settings/index?section=addresses", fail: () => this.setData({ navigating: false }) });
  },
  verifySelection(quote?:CheckoutQuote) {
    const {product,selectedSku:sku,quantity}=this.data;
    const current=product?.variants.find(item=>item.id===sku?.id);
    if(product&&sku&&current&&current.priceCents===sku.priceCents&&sellable(product,sku,quantity)&&sellable(product,current,quantity)&&
       (!quote||(quote.item?.skuId===sku.id&&quote.quantity===quantity&&quote.unitPriceCents===sku.priceCents)))return true;
    this.invalidateQuote({syncError:"商品或库存已变化，请重新加载。"});
    return false;
  },
  async requestQuote() {
    const sku = this.data.selectedSku;
    const address = this.data.addresses.find((item) => item.id === this.data.selectedAddressId);
    if (this.data.rewardMode || this.checkoutBlocked() || !this.verifySelection() || !sku || !address) return;
    if (!this.data.runtimeEnabled) { this.setData({ error: "下单暂未开放，可先查看商品。" }); return; }
    const credit=this.data.creditInput?creditCents(this.data.creditInput):0;
    if(!Number.isSafeInteger(credit)||credit<0||credit>this.data.creditAvailableCents||
      credit>0&&!this.data.creditEnabled||credit>=sku.priceCents*this.data.quantity){
      this.setData({error:"使用金额不能超过可用测试权益，且须小于商品金额。"});return;}
    const epoch = this.requestEpoch;
    const ownerToken = currentSessionToken();
    const quoteKey = this.data.quoteKey || clientOperationKey("checkout-quote");
    this.setData({ busy: true, error: "", quoteKey });
    try {
      const quote = await createCheckoutQuote({ skuId: sku.id, quantity: this.data.quantity,
        addressId: address.id, addressVersion: address.version,...(credit?{creditCents:credit}:{}),...(this.data.pointsInput?{points:this.data.pointsInput}:{}),...(this.data.couponId?{couponId:this.data.couponId}:{}),...(this.sharingSource?{sharingSource:this.sharingSource}:{}) }, quoteKey);
      if (!requestStillOwned(this.ownership(), epoch, ownerToken)) return;
      if(!this.verifySelection(quote))return;
      const quoteClock = createQuoteClock(quote.expiresAt, quote.serverTime);
      this.setData({
        quote, quoteView:quote, v4Freight:!!catalogEdition(quote.item?.productCode)&&quote.fulfillmentPolicy?.returnFreight?.noReason==="merchant_reasonable_cost", quoteClock, quoteExpired: false, subtotalYuan: centsToYuan(quote.subtotalCents),
        pointsInput:quote.pointsSpent??0,
        pointsMaximum:Number.isSafeInteger(quote.pointsMaximum)&&(quote.pointsMaximum??-1)>=0?quote.pointsMaximum!:null,
        discountYuan: centsToYuan(quote.memberDiscountCents), shippingYuan: centsToYuan(quote.shippingCents),
        couponDiscountYuan:centsToYuan(quote.couponDiscountCents??0),pointsDiscountYuan:centsToYuan(quote.memberDiscountCents-(quote.couponDiscountCents??0)),
        totalYuan: centsToYuan(quote.totalCents),creditYuan:centsToYuan(quote.creditTenderCents),
        cashYuan:centsToYuan(quote.cashPayableCents)
      });
      this.startCountdown(quoteClock);
    } catch (error) {
      if (this.authenticationFailure(error, epoch, ownerToken)) return;
      if (requestStillOwned(this.ownership(), epoch, ownerToken)) {
        if (["INVENTORY_NOT_AVAILABLE","CATALOG_PRODUCT_NOT_SELLABLE","CATALOG_SKU_NOT_FOUND"].includes((error as {code?:string})?.code??""))
          this.invalidateQuote({syncError:problemCopy(error),selectedSku:null});
        else this.setData({ quoteView:null, error: problemCopy(error) });
      }
    } finally { if (requestStillOwned(this.ownership(), epoch, ownerToken)) this.setData({ busy: false }); }
  },
  refreshQuote() {
    if (this.checkoutBlocked()) return;
    this.invalidateQuote({}, true);
    this.setData({ error: "请确认最新费用后再提交订单。" });
    void this.requestQuote();
  },
  selectPoints(event:WechatMiniprogram.RadioGroupChange){
    if(this.checkoutBlocked()||this.data.quoteExpired||this.data.pointsMaximum===null)return;
    const credit=this.data.creditInput?creditCents(this.data.creditInput):0;
    if(!Number.isFinite(credit)||credit>0)return;
    const choice=event.detail.value;
    if(choice!=="use"&&choice!=="none")return;
    const points=choice==="use"?this.data.pointsMaximum:0;
    if(choice==="use"&&points<=0||points===this.data.pointsInput)return;
    // The view snapshot only preserves layout while prices are blank. Discard
    // the executable quote first; confirmOrder must never use quoteView.
    this.invalidateQuote({pointsInput:points,pointsMaximum:this.data.pointsMaximum,fulfillmentOpen:this.data.fulfillmentOpen,quoteView:this.data.quoteView});
    void this.requestQuote();
  },
  toggleFulfillment(){this.setData({fulfillmentOpen:!this.data.fulfillmentOpen});},
  async loadCoupons(){const sku=this.data.selectedSku;if(!sku||!this.mounted||!this.visible)return;const attempt=++this.couponAttempt,epoch=this.requestEpoch,token=currentSessionToken(),quantity=this.data.quantity;
    this.setData({couponState:'loading',eligibleCoupons:[],couponError:''});
    try{const result=await eligibleCoupons(this,sku.id,quantity);if(!requestStillOwned(this.ownership(),epoch,token)||attempt!==this.couponAttempt)return;
      if(!result||!Array.isArray(result.items)||result.items.some(c=>typeof c.id!=='string'||c.thresholdCents!==19800||c.discountCents!==2000||!Number.isFinite(Date.parse(c.expiresAt))))throw Error('COUPON_RESPONSE_INVALID');
      const available=result.items.map(c=>({...c,expiryLabel:rewardExpiry(c.expiresAt)}));
      if(this.data.couponId&&!available.some(c=>c.id===this.data.couponId)){
        this.invalidateQuote({},true);
        this.setData({eligibleCoupons:available,couponState:'error',couponError:'已选优惠券不可用，请重新选择'});
      }else this.setData({eligibleCoupons:available,couponState:'ready',couponError:''});
    }catch{if(requestStillOwned(this.ownership(),epoch,token)&&attempt===this.couponAttempt)this.setData({eligibleCoupons:[],couponState:'error',couponError:'优惠券暂时无法加载，可重试或选择不用'});}
  },
  openCoupons(){if(!this.data.busy&&!this.data.loading&&!this.data.navigating)this.setData({couponSheetOpen:true});},
  closeCoupons(){if(!this.data.busy)this.setData({couponSheetOpen:false});},
  stopCouponTap(){},
  chooseCoupon(event:WechatMiniprogram.TouchEvent){if(this.data.busy||this.data.loading||this.data.navigating)return;
    const id=String(event.currentTarget.dataset.id??'');if(id&&(this.data.couponState==='loading'||!this.data.eligibleCoupons.some(c=>c.id===id)))return;
    if(this.data.recoveryQuoteId||this.data.syncError||!this.visible||!this.mounted)return;
    ++this.couponAttempt;
    this.invalidateQuote({couponId:id,couponLabel:id?'− ¥20.00':'不使用优惠券',couponSheetOpen:false,couponState:'ready',couponError:'',...(id?{creditInput:''}:{})});
    void this.requestQuote();
  },
  async confirmOrder() {
    if(this.data.rewardMode)return;
    const quote = this.data.quote,recovery=this.data.recoveryQuoteId;
    if(recovery){if(this.data.busy||this.data.loading||this.data.navigating||!currentSessionToken())return;}
    else{
      if (this.checkoutBlocked() || !quote || !this.verifySelection(quote)) return;
      if (!this.data.runtimeEnabled) { this.setData({ error: "下单暂未开放，可先查看商品。" }); return; }
      if (this.data.quoteExpired || quoteClockView(this.data.quoteClock ?? createQuoteClock(quote.expiresAt, quote.serverTime)).expired) { this.refreshQuote(); return; }
    }
    const epoch = this.requestEpoch;
    const ownerToken = currentSessionToken();
    const quoteId=recovery||quote!.id,current=()=>requestStillOwned(this.ownership(),epoch,ownerToken);
    this.setData({ busy: true, error: "", recoveryQuoteId:quoteId });
    try {
      if(!current())return;
      const order=await submitCheckoutOrder(quoteId,current);
      if(!current())return;
      this.stopCountdown();
      this.setData({ quote: null, quoteView:null, quoteClock: null, quoteExpired: false,recoveryQuoteId:"" });
      const qualification=bindQualificationOrder(this.qualificationKey,order.productCode??quote?.item?.productCode??'',order.id);
      wx.redirectTo({ url: `/pages/order-detail/index?id=${encodeURIComponent(order.id)}${qualification}`, fail: () => {
        if(current())this.setData({ busy: false, error: "订单已创建，但详情页暂时无法打开；可从“我的订单”查看。" });
      } });
    } catch (error) {
      if (this.authenticationFailure(error, epoch, ownerToken)) return;
      if (!requestStillOwned(this.ownership(), epoch, ownerToken)) return;
      const errorCopy = problemCopy(error);
      if(checkoutQuoteRejected(error)){
        this.setData({busy:false,recoveryQuoteId:""});
        this.invalidateQuote({}, true);
        this.setData({ error: errorCopy });
        if((error as {code?:string})?.code!=='SHARING_TERMS_UNAVAILABLE')void this.load();
      }else this.setData({busy:false,error:"尚未确认是否已建单。请先核对原订单。"});
    }
  },
  back() {
    if(this.data.rewardMode){if(this.data.rewardBusy)return;wx.navigateBack({fail:()=>this.data.rewardFromCare?wx.switchTab({url:'/pages/home/index'}):wx.redirectTo({url:'/pages/rewards/index'})});return;}
    if(this.data.couponSheetOpen){this.closeCoupons();return;}
    if (this.data.busy || this.data.navigating) return;
    const epoch=this.requestEpoch,token=currentSessionToken();
    const current=()=>requestStillOwned(this.ownership(),epoch,token);
    this.setData({ navigating: true });
    const fail=()=>{
      if(!current())return;
      this.setData({navigating:false});
      wx.showToast({title:"暂时无法返回，请重试",icon:"none"});
    };
    wx.navigateBack({fail:()=>{
      if(!current())return;
      const code=this.data.productCode;
      if(validProductCode(code))wx.redirectTo({url:`/pages/product/index?id=${encodeURIComponent(code)}`,fail});
      else wx.switchTab({url:"/pages/shop/index",fail});
    }});
  }
});
