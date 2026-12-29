import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import{sectionTabValue}from'../../services/section-tabs';
import {beijingDateParts,beijingDateLabel as dateLabel,beijingCivilInstant} from "../../services/business-time";
import { request } from "../../services/api";
import { authorityProjection, hasCapability } from "../../services/authority";
import { cancelPageReads, pageRead } from "../../services/page-requests";
import { currentChromeStyle } from "../../services/layout";
import { commerceContextRevision } from "../../services/commerce-command-store";

type MemberDetail={member:{id:string;displayName:string;accountStatus:string;membershipState:string;commercialEligible:boolean;effectiveAt:string|null;expiresAt:string|null;version:number;referralCode:string|null};rate:{basisPoints:number|null;effectiveAt:string|null;source:"member_override"|"global"|"none"}|null;
  commission:{pendingCents:number;availableCents:number;settledCents:number;settlementAvailable:boolean};scope:{referrals:boolean;orders:boolean;ownOrders:boolean};
  membershipPolicy:{kind:string;termMonths:number|null;rateOptions:number[];serverTime:string;renewalExpiresAt:string|null;rateProposalSuggestedAt:string}};
type SectionRow={id:string;displayName?:string;confirmedAt?:string;createdAt?:string;publishedAt?:string;dateText?:string;verifiedOrderCount?:number;orderNumber?:string;status?:string;statusLabel?:string;productName?:string;totalCents?:number;totalLabel?:string;transactionSourceKind?:string;basisPoints?:number|null;rateLabel?:string;commissionNetCents?:number|null;commissionLabel?:string;title?:string};
type SectionPage={items:SectionRow[];matchingTotal:number;nextCursor:string|null};
type RateForm={mode:"override"|"inherit";percent:string;date:string;time:string;reason:string};
// The detail response does not include an avatar. Reuse the adjacent list's
// resolved local file only after a fresh read of this member succeeded.
type MemberListOrigin = {
  route?: string; lastToken?: string; lastRevision?: number;
  data?: { navigating?: boolean; membersLoaded?: boolean; items?: Array<{
    id:string; displayName:string; avatarSrc:string; displayIdentity?:string; commercialEligible:boolean
  }> };
};
export function listAvatar(member:MemberDetail["member"], token:string, revision:number) {
  const fallback={avatarSrc:"",avatarKind:""};
  if (!token || typeof getCurrentPages!=="function") return fallback;
  const [origin, current] = getCurrentPages().slice(-2) as MemberListOrigin[];
  if (current?.route!=="pages/management-member/index" || origin?.route!=="pages/management-members/commercial/index"
    || !origin.data?.navigating || !origin.data.membersLoaded || token!==origin.lastToken || revision!==origin.lastRevision) return fallback;
  const row = origin.data.items?.find(item=>item.id===member.id && item.displayName===member.displayName);
  if (!row || row.commercialEligible!==member.commercialEligible) return fallback;
  return {avatarSrc:row.avatarSrc, avatarKind:row.displayIdentity || ""};
}
const noDetail={
 accessDenied:false,
 avatarSrc:"",avatarKind:"",
 detail:null,visibleRows:[],visibleTotal:0,visibleCursor:null,sectionLoading:false,sectionLoadingMore:false,sectionError:"",
 canManageRate:false,canManageMembership:false,rateFormVisible:false,rateOptions:[],rateBasisPoints:[],
 effectiveLabel:"",expiresLabel:"",rateLabel:"",legacyCommission:"",expiryDate:"",expiryMinDate:"",
 rateForm:{mode:"override" as const,percent:"",date:"",time:"",reason:""},busy:false,actionError:"",actionStatus:""
};
const money=(value:number)=>`¥${(value/100).toFixed(2)}`;
const orderStatusLabel=(value:string|undefined)=>({paid:"已支付",pending_payment:"待支付",cancelled:"已取消",expired:"已超时"})[value??""]??"状态待核对";

