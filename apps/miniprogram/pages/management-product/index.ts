import { waitForProductForm } from "./form-layout";
import { cancelPageScrollRestore, clearPageScroll, pausePageScroll, rememberPageScroll, resumePageScroll } from "../../services/native-scroll-restore";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { authorityProjection, hasCapability, type AuthorityProjection } from "../../services/authority";
import { retainMemberSnapshot } from "../../services/api";
import { commerceContextRevision } from "../../services/commerce-command-store";
import { adjustInventory, centsToYuan, createProduct, managementProduct, packagedCatalogImages, parseYuanToCents, publishProduct, qualifyProduct, updateProduct, type CatalogProduct } from "../../services/commerce";
import { currentChromeStyle } from "../../services/layout";
import { catalogCover, catalogEdition, hiddenHistoricalCatalogImage, nativeCatalogImage } from "../../services/catalog";
import {
  createProductDraftState,
  keepLocalDraftAgainstLatest,
  loadRemoteDraft,
  reconcileProductDraft,
  type ProductDraft,
  type ProductDraftState
} from "../../services/product-draft-state";

function field(event: WechatMiniprogram.CustomEvent<{ value: string }>): string { return event.detail.value; }
function problem(error: unknown): string { const candidate = error as { title?: string; message?: string }; return candidate?.title || candidate?.message || "操作未完成，请检查后重试。"; }
function sessionToken(): string { return getApp<IAppOption>().globalData.sessionToken; }

