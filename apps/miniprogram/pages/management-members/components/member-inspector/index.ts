import {cancelPageReads} from '../../../../services/page-requests';
import {request} from '../../../../services/api';
import {sectionTabValue} from '../../../../services/section-tabs';
import {administratorSelection,prepareUserRows,number,money,date,labels,userContext,userRead,userError,allowedSections,emptySectionLabel,recordView,type UserScope,type UserRow} from '../../service';
type Runtime={epoch:number;context:string;target:string;alive:boolean;loaded:string;administratorOpened:boolean;rolePending:any;roleEpoch:number};
const states=new WeakMap<object,Runtime>();
function runtime(owner:object){let state=states.get(owner);if(!state){state={epoch:0,context:'',target:'',alive:true,loaded:'',administratorOpened:false,rolePending:null,roleEpoch:0};states.set(owner,state);}return state;}
const clean={shortcuts:[] as Array<{id:string;label:string}>,member:null as UserRow|null,scope:null as UserScope|null,profile:null as any,sectionData:null as any,records:[] as ReturnType<typeof recordView>[],nextCursor:null as string|null,emptyLabel:'',error:'',phoneText:'',copyBusy:false,roleSheet:false,roleLoading:false,roleBusy:false,roleLocked:false,roleError:'',roleVersion:'',roleRootOwner:false,roleRequired:[] as string[],roleGroups:[] as any[],roleSelected:[] as string[],roleOriginal:[] as string[],metrics:[] as Array<{label:string;value:string;section:string}>,wideMetrics:false,facts:[] as Array<{label:string;value:string}>,profileRows:[] as Array<{label:string;value:string;copy?:boolean}>,sharingRows:[] as Array<{label:string;value:string}>,memberStatus:'',onboardingLabel:'',registeredLabel:''};
Component({
 options:{styleIsolation:'apply-shared'},
 properties:{visible:{type:Boolean,value:false},active:{type:Boolean,value:false},memberId:{type:String,value:''},full:{type:Boolean,value:false},initialTab:{type:String,value:'overview'},initialSection:{type:String,value:'orders'},initialDay:{type:String,value:''},administratorMode:{type:Boolean,value:false}},
 data:{...clean,loading:true,moreLoading:false,tab:'overview',section:'orders',day:'',tabs:[{id:'overview',label:'概览'},{id:'profile',label:'资料'},{id:'business',label:'业务'},{id:'logs',label:'日志'}],sections:[] as Array<{id:string;label:string;scope:string}>,metrics:[] as Array<{label:string;value:string;section:string}>,wideMetrics:false,facts:[] as Array<{label:string;value:string}>,profileRows:[] as Array<{label:string;value:string}>,sharingRows:[] as Array<{label:string;value:string}>,memberStatus:'',onboardingLabel:'',registeredLabel:'',sectionLabel:'订单'},
 observers:{'visible,active,memberId':function(){if(this.properties.visible&&this.properties.active&&this.properties.memberId)this.activate();else this.deactivate();}},
 lifetimes:{attached(){Object.assign(runtime(this),{epoch:0,context:'',target:'',alive:true,loaded:'',administratorOpened:false,rolePending:null,roleEpoch:0});if(this.properties.visible&&this.properties.active)this.activate();},detached(){this.deactivate();if(runtime(this))runtime(this).alive=false;}},
 pageLifetimes:{hide(){this.deactivate();},show(){if(this.properties.visible&&this.properties.active&&this.properties.memberId)this.activate();}},
 methods:{
  current(epoch?:number){const r=runtime(this);return Boolean(r?.alive&&this.properties.visible&&this.properties.active&&r.context===userContext()&&r.target===this.properties.memberId&&(epoch==null||epoch===r.epoch));},
  activate(){const r=runtime(this),context=userContext(),target=this.properties.memberId;if(r.context===context&&r.target===target&&this.data.member)return;if(r.context!==context||r.target!==target){r.loaded='';r.administratorOpened=false;r.roleEpoch++;r.rolePending=null;this.setData({...clean,tab:this.properties.full?this.properties.initialTab:'overview',section:this.properties.full?this.properties.initialSection:'orders',day:this.properties.full?this.properties.initialDay:''});}r.context=context;r.target=target;void this.load();},
  deactivate(){if(runtime(this)){runtime(this).epoch++;runtime(this).loaded='';runtime(this).administratorOpened=false;runtime(this).rolePending=null;runtime(this).roleEpoch++;}cancelPageReads(this);this.setData({...clean,metrics:[],facts:[],profileRows:[],sharingRows:[],loading:false,moreLoading:false});},
  async load(){if(!this.current())return;cancelPageReads(this);const epoch=++runtime(this).epoch,target=this.properties.memberId;this.setData({loading:true,error:''});try{const r=await userRead<{member:UserRow;scope:UserScope;contact?:{phone:string|null}}>(this,'/v1/management/users/'+target);if(!this.current(epoch))return;const m=(await prepareUserRows([r.member]))[0]!;if(!this.current(epoch))return;const s=r.scope,sections=allowedSections(s),metrics=[] as Array<{label:string;value:string;section:string}>;
   if(s.points)metrics.push({label:'可用积分',value:number(m.points.available),section:'points'});if(s.orders)metrics.push({label:'净消费',value:money(m.commerce.netCents),section:'orders'});if(s.care)metrics.push({label:'护理天数',value:number(m.activity.careDays),section:'care'});if(s.rewards)metrics.push({label:'可用券',value:number(m.rewards.availableCoupons),section:'vouchers'});
   const shortcuts=sections.filter(row=>!metrics.some(metric=>metric.section===row.id));
   const facts=[
    {label:'建档',value:labels[m.onboarding]||m.onboarding},
    {label:'注册时间',value:date(m.createdAt)},
    ...(m.activity?.recentAt?[{label:'最近记录',value:date(m.activity.recentAt)}]:[]),
    ...(s.orders&&m.commerce?[{label:'已付订单',value:number(m.commerce.paidOrderCount)+' 笔'}]:[]),
    ...(s.rewards&&m.rewards?.unclaimedRewards?[{label:'待领取奖励',value:number(m.rewards.unclaimedRewards)+' 份'}]:[]),
   ];
   const section=sections.some(v=>v.id===this.data.section)?this.data.section:sections[0]?.id||'posts';this.setData({member:m,scope:s,phoneText:s.contact?r.contact?.phone??'':'',sections,metrics,wideMetrics:metrics.some(v=>v.value.length>8),section,sectionLabel:sections.find(v=>v.id===section)?.label||'',memberStatus:labels[m.accountStatus]||m.accountStatus,onboardingLabel:labels[m.onboarding]||m.onboarding,registeredLabel:date(m.createdAt),facts,shortcuts,loading:false});if(this.properties.administratorMode&&s.administrators&&!runtime(this).administratorOpened){runtime(this).administratorOpened=true;void this.openAdministrator();}else if(this.data.tab!=='overview')await this.loadTab();
  }catch(e){if(this.current(epoch)){if([401,403,404].includes((e as {status?:number}).status??0))this.setData({...clean,metrics:[],facts:[],profileRows:[]});this.setData({error:userError(e)});}}finally{if(this.current(epoch))this.setData({loading:false});}},
  async loadTab(more=false):Promise<void>{if(!this.current()||!this.data.member||more&&!this.data.nextCursor)return;cancelPageReads(this);const epoch=++runtime(this).epoch,tab=this.data.tab,section=tab==='profile'?'profile':tab==='logs'?'logs':this.data.section,target=this.properties.memberId,day=section==='care'?this.data.day:'',key=tab+'/'+section+'/'+day,retain=runtime(this).loaded===key;this.setData({...(more?{moreLoading:true}:retain?{loading:true}:{loading:true,records:[],profile:null,sectionData:null,profileRows:[],sharingRows:[],nextCursor:null,emptyLabel:''}),error:''});try{const path='/v1/management/users/'+target+'/sections/'+section+'?limit=20'+(more?'&cursor='+encodeURIComponent(this.data.nextCursor!):'')+(day?'&day='+encodeURIComponent(day):''),r=await userRead<any>(this,path);if(!this.current(epoch))return;
   if(section==='profile'){const p=r.data;const questionLabels:Record<string,string>={source:'了解来源',age_group:'年龄段',gender:'性别',concerns:'护理关注',dye_perm:'近期染烫',shedding:'掉发情况',dandruff:'头屑情况',purchase_factors:'选购偏好',buying_habit:'购买习惯',preference:'体验偏好'};const profileRows:Array<{label:string;value:string;copy?:boolean;group?:string}>=[{group:'会员资料',label:'生日',value:p.birthday||'未填写'},...(this.data.scope?.contact?[{label:'微信号',value:p.wechatHandle||'未填写',copy:Boolean(p.wechatHandle)}]:[]),...(p.questionnaire?.erasedAt?[{label:'护理档案',value:'已撤回'}]:(p.questionnaire?.questions??[]).map((v:any)=>({label:questionLabels[v.id]||v.title.replace(/[？?]$/,''),value:v.status==='answered'?v.values.join('、'):v.status==='undisclosed'||v.status==='declined'?'不愿透露':v.status==='not_authorized'?'未授权':'未填写'})))];if(profileRows[this.data.scope?.contact?2:1])profileRows[this.data.scope?.contact?2:1]!.group='护理档案';
    if(p.capabilities){const groups:Record<string,string>={'member':'用户管理','commerce':'商城与交易','support':'客服','commission':'推广财务','community':'社区管理','editorial':'官方内容','privacy':'隐私受理'};const roles=[...new Set(p.capabilities.map((v:string)=>groups[v.split('.')[0]!]||'其他'))];profileRows.push({group:'权限',label:'管理职责',value:roles.length?roles.join('、'):'普通会员'});}this.setData({profile:true,profileRows});}
   else if(section==='sharing'){
    const p=r.data,o=p.officer,c=p.commission;
    const assignedName=p.assignedReferrerName===undefined?(p.pendingReferrer?.label||p.relation?.referrer_name):p.assignedReferrerName;
    this.setData({sectionData:p,sharingRows:[
     {label:'本人资格',value:o?(o.state==='active'?'已开通':labels[o.state]||o.state):'未申请'},
     {label:'推荐人',value:assignedName||'—'},
     {label:'首次链接来源',value:p.linkSourceName||'—'},
     {label:'当前有效归属',value:p.relation?.referrer_name||'暂无'},
     {label:'有效归属客户',value:number(p.customerCount)},
     ...(c?[
      {label:'待处理税前佣金',value:money((c.pendingCents??0)+(c.attributionReviewCents??0))},
      ...(c.attributionReviewCents?[{label:'其中待财务审核',value:money(c.attributionReviewCents)}]:[]),
      {label:'已解冻税前佣金',value:money(c.availableCents)},
      {label:'已结清税前佣金',value:money(c.settledCents??c.paidCents)},
      {label:'相关税费（含预留）',value:money(c.settledTaxCents??c.taxCents)},
      {label:'累计到账',value:money(c.settledNetCents??c.netCents)},
      ...(c.recoveryCashCents?[{label:'待抵扣',value:money(c.recoveryCashCents)}]:[]),
      ...(c.recoveryTaxCents?[{label:'待核税',value:money(c.recoveryTaxCents)}]:[]),
      ...(!c.recoveryCashCents&&!c.recoveryTaxCents&&(c.outstandingRecoveryCents??c.recoveryCents)
       ?[{label:'待核对冲回',value:money(c.outstandingRecoveryCents??c.recoveryCents)}]:[])
     ]:[])
    ]});
   }
   else {
    if(!Array.isArray(r.items))throw {title:'未能读取该项记录，请重试'};
    const records=[...(more?this.data.records:[]),...r.items.map(recordView)];
    this.setData({records:[...new Map(records.map(v=>[v.id,v])).values()],nextCursor:r.nextCursor??null,
     emptyLabel:emptySectionLabel(section,day)});
   }
   runtime(this).loaded=key;
  }catch(e){if(this.current(epoch)){if(more&&(e as {code?:string}).code==='PAGE_CURSOR_INVALID'){this.setData({nextCursor:null,moreLoading:false});await this.loadTab();return;}if([401,403,404].includes((e as {status?:number}).status??0))this.setData({...clean,metrics:[],facts:[],profileRows:[]});this.setData({error:userError(e)});}}finally{if(this.current(epoch))this.setData({loading:false,moreLoading:false});}},
  tabChange(e:WechatMiniprogram.CustomEvent){const tab=sectionTabValue(e);if(!this.data.tabs.some(t=>t.id===tab)||tab===this.data.tab)return;runtime(this).loaded='';this.setData({tab,day:'',records:[],profile:null,profileRows:[],sharingRows:[],sectionData:null,nextCursor:null,moreLoading:false,error:''});if(tab==='overview')void this.load();else void this.loadTab();},
  businessChange(e:WechatMiniprogram.CustomEvent){this.openSection(sectionTabValue(e));},
  selectSection(e:WechatMiniprogram.TouchEvent){const section=String(e.currentTarget.dataset.section);this.openSection(section);},
  openSection(section:string,day=''){if(!this.data.sections.some(v=>v.id===section)||!this.current())return;this.setData({tab:'business',section,day,moreLoading:false,sectionLabel:this.data.sections.find(v=>v.id===section)!.label});void this.loadTab();},
  more(){if((this.data.tab==='business'||this.data.tab==='logs')&&!this.data.loading&&!this.data.moreLoading)void this.loadTab(true);},retry(){if(this.data.member&&this.data.tab!=='overview')void this.loadTab();else void this.load();},
  profileTab(){this.setData({tab:'profile'});void this.loadTab();},
  openRecord(e:WechatMiniprogram.TouchEvent){const row=this.data.records.find(v=>v.id===e.currentTarget.dataset.id),source=row?.source;if(!source||!this.current())return;const id=encodeURIComponent(source.id??''),memberId=encodeURIComponent(this.properties.memberId);let url='';
   if(source.kind==='profile'){this.profileTab();return;}if(source.kind==='care'){this.openSection('care',source.day);return;}
   if(source.kind==='address'){void this.copyContact('address',source.id);return;}
   if(source.kind==='order')url='/pages/management-order-detail/index?id='+id;
   else if(source.kind==='support')url='/pages/management-support-chat/index?id='+id;
   else if(source.kind==='post')url='/pages/community-post/index?id='+id;
   else if(source.kind==='editorial')url='/pages/post/index?id='+id;
   else if(source.kind==='reward_claim'||source.kind==='reward_voucher')url='/pages/management-rewards/index?memberId='+memberId+'&'+(source.kind==='reward_claim'?'claimId':'voucherId')+'='+id;
   else if(source.kind==='points_gift')url='/pages/management-points/index?memberId='+memberId+'&redemptionId='+id;
   else if(source.kind==='privacy')url='/pages/management-privacy/index?memberId='+memberId+'&requestId='+id;
   else if(source.kind==='sharing_order')url='/pages/management-sharing/index?memberId='+memberId+'&tab=orders&orderId='+id;
   if(url)wx.navigateTo({url,fail:()=>{if(this.current())wx.showToast({title:'暂未打开，请重试',icon:'none'});}});
  },
  phone(){void this.copyContact('phone');},
  copyProfile(){void this.copyContact('wechat');},
  async copyContact(kind:string,addressId=''){
   if(!this.current()||!this.data.scope?.contact||this.data.copyBusy)return;
   const epoch=runtime(this).epoch,target=this.properties.memberId;this.setData({copyBusy:true});
   try{let text='';
    if(kind==='wechat'){const r=await userRead<any>(this,'/v1/management/users/'+target+'/sections/profile');text=r.data?.wechatHandle||'';}
    else{const r=await request<any>({path:'/v1/management/users/'+target+'/contact',method:'POST',data:{kind,...(addressId?{addressId}:{})}});const a=r.address;text=kind==='phone'?r.phone||'':a?[a.recipientName+' · '+a.phone,[a.province,a.city===a.province?'':a.city,a.district,a.detail].filter(Boolean).join(' ')].join('\n'):'';}
    if(!this.current(epoch))return;if(!text){wx.showToast({title:'暂无可复制内容',icon:'none'});return;}
    await wx.setClipboardData({data:text});
   }catch(e){if(this.current(epoch)){if([401,403,404].includes((e as {status?:number}).status??0))this.setData({...clean,error:userError(e)});else wx.showToast({title:userError(e),icon:'none'});}}
   finally{if(this.current(epoch))this.setData({copyBusy:false});}
  },
  close(){this.deactivate();this.triggerEvent('close');},stop(){},
  openRelation(e:WechatMiniprogram.TouchEvent){
   const {scope,member}=this.data;
   if(!this.current()||!scope?.manage||!scope.sharing||!member?.sharing||member.accountStatus!=='active')return;
   const list=e.currentTarget.dataset.mode==='customers';
   if(list?!['active','suspended'].includes(member.sharing.state):!scope.adjustCustomers||!member.sharing.referrerName)return;
   wx.navigateTo({url:'/pages/management-sharing/index?tab='+(list?'customers&memberId=':'current&buyerId=')+encodeURIComponent(member.id),
    fail:()=>{if(this.current())wx.showToast({title:'暂未打开，请重试',icon:'none'});}});
  },
  expand(){if(this.current())wx.navigateTo({url:'/pages/management-members/detail/index?id='+encodeURIComponent(this.properties.memberId)+'&tab='+encodeURIComponent(this.data.tab)+'&section='+encodeURIComponent(this.data.section)+'&day='+encodeURIComponent(this.data.day)});},
  async openAdministrator(){
   if(!this.current()||!this.data.scope?.administrators||this.data.roleBusy)return;
   const epoch=runtime(this).epoch,roleEpoch=++runtime(this).roleEpoch;const current=()=>this.current(epoch)&&runtime(this).roleEpoch===roleEpoch&&this.data.roleSheet;this.setData({roleSheet:true,roleLoading:true,roleLocked:false,roleError:'',roleGroups:[],roleSelected:[],roleOriginal:[],roleVersion:'',roleRootOwner:false,roleRequired:[]});runtime(this).rolePending=null;
   try{const r=await userRead<any>(this,'/v1/management/users/'+this.properties.memberId+'/administrator');if(!current())return;
    const selected=administratorSelection(r.groups,r.capabilities.length?r.capabilities:['member.profile.read']);this.setData({roleGroups:r.groups.map((g:any)=>({...g,items:g.items.map((v:any)=>({...v,checked:selected.includes(v.capability)}))})),roleSelected:selected,roleOriginal:r.capabilities,roleVersion:r.version,roleRootOwner:Boolean(r.rootOwner),roleRequired:r.requiredCapabilities??[]});
   }catch(e){if(current()){if([401,403,404].includes((e as {status?:number}).status??0))this.setData({...clean,error:userError(e)});else this.setData({roleError:userError(e)});}}finally{if(current())this.setData({roleLoading:false});}
  },
  closeAdministrator(){runtime(this).roleEpoch++;this.setData({roleSheet:false,roleLocked:false,roleGroups:[],roleSelected:[],roleOriginal:[],roleError:'',roleVersion:'',roleBusy:false});runtime(this).rolePending=null;},
  toggleAdministratorCapability(e:WechatMiniprogram.TouchEvent){
   if(!this.current()||this.data.roleLoading||this.data.roleBusy||runtime(this).rolePending)return;
   const cap=String(e.currentTarget.dataset.capability);if(!this.data.roleGroups.some(g=>g.items.some((v:any)=>v.capability===cap&&!v.fixed)))return;
   const removing=this.data.roleSelected.includes(cap),selected=administratorSelection(this.data.roleGroups,removing?this.data.roleSelected.filter(v=>v!==cap):[...this.data.roleSelected,cap],removing?cap:undefined);this.setData({roleSelected:selected,roleGroups:this.data.roleGroups.map(g=>({...g,items:g.items.map((v:any)=>({...v,checked:selected.includes(v.capability)}))}))});
  },
  clearAdministratorCapabilities(){if(!this.current()||this.data.roleBusy||runtime(this).rolePending)return;this.setData({roleSelected:[...this.data.roleRequired],roleGroups:this.data.roleGroups.map(g=>({...g,items:g.items.map((v:any)=>({...v,checked:this.data.roleRequired.includes(v.capability)}))}))});},
  async saveAdministrator(){
   if(!this.current()||!this.data.scope?.administrators||!this.data.roleVersion||this.data.roleBusy||(!this.data.roleOriginal.length&&!this.data.roleSelected.length))return;
   const state=runtime(this),epoch=state.epoch,roleEpoch=state.roleEpoch,current=()=>this.current(epoch)&&runtime(this).roleEpoch===roleEpoch&&this.data.roleSheet;if(!state.rolePending)state.rolePending={key:'administrator-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2),payload:{capabilities:[...this.data.roleSelected].sort(),expectedVersion:this.data.roleVersion}};
   const pending=state.rolePending;this.setData({roleBusy:true,roleLocked:true,roleError:''});
   try{await request({path:'/v1/management/users/'+this.properties.memberId+'/administrator',method:'POST',idempotencyKey:pending.key,data:pending.payload});if(!current())return;
    state.rolePending=null;this.closeAdministrator();this.triggerEvent('administratorupdated',{memberId:this.properties.memberId});wx.showToast({title:'权限已保存',icon:'success'});await this.load();
   }catch(e){if(current()){if([401,403,404].includes((e as {status?:number}).status??0))this.setData({...clean,error:userError(e)});else this.setData({roleError:userError(e)});}}finally{if(current())this.setData({roleBusy:false});}
  },
  async management(){if(!this.current()||!this.data.scope)return;const s=this.data.scope,options=[] as Array<{label:string;url:string}>,id=encodeURIComponent(this.properties.memberId);if(s.manage)options.push({label:'商业会员资格',url:'/pages/management-member/index?id='+id});if(s.sharing&&s.manage)options.push({label:'分享官资格',url:'/pages/management-sharing/index?memberId='+id});if(s.issueRewards)options.push({label:'分享领取链接',url:'/pages/management-rewards/index?memberId='+id+'&tab=issue'});if(!options.length)return;const epoch=runtime(this).epoch;try{const r=await wx.showActionSheet({itemList:options.map(v=>v.label)});if(this.current(epoch))wx.navigateTo({url:options[r.tapIndex]!.url});}catch{}}
 }
});
