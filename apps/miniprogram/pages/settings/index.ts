import { commerceContextRevision } from "../../services/commerce-command-store";
import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {confirmCreditOwner} from '../../services/points-feedback';
import {birthdayPicker,birthdayMonthColumn,selectedBirthday} from '../../services/member-birthday';
import { memberIdentity, publishMemberIdentity } from "../../services/member-identity";
import { defaultMemberAvatar, localMemberAvatar, prepareAvatarUpload } from "../../services/member-avatar";
import { memberIdentityBadge } from "../../services/display-identity";
import { requireMemberAccess, retainMemberSnapshot } from "../../services/api";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { request, resumeAuthentication, setSessionToken } from "../../services/api";
import { currentChromeStyle, motionDuration } from "../../services/layout";
import { authorityProjection, hasCapability } from "../../services/authority";
import { beijingDateParts } from "../../services/business-time";
import { emptyAddressDraft, makeStoredAddressDraft, mergeAddressDraft, parseQuickAddress, recoverStoredAddressDraft, touchAddressField, validateAddressDraft, type AddressDraft, type AddressField, type AddressLabel, type StoredAddressDraft } from "./address-draft";

function scrollToSettingsError() {
  wx.pageScrollTo({ selector: "#settings-error-summary", duration: motionDuration(200) });
}

const consentPurposeLabels: Record<string, string> = {
  content_storage: "保存投稿资料",
  human_review: "历史投稿复核",
  feed_readonly: "社区精选展示",
  publication: "投稿内容发布"
};

type ContentGrant = { id: string; purpose: string; active?: boolean; granted_at?: string; revoked_at: string | null };

function displayConsent(grant: ContentGrant) {
  const grantedDate = grant.granted_at ? beijingDateParts(grant.granted_at).date : "";
  const canRevoke = grant.active !== false && !grant.revoked_at;
  return {
    ...grant,
    purposeLabel: consentPurposeLabels[grant.purpose] ?? "其他内容授权",
    statusLabel: grant.revoked_at ? "已撤回" : canRevoke ? "已授权" : "已失效",
    grantedDate,
    canRevoke
  };
}

function isAuthenticationFailure(error: unknown): boolean {
  const problem = error as { status?: number; code?: string };
  return problem.status === 401 || problem.code === "MEMBER_NOT_FOUND";
}

interface AddressView {
  id: string; recipientName: string; phone: string; province: string; city: string; district: string; detail: string;
  postalCode: string; nationalCode: string; provinceCode?: string; cityCode?: string; districtCode?: string; label: AddressLabel; labelText: string; summary: string; isDefault: boolean; version: number;
}
const addressLabels: Record<AddressLabel, string> = { home: "家", company: "公司", other: "其他" };
const addressDraftStorageKey = "cisme.addressDraft.v1";
function addressView(item: Omit<AddressView, "labelText" | "summary">): AddressView {
  return { ...item, labelText: addressLabels[item.label] ?? "其他", summary: `${item.province}${item.city===item.province?'':item.city}${item.district} ${item.detail}` };
}