Page({
  dismissNativeKeyboardOnTap,
  sectionCache:{} as Record<string,SectionPage>,
  rateCommand:null as null|{key:string;memberId:string;action:"override"|"inherit";basisPoints?:number;effectiveAt:string;reason:string},
  data:{accessDenied:false,chromeStyle:currentChromeStyle(),avatarSrc:"",avatarKind:"",id:"",detail:null as MemberDetail|null,
    section:"overview",sections:[{id:"overview",label:"概览"},{id:"referrals",label:"推荐"},{id:"orders",label:"订单"},{id:"posts",label:"内容"}],canManageRate:false,canManageMembership:false,
    orderMode:"own-orders",orderModes:[{id:"own-orders",label:"本人购买"},{id:"attributed-orders",label:"推荐成交"}],
    visibleRows:[] as SectionRow[],visibleTotal:0,visibleCursor:null as string|null,sectionLoading:false,sectionLoadingMore:false,sectionError:"",
    effectiveLabel:"",expiresLabel:"",rateLabel:"",legacyCommission:"",expiryDate:"",expiryMinDate:"",rateFormVisible:false,
    rateForm:{mode:"override",percent:"",date:"",time:"",reason:""} as RateForm,
    rateOptions:[] as string[],rateBasisPoints:[] as number[],rateFormIndex:0,
    loading:true,busy:false,alive:true,attempt:0,sectionAttempt:0,error:"",actionError:"",actionStatus:""},
  onLoad(query:Record<string,string|undefined>){this.setData({id:/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(query.id??"")?query.id!.toLowerCase():""});},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  onShow(){this.data.alive=true;this.setData({...noDetail,loading:true,error:""});return this.load();},
  onHide(){this.data.alive=false;this.data.attempt++;this.data.sectionAttempt++;cancelPageReads(this);
    this.sectionCache={};this.rateCommand=null;this.setData({...noDetail,loading:false,error:""});},
  onUnload(){this.onHide();},
  selectSection(event:WechatMiniprogram.TouchEvent){const section=sectionTabValue(event,'section');if(!this.data.sections.some(item=>item.id===section))return;
    this.setData({section});void this.showSection();},
  selectOrderMode(event:WechatMiniprogram.TouchEvent){const mode=String(event.currentTarget.dataset.mode);
    if(mode!=="own-orders"&&mode!=="attributed-orders")return;
    if(mode==="attributed-orders"?!this.data.detail?.scope.orders:!this.data.detail?.scope.ownOrders)return;
    this.setData({orderMode:mode});void this.showSection();},
  sectionKey(){return this.data.section==="orders"?this.data.orderMode:this.data.section;},
  async showSection(){
    const section=this.sectionKey(),cached=this.sectionCache[section];
    this.data.sectionAttempt+=1;
    this.setData({sectionLoadingMore:false});
    if(section==="overview"){
      this.setData({sectionLoading:false,sectionError:"",visibleRows:[],visibleTotal:0,visibleCursor:null});
      return;
    }
    if(cached){this.setData({visibleRows:cached.items,visibleTotal:cached.matchingTotal,visibleCursor:cached.nextCursor,
      sectionLoading:false,sectionError:""});return;}
    this.setData({visibleRows:[],visibleTotal:0,visibleCursor:null,sectionLoading:true,sectionError:""});
    await this.loadSection(section,null);
  },
  onReachBottom(){void this.loadMoreSection();},
  async loadMoreSection(){const cursor=this.data.visibleCursor;if(!this.data.alive||this.data.section==="overview"||!cursor||this.data.sectionLoading||this.data.sectionLoadingMore)return;
    this.setData({sectionLoadingMore:true,sectionError:""});await this.loadSection(this.sectionKey(),cursor);},
  async loadSection(section:string,cursor:string|null){
    const attempt=this.data.attempt,sectionAttempt=this.data.sectionAttempt,token=getApp<IAppOption>().globalData.sessionToken,id=this.data.id;
    try{const page=await pageRead<SectionPage>(this,{path:`/v1/management/members/${id}/sections/${section}?limit=30${cursor?`&cursor=${encodeURIComponent(cursor)}`:""}`});
      if(!this.data.alive||attempt!==this.data.attempt||sectionAttempt!==this.data.sectionAttempt||
        token!==getApp<IAppOption>().globalData.sessionToken||section!==this.sectionKey()||id!==this.data.id)return;
      const earlier:SectionRow[]=cursor?this.sectionCache[section]?.items??[]:[];
      const seen=new Set(earlier.map(item=>item.id));
      const merged=[...earlier,...page.items.filter(item=>!seen.has(item.id)).map(item=>({...item,
        // Referral rows carry no verified display identity. Never inherit the
        // referrer's role or a badge supplied outside the projection.
        avatarKind:"",
        dateText:beijingDateParts(item.confirmedAt||item.createdAt||item.publishedAt||"").date,
        statusLabel:orderStatusLabel(item.status),totalLabel:typeof item.totalCents==="number"?money(item.totalCents):"",
        rateLabel:typeof item.basisPoints==="number"?`${(item.basisPoints/100).toFixed(2)}%`:"",
        commissionLabel:item.transactionSourceKind==="verified_commerce"&&item.status==="paid"&&typeof item.commissionNetCents==="number"
          ?money(item.commissionNetCents):""}))];
      this.sectionCache[section]={...page,items:merged};
      this.setData({visibleRows:merged,visibleTotal:page.matchingTotal,visibleCursor:page.nextCursor,
        sectionLoading:false,sectionLoadingMore:false,sectionError:""});
    }catch(error){if(this.data.alive&&attempt===this.data.attempt&&sectionAttempt===this.data.sectionAttempt&&
      token===getApp<IAppOption>().globalData.sessionToken){
      if([401,403,404].includes((error as {status?:number})?.status??0)){
        this.sectionCache={};this.rateCommand=null;this.data.attempt++;this.data.sectionAttempt++;
        this.setData({...noDetail,loading:false,error:"成员或访问权限已变化，请重新核验。"});return;
      }
      this.setData({sectionLoading:false,sectionLoadingMore:false,
        sectionError:(error as {title?:string}).title||"此分类暂未加载，请重试。"});
    }}
  },
  retrySection(){if(!this.data.alive||!this.data.detail||this.data.section==="overview"||this.data.sectionLoading||this.data.sectionLoadingMore)return;
    if(this.data.visibleCursor)void this.loadMoreSection();else void this.showSection();},
  openRow(event:WechatMiniprogram.TouchEvent){const id=String(event.currentTarget.dataset.id||"");
    if(!this.data.alive||!this.data.visibleRows.some(row=>row.id===id)||!/^[0-9a-f-]{36}$/i.test(id))return;
    const section=this.sectionKey();
    if(section==="referrals")wx.navigateTo({url:`/pages/management-member/index?id=${id}`});
    else if(section==="posts")wx.navigateTo({url:`/pages/post/index?id=${id}&source=formal`});
    else wx.navigateTo({url:`/pages/management-order-detail/index?id=${id}`});
  },
  async load(){
    if(!this.data.alive)return;
    if(!this.data.id){this.setData({...noDetail,loading:false,error:"请从成员列表选择一位成员。"});return;}
    cancelPageReads(this);
    const attempt=++this.data.attempt,token=getApp<IAppOption>().globalData.sessionToken,revision=commerceContextRevision();
    this.sectionCache={};this.data.sectionAttempt+=1;
    this.setData({detail:null,avatarSrc:"",avatarKind:"",visibleRows:[],visibleTotal:0,visibleCursor:null,
    sectionLoading:false,sectionLoadingMore:false,sectionError:"",canManageRate:false,
    canManageMembership:false,loading:true,busy:false,error:"",accessDenied:false});
    const authority=await authorityProjection(this).catch(()=>null);
    if(!this.data.alive||attempt!==this.data.attempt||token!==getApp<IAppOption>().globalData.sessionToken)return;
    if(!authority||authority.version!==1||!authority.managementAvailable||!hasCapability(authority,"member.profile.read")){
      this.setData({...noDetail,loading:false,accessDenied:!!authority,error:authority?"当前账号没有成员查看权限。":"暂时无法确认成员查看权限，请重试。"});return;
    }
    try{const detail=await pageRead<MemberDetail>(this,{path:`/v1/management/members/${this.data.id}`});
      if(!this.data.alive||this.data.attempt!==attempt||token!==getApp<IAppOption>().globalData.sessionToken)return;
      if(revision!==commerceContextRevision() || detail.member.id!==this.data.id)throw {title:"成员资料不匹配，请重新核验。"};
      const sections=[{id:"overview",label:"概览"},
        ...(detail.scope.referrals?[{id:"referrals",label:"推荐"}]:[]),
        ...((detail.scope.orders||detail.scope.ownOrders)?[{id:"orders",label:"订单"}]:[]),{id:"posts",label:"内容"}];
      const orderMode=detail.scope.ownOrders?"own-orders":"attributed-orders";
      const rateBasisPoints=detail.membershipPolicy.rateOptions??[];
      const expiryMinDate=new Date(Date.parse(detail.membershipPolicy.serverTime)+8*60*60*1000).toISOString().slice(0,10);
      this.setData({detail,sections,...listAvatar(detail.member,token,revision),canManageRate:hasCapability(authority,"commission.rate.manage"),
        canManageMembership:hasCapability(authority,"member.manage"),legacyCommission:detail.commission?money(detail.commission.availableCents):"",
        section:sections.some(item=>item.id===this.data.section)?this.data.section:"overview",
        orderMode,effectiveLabel:dateLabel(detail.member.effectiveAt),expiresLabel:dateLabel(detail.member.expiresAt),
        expiryDate:"",expiryMinDate,
        rateLabel:detail.rate?.basisPoints==null?"尚未设置":`${(detail.rate.basisPoints/100).toFixed(2)}% · ${detail.rate.source==="member_override"?"单独设置":"继承全局"}`,
        rateBasisPoints,rateOptions:rateBasisPoints.map(value=>`${(value/100).toFixed(2)}%`),
        loading:false});
      if(this.data.section!=="overview")void this.showSection();
    }catch(error){if(this.data.alive&&attempt===this.data.attempt&&token===getApp<IAppOption>().globalData.sessionToken)
      this.setData({loading:false,error:(error as {title?:string}).title||"成员详情暂未加载，请重试。"});}
  },
  chooseExpiryDate(event:WechatMiniprogram.PickerChange){if(!this.data.canManageMembership||this.data.busy)return;
    const value=String(event.detail.value);if(/^\d{4}-\d{2}-\d{2}$/.test(value))this.setData({expiryDate:value,actionError:""});},
  recheckDeniedWrite(error:unknown){
    const status=(error as {status?:number})?.status;
    if(status!==401&&status!==403)return false;
    this.data.attempt++;this.data.sectionAttempt++;
    cancelPageReads(this);this.sectionCache={};this.rateCommand=null;
    this.setData({...noDetail,section:"overview",loading:false,error:"成员管理权限已变化，请重新核验。"});
    if(status===403&&this.data.id){
      this.setData({actionError:"操作权限已变化，请核对最新记录。"});
      void this.load();
    }
    return true;
  },
  async changeMembership(event:WechatMiniprogram.TouchEvent){
    const detail=this.data.detail;if(!detail||this.data.busy||!this.data.canManageMembership)return;
    const engineering=detail.membershipPolicy.kind==="engineering_calendar_v2"&&detail.membershipPolicy.termMonths!==null;
    const formal=detail.membershipPolicy.kind==="operator_explicit";
    if(!engineering&&!formal){this.setData({actionError:"资格规则暂不可用，请稍后重试。"});return;}
    const attempt=this.data.attempt,token=getApp<IAppOption>().globalData.sessionToken,id=detail.member.id,version=detail.member.version;
    const current=()=>this.data.alive&&attempt===this.data.attempt&&token===getApp<IAppOption>().globalData.sessionToken&&
      this.data.detail?.member.id===id&&this.data.detail.member.version===version;
    const state=String(event.currentTarget.dataset.state||"");if(state!=="active"&&state!=="suspended")return;
    const active=state==="active";
    const preserveLifetime=formal&&active&&detail.member.membershipState!=="none"&&detail.member.expiresAt===null;
    const explicitExpiry=formal&&active&&!preserveLifetime?this.data.expiryDate:"";
    if(formal&&active&&!preserveLifetime&&(!/^\d{4}-\d{2}-\d{2}$/.test(explicitExpiry)||explicitExpiry<this.data.expiryMinDate)){
      this.setData({actionError:"请先选择资格截止日。"});return;}
    const expiresAt=explicitExpiry?new Date(`${explicitExpiry}T16:00:00Z`).toISOString():undefined;
    const result=await wx.showModal({title:active?"授予或续期商业会员？":"暂停商业会员资格？",
      content:active?(engineering?`按 ${detail.membershipPolicy.termMonths} 个日历月续期。当前到期：${detail.member.expiresAt?dateLabel(detail.member.expiresAt):"长期资格"}；预计到期：${detail.membershipPolicy.renewalExpiresAt?dateLabel(detail.membershipPolicy.renewalExpiresAt):"保留长期资格"}。请填写依据。`
        :`当前到期：${detail.member.expiresAt?dateLabel(detail.member.expiresAt):"长期资格"}；本次${preserveLifetime?"保留长期资格":`有效至 ${explicitExpiry}`}。不会缩短已有资格。请填写依据。`)
        :`暂停后推荐码不用于新关系或订单；当前到期 ${dateLabel(detail.member.expiresAt)} 保留。请填写依据。`,
      editable:true,placeholderText:"至少 4 字的变更依据",confirmText:active?"确认资格":"确认暂停"});
    if(!result.confirm||!current())return;
    const reason=(result.content||"").trim();if(reason.length<4){this.setData({actionError:"请填写至少 4 字的变更依据。"});return;}
    this.setData({busy:true,actionError:"",actionStatus:""});
    try{if(!current())return;
      await request({path:`/v1/management/members/${id}/membership`,method:"POST",data:{state,...(active&&engineering?{term:"engineering_12_calendar_months"}:{}),...(expiresAt?{expiresAt}:{}),expectedVersion:version,reason}});
      if(current()){this.setData({busy:false,actionStatus:active?"资格已更新，请核对有效期。":"资格已暂停。"});await this.load();}}
    catch(error){if(current()&&!this.recheckDeniedWrite(error))this.setData({actionError:(error as {title?:string}).title||"资格变更待确认，请核对结果。"});}
    finally{if(current())this.setData({busy:false});}
  },
  openRateForm(){const detail=this.data.detail;if(!detail||!this.data.canManageRate||this.data.busy)return;
    if(this.rateCommand){void this.sendRateCommand();return;}
    const formal=detail.membershipPolicy.kind==="operator_explicit";
    if(!formal&&!this.data.rateBasisPoints.length){this.setData({actionError:"可调整的费率范围尚未设置，请先核对经营规则。"});return;}
    const when=beijingDateParts(detail.membershipPolicy.rateProposalSuggestedAt);
    const index=this.data.rateBasisPoints.indexOf(detail.rate?.basisPoints??this.data.rateBasisPoints[0]!);
    const selected=Math.max(0,index);
    this.setData({rateFormVisible:true,rateFormIndex:selected,rateForm:{mode:"override",percent:formal?(detail.rate?.basisPoints==null?"":(detail.rate.basisPoints/100).toFixed(2)):(this.data.rateBasisPoints[selected]!/100).toFixed(2),
      date:when.date,time:when.time,reason:""},actionError:"",actionStatus:""});
  },
  closeRateForm(){if(this.data.busy||this.rateCommand)return;this.setData({rateFormVisible:false,actionError:""});},
  selectRateMode(event:WechatMiniprogram.TouchEvent){const mode=String(event.currentTarget.dataset.mode);
    if(mode!=="override"&&mode!=="inherit")return;this.setData({rateForm:{...this.data.rateForm,mode}});},
  selectRatePercent(event:WechatMiniprogram.PickerChange){const index=Number(event.detail.value);
    if(!Number.isInteger(index)||index<0||index>=this.data.rateBasisPoints.length)return;
    this.setData({rateFormIndex:index,rateForm:{...this.data.rateForm,percent:(this.data.rateBasisPoints[index]!/100).toFixed(2)}});},
  editRatePercent(event:WechatMiniprogram.Input){this.setData({rateForm:{...this.data.rateForm,percent:event.detail.value}});},
  editRateReason(event:WechatMiniprogram.Input){this.setData({rateForm:{...this.data.rateForm,reason:event.detail.value}});},
  changeRateDate(event:WechatMiniprogram.PickerChange){this.setData({rateForm:{...this.data.rateForm,date:String(event.detail.value)}});},
  changeRateTime(event:WechatMiniprogram.PickerChange){this.setData({rateForm:{...this.data.rateForm,time:String(event.detail.value)}});},
  async submitRateForm(){const detail=this.data.detail;if(!detail||!this.data.canManageRate||this.data.busy||!this.data.rateFormVisible)return;
    if(this.rateCommand){void this.sendRateCommand();return;}
    const form=this.data.rateForm,reason=form.reason.trim(),parts=/^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(form.percent.trim());
    const basisPoints=parts?Number(parts[1])*100+Number((parts[2]||"").padEnd(2,"0")):NaN;
    if(form.mode==="override"&&(detail.membershipPolicy.kind==="operator_explicit"
      ?!Number.isSafeInteger(basisPoints)||basisPoints<0||basisPoints>10000
      :!this.data.rateBasisPoints.includes(basisPoints))){
      this.setData({actionError:"请输入 0.00%–100.00% 的费率。"});return;}
    if(reason.length<4||reason.length>300){this.setData({actionError:"请填写 4–300 字的变更依据。"});return;}
    const effective=beijingCivilInstant(form.date,form.time);
    if(!effective){this.setData({actionError:"请选择有效的生效日期和时间。"});return;}
    const attempt=this.data.attempt,token=getApp<IAppOption>().globalData.sessionToken,id=detail.member.id,version=detail.member.version;
    const current=()=>this.data.alive&&attempt===this.data.attempt&&token===getApp<IAppOption>().globalData.sessionToken&&
      this.data.detail?.member.id===id&&this.data.detail.member.version===version&&this.data.canManageRate;
    const modeLabel=form.mode==="inherit"?"恢复继承全局费率":`单独设置 ${(basisPoints/100).toFixed(2)}%`;
    const modal=await wx.showModal({title:"提交费率提议？",content:`${detail.member.displayName} · ${modeLabel}\n生效（北京时间）：${form.date} ${form.time}\n${reason}\n须由另一名授权管理者复核，仅影响生效后的新订单。`,confirmText:"提交复核"});
    if(!modal.confirm||!current())return;
    this.rateCommand={key:`rate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,12)}`,
      memberId:id,action:form.mode,...(form.mode==="override"?{basisPoints}:{}),effectiveAt:effective,reason};
    void this.sendRateCommand();
  },
  async sendRateCommand(){const command=this.rateCommand;if(!command||this.data.busy)return;
    const attempt=this.data.attempt,token=getApp<IAppOption>().globalData.sessionToken;
    const current=()=>this.data.alive&&attempt===this.data.attempt&&token===getApp<IAppOption>().globalData.sessionToken&&
      this.data.detail?.member.id===command.memberId&&this.rateCommand?.key===command.key;
    this.setData({busy:true,actionError:"",actionStatus:""});
    try{if(!current())return;
      const answer=await request<{id:string;state:string}>({path:"/v1/management/commission-rates",method:"POST",idempotencyKey:command.key,
        data:{memberId:command.memberId,action:command.action,...(command.action==="override"?{basisPoints:command.basisPoints}:{}),effectiveAt:command.effectiveAt,reason:command.reason}});
      if(current()){this.rateCommand=null;this.setData({busy:false,rateFormVisible:false,actionStatus:`费率提议 ${answer.id.slice(0,8)} 已记录，等待另一名管理者复核。`});}}
    catch(error){if(!current()||this.recheckDeniedWrite(error))return;
      try{const existing=await request<{id:string}>({path:`/v1/management/commission-rates/by-request/${command.key}`});
        if(current()){this.rateCommand=null;this.setData({busy:false,rateFormVisible:false,actionStatus:`原提议 ${existing.id.slice(0,8)} 已记录，等待复核。`});}}
      catch(lookup){if(current()&&!this.recheckDeniedWrite(lookup))this.setData({actionError:(error as {title?:string}).title||"结果还未确认。再次点击会先查询，再重试原提议。"});}}
    finally{if(current())this.setData({busy:false});}
  },
  async refreshAuthority(){const projection=await authorityProjection().catch(()=>null);if(projection&&hasCapability(projection,"member.profile.read"))void this.load();},
  back(){wx.navigateBack({fail:()=>wx.navigateTo({url:"/pages/management-members/index"})});}
});
