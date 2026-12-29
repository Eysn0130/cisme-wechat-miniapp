import {beijingDateParts,beijingDateTimeLabel} from '../../services/business-time';
import type {PointRules} from '../../services/points';
import { retainReadPresentation } from "../../services/read-presentation";
import { requireMemberAccess, retainMemberSnapshot } from "../../services/api";
import { clearAuthenticationRedirectSuppression, request } from "../../services/api";
import { currentChromeStyle } from "../../services/layout";
import {commerceContextRevision} from '../../services/commerce-command-store';
import {defaultMemberAvatar,localMemberAvatar} from '../../services/member-avatar';

type ShareLink = { officerShareId?:string|null; shareId: string; targetType: string; targetRef: string; state: string; createdAt: string; expiresAt: string };
const shortCode = (id: string) => id.slice(0, 8).toUpperCase();
const linkId=/^[a-f0-9]{32}$/;
const invitationRows=(links:ShareLink[])=>links.slice(0,5).map(link=>({...link,code:shortCode(link.shareId),
  date:beijingDateParts(link.createdAt).date.replace(/-/g,'.'),
  label:link.state==='active'?'可分享':link.state==='expired'?'已过期':'已失效'}));

Page({
  shareOwner:'',shareContext:-1,
  shareTimer:undefined as ReturnType<typeof setTimeout>|undefined,
  clearShareTimer(){
    if(this.shareTimer!==undefined)clearTimeout(this.shareTimer);
    this.shareTimer=undefined;
  },
  watchShareExpiry(link:ShareLink,attempt:number){
    this.clearShareTimer();
    const check=()=>{
      if(!this.data.pageAlive||attempt!==this.data.attempt||this.data.shareId!==link.shareId)return;
      const left=Date.parse(link.expiresAt)-Date.now();
      if(left>0){
        // A 30-day invitation can outlive the signed timer delay supported by JS.
        this.shareTimer=setTimeout(check,Math.min(left,86400000));
        return;
      }
      this.shareTimer=undefined;
      wx.hideShareMenu();
      this.setData({shareReady:false,shareId:'',officerShareId:'',shareCode:'待生成',expiresAt:'',expiryLabel:'',
        history:this.data.history.map(row=>row.shareId===link.shareId?{...row,state:'expired',label:'已过期'}:row)});
    };
    check();
  },
  data: { rulesOpen:false, rulesExpanded:false, purchaseRules:null as PointRules|null, invitationReady:false,shareReady:false,expiryLabel:'',chromeStyle: currentChromeStyle(), loading: true, preparing: false, leaving: false, pageAlive: true, attempt: 0, displayName: "CISME 会员",memberAvatar:defaultMemberAvatar,memberBadge:'',shareId: "", officerShareId:"",shareCode: "待生成", expiresAt: "", commercialEligible:false, referralAvailable:false, referralCode:"", referralError:"", history: [] as Array<ShareLink & { code: string; date: string; label: string }>, error: "" },
  onLoad() { wx.hideShareMenu(); },
  onResize() { this.setData({ chromeStyle: currentChromeStyle() }); },
  onShow() {
    this.data.pageAlive = true;
    if (!retainMemberSnapshot(this)) {
      this.setData({ invitationReady:false,shareReady:false,attempt: this.data.attempt + 1, loading: true, preparing: false, displayName: "CISME 会员",memberAvatar:defaultMemberAvatar,memberBadge:'',shareId: "", officerShareId:"",shareCode: "待生成",
        expiresAt: "", commercialEligible: false, referralAvailable:false, referralCode: "", referralError: "", history: [], error: "" });
      wx.hideShareMenu();
    }
    if (!requireMemberAccess()) { this.setData({ loading: false, error: "登录后即可查看邀请记录。" }); return; }
    this.setData({ pageAlive: true, leaving: false });
    void this.load();
  },
  onHide() {
    this.clearShareTimer();wx.hideShareMenu();
    this.data.attempt += 1;
    this.shareOwner='';this.shareContext=-1;
    this.setData({shareReady:false,preparing:false,officerShareId:''});
    this.closePointsRules();
  },
  onUnload() { this.clearShareTimer();this.data.pageAlive = false; this.data.attempt += 1; },
  async load(event?: WechatMiniprogram.TouchEvent) {
    if (event?.type && event.type !== "recover") clearAuthenticationRedirectSuppression();
    this.clearShareTimer();
    const attempt = this.data.attempt + 1;
    const token = getApp<IAppOption>().globalData.sessionToken;
    const context=commerceContextRevision();this.shareOwner='';this.shareContext=-1;
    const preserve = retainReadPresentation(this);
    this.setData({ attempt, loading: true, shareReady:false, preparing: false, error: "", referralError:"", ...(!preserve ? { invitationReady:false, displayName: "CISME 会员", shareId: "", officerShareId:"",shareCode: "待生成",
      expiresAt: "", commercialEligible: false, referralAvailable:false, referralCode: "", history: [] } : {}) });
    wx.hideShareMenu();
    try {
      const [member, links, commercial] = await Promise.all([request<{display_name:string;avatar_data_url?:string;avatar_revision?:string;displayIdentity?:string}>({ path: "/v1/me/profile" }), request<ShareLink[]>({ path: "/v1/me/shares?targetType=invite" }),
        request<{canShare:boolean;officer:{state:string;referralCode:string}|null}>({path:"/v1/me/sharing-officer"}).catch(()=>({canShare:false,officer:null}))]);
      if (!this.data.pageAlive || attempt !== this.data.attempt || token !== getApp<IAppOption>().globalData.sessionToken||context!==commerceContextRevision()) return;
      const memberAvatar=await localMemberAvatar(member.avatar_data_url,member.avatar_revision);
      if (!this.data.pageAlive || attempt !== this.data.attempt || token !== getApp<IAppOption>().globalData.sessionToken||context!==commerceContextRevision()) return;
      this.shareOwner=token;this.shareContext=context;
      const invitations = links.filter((link) => link.targetType === "invite" && link.targetRef === "home");
      const active = invitations.find((link) => link.state === "active");
      const referralAvailable=commercial.canShare===true&&commercial.officer?.state==='active';
      this.setData({ invitationReady:true,displayName: member.display_name || "CISME 会员",memberAvatar,memberBadge:member.displayIdentity??'',shareId: active?.shareId ?? "",officerShareId:'', shareCode: active ? shortCode(active.shareId) : "待生成", expiresAt: active?.expiresAt ?? "", commercialEligible:referralAvailable,referralAvailable,referralCode:commercial.officer?.referralCode||'',referralError:'', history: invitationRows(invitations), loading: false });
      // Retrying a failed history read leaves link creation to the existing share action.
      if (event?.type !== "recover" && (active || referralAvailable)) void this.prepareCurrentShare(attempt);
    } catch {
      if (this.data.pageAlive && attempt === this.data.attempt&&token===getApp<IAppOption>().globalData.sessionToken&&context===commerceContextRevision()) this.setData({ invitationReady:false,memberAvatar:defaultMemberAvatar,memberBadge:'',shareId:"",shareCode:"待生成",referralCode:"",commercialEligible:false,referralAvailable:false,history:[],loading: false, error: "暂时无法加载邀请记录，请重试。" });
    }
  },
  async prepareCurrentShare(attempt: number) {
    const token = this.shareOwner, context = this.shareContext;
    const current = () => !!token && this.data.pageAlive && this.data.attempt === attempt
      && token === getApp<IAppOption>().globalData.sessionToken && context === commerceContextRevision();
    if(!current()||this.data.preparing||this.data.shareReady)return;
    this.setData({preparing:true,referralError:''});
    try {
      const link = await request<ShareLink>({path:'/v1/shares',method:'POST',idempotencyKey:`officer-invite-${Date.now().toString(36)}`,data:{targetType:'invite',targetRef:'home'}});
      if (!current()) return;
      if(!linkId.test(link.shareId)||link.targetType!=='invite'||link.targetRef!=='home'||
        !(Date.parse(link.expiresAt)>Date.now())||(this.data.referralAvailable||link.officerShareId)&&!linkId.test(link.officerShareId??''))
        throw Error('INVITATION_SHARE_INVALID');
      this.setData({shareReady:true,shareId:link.shareId,officerShareId:link.officerShareId??'',shareCode:shortCode(link.shareId),expiresAt:link.expiresAt,expiryLabel:beijingDateTimeLabel(link.expiresAt)});
      wx.showShareMenu({menus:['shareAppMessage']});
      this.watchShareExpiry(link,attempt);
      // A create returns the canonical link without its creation date. Only
      // read back history when needed, never create twice on the same tap.
      if(!this.data.history.some(row=>row.shareId===link.shareId)){
        const rows=await request<ShareLink[]>({path:'/v1/me/shares?targetType=invite'}).catch(()=>null);
        if(rows&&current()&&this.data.shareReady)this.setData({history:invitationRows(rows.filter(row=>row.targetType==='invite'&&row.targetRef==='home'))});
      }
    } catch {
      if (current()) this.setData({referralError:'分享信息暂未同步，请重试'});
    } finally {
      if (current()) this.setData({preparing:false});
    }
  },
  copyReferralCode(){if(!this.data.loading&&this.data.referralCode&&this.shareOwner&&this.shareOwner===getApp<IAppOption>().globalData.sessionToken&&this.shareContext===commerceContextRevision())wx.setClipboardData({data:this.data.referralCode});},
  openReferralConfirm(){wx.navigateTo({url:"/pages/sharing-officer/index?mode=referrer",fail:()=>wx.showToast({title:"推荐人页面暂时无法打开",icon:"none"})});},
  async prepare() {
    if (this.data.loading || this.data.preparing || this.data.leaving || !this.data.pageAlive) return;
    return this.prepareCurrentShare(this.data.attempt);
  },
  back() {
    if (this.data.leaving) return;
    this.setData({ leaving: true });
    wx.navigateBack({ fail: () => wx.switchTab({ url: "/pages/profile/index", fail: () => { if (this.data.pageAlive) this.setData({ leaving: false }); wx.showToast({ title: "暂时无法返回，请重试", icon: "none" }); } }) });
  },
  async showPointsRules(){
    const attempt=this.data.attempt;
    const current=()=>this.data.pageAlive&&attempt===this.data.attempt;
    try{
      const guide=await request<{policy:{rules:PointRules}|null}>({path:'/v1/points/guide',authMode:'public'});
      if(current())this.setData({purchaseRules:guide.policy?.rules??null,rulesExpanded:false,rulesOpen:true});
    }catch{if(current())wx.showToast({title:'积分规则暂未加载',icon:'none'});}
  },
  closePointsRules(){if(this.data.rulesOpen)this.setData({rulesOpen:false,rulesExpanded:false});},
  keepPointsRulesOpen(){},
  toggleRuleDetails(){this.setData({rulesExpanded:!this.data.rulesExpanded});},
  onShareAppMessage(){const own=this.data.pageAlive&&this.shareOwner&&this.shareOwner===getApp<IAppOption>().globalData.sessionToken&&this.shareContext===commerceContextRevision(),ready=own&&this.data.shareReady&&this.data.shareId&&new Date(this.data.expiresAt).getTime()>Date.now(),params=[ready?`share_id=${this.data.shareId}`:'',ready&&this.data.officerShareId?`officer_share=${this.data.officerShareId}`:''].filter(Boolean).join('&');return {title:'邀请你一起记录头皮护理',path:`/pages/home/index${params?'?'+params:''}`};}
});