Page({
  dismissNativeKeyboardOnTap,
  openCareProfile(){if(this.data.leaving||this.data.workingConsentId||this.data.confirmingLogout||this.data.loggingOut||this.data.leavePromptOpen||this.data.profileBusy||this.data.avatarBusy||this.data.phoneBusy||this.data.addressBusy)return;this.setData({careProfileOpen:true});},
  closeCareProfile(){this.setData({careProfileOpen:false});},
  profileSessionToken: "",
  profileVisible: true,
  requestedAddressSection: false,
  requestedProfileSection: false,
  addressRecoverySnapshot: null as StoredAddressDraft | null,
  addressOwnerEpoch: 0,
  clipboardAttempt: 0,
  deletingAddress:false,
  addressImportAttempt: 0,
  avatarAttempt: 0,
  data: { careProfileOpen:false, profileIdentity:"" as ReturnType<typeof memberIdentityBadge>, avatarUrl: defaultMemberAvatar, avatarPayload: null as string | null, avatarChanged: false, avatarBusy: false, profileVersion: 0, profileCompleted: false, profileDirty: false, profileAttempt: 0, communityVisible: false, publicStatus: "private", publicReviewNote: "", nicknameInvalid: false, displayName: "", wechatHandle: "", memberId: "", memberCode: "",...birthdayPicker(),birthdayDirty:false,birthdaySupported:false, profileBusy: false, profileReady: false, profileError: "", authenticated: false, phoneLoading: false, phoneEnabled: false, phoneBound: false, phoneMasked: "", phoneBusy: false, phoneError: "", leavePromptOpen:false, editingProfile:false, editingAddresses:false, canManageMembers:false, addresses: [] as AddressView[], addressesEnabled:true, addressesReady:false, addressesLoading:false, addressesError:"", addressAttempt:0, addressBusy:false, addressDirty:false, addressEditorOpen:false, addressDraft:emptyAddressDraft(), addressQuickInput:"", addressParsing:false, addressParseStatus:"idle" as "idle"|"success"|"partial"|"failed", addressParseSummary:"", addressParseWarnings:[] as string[], addressFieldErrors:{} as Partial<Record<AddressField,string>>, addressConflict:false, addressRecoveryAvailable:false, addressRecoveryTime:"", chromeStyle: currentChromeStyle(), consents: [] as ReturnType<typeof displayConsent>[], loading: true, confirmingLogout: false, loggingOut: false, sessionStatus: "unknown", workingConsentId: "", loadAttempt: 0, revokeAttempt: 0, pageAlive: true, leaving: false, operationStatus: "", errorAction: "load" as "load" | "revoke" | "auth", error: "" },
  onLoad(query:Record<string,string|undefined>) { this.data.pageAlive = true; this.requestedAddressSection=query.section==="addresses"; this.requestedProfileSection=query.section==="profile"; if(this.requestedAddressSection)this.setData({editingAddresses:true}); else if(this.requestedProfileSection)this.setData({editingProfile:true}); },
  onResize() { this.setData({ chromeStyle: currentChromeStyle() }); },
  onShow() {
    this.data.pageAlive = true;
    this.profileVisible = true;
    const memberChanged = !retainMemberSnapshot(this);
    if (memberChanged) this.clearMemberSnapshot();
    if (!requireMemberAccess()) { this.setData({ loading: false, errorAction: "auth", error: "登录后可查看和修改个人设置。" }); return; }
    this.setData({ leaving: false, canManageMembers:false, ...(memberChanged && this.requestedAddressSection ? {editingAddresses:true} : {}), ...(memberChanged && this.requestedProfileSection ? {editingProfile:true} : {}) });
    void this.loadSettingsBootstrap(); void this.loadAddresses(); void this.loadManagementAccess();
  },
  onHide() {
    this.profileVisible = false;
    cancelPageReads(this);
    this.data.loadAttempt += 1;
    if(this.data.workingConsentId)this.setData({operationStatus:""});
    this.data.profileAttempt += 1;
    if(this.data.profileBusy)this.setData({profileBusy:false,profileError:"资料保存结果尚未确认，请重新加载后核对。"});
    this.clipboardAttempt = (this.clipboardAttempt ?? 0) + 1;
    // wx.chooseAddress temporarily hides this page. Its explicit selection
    // remains bound to the same member, editor and attempt until return.
    this.avatarAttempt = (this.avatarAttempt ?? 0) + 1;
    if (this.data.avatarBusy) this.setData({ avatarBusy: false });
  },
  clearMemberSnapshot() {
    this.addressOwnerEpoch++;
    this.setData({careProfileOpen:false});
    this.profileSessionToken = "";
    this.addressRecoverySnapshot = null;
    this.setData({
      loadAttempt: this.data.loadAttempt + 1, profileAttempt: this.data.profileAttempt + 1,
      addressAttempt: this.data.addressAttempt + 1, revokeAttempt: this.data.revokeAttempt + 1,
      avatarUrl: defaultMemberAvatar, profileIdentity:"", avatarPayload: null, avatarChanged: false, avatarBusy: false,
      profileVersion: 0, profileCompleted: false, profileDirty: false, communityVisible: false,
      publicStatus: "private", publicReviewNote: "", nicknameInvalid: false, displayName: "", wechatHandle: "",
      memberId: "", memberCode: "",...birthdayPicker(),birthdayDirty:false,birthdaySupported:false, profileBusy: false, profileReady: false, profileError: "",
      authenticated: false, phoneLoading: false, phoneEnabled: false, phoneBound: false, phoneMasked: "",
      phoneBusy: false, phoneError: "", leavePromptOpen: false, editingProfile: false, editingAddresses: false,
      canManageMembers: false, addresses: [], addressesReady: false, addressesLoading: false, addressesError: "",
      addressBusy: false, addressDirty: false, addressEditorOpen: false, addressDraft: emptyAddressDraft(),
      addressQuickInput: "", addressParsing: false, addressParseStatus: "idle", addressParseSummary: "",
      addressParseWarnings: [], addressFieldErrors: {}, addressConflict: false,
      addressRecoveryAvailable: false, addressRecoveryTime: "", consents: [], loading: false,
      confirmingLogout: false, loggingOut: false, sessionStatus: "invalid", workingConsentId: "",
      operationStatus: "", error: ""
    });
    this.syncUnloadGuard();
  },
  async loadManagementAccess() { const token=getApp<IAppOption>().globalData.sessionToken; try { const projection=await authorityProjection(); if(this.data.pageAlive && token===getApp<IAppOption>().globalData.sessionToken)this.setData({canManageMembers:hasCapability(projection,"member.profile.read")}); } catch { if(this.data.pageAlive&&token===getApp<IAppOption>().globalData.sessionToken)this.setData({canManageMembers:false}); } },
  onUnload() {
    this.data.pageAlive = false;
    this.profileVisible = false;
    cancelPageReads(this);
    this.data.profileAttempt += 1;
    this.clipboardAttempt = (this.clipboardAttempt ?? 0) + 1;
    this.addressImportAttempt = (this.addressImportAttempt ?? 0) + 1;
    this.avatarAttempt = (this.avatarAttempt ?? 0) + 1;
    this.data.loadAttempt += 1;
    this.data.revokeAttempt += 1;
    this.data.addressAttempt += 1;
    wx.disableAlertBeforeUnload();
  },
  async loadSettingsBootstrap() {
    const token = getApp<IAppOption>().globalData.sessionToken;
    const attempt = ++this.data.loadAttempt;
    let snapshotReceived = false;
    this.setData({ loading: true, phoneLoading: true, profileError: "", phoneError: "", error: "" });
    try {
      const snapshot = await pageRead<any>(this,{ path: "/v1/bootstrap/settings", cacheTags: ["member"] });
      if (!this.data.pageAlive || token !== getApp<IAppOption>().globalData.sessionToken || attempt !== this.data.loadAttempt) return;
      const profile = snapshot.settings.profile;
      this.setData({ authenticated:true,profileIdentity:memberIdentityBadge(profile.displayIdentity),phoneEnabled:snapshot.settings.phone.enabled,phoneBound:snapshot.settings.phone.bound,phoneMasked:snapshot.settings.phone.masked || "",
        consents:snapshot.settings.consents.map(displayConsent),sessionStatus:"valid" });
      snapshotReceived = true;
      if (this.data.profileDirty) return;
      const current=()=>this.data.pageAlive && this.profileVisible && !this.data.leaving && token === getApp<IAppOption>().globalData.sessionToken && attempt === this.data.loadAttempt;
      if(!current() || !this.acceptProfileSnapshot(profile,token))return;
      await this.loadProfileAvatar(profile,token,current);
    } catch (error) {
      if (!this.data.pageAlive || attempt !== this.data.loadAttempt || token !== getApp<IAppOption>().globalData.sessionToken) return;
      if (snapshotReceived) { this.setData({profileError:"头像暂未加载，请重新加载资料。手机号和授权信息已更新。"}); return; }
      const invalid=isAuthenticationFailure(error);
      this.setData({loading:false,phoneLoading:false,profileError:"会员资料暂未加载，请重试。",phoneError:"暂时无法查看手机号绑定情况。",sessionStatus:invalid?"invalid":"unknown",errorAction:invalid?"auth":"load",error:invalid?"登录已过期，请重新登录。返回本页后可继续查看已有授权。":"设置暂时无法加载，请检查网络后重试。"},scrollToSettingsError);
    } finally { if (this.data.pageAlive && attempt === this.data.loadAttempt && token === getApp<IAppOption>().globalData.sessionToken) this.setData({loading:false,phoneLoading:false}); }
  },
  async loadProfile() {
    const token = getApp<IAppOption>().globalData.sessionToken;
    if (this.data.profileDirty && this.profileSessionToken === token) return;
    if (this.profileSessionToken !== token) this.setData({profileDirty:false,displayName:"",wechatHandle:"",avatarUrl:defaultMemberAvatar,avatarChanged:false,avatarPayload:null});
    const attempt = ++this.data.profileAttempt;
    this.setData({profileReady:this.profileSessionToken === token && this.data.profileReady, profileError:""});
    if (!token) { this.profileSessionToken=""; this.setData({profileDirty:false,avatarUrl:defaultMemberAvatar}); return; }
    try {
      const profile = await request<any>({path:"/v1/me/profile", authMode:"optional"});
      const current=()=>this.data.pageAlive && this.profileVisible && !this.data.leaving && attempt === this.data.profileAttempt && token === getApp<IAppOption>().globalData.sessionToken;
      if(!current() || !this.acceptProfileSnapshot(profile,token))return;
      await this.loadProfileAvatar(profile,token,current);
    } catch { if(this.data.pageAlive && attempt === this.data.profileAttempt && token === getApp<IAppOption>().globalData.sessionToken)this.setData({profileError:"会员资料暂未加载，请重试。"}); }
  },
  acceptProfileSnapshot(profile:any,token:string):boolean {
    if(this.data.profileDirty)return false;
    const known=memberIdentity();
    if(known && known.id === profile.id && known.profile_revision > (profile.profile_revision || 0)){
      this.profileSessionToken=token;
      this.setData({displayName:known.display_name,avatarUrl:known.avatarUrl,profileVersion:known.profile_revision,profileReady:false,profileError:"资料已有更新，已显示最新昵称，请重新加载后继续修改。"});
      return false;
    }
    if(this.profileSessionToken === token && profile.profile_revision < this.data.profileVersion)return false;
    const sameMember=this.profileSessionToken === token && this.data.memberId === profile.id;
    const avatarUrl=!profile.avatar_data_url ? defaultMemberAvatar : sameMember ? this.data.avatarUrl : known && known.id === profile.id ? known.avatarUrl : defaultMemberAvatar;
    this.profileSessionToken=token;confirmCreditOwner(profile.id);
    publishMemberIdentity({id:profile.id,display_name:profile.display_name,avatarUrl,profile_revision:profile.profile_revision || 0,completed_at:profile.completed_at,public_status:profile.public_status});
    this.setData({...birthdayPicker(profile.birthday_month_day),birthdayDirty:false,birthdaySupported:Object.prototype.hasOwnProperty.call(profile,"birthday_month_day"),displayName:profile.display_name,wechatHandle:profile.wechat_handle || "",avatarUrl,memberId:profile.id,memberCode:profile.user_code || "",avatarPayload:null,avatarChanged:false,profileVersion:profile.profile_revision || 0,profileCompleted:Boolean(profile.completed_at),communityVisible:profile.community_visible === true,publicStatus:profile.public_status || "private",publicReviewNote:profile.public_review_note || "",profileReady:true,nicknameInvalid:false},()=>this.checkAddressDraftRecovery(profile.id));
    return true;
  },
  async loadProfileAvatar(profile:any,token:string,current:()=>boolean) {
    try {
      const avatarUrl=await localMemberAvatar(profile.avatar_data_url,profile.avatar_revision);
      if(!current() || this.data.profileDirty || this.data.memberId !== profile.id || this.data.profileVersion !== (profile.profile_revision || 0))return;
      const known=memberIdentity();if(known && known.id === profile.id && known.profile_revision > (profile.profile_revision || 0))return;
      if(avatarUrl === defaultMemberAvatar && profile.avatar_data_url)throw new Error("PROFILE_AVATAR_UNAVAILABLE");
      publishMemberIdentity({id:profile.id,display_name:profile.display_name,avatarUrl,profile_revision:profile.profile_revision || 0,completed_at:profile.completed_at,public_status:profile.public_status});
      this.setData({avatarUrl});
    } catch { if(current() && !this.data.profileDirty && this.data.profileVersion === (profile.profile_revision || 0))this.setData({profileError:"会员资料已加载，头像暂未显示，请重新加载资料。"}); }
  },
  markProfileDirty() {
    this.setData({profileDirty:true,profileError:""});
    this.syncUnloadGuard();
  },
  syncUnloadGuard() {
    if (this.data.profileDirty || this.data.addressDirty || this.data.workingConsentId || this.data.addressBusy) wx.enableAlertBeforeUnload({message:"还有未完成的修改，请保存或放弃后再离开。"});
    else wx.disableAlertBeforeUnload();
  },
  birthdayColumn(event:{detail:{column:number;value:number}}){
    if(!this.data.profileReady||!this.data.birthdaySupported||this.data.profileBusy||this.data.avatarBusy)return;
    const patch=birthdayMonthColumn(this.data.birthdayRanges,this.data.birthdayIndex,event.detail);if(patch)this.setData(patch);
  },
  chooseBirthday(event:{detail:{value:number[]}}){
    if(!this.data.profileReady||!this.data.birthdaySupported||this.data.profileBusy||this.data.avatarBusy)return;
    const patch=selectedBirthday(event.detail.value);if(patch){this.setData({...patch,birthdayDirty:true});this.markProfileDirty();}
  },
  clearBirthday(){if(this.data.profileReady&&this.data.birthdaySupported&&!this.data.profileBusy&&!this.data.avatarBusy){this.setData({...birthdayPicker(),birthdayDirty:true});this.markProfileDirty();}},
  editDisplayName(event:WechatMiniprogram.Input) { if(this.data.displayName === event.detail.value)return; this.setData({displayName:event.detail.value,nicknameInvalid:false}); this.markProfileDirty(); },
  editWechatHandle(event:WechatMiniprogram.Input) { if(this.data.wechatHandle === event.detail.value)return; this.setData({wechatHandle:event.detail.value}); this.markProfileDirty(); },
  reviewNickname(event:WechatMiniprogram.CustomEvent) {
    if (event.detail.pass === false) this.setData({nicknameInvalid:true,profileError:"昵称未通过微信审核，请修改后保存。"});
  },
  async chooseAvatar(event:WechatMiniprogram.CustomEvent) {
    const path = event.detail.avatarUrl;
    if (this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut || this.data.leavePromptOpen || this.data.phoneBusy || !path || !this.data.profileReady || this.data.avatarBusy || this.data.profileBusy) return;
    const token = getApp<IAppOption>().globalData.sessionToken;
    const attempt = this.avatarAttempt = (this.avatarAttempt ?? 0) + 1;
    const current = () => this.data.pageAlive && token === getApp<IAppOption>().globalData.sessionToken && attempt === this.avatarAttempt;
    this.setData({avatarBusy:true,profileError:""});
    try {
      const payload = await prepareAvatarUpload(this as unknown as WechatMiniprogram.Page.TrivialInstance,path);
      if (!current()) return;
      this.setData({avatarUrl:path,avatarPayload:payload,avatarChanged:true}); this.markProfileDirty();
    } catch { if(current())this.setData({profileError:"头像未处理成功，请重新选择；原头像保持不变。"}); }
    finally { if(current())this.setData({avatarBusy:false}); }
  },
  removeAvatar() { if(this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy)return; this.setData({avatarUrl:defaultMemberAvatar,avatarPayload:null,avatarChanged:true}); this.markProfileDirty(); },
  async reloadProfile() {
    if(this.data.profileBusy || this.data.avatarBusy)return;
    if(this.data.profileDirty) {
      const result=await wx.showModal({title:"重新加载会员资料？",content:"重新加载会放弃未保存的修改，并显示最新资料。",confirmText:"重新加载"});
      if(!result.confirm)return;
    }
    this.setData({profileDirty:false});this.syncUnloadGuard();await this.loadProfile();
  },
  async saveProfile(event?:WechatMiniprogram.CustomEvent) {
    if(!this.profileVisible || this.data.leaving || this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut || this.data.leavePromptOpen || this.data.phoneBusy || this.data.profileBusy || !this.data.profileReady || this.data.avatarBusy || this.data.nicknameInvalid) return;
    if(!this.profileSessionToken || this.profileSessionToken !== getApp<IAppOption>().globalData.sessionToken)return;
    const submittedName = event?.detail?.value?.nickname;
    if(typeof submittedName === "string")this.setData({displayName:submittedName});
    const token = getApp<IAppOption>().globalData.sessionToken;
    const memberId = this.data.memberId;confirmCreditOwner(memberId);
    const version = this.data.profileVersion;
    const submittedBirthday = this.data.birthdayDirty ? this.data.birthday || null : undefined;
    const attempt = ++this.data.profileAttempt;
    const current = () => this.data.pageAlive && this.profileVisible && !this.data.leaving && attempt === this.data.profileAttempt && token === getApp<IAppOption>().globalData.sessionToken;
    this.setData({profileBusy:true, profileError:""});
    try {
      const profile = await request<any>({path:"/v1/me/profile", method:"PUT", data:{displayName:this.data.displayName,wechatHandle:this.data.wechatHandle,expectedVersion:version,...(this.data.birthdayDirty?{birthdayMonthDay:this.data.birthday||null}:{}),...(this.data.avatarChanged ? {avatarDataUrl:this.data.avatarPayload} : {})}});
      if(!current())return;
      if(profile?.id !== memberId || typeof profile.display_name !== "string" || !profile.display_name.trim() || !Number.isSafeInteger(profile.profile_revision) || profile.profile_revision <= version)throw new Error("INVALID_SAVED_PROFILE");
      if(submittedBirthday !== undefined && profile.birthday_month_day !== submittedBirthday)throw new Error("INVALID_SAVED_BIRTHDAY");
      this.profileSessionToken=token;
      const known=memberIdentity();
      if(known && known.id === profile.id && known.profile_revision > profile.profile_revision){
        this.setData({displayName:known.display_name,avatarUrl:known.avatarUrl,profileVersion:known.profile_revision,profileDirty:false,profileBusy:false,profileReady:false,avatarPayload:null,avatarChanged:false,profileError:"资料已有更新，已显示最新昵称，请重新加载后继续修改。"});
        this.syncUnloadGuard();return;
      }
      const fallbackAvatar=!profile.avatar_data_url ? defaultMemberAvatar : this.data.avatarChanged ? this.data.avatarUrl : known && known.id === profile.id ? known.avatarUrl : this.data.avatarUrl;
      const publish = (avatarUrl:string) => publishMemberIdentity({id:profile.id,display_name:profile.display_name,avatarUrl,profile_revision:profile.profile_revision,completed_at:profile.completed_at,public_status:profile.public_status});
      // The server receipt owns the saved name and revision. Local avatar work
      // must not delay them or turn a successful save into a stale edit.
      publish(fallbackAvatar);
      this.setData({...birthdayPicker(profile.birthday_month_day),birthdayDirty:false,birthdaySupported:Object.prototype.hasOwnProperty.call(profile,"birthday_month_day"),displayName:profile.display_name,wechatHandle:profile.wechat_handle || "",memberId:profile.id,profileVersion:profile.profile_revision,profileCompleted:Boolean(profile.completed_at),communityVisible:profile.community_visible === true,publicStatus:profile.public_status || "private",publicReviewNote:profile.public_review_note || "",profileDirty:false,profileReady:true,profileBusy:false,nicknameInvalid:false,avatarPayload:null,avatarChanged:false,avatarUrl:fallbackAvatar});
      this.syncUnloadGuard();
      wx.showToast({title:"会员资料已保存",icon:"success"});
      try {
        const avatarUrl=await localMemberAvatar(profile.avatar_data_url,profile.avatar_revision);
        if(!current() || this.data.profileVersion !== profile.profile_revision || this.data.profileDirty)return;
        const known=memberIdentity();if(known && known.id === profile.id && known.profile_revision > profile.profile_revision)return;
        if(avatarUrl === defaultMemberAvatar && profile.avatar_data_url){this.setData({profileError:"资料已保存，头像暂未加载，请重新加载资料。"});return;}
        publish(avatarUrl);this.setData({avatarUrl});
      } catch { if(current() && this.data.profileVersion === profile.profile_revision)this.setData({profileError:"资料已保存，头像暂未加载，请重新加载资料。"}); }
    } catch(error) { if(current())this.setData({profileError:(error as {title?:string}).title || "资料尚未确认，请重新加载后核对。"}); }
    finally { if(this.data.pageAlive && attempt === this.data.profileAttempt && token === getApp<IAppOption>().globalData.sessionToken)this.setData({profileBusy:false}); }
  },
  async loadPhone() {
    const token = getApp<IAppOption>().globalData.sessionToken;
    this.setData({ authenticated: Boolean(token), phoneLoading:Boolean(token), phoneEnabled: false, phoneBound: false, phoneMasked: "", phoneError: "" });
    if (!token) return;
    try {
      const result = await request<{enabled:boolean;bound:boolean;masked:string}>({path:"/v1/me/phone",authMode:"optional"});
      if (this.data.pageAlive && token === getApp<IAppOption>().globalData.sessionToken) this.setData({ phoneEnabled: result.enabled, phoneBound: result.bound, phoneMasked: result.masked || "" });
    } catch { if (this.data.pageAlive && token === getApp<IAppOption>().globalData.sessionToken) this.setData({ phoneError: "暂时无法查看手机号绑定情况，其他账号功能仍可使用。" }); }
    finally { if(this.data.pageAlive && token === getApp<IAppOption>().globalData.sessionToken)this.setData({phoneLoading:false}); }
  },
  async unbindPhone() {
    if(!this.profileVisible||this.data.phoneLoading||this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut || this.data.leavePromptOpen || this.data.phoneBusy || this.data.profileBusy || this.data.avatarBusy || !this.data.phoneBound)return;
    const token=getApp<IAppOption>().globalData.sessionToken,revision=commerceContextRevision(),attempt=this.data.loadAttempt;
    if(!token)return;
    this.setData({phoneBusy:true,phoneError:""});
    try {
      const answer=await wx.showModal({title:"解除联系电话绑定？",content:"将删除当前会员保存的联系电话；微信会员身份、昵称与护理记录不受影响。",confirmText:"解除绑定"});
      if(!answer.confirm || !this.data.pageAlive || !this.profileVisible || !this.data.phoneBound || attempt!==this.data.loadAttempt || revision!==commerceContextRevision() || token!==getApp<IAppOption>().globalData.sessionToken)return;
      await request({path:"/v1/me/phone",method:"DELETE"});
      if(this.data.pageAlive && token===getApp<IAppOption>().globalData.sessionToken){this.setData({phoneBound:false,phoneMasked:""});const identity=memberIdentity();if(identity)publishMemberIdentity({...identity,phone_masked:null});}
    }catch(error){if(this.data.pageAlive && token===getApp<IAppOption>().globalData.sessionToken)this.setData({phoneError:(error as {title?:string}).title || "解绑未确认，请核对当前状态"});}
    finally{if(this.data.pageAlive)this.setData({phoneBusy:false});}
  },
  async confirmProfileLeave():Promise<boolean> {
    if(this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy)return false;
    if(!this.data.profileDirty)return true;
    if(this.data.leavePromptOpen)return false;
    this.setData({leavePromptOpen:true});
    const result=await wx.showModal({title:"资料尚未保存",content:"现在离开将放弃本次修改；已有会员资料不受影响。",confirmText:"放弃修改",cancelText:"继续编辑"}).catch(()=>({confirm:false}));
    if(this.data.pageAlive)this.setData({leavePromptOpen:false});
    if(result.confirm){this.profileSessionToken="";this.setData({profileDirty:false,profileReady:false});this.syncUnloadGuard();}
    return result.confirm;
  },
  addressOwner() {
    const token=getApp<IAppOption>().globalData.sessionToken,revision=commerceContextRevision();
    const epoch=this.addressOwnerEpoch,memberId=this.data.memberId;
    return ()=>this.data.pageAlive&&epoch===this.addressOwnerEpoch&&revision===commerceContextRevision()
      &&!!token&&token===getApp<IAppOption>().globalData.sessionToken&&(!memberId||memberId===this.data.memberId);
  },
  async loadAddresses() {
    const token = getApp<IAppOption>().globalData.sessionToken;
    const attempt = ++this.data.addressAttempt;
    this.setData({addressesLoading:true,addressesError:""});
    if(!token){this.setData({addresses:[],addressesReady:false,addressesLoading:false});return;}
    try{
      const result=await request<{enabled:boolean;maxAddresses:number;addresses:Array<Omit<AddressView,"labelText"|"summary">>}>({path:"/v1/me/addresses"});
      if(!this.data.pageAlive || attempt!==this.data.addressAttempt || token!==getApp<IAppOption>().globalData.sessionToken)return;
      this.setData({addressesEnabled:result.enabled,addresses:result.addresses.map(addressView),addressesReady:true,addressesError:result.enabled?"":"地址簿暂不可用，当前不会收集收货地址。"});
    }catch(error){if(this.data.pageAlive && attempt===this.data.addressAttempt && token===getApp<IAppOption>().globalData.sessionToken)this.setData({addressesReady:false,addressesError:(error as {title?:string}).title||"收货地址暂时无法同步，请重试。"});}
    finally{if(this.data.pageAlive && attempt===this.data.addressAttempt)this.setData({addressesLoading:false});}
  },
  checkAddressDraftRecovery(ownerMemberId?:string) {
    ownerMemberId=ownerMemberId || this.data.memberId;
    if(!ownerMemberId)return;
    const stored=recoverStoredAddressDraft(wx.getStorageSync<unknown>(addressDraftStorageKey),ownerMemberId);
    this.addressRecoverySnapshot=stored;
    if(!stored){this.setData({addressRecoveryAvailable:false,addressRecoveryTime:""});return;}
    const saved=new Date(stored.savedAt);
    const time=`${saved.getMonth()+1}月${saved.getDate()}日 ${String(saved.getHours()).padStart(2,"0")}:${String(saved.getMinutes()).padStart(2,"0")}`;
    this.setData({addressRecoveryAvailable:true,addressRecoveryTime:time});
  },
  persistAddressDraft() {
    const owner=this.data.memberId || memberIdentity()?.id || "";
    if(!owner || !this.data.addressEditorOpen || !this.data.addressDirty)return;
    const stored=makeStoredAddressDraft(owner,this.data.addressDraft,this.data.addressQuickInput);
    this.addressRecoverySnapshot=stored;
    wx.setStorageSync(addressDraftStorageKey,stored);
    this.setData({addressRecoveryAvailable:true,addressRecoveryTime:"刚刚"});
  },
  clearAddressDraftRecovery() {
    this.addressRecoverySnapshot=null;
    wx.removeStorageSync(addressDraftStorageKey);
    this.setData({addressRecoveryAvailable:false,addressRecoveryTime:""});
  },
  restoreAddressDraft() {
    const stored=this.addressRecoverySnapshot;
    if(!stored || stored.ownerMemberId!==this.data.memberId)return;
    this.setData({addressEditorOpen:true,addressDirty:true,addressDraft:stored.draft,addressQuickInput:stored.quickInput,addressParseStatus:"idle",addressParseSummary:"已恢复未保存的地址草稿",addressParseWarnings:[],addressFieldErrors:{},addressConflict:false});
    this.syncUnloadGuard();
  },
  discardRecoveredAddressDraft() {
    this.clearAddressDraftRecovery();
    if(this.data.addressEditorOpen)this.setData({addressEditorOpen:false,addressDirty:false,addressDraft:emptyAddressDraft(),addressQuickInput:"",addressFieldErrors:{},addressConflict:false});
    this.syncUnloadGuard();
  },
  async openAddresses(){
    if(this.data.leaving||this.data.workingConsentId||this.data.confirmingLogout||this.data.loggingOut||this.data.leavePromptOpen||this.data.profileBusy||this.data.avatarBusy||this.data.phoneBusy||this.data.addressBusy)return;
    if(this.data.editingProfile && this.data.profileDirty && !await this.confirmProfileLeave())return;
    if(this.data.editingAddresses && this.data.addressDirty && !await this.confirmAddressLeave())return;
    this.setData({editingProfile:false,editingAddresses:!this.data.editingAddresses,addressEditorOpen:false,addressDirty:false,addressDraft:emptyAddressDraft(),addressQuickInput:"",addressFieldErrors:{},addressConflict:false,addressParseStatus:"idle",addressParseSummary:"",addressParseWarnings:[]});
    this.syncUnloadGuard();
    if(this.data.editingAddresses){this.checkAddressDraftRecovery();if(!this.data.addressesReady)void this.loadAddresses();}
  },
  async newAddress(){
    if(this.data.addressBusy || this.data.leavePromptOpen || this.data.addressEditorOpen || !this.data.addressesEnabled)return;
    if(this.data.addresses.length>=10){wx.showToast({title:"最多保存 10 个地址",icon:"none"});return;}
    if(this.data.addressRecoveryAvailable){
      const current=this.addressOwner(),stored=this.addressRecoverySnapshot;
      this.setData({leavePromptOpen:true});
      const answer=await wx.showModal({title:"发现未完成的地址",content:"可以恢复上次草稿，或丢弃后填写新地址。",confirmText:"恢复草稿",cancelText:"填写新的"}).catch(()=>({confirm:false,cancel:false}));
      if(!current())return;
      this.setData({leavePromptOpen:false});
      if(!this.profileVisible||this.data.addressBusy||this.data.addressEditorOpen||stored!==this.addressRecoverySnapshot)return;
      if(answer.confirm){this.restoreAddressDraft();return;}
      if(!answer.cancel)return;
      this.clearAddressDraftRecovery();
    }
    this.setData({addressEditorOpen:true,addressDirty:false,addressDraft:{...emptyAddressDraft(),isDefault:this.data.addresses.length===0},addressQuickInput:"",addressParseStatus:"idle",addressParseSummary:"",addressParseWarnings:[],addressFieldErrors:{},addressConflict:false});
  },
  editAddress(event:WechatMiniprogram.TouchEvent){
    if(this.data.addressBusy)return;
    const item=this.data.addresses.find(address=>address.id===String(event.currentTarget.dataset.id||""));
    if(!item)return;
    const codes=[item.provinceCode||"",item.cityCode||"",item.districtCode||item.nationalCode||""];
    this.setData({addressEditorOpen:true,addressDirty:false,addressDraft:{...emptyAddressDraft(),id:item.id,recipientName:item.recipientName,phone:item.phone,region:[item.province,item.city,item.district],regionText:[item.province,item.city,item.district].join(" "),regionCodes:codes,regionSource:"server",regionNeedsConfirmation:codes.some(code=>!code),detail:item.detail,postalCode:item.postalCode||"",nationalCode:item.nationalCode||item.districtCode||"",label:item.label,isDefault:item.isDefault,expectedVersion:item.version,clientRequestKey:""},addressQuickInput:"",addressParseStatus:"idle",addressParseSummary:"",addressParseWarnings:codes.some(code=>!code)?["这条旧地址的地区信息不完整，请重新选择所在地区后保存。"]:[],addressFieldErrors:{},addressConflict:false});
  },
  updateAddressDraft(next:AddressDraft,clearedField?:AddressField) {
    if(this.data.addressBusy||!this.data.addressEditorOpen)return;
    const errors={...this.data.addressFieldErrors};if(clearedField)delete errors[clearedField];
    this.setData({addressDraft:next,addressDirty:true,addressConflict:false,addressFieldErrors:errors},()=>this.persistAddressDraft());this.syncUnloadGuard();
  },
  editAddressField(event:WechatMiniprogram.CustomEvent){
    const detail=event.detail as unknown as {field?:string;value?:string};
    const field=String(detail.field||"");
    if(!["recipientName","phone","detail","postalCode"].includes(field))return;
    this.updateAddressDraft(touchAddressField(this.data.addressDraft,field as AddressField,String(detail.value??"")),field as AddressField);
  },
  editAddressQuickInput(event:WechatMiniprogram.CustomEvent){
    if(this.data.addressBusy||!this.data.addressEditorOpen)return;
    const value=String((event.detail as unknown as {value?:string}).value??"").slice(0,500);
    this.setData({addressQuickInput:value,addressDirty:true,addressParseStatus:"idle",addressParseSummary:"",addressParseWarnings:[]},()=>this.persistAddressDraft());this.syncUnloadGuard();},
  recognizeAddressText(){
    if(this.data.addressBusy || this.data.addressParsing || !this.data.addressEditorOpen)return;
    const current=this.addressOwner(),draft=this.data.addressDraft,text=this.data.addressQuickInput;
    this.setData({addressParsing:true,addressParseSummary:"正在本机识别…",addressParseWarnings:[]},()=>{
      if(!current())return;
      if(!this.data.addressEditorOpen||this.data.addressBusy||draft!==this.data.addressDraft||text!==this.data.addressQuickInput){
        this.setData({addressParsing:false,addressParseSummary:""});return;
      }
      const result=parseQuickAddress(text);
      const next=mergeAddressDraft(draft,result.patch,true);
      const summary=result.recognized.length?`已识别：${result.recognized.join("、")}`:"没有识别出可填写的地址，请手动补充。";
      this.setData({addressDraft:next,addressDirty:true,addressParsing:false,addressParseStatus:result.status,addressParseSummary:summary,addressParseWarnings:[...result.warnings,...(result.missing.length?[`仍需补充：${result.missing.join("、")}`]:[])]},()=>this.persistAddressDraft());
      this.syncUnloadGuard();
    });
  },
  pasteAndRecognizeAddress(){
    if(this.data.addressBusy || this.data.addressParsing||!this.data.addressEditorOpen||!this.profileVisible)return;
    const sameMember=this.addressOwner(),draft=this.data.addressDraft,text=this.data.addressQuickInput;
    const attempt=this.clipboardAttempt=(this.clipboardAttempt??0)+1;
    const current=()=>sameMember()&&attempt===this.clipboardAttempt&&this.data.addressEditorOpen&&!this.data.addressBusy&&!this.data.leaving&&this.data.addressDraft===draft;
    wx.getClipboardData({
      success:(result)=>{
        if(!current()||text!==this.data.addressQuickInput)return;
        const value=String(result.data||"").slice(0,500);
        this.setData({addressQuickInput:value},()=>{if(current()&&value===this.data.addressQuickInput)this.recognizeAddressText();});
      },
      fail:(error)=>{if(current() && text===this.data.addressQuickInput&&!String(error.errMsg||"").includes("cancel"))this.setData({addressParseStatus:"failed",addressParseSummary:"未能读取剪贴板",addressParseWarnings:["你仍可在文本框中长按粘贴，或直接手工填写"]});}
    });
  },
  changeAddressRegion(event:WechatMiniprogram.CustomEvent){
    const detail=event.detail as unknown as {value?:string[];code?:string[];postcode?:string};
    const region=Array.isArray(detail.value)?detail.value.map(String):[];
    const codes=Array.isArray(detail.code)?[0,1,2].map(index=>String(detail.code?.[index]||"")):[];
    let next=mergeAddressDraft(this.data.addressDraft,{region,regionCodes:codes,regionSource:"picker",regionNeedsConfirmation:codes.length!==3||codes.some(code=>!code),nationalCode:codes[2]||""},false);
    next={...next,manualTouched:{...next.manualTouched,region:true}};
    if(detail.postcode && !next.manualTouched.postalCode)next={...next,postalCode:String(detail.postcode)};
    this.updateAddressDraft(next,"region");
  },
  selectAddressLabel(event:WechatMiniprogram.CustomEvent){
    const label=String((event.detail as unknown as {label?:string}).label||"") as AddressLabel;
    if(!addressLabels[label])return;
    this.updateAddressDraft(touchAddressField(this.data.addressDraft,"label",label));
  },
  changeAddressDefault(event:WechatMiniprogram.CustomEvent){this.updateAddressDraft(touchAddressField(this.data.addressDraft,"isDefault",Boolean((event.detail as unknown as {value?:boolean}).value)));},
  importWechatAddress(){
    if(this.data.addressBusy||!this.data.addressEditorOpen||this.data.leaving)return;
    const token=getApp<IAppOption>().globalData.sessionToken,ownerId=this.data.memberId;
    const draftKey=this.data.addressDraft.id||this.data.addressDraft.clientRequestKey;
    const attempt=this.addressImportAttempt=(this.addressImportAttempt??0)+1;
    const current=()=>this.data.pageAlive&&!this.data.leaving&&this.data.addressEditorOpen&&token===getApp<IAppOption>().globalData.sessionToken
      &&ownerId===this.data.memberId&&draftKey===(this.data.addressDraft.id||this.data.addressDraft.clientRequestKey)&&attempt===this.addressImportAttempt;
    if(!token||!ownerId){this.setData({addressesError:"暂时无法确认登录状态，请稍后重试。"});return;}
    wx.chooseAddress({
      success:(result)=>{if(!current())return;const region=[result.provinceName||"",result.cityName||"",result.countyName||""];const districtCode=result.nationalCode||"";const next=mergeAddressDraft(this.data.addressDraft,{recipientName:result.userName||"",phone:result.telNumber||"",region,regionCodes:["","",districtCode],regionSource:"wechat",regionNeedsConfirmation:true,detail:(result as typeof result & {detailInfoNew?:string}).detailInfoNew||[result.streetName,result.detailInfo].filter(Boolean).join(""),postalCode:result.postalCode||"",nationalCode:districtCode},true);this.setData({addressEditorOpen:true,addressDirty:true,addressDraft:next,addressParseStatus:"partial",addressParseSummary:"已补入微信收货地址，手动填写的内容已保留。",addressParseWarnings:["请重新选择并核对省、市、区县。"]},()=>{if(current())this.persistAddressDraft();});if(current())this.syncUnloadGuard();},
      fail:(error)=>{if(current()&&!String(error.errMsg||"").includes("cancel"))this.setData({addressesError:"未能读取微信收货地址，你仍可手动填写。"});}
    });
  },
  async confirmAddressLeave():Promise<boolean>{
    if(this.data.addressBusy||this.data.leavePromptOpen)return false;
    if(!this.data.addressDirty)return true;
    const current=this.addressOwner(),draft=this.data.addressDraft,text=this.data.addressQuickInput;
    this.setData({leavePromptOpen:true});
    const result=await wx.showModal({title:"地址尚未保存",content:"现在离开将放弃本次地址修改。",confirmText:"放弃修改",cancelText:"继续编辑"}).catch(()=>({confirm:false}));
    if(!current())return false;
    this.setData({leavePromptOpen:false});
    if(!this.profileVisible||this.data.addressBusy||this.data.addressDraft!==draft||this.data.addressQuickInput!==text)return false;
    if(result.confirm){this.clearAddressDraftRecovery();this.setData({addressDirty:false,addressEditorOpen:false,addressDraft:emptyAddressDraft(),addressQuickInput:"",addressFieldErrors:{},addressConflict:false});this.syncUnloadGuard();}
    return result.confirm;
  },
  async cancelAddressEdit(){if(this.data.addressBusy)return;if(await this.confirmAddressLeave()){this.setData({addressEditorOpen:false,addressDraft:emptyAddressDraft(),addressQuickInput:"",addressFieldErrors:{},addressConflict:false});}},
  async saveAddress(){
    if(this.data.addressBusy||this.data.leavePromptOpen||!this.data.addressEditorOpen||!this.data.addressesEnabled)return;
    const draft=this.data.addressDraft;
    const validation=validateAddressDraft(draft);
    if(!validation.valid){this.setData({addressFieldErrors:validation.errors,addressesError:"地址尚未通过校验，请核对标记字段。"});wx.pageScrollTo({selector:`#address-field-${validation.firstField}`,duration:motionDuration(180)});return;}
    const current=this.addressOwner();
    if(!current())return;
    this.setData({addressBusy:true,addressesError:"",operationStatus:"正在安全保存收货地址…"});this.syncUnloadGuard();
    const data={recipientName:draft.recipientName,phone:draft.phone,province:draft.region[0],city:draft.region[1],district:draft.region[2],detail:draft.detail,postalCode:draft.postalCode,nationalCode:draft.regionCodes[2]||draft.nationalCode,provinceCode:draft.regionCodes[0],cityCode:draft.regionCodes[1],districtCode:draft.regionCodes[2],label:draft.label,isDefault:draft.isDefault,...(draft.id?{expectedVersion:draft.expectedVersion}:{})};
    try{
      await request({path:draft.id?`/v1/me/addresses/${draft.id}`:"/v1/me/addresses",method:draft.id?"PUT":"POST",...(draft.id?{}:{idempotencyKey:draft.clientRequestKey}),data});
      if(!current())return;
      this.clearAddressDraftRecovery();this.setData({addressDirty:false,addressEditorOpen:false,addressDraft:emptyAddressDraft(),addressQuickInput:"",addressFieldErrors:{},addressConflict:false,operationStatus:"收货地址已保存"});this.syncUnloadGuard();await this.loadAddresses();
    }catch(error){if(current()){const problem=error as {title?:string;code?:string};this.setData({addressesError:problem.code==="DELIVERY_ADDRESS_CHANGED"?"这条地址已在其他页面更新。可以加载最新地址，或将当前内容另存为新地址。":problem.title||"地址暂未保存，填写的内容已保留，可以重试。",addressConflict:problem.code==="DELIVERY_ADDRESS_CHANGED",operationStatus:""});this.persistAddressDraft();}}
    finally{if(current()){this.setData({addressBusy:false});this.syncUnloadGuard();}}
  },
  async loadConflictedAddress(){
    const id=this.data.addressDraft.id;if(!id||this.data.addressBusy)return;
    const current=this.addressOwner();
    this.setData({addressBusy:true,operationStatus:"正在加载最新地址…"});
    await this.loadAddresses();
    if(!current())return;
    if(!this.data.addressesReady){this.setData({addressBusy:false,operationStatus:"",addressesError:"暂时无法加载最新地址，当前填写的内容仍保留在本机。"});this.syncUnloadGuard();return;}
    const item=this.data.addresses.find(address=>address.id===id);
    if(item){const codes=[item.provinceCode||"",item.cityCode||"",item.districtCode||item.nationalCode||""];this.clearAddressDraftRecovery();this.setData({addressDraft:{...emptyAddressDraft(),id:item.id,recipientName:item.recipientName,phone:item.phone,region:[item.province,item.city,item.district],regionText:[item.province,item.city,item.district].join(" "),regionCodes:codes,regionSource:"server",regionNeedsConfirmation:codes.some(code=>!code),detail:item.detail,postalCode:item.postalCode||"",nationalCode:item.nationalCode||"",label:item.label,isDefault:item.isDefault,expectedVersion:item.version,clientRequestKey:""},addressDirty:false,addressConflict:false,addressFieldErrors:{},addressesError:"",operationStatus:"已加载最新地址"});}
    else this.setData({addressesError:"这条地址已被删除。可以将当前内容另存为新地址。",operationStatus:""});
    this.setData({addressBusy:false});this.syncUnloadGuard();
  },
  saveConflictedAsNew(){
    if(this.data.addressBusy || !this.data.addressEditorOpen||!this.data.addressConflict||this.data.addresses.length>=10)return;
    const current=this.addressOwner();
    const fresh=emptyAddressDraft();
    const draft={...this.data.addressDraft,id:"",expectedVersion:0,clientRequestKey:fresh.clientRequestKey,isDefault:false};
    this.setData({addressDraft:draft,addressConflict:false,addressesError:"",addressDirty:true},()=>{
      if(!current()||!this.profileVisible||!this.data.addressEditorOpen||this.data.addressDraft.clientRequestKey!==draft.clientRequestKey)return;
      this.persistAddressDraft();void this.saveAddress();
    });
  },
  async setDefaultAddress(event:WechatMiniprogram.TouchEvent){
    if(this.data.addressBusy)return;const item=this.data.addresses.find(address=>address.id===String(event.currentTarget.dataset.id||""));if(!item||item.isDefault)return;
    const current=this.addressOwner();
    if(!current())return;
    this.setData({addressBusy:true,addressesError:"",operationStatus:"正在更新默认地址…"});this.syncUnloadGuard();
    try{await request({path:`/v1/me/addresses/${item.id}/default`,method:"POST",data:{expectedVersion:item.version}});if(current()){this.setData({operationStatus:"默认地址已更新"});await this.loadAddresses();}}
    catch(error){
      if(!current())return;
      this.setData({operationStatus:""});
      await this.loadAddresses();
      if(!current())return;
      if(this.data.addressesReady&&this.data.addresses.some(a=>a.id===item.id&&a.isDefault))this.setData({operationStatus:"默认地址已更新"});
      else if(!this.data.addressesError)this.setData({addressesError:(error as {title?:string}).title||"默认地址更新未确认，请核对当前状态。"});
    }
    finally{if(current()){this.setData({addressBusy:false});this.syncUnloadGuard();}}
  },
  async deleteAddress(event:WechatMiniprogram.TouchEvent){
    if(this.deletingAddress||!this.profileVisible||this.data.addressBusy||this.data.addressesLoading||!this.data.addressesReady)return;
    const item=this.data.addresses.find(address=>address.id===String(event.currentTarget.dataset.id||""));
    const sameMember=this.addressOwner();
    if(!item||!sameMember())return;
    const attempt=this.data.addressAttempt,screen=this.data.loadAttempt,version=item.version;
    this.deletingAddress=true;
    try{
      const result=await wx.showModal({title:"删除这个收货地址？",content:"只删除这条收货地址，账号和历史订单不会删除。",confirmText:"删除",confirmColor:"#8b3f5c"}).catch(()=>({confirm:false}));
      if(!result.confirm||!sameMember()||!this.profileVisible||this.data.addressBusy||screen!==this.data.loadAttempt||
        attempt!==this.data.addressAttempt||!this.data.addresses.some(address=>address.id===item.id&&address.version===version))return;
    }finally{this.deletingAddress=false;}
    this.setData({addressBusy:true,addressesError:"",operationStatus:"正在删除收货地址…"});this.syncUnloadGuard();
    try{await request({path:`/v1/me/addresses/${item.id}`,method:"DELETE",data:{expectedVersion:version}});if(sameMember()){this.setData({operationStatus:"收货地址已删除"});await this.loadAddresses();}}
    catch(error){
      if(!sameMember())return;
      this.setData({operationStatus:""});
      await this.loadAddresses();
      if(!sameMember()||this.data.addressesError)return;
      if(this.data.addressesReady&&this.data.addressesEnabled&&!this.data.addresses.some(a=>a.id===item.id))this.setData({operationStatus:"收货地址已删除"});
      else this.setData({addressesError:(error as {title?:string}).title||"地址删除结果未确认，请核对当前状态。"});
    }
    finally{if(sameMember()){this.setData({addressBusy:false});this.syncUnloadGuard();}}
  },
  copyMemberId(){if(/^[A-Z0-9]{12}$/.test(this.data.memberCode))wx.setClipboardData({data:this.data.memberCode});},
  async load() {
    if(!this.profileVisible)return;
    const token=getApp<IAppOption>().globalData.sessionToken;
    const attempt = this.data.loadAttempt + 1;
    this.setData({ loadAttempt: attempt, consents: [], loading: true, sessionStatus: "unknown", errorAction: "load", error: "" });
    try {
      const consents = await pageRead<ContentGrant[]>(this,{ path: "/v1/me/consents" });
      if (!this.profileVisible || this.data.loadAttempt !== attempt || token!==getApp<IAppOption>().globalData.sessionToken) return;
      this.setData({ consents: consents.map(displayConsent), sessionStatus: "valid", error: "" });
    } catch (error) {
      if (!this.profileVisible || this.data.loadAttempt !== attempt || token!==getApp<IAppOption>().globalData.sessionToken) return;
      const invalid = isAuthenticationFailure(error);
      this.setData({ consents: [], sessionStatus: invalid ? "invalid" : "unknown", errorAction: invalid ? "auth" : "load", error: invalid ? "登录已过期，请重新登录。返回本页后可继续查看已有授权。" : "许可记录暂时无法加载，请检查网络后重试。" }, scrollToSettingsError);
    } finally {
      if (this.data.pageAlive && this.data.loadAttempt === attempt) this.setData({ loading: false });
    }
  },
  reauthenticate() { resumeAuthentication("/pages/settings/index"); },
  async revoke(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id ?? "");
    const record = this.data.consents.find(item => item.id === id && item.canRevoke);
    if (!record || this.data.loading || this.data.sessionStatus !== "valid" || !this.data.pageAlive || this.data.leaving || this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy || this.data.leavePromptOpen || this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut) return;
    const purpose = record.purposeLabel;
    const token = getApp<IAppOption>().globalData.sessionToken;
    let confirmation: { confirm: boolean };
    try {
      confirmation = await wx.showModal({ title: `撤回「${purpose}」授权？`, content: record.purpose === "feed_readonly" ? "这份投稿将停止在社区精选展示。历史记录仍保留。" : "CISME 将停止按这项授权新增使用。历史记录仍保留。", confirmText: "确认撤回" });
    } catch {
      if (this.data.pageAlive) this.setData({ errorAction: "revoke", error: `暂时无法确认撤回“${purpose}”，请重试。` }, scrollToSettingsError);
      return;
    }
    if (!confirmation.confirm || !this.profileVisible || !this.data.pageAlive || this.data.workingConsentId || token !== getApp<IAppOption>().globalData.sessionToken || this.data.sessionStatus !== "valid" || this.data.loading || !this.data.consents.some(item => item.id === id && item.canRevoke)) return;
    const attempt = this.data.revokeAttempt + 1;
    this.setData({ revokeAttempt: attempt, workingConsentId: id, operationStatus: "正在提交撤回请求…", error: "" });
    wx.enableAlertBeforeUnload({ message: "正在确认撤回结果，请稍等后再离开。" });
    try {
      await request({ path: `/v1/consents/${id}/revoke`, method: "POST", idempotencyKey: `consent-revoke-${id}`, data: { reason: "MEMBER_REQUEST" } });
      if (!this.profileVisible || this.data.revokeAttempt !== attempt || token!==getApp<IAppOption>().globalData.sessionToken) return;
      await this.load();
      if (this.data.pageAlive && this.data.revokeAttempt === attempt) this.setData({ operationStatus: "撤回申请已受理。" });
    } catch (error) {
      if(this.profileVisible && this.data.revokeAttempt === attempt && token===getApp<IAppOption>().globalData.sessionToken){
        this.setData({operationStatus:"撤回结果尚未确认，请核对许可状态。"});
        await this.load();
      }
    } finally {
      if (this.data.pageAlive && this.data.revokeAttempt === attempt) {
        this.setData({ workingConsentId: "" });
        this.syncUnloadGuard();
      }
    }
  },
  async logout() {
    if (!this.data.pageAlive || this.data.leaving) return;
    const token=getApp<IAppOption>().globalData.sessionToken;
    if (this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy || this.data.addressBusy || this.data.leavePromptOpen || this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut) { wx.showToast({ title: this.data.loggingOut ? "正在退出当前账号" : this.data.confirmingLogout ? "请先完成退出确认" : "正在确认操作，请稍等", icon: "none" }); return; }
    if (this.data.profileDirty && !await this.confirmProfileLeave()) return;
    if (this.data.addressDirty && !await this.confirmAddressLeave()) return;
    if (!this.data.pageAlive || this.data.leaving || token!==getApp<IAppOption>().globalData.sessionToken) return;
    this.setData({ confirmingLogout: true, error: "" });
    let confirmation: { confirm: boolean };
    try {
      confirmation = await wx.showModal({ title: "确认退出当前账号？", content: "退出后需重新登录。护理记录、投稿、授权和积分记录仍会保留。", confirmText: "确认退出" });
    } catch {
      if (this.data.pageAlive) this.setData({ confirmingLogout: false, errorAction: "auth", error: "暂时无法确认退出，请稍后重试。" }, scrollToSettingsError);
      return;
    }
    if (this.data.pageAlive) this.setData({ confirmingLogout: false });
    if (!confirmation.confirm || !this.data.pageAlive || token!==getApp<IAppOption>().globalData.sessionToken) return;
    this.data.loadAttempt += 1;
    this.clearAddressDraftRecovery();
    setSessionToken("");
    wx.removeStorageSync("cisme.guestBrowsing");
    this.clearMemberSnapshot();
    this.setData({ loggingOut: true, loading: false, consents: [], sessionStatus: "invalid", operationStatus: "正在安全退出当前账号…", error: "" });
    wx.reLaunch({
      url: "/pages/community/index",
      fail: () => {
        if (this.data.pageAlive) this.setData({ loggingOut: false, operationStatus: "", errorAction: "auth", error: "已退出账号。若社区未打开，请返回社区继续浏览。" }, scrollToSettingsError);
      }
    });
  },
  async openAccount() {
    if(this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut || this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy || this.data.addressBusy)return;
    if(this.data.editingAddresses && this.data.addressDirty && !await this.confirmAddressLeave())return;
    if(this.data.editingProfile && !await this.confirmProfileLeave())return;
    this.setData({editingAddresses:false,addressEditorOpen:false,editingProfile:!this.data.editingProfile});
    if(this.data.editingProfile)void this.loadProfile();
  },
  async openSettingsRoute(url:string,failureCopy:string) {
    if(this.data.leaving || this.data.leavePromptOpen || this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut || this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy || this.data.addressBusy)return;
    if(this.data.profileDirty && !await this.confirmProfileLeave())return;
    if(this.data.addressDirty && !await this.confirmAddressLeave())return;
    wx.navigateTo({url,fail:()=>wx.showToast({title:failureCopy,icon:"none"})});
  },
  openLegal() { void this.openSettingsRoute("/pages/legal/index?type=privacy","隐私政策暂时无法打开"); },
  openPrivacyRights() { void this.openSettingsRoute("/pages/privacy-rights/index","数据权利页面暂时无法打开"); },
  openMemberManagement() { if(this.data.canManageMembers)void this.openSettingsRoute("/pages/management-members/index","会员管理暂时无法打开"); },
  async back() {
    if (!this.data.pageAlive || this.data.leaving) return;
    if (this.data.profileBusy || this.data.avatarBusy || this.data.phoneBusy || this.data.addressBusy || this.data.leavePromptOpen || this.data.workingConsentId || this.data.confirmingLogout || this.data.loggingOut) { wx.showToast({ title: this.data.loggingOut ? "正在退出当前账号" : this.data.confirmingLogout ? "请先完成退出确认" : "正在确认操作，请稍等", icon: "none" }); return; }
    if (this.data.profileDirty && !await this.confirmProfileLeave()) return;
    if (this.data.addressDirty && !await this.confirmAddressLeave()) return;
    if (!this.data.pageAlive || this.data.leaving) return;
    this.setData({ leaving: true });
    wx.navigateBack({ fail: () => {
      if (this.data.pageAlive) wx.switchTab({ url: "/pages/profile/index", fail: () => {
      if (!this.data.pageAlive) return;
      this.setData({ leaving: false });
      wx.showToast({ title: "暂时无法返回，请重试", icon: "none" });
    } });
    } });
  }
});