Page({
  onPageScroll(event: { scrollTop: number }) {
    if (this.visible) rememberPageScroll(this, event);
  },
  cancelScrollRestore() { cancelPageScrollRestore(this); },
  dismissNativeKeyboardOnTap,
  dirty: false,
  lifecycleEpoch: 0,
  editorSession: null as {token:string;revision:number}|null,
  draftRevision: 0,
  rejectedCreateCode: "",
  discardPromptEpoch: null as number | null,
  visible: false,
  data: {
    chromeStyle: currentChromeStyle(), authority: null as AuthorityProjection | null, id: "", product: null as CatalogProduct | null,
    createCodeTaken: false, latestUnavailable: false, accessPending: true, loading: true, refreshing: false, saving: false, dirty: false, conflict: false, canSaveDraft: true, error: "", originalImageRetained: false,
    name: "", code: "", subtitle: "", description: "", imagePath: packagedCatalogImages[0] as string, skuCode: "", skuLabel: "", priceYuan: "",
    baseRevision: "", qualificationReason: "", qualificationEvidence: "", publicationReason: "", stockDelta: "", stockReason: "",
    canProduct: false, canQualify: false, canInventory: false, offerPhotos: [] as string[]
  },
  onResize() { this.setData({ chromeStyle: currentChromeStyle() }); },
  onLoad(query: Record<string, string | undefined>) { this.setData({ id: query.id ?? "" }); },
  async onShow() {
    this.visible = true;
    this.lifecycleEpoch += 1;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const revision = commerceContextRevision();
    const previous = this.editorSession;
    const preserve = retainMemberSnapshot(this) && (!previous || (previous.token === ownerToken && previous.revision === revision));
    this.editorSession = { token: ownerToken, revision };
    if (!preserve) this.clearSensitiveDraft();
    // Keep an unsaved draft in memory, but hide it until the returning operator is verified.
    this.setData({ saving: false, loading: true, accessPending: true, error: "", canProduct: false, canQualify: false, canInventory: false });
    try {
      const authority = await authorityProjection();
      if (!this.owns(epoch, ownerToken)) return;
      const canProduct = hasCapability(authority, "commerce.product.manage");
      const canQualify = hasCapability(authority, "commerce.qualification.manage");
      const canInventory = hasCapability(authority, "commerce.inventory.manage");
      if (authority.version !== 1) {
        this.denyAccess("暂时无法核对商品管理权限。");
        return;
      }
      if (!authority.managementAvailable || (!canProduct && !canQualify && !canInventory)) {
        this.denyAccess();
        return;
      }
      if (!canProduct && this.dirty) this.clearSensitiveDraft();
      this.setData({ accessPending: false, authority, canProduct, canQualify, canInventory });
      await this.load("refresh");
      if (!this.owns(epoch, ownerToken)) return;
      const key = this.scrollKey();
      resumePageScroll(this, key, () => this.owns(epoch, ownerToken) && !this.data.accessPending &&
        !this.data.error && !this.data.loading && !this.data.conflict && key === this.scrollKey(), waitForProductForm);
    } catch (error) {
      if (!this.owns(epoch,ownerToken) || this.accessDenied(error)) return;
      clearPageScroll(this);
      this.setData({loading:false,refreshing:false,error:"暂时无法核对商品管理权限。"});
    }
  },
  retryRead() {
    if(this.visible && !this.data.loading && !this.data.saving && !this.data.refreshing)void this.onShow();
  },
  denyAccess(message = "当前账号没有商品管理权限。"){
    this.lifecycleEpoch++;
    this.editorSession = null;
    this.clearSensitiveDraft();
    this.setData({loading:false,accessPending:true,error:message});
  },
  accessDenied(error:unknown){
    const status=(error as {status?:number})?.status;
    if(status!==401&&status!==403)return false;
    this.denyAccess(status===401 ? "登录状态已变化，请重新登录。" : undefined);
    return true;
  },
  scrollKey() {
    const { id, baseRevision, authority } = this.data;
    return JSON.stringify([sessionToken(), id, baseRevision, authority?.capabilities]);
  },
  onHide() {
    if (this.data.offerPhotos.length) this.clearSensitiveDraft();
    if (!this.data.accessPending && !this.data.saving && !this.data.loading && !this.data.error) {
      pausePageScroll(this, this.scrollKey());
    } else clearPageScroll(this);
    this.visible = false;
    this.lifecycleEpoch += 1;
  },
  onUnload() { if (this.data.offerPhotos.length) this.clearSensitiveDraft(); clearPageScroll(this); this.visible = false; this.lifecycleEpoch += 1; if (this.dirty) wx.disableAlertBeforeUnload(); },
  owns(epoch?: number, ownerToken = sessionToken()) {
    // A stale callback must never clear a newer editor. For the live editor,
    // AUTH_REVOKED can clear the session before its rejection reaches the page.
    if (!this.visible || (epoch !== undefined && this.lifecycleEpoch !== epoch) || !this.editorSession) return false;
    if (ownerToken && ownerToken === sessionToken() && ownerToken === this.editorSession.token &&
        this.editorSession.revision === commerceContextRevision()) return true;
    this.denyAccess(sessionToken() ? "登录状态已变化，请重新核验。" : "登录状态已变化，请重新登录。");
    return false;
  },
  clearSensitiveDraft() {
    this.rejectedCreateCode = "";
    this.draftRevision += 1;
    clearPageScroll(this);
    this.dirty = false;
    wx.disableAlertBeforeUnload();
    this.setData({
      authority: null, product: null, createCodeTaken: false, latestUnavailable: false, loading: true, refreshing: false, saving: false, dirty: false, conflict: false, canSaveDraft: true,
      error: "", originalImageRetained: false, name: "", code: "", subtitle: "", description: "", imagePath: packagedCatalogImages[0], skuCode: "", skuLabel: "",
      priceYuan: "", baseRevision: "", qualificationReason: "", qualificationEvidence: "", publicationReason: "", stockDelta: "", stockReason: "",
      canProduct: false, canQualify: false, canInventory: false, offerPhotos: []
    });
  },
  draftValues(): ProductDraft {
    const { name, code, subtitle, description, imagePath, skuCode, skuLabel, priceYuan } = this.data;
    return { name, code, subtitle, description, imagePath, skuCode, skuLabel, priceYuan };
  },
  draftState(): ProductDraftState<CatalogProduct> | null {
    if (!this.data.product) return null;
    return {
      product: this.data.product,
      draft: this.draftValues(),
      baseRevision: this.data.baseRevision,
      dirty: this.dirty,
      conflict: this.data.conflict,
      canSave: this.data.canSaveDraft
    };
  },
  applyDraftState(state: ProductDraftState<CatalogProduct>) {
    this.draftRevision += 1;
    this.dirty = state.dirty;
    if (!state.dirty) wx.disableAlertBeforeUnload();
    this.setData({ product: state.product, ...state.draft, baseRevision: state.baseRevision, dirty: state.dirty, conflict: state.conflict, canSaveDraft: state.canSave });
  },
  mark(values: WechatMiniprogram.IAnyObject) {
    if (!this.owns() || !this.data.canProduct) return;
    this.draftRevision += 1;
    if (!this.dirty) {
      this.dirty = true;
      wx.enableAlertBeforeUnload({ message: "商品草稿尚未保存，确定离开吗？" });
    }
    this.setData({ ...values, dirty: true });
  },
  nameChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ name: field(e) }); },
  codeChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) {
    if (this.data.product) return;
    const code = field(e);
    this.mark({ code, createCodeTaken: !!this.rejectedCreateCode && code.trim().toLowerCase() === this.rejectedCreateCode });
  },
  subtitleChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ subtitle: field(e) }); },
  descriptionChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ description: field(e) }); },
  skuCodeChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ skuCode: field(e) }); },
  skuLabelChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ skuLabel: field(e) }); },
  priceChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { this.mark({ priceYuan: field(e) }); },
  qualificationReasonChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { if (this.owns() && this.data.canQualify) this.setData({ qualificationReason: field(e) }); },
  qualificationEvidenceChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { if (this.owns() && this.data.canQualify) this.setData({ qualificationEvidence: field(e) }); },
  publicationReasonChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { if (this.owns() && this.data.canProduct) this.setData({ publicationReason: field(e) }); },
  stockDeltaChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { if (this.owns() && this.data.canInventory) this.setData({ stockDelta: field(e) }); },
  stockReasonChange(e: WechatMiniprogram.CustomEvent<{ value: string }>) { if (this.owns() && this.data.canInventory) this.setData({ stockReason: field(e) }); },
  async load(mode: "refresh" | "trusted-operation" = "refresh") {
    if (!this.owns()) return;
    if (!this.data.id) { this.setData({ loading: false, refreshing: false, error: "" }); return; }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    const preserveDraft = this.dirty && Boolean(this.data.product);
    this.setData(preserveDraft ? { loading: false, refreshing: true, error: "" } : { loading: true, error: "" });
    try {
      const raw = await managementProduct(this.data.id);
      if (!this.owns(epoch, ownerToken)) return;
      const product = { ...raw, image: nativeCatalogImage(raw.image) };
      const edition = catalogEdition(raw.code);
      if (edition) {
        // The warehouse mapping binds a specific SKU, public cover and price.
        // These records must never enter the single-product editor.
        const sku = raw.variants?.[0];
        if (raw.productId !== this.data.id || raw.id !== raw.code || raw.sourceKind !== "admin" ||
            !sku || raw.variants.length !== 1 || sku.code !== "AIGERONG_V4_" + edition ||
            raw.currency !== "CNY" || sku.currency !== "CNY" || sku.priceCents !== raw.price ||
            product.image !== nativeCatalogImage(catalogCover(edition))) {
          this.denyAccess("商品与规格不匹配，请重新加载。");
          return;
        }
        const offerPhotos = [product.image, ...[1,2,3,4,5].map(n => product.image.replace(/cover\.jpg(?=\?|$)/, "main-0"+n+".jpg"))];
        this.setData({product,offerPhotos,canProduct:false,canQualify:false,canInventory:false,canSaveDraft:false,
          loading:false,refreshing:false,latestUnavailable:false,priceYuan:centsToYuan(sku.priceCents)});
        return;
      }
      const current = this.draftState();
      const state = current
        ? reconcileProductDraft(current, product, mode, packagedCatalogImages[0])
        : createProductDraftState(product, packagedCatalogImages[0]);
      this.applyDraftState(state);
      this.setData({ loading: false, refreshing: false, latestUnavailable: false, originalImageRetained: hiddenHistoricalCatalogImage(raw.image) });
    } catch (error) {
      if (this.owns(epoch,ownerToken) && !this.accessDenied(error)) this.setData({ loading: false, refreshing: false, latestUnavailable: true, error: problem(error) });
    }
  },
  canResolveDraft() {
    const { accessPending, loading, refreshing, saving, latestUnavailable, canProduct, conflict, product, id, authority } = this.data;
    return this.owns() && !accessPending && !loading && !refreshing && !saving && !latestUnavailable &&
      canProduct && conflict && !!id && product?.productId === id && authority?.managementAvailable &&
      hasCapability(authority, "commerce.product.manage");
  },
  keepLocalDraft() {
    if (!this.canResolveDraft()) return;
    const current = this.draftState();
    if (current) {
      this.applyDraftState(keepLocalDraftAgainstLatest(current));
      this.setData({ error: "" });
    }
  },
  async loadRemoteDraft() {
    const epoch = this.lifecycleEpoch;
    const owner = sessionToken();
    if (!this.canResolveDraft() || this.discardPromptEpoch === epoch) return;
    const current = this.draftState();
    if (!current) return;
    if (current.dirty) {
      const context = commerceContextRevision();
      const revision = this.draftRevision;
      const snapshot = JSON.stringify(current);
      this.discardPromptEpoch = epoch;
      try {
        const choice = await wx.showModal({
          title: "放弃当前草稿？",
          content: "加载最新商品资料后，未保存的修改将无法恢复。",
          cancelText: "取消", confirmText: "放弃草稿", confirmColor: "#9a3d55"
        });
        if (!this.owns(epoch, owner) || !choice.confirm || context !== commerceContextRevision() ||
            !this.canResolveDraft() || revision !== this.draftRevision || snapshot !== JSON.stringify(this.draftState())) return;
      } catch {
        this.owns(epoch, owner);
        return;
      } finally {
        if (this.discardPromptEpoch === epoch) this.discardPromptEpoch = null;
      }
    }
    this.applyDraftState(loadRemoteDraft(current, packagedCatalogImages[0]));
    this.setData({ error: "" });
  },
  payload() {
    const priceCents = parseYuanToCents(this.data.priceYuan);
    const fields = { code: this.data.code, name: this.data.name, subtitle: this.data.subtitle, description: this.data.description,
      sku: { code: this.data.skuCode, label: this.data.skuLabel, priceCents } };
    return this.data.product ? fields : { ...fields, imagePath: this.data.imagePath };
  },
  writeBlocked() {
    return !this.owns() || !!catalogEdition(this.data.product?.code) || this.data.saving || this.data.loading || this.data.refreshing || this.data.latestUnavailable ||
      this.data.conflict || !this.data.canSaveDraft;
  },
  async save() {
    if (!this.data.canProduct || this.writeBlocked() || (this.data.id && !this.data.product) || this.data.createCodeTaken) return;
    if (!this.data.product && (catalogEdition(this.data.code.trim().toLowerCase()) || /^AIGERONG_V4_0[1-7]$/i.test(this.data.skuCode.trim()))) {
      this.setData({error:"该编码已用于云仓商品，请更换编码。"});
      return;
    }
    const submitted = this.draftValues();
    const current = this.data.product;
    if (!current && this.rejectedCreateCode && submitted.code.trim().toLowerCase() === this.rejectedCreateCode) return;
    let payload: WechatMiniprogram.IAnyObject;
    try { payload = this.payload(); }
    catch { wx.showToast({ title: "价格须为最多两位小数的人民币元", icon: "none" }); return; }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    this.setData({ saving: true });
    try {
      const product = current
        ? await updateProduct(current.productId, { ...payload, expectedVersion: current.version, sku: { ...(payload.sku as WechatMiniprogram.IAnyObject), id: current.variants[0]!.id, expectedVersion: current.variants[0]!.version, expectedPriceVersion: current.variants[0]!.priceVersion } })
        : await createProduct(payload);
      if (!this.owns(epoch, ownerToken)) return;
      // A final native input event may arrive after the controls have been disabled.
      // Use the committed version for the next save, keeping only edits made in flight.
      const saved = createProductDraftState({ ...product, image: nativeCatalogImage(product.image) }, packagedCatalogImages[0]);
      const latest = this.draftValues();
      for (const key of Object.keys(latest) as (keyof ProductDraft)[]) {
        if (key !== "code" && latest[key] !== submitted[key] && latest[key] !== saved.draft[key]) {
          saved.draft[key] = latest[key];
          saved.dirty = true;
        }
      }
      const codeChanged = !current && latest.code !== submitted.code && latest.code.trim().toLowerCase() !== product.code;
      this.rejectedCreateCode = "";
      this.applyDraftState(saved);
      this.setData({ id: product.productId, createCodeTaken: false, originalImageRetained: hiddenHistoricalCatalogImage(product.image),
        error: codeChanged ? `已按编码「${product.code}」创建，未使用后输入的「${latest.code}」。` : "" });
      wx.showToast(saved.dirty ? { title: "后续修改尚未保存", icon: "none" } : { title: "商品资料已保存", icon: "success" });
    } catch (error) {
      if (this.owns(epoch, ownerToken)) {
        if(this.accessDenied(error))return;
        const candidate = error as { status?: number; code?: string };
        const replayConflict = candidate.code === "IDEMPOTENCY_CONFLICT";
        const versionConflict = candidate.code === "CATALOG_VERSION_CONFLICT" || candidate.code === "VERSION_CONFLICT";
        if (!current && replayConflict) {
          this.rejectedCreateCode = submitted.code.trim().toLowerCase();
          this.setData({ createCodeTaken: this.data.code.trim().toLowerCase() === this.rejectedCreateCode, error: "" });
        } else if (current && this.data.id && (versionConflict || replayConflict)) {
          // The same operator may have already saved this revision in another session.
          await this.load("refresh");
          if (!this.owns(epoch, ownerToken)) return;
          if (this.data.latestUnavailable) this.setData({ conflict: true, canSaveDraft: false, error: "未能读取最新商品，草稿已保留。" });
          else if (this.data.conflict) this.setData({ error: "商品刚被更新过。请先选择保留当前草稿，或加载最新内容。" });
          else if (this.dirty) this.setData({ error: "商品未保存，请核对当前资料。" });
        } else this.setData({ error: candidate.status === 409 ? "未保存，请核对商品和规格信息。" : problem(error) });
      }
    } finally { if (this.owns(epoch, ownerToken)) this.setData({ saving: false }); }
  },
  adoptTrustedProduct(product: CatalogProduct) {
    const current = this.draftState();
    const safe = { ...product, image: nativeCatalogImage(product.image) };
    this.applyDraftState(current ? reconcileProductDraft(current, safe, "trusted-operation", packagedCatalogImages[0]) : createProductDraftState(safe, packagedCatalogImages[0]));
    this.setData({ originalImageRetained: hiddenHistoricalCatalogImage(product.image) });
  },
  async qualify(e: WechatMiniprogram.TouchEvent) {
    if (!this.data.canQualify || !this.data.product || this.writeBlocked()) return;
    const status = String(e.currentTarget.dataset.status);
    const { qualificationReason, qualificationEvidence } = this.data;
    if (status === "eligible" && !this.data.qualificationEvidence.trim()) { wx.showToast({ title: "确认可售前，请填写资质凭证。", icon: "none" }); return; }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    this.setData({ saving: true });
    try {
      const product = await qualifyProduct(this.data.product.productId, { expectedVersion: this.data.product.version, status, reason: qualificationReason, evidenceRef: qualificationEvidence });
      if (!this.owns(epoch, ownerToken)) return;
      this.adoptTrustedProduct(product);
      this.setData({
        qualificationReason: this.data.qualificationReason === qualificationReason ? "" : this.data.qualificationReason,
        qualificationEvidence: this.data.qualificationEvidence === qualificationEvidence ? "" : this.data.qualificationEvidence
      });
      wx.showToast({ title: "商品资质已更新", icon: "success" });
    } catch (error) { if (this.owns(epoch, ownerToken) && !this.accessDenied(error)) wx.showToast({ title: problem(error), icon: "none" }); }
    finally { if (this.owns(epoch, ownerToken)) this.setData({ saving: false }); }
  },
  async publication(e: WechatMiniprogram.TouchEvent) {
    if (!this.data.canProduct || !this.data.product || this.writeBlocked()) return;
    const action = String(e.currentTarget.dataset.action);
    const { publicationReason } = this.data;
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    this.setData({ saving: true });
    try {
      const product = await publishProduct(this.data.product.productId, { expectedVersion: this.data.product.version, action, reason: publicationReason });
      if (!this.owns(epoch, ownerToken)) return;
      this.adoptTrustedProduct(product);
      if (this.data.publicationReason === publicationReason) this.setData({ publicationReason: "" });
      wx.showToast({ title: action === "publish" ? "已上架" : "已下架", icon: "success" });
    } catch (error) { if (this.owns(epoch, ownerToken) && !this.accessDenied(error)) wx.showToast({ title: problem(error), icon: "none" }); }
    finally { if (this.owns(epoch, ownerToken)) this.setData({ saving: false }); }
  },
  async inventory() {
    const product = this.data.product;
    const sku = product?.variants[0];
    if (!this.data.canInventory || !sku || this.writeBlocked()) return;
    if (!/^-?[1-9]\d*$/.test(this.data.stockDelta.trim())) { wx.showToast({ title: "库存调整须为非零整数", icon: "none" }); return; }
    const { stockDelta, stockReason } = this.data;
    const delta = Number(stockDelta);
    if (!Number.isSafeInteger(delta)) { wx.showToast({ title: "库存调整超出范围", icon: "none" }); return; }
    const epoch = this.lifecycleEpoch;
    const ownerToken = sessionToken();
    this.setData({ saving: true });
    try {
      await adjustInventory(sku.id, { expectedVersion: sku.inventoryVersion, delta, reason: stockReason });
      if (!this.owns(epoch, ownerToken)) return;
      this.setData({
        stockDelta: this.data.stockDelta === stockDelta ? "" : this.data.stockDelta,
        stockReason: this.data.stockReason === stockReason ? "" : this.data.stockReason
      });
      // Inventory changes do not advance the editable product / price revision.
      await this.load("refresh");
      if (this.owns(epoch, ownerToken)) wx.showToast({ title: "库存调整已保存", icon: "success" });
    } catch (error) { if (this.owns(epoch, ownerToken) && !this.accessDenied(error)) wx.showToast({ title: problem(error), icon: "none" }); }
    finally { if (this.owns(epoch, ownerToken)) this.setData({ saving: false }); }
  },
  back() { wx.navigateBack({ fail: () => wx.redirectTo({ url: "/pages/management-catalog/index" }) }); }
});
