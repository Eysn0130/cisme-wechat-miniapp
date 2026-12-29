import {catalogSkuLabel,orderThumbnail} from '../../services/catalog';
import {localMemberAvatar} from '../../services/member-avatar';
import type {MemberDisplayIdentity} from '../../services/display-identity';
import {request} from '../../services/api';
import {cancelPageReads,pageRead} from '../../services/page-requests';
import {commerceContextRevision} from '../../services/commerce-command-store';
import {legacyGross,officerOrderFacts,officerOrderStatus,managedOfficerProfit,officerLabels} from '../../services/sharing-officer';
export type UserScope={profile:boolean;contact:boolean;care:boolean;orders:boolean;points:boolean;rewards:boolean;issueRewards:boolean;administrators:boolean;sharing:boolean;adjustCustomers?:boolean;commission:boolean;finance:boolean;support:boolean;privacy:boolean;moderate:boolean;manage:boolean;export:boolean};
export type UserRow={id:string;displayName:string;userCode?:string;cardNumber:string|null;avatar:string|null;avatarRevision?:string|null;displayIdentity?:MemberDisplayIdentity;administrator?:boolean;highestAdministrator?:boolean;accountStatus:string;onboarding:string;createdAt:string;phoneMasked:string|null;points:any;commerce:any;activity:any;rewards:any;sharing:any};
export type UserQuery={q:string;view:string;account:string;onboarding:string;officer:string;referrer?:string;linkSource?:string;sort:string;direction:string};
export const initialQuery:UserQuery={q:'',view:'profile',account:'all',onboarding:'all',officer:'all',sort:'registered',direction:'desc'};
export const views=[{id:'profile',label:'资料'},{id:'commerce',label:'消费'},{id:'activity',label:'活跃'},{id:'assets',label:'权益'},{id:'sharing',label:'分享官'}];
export const labels:Record<string,string>={active:'正常',blocked:'已停用',complete:'已建档',incomplete:'待建档',erased:'已撤回',none:'未申请',pending:'待审核',rejected:'未通过',promotion_only:'已开通推广',suspended:'已暂停',terminated:'已终止',unused:'待领取',available:'可用',reserved:'已预占',locked:'订单占用',used:'已使用',claimed:'已领取',expired:'已过期',revoked:'已撤销',pending_payment:'待付款',paid:'已付款',cancelled:'已取消',refunded:'已退款',shipped:'已发货',received:'已收货',awaiting_dispatch:'待发货',requested:'已申请',need_info:'待补充',awaiting_return:'待退货',return_in_transit:'退货中',return_received:'退货已收',quality_checked:'已检验',refund_pending:'退款中',prepared:'待审核',reviewed:'待确认',paying:'付款中',unknown:'结果待查',void:'已作废',voided:'已作废',placed:'待发货',return_requested:'退货处理中',returned:'已退回',aftersale_requested:'售后中',waiting_human:'待人工接入',human_waiting:'待接入',human_assigned:'人工接待',published:'已发布',open:'处理中',waiting:'待接入',human_active:'人工接待',resolved:'已解决',closed:'已结束',submitted:'已提交',processing:'处理中',completed:'已完成',withdrawn:'已撤回'};
export const number=(v:unknown)=>Number(v??0).toLocaleString('en-US');
export const money=(v:unknown)=>v==null?'—':'¥'+(Number(v)/100).toFixed(2);
export function date(value:unknown,short=false){if(!value)return '—';const d=new Date(String(value));if(!Number.isFinite(d.getTime()))return '—';return new Date(d.getTime()+8*3600_000).toISOString().replace('T',' ').slice(short?5:0,short?16:16);}
export function userContext(){const a=getApp<IAppOption>().globalData;return a.sessionToken+'|'+a.apiBaseUrl+'|'+commerceContextRevision();}
export const userRead=<T=any>(owner:object,path:string)=>pageRead<T>(owner,{path});
export const userError=(e:unknown)=>(e as {title?:string})?.title||'暂未加载，请重试';
export const queryString=(q:UserQuery)=>Object.entries(q).filter(([,v])=>v!==undefined).map(([k,v])=>encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&');
export function allowedViews(s:UserScope){return views.filter(v=>v.id==='profile'||v.id==='commerce'&&s.orders||v.id==='activity'&&s.care||v.id==='assets'&&s.points||v.id==='sharing'&&s.sharing);}
export type Column={id:string;label:string;width:number};
export function columns(view:string,s:UserScope):Column[]{const list:Column[]=[];const add=(allowed:boolean,id:string,label:string,width=78)=>{if(allowed)list.push({id,label,width});};
 if(view==='profile'){add(s.points,'points','积分',35);add(s.orders,'orders','已付订单',58);add(true,'onboarding','建档',50);add(true,'account','账号',60);add(true,'phone','手机',112);add(true,'registered','注册时间',126);}
 if(view==='commerce'){add(s.orders,'paid','实付',98);add(s.orders,'refunds','退款',98);add(s.orders,'net','净消费',98);add(s.orders,'orders','已付订单');add(s.orders,'aftersales','售后');}
 if(view==='activity'){add(s.care,'care','护理天数');add(s.care,'streak','连续天数');add(true,'posts','公开内容');add(true,'recent','最近记录',126);}
 if(view==='assets'){add(s.points,'points','可用积分',90);add(s.points,'frozen','冻结');add(s.points,'reserved','预占');add(s.points,'debt','待抵扣');add(s.rewards,'coupons','正装券');add(s.rewards,'rewards','活动奖励');}
 if(view==='sharing'){
  add(s.sharing,'assignedOfficer','分享官',86);
  add(s.sharing,'referrer','推荐人',86);
  add(s.sharing,'officer','本人资格');
  add(s.sharing,'direct','归属客户');
 }
 return list;
}
export function rowView(r:UserRow,fields:Column[],selected:string[]=[]){
 const assignedName=r.sharing?.assignedReferrerName??r.sharing?.referrerName;
 const sourceName=r.sharing?.linkSourceName;
 const referrerName=assignedName||sourceName||'—';
 const values:Record<string,string>={points:number(r.points?.available),frozen:number(r.points?.frozen),reserved:number(r.points?.reserved),debt:number(r.points?.debt),orders:number(r.commerce?.paidOrderCount),paid:money(r.commerce?.paidCents),refunds:money(r.commerce?.refundedCents),net:money(r.commerce?.netCents),aftersales:number(r.commerce?.openAftersales),onboarding:labels[r.onboarding]||r.onboarding,account:labels[r.accountStatus]||r.accountStatus,phone:r.phoneMasked||'未绑定',registered:date(r.createdAt,true),care:number(r.activity.careDays),streak:number(r.activity.streak),posts:number(r.activity.publicPosts),recent:date(r.activity.recentAt,true),coupons:number(r.rewards?.availableCoupons),rewards:number(r.rewards?.unclaimedRewards),officer:r.sharing?.state==='active'?'已开通':labels[r.sharing?.state]||'未申请',assignedOfficer:referrerName,referrer:referrerName,direct:number(r.sharing?.directCount)};
 return {...r,selected:selected.includes(r.id),cells:fields.map(f=>({...f,value:values[f.id]??'—'}))};}

// Size a numeric column once for every visible row. The template scales these
// design widths with the same fixed root as the header and values.
export function memberTable(rows:UserRow[],columns:Column[],selected:string[]){
  const fields=columns.map(field=>({...field}));
  const items=rows.map(row=>rowView(row,fields,selected));
  // 11px monospace: 21 characters (No. 00000 + the 12-character code), plus gap and insets.
  // Longer member numbers expand the whole sticky column, just like large order totals.
  let identityWidth=150;
  for(const item of items){
    const characters=(item.cardNumber?.length||9)+(item.userCode?.length||0);
    identityWidth=Math.max(identityWidth,150+(characters-21)*7);
    item.cells.forEach((cell,index)=>{
      if(!/^[¥-]?[0-9][0-9,.]*$/.test(cell.value))return;
      const field=fields[index]!;
      field.width=Math.max(field.width,8+cell.value.length*9);
    });
  }
  for(const item of items)item.cells.forEach((cell,index)=>{cell.width=fields[index]!.width;});
  return {fields,items,identityWidth};
}

export const sections=[{id:'orders',label:'订单',scope:'orders'},{id:'aftersales',label:'售后',scope:'orders'},{id:'care',label:'护理记录',scope:'care'},{id:'points',label:'积分明细',scope:'points'},{id:'vouchers',label:'券与兑换',scope:'rewardsOrPoints'},{id:'sharing',label:'分享官与归属',scope:'sharing'},{id:'sharing-orders',label:'推广订单',scope:'commission'},{id:'posts',label:'公开内容',scope:'profile'},{id:'comments',label:'公开评论',scope:'profile'},{id:'support',label:'客服',scope:'support'},{id:'addresses',label:'地址',scope:'contact'},{id:'privacy',label:'隐私请求',scope:'privacy'}];
export function allowedSections(s:UserScope){return sections.filter(v=>v.scope==='rewardsOrPoints'?s.rewards||s.points:s[v.scope as keyof UserScope]);}
const emptySections:Record<string,string>={orders:'暂无本人订单',aftersales:'暂无售后记录',care:'暂无护理记录',points:'暂无积分明细',vouchers:'暂无券与兑换记录',
 'sharing-orders':'暂无已核验付款的推广订单',posts:'暂无公开内容',comments:'暂无公开评论',support:'暂无客服会话',
 addresses:'暂无收货地址',privacy:'暂无隐私请求',logs:'暂无本人操作记录'};
export const emptySectionLabel=(section:string,day:string)=>section==='care'&&day?'该日暂无护理记录':emptySections[section]??'暂无记录';
const pointTitles:Record<string,string>={daily:'今日护理',note:'护理感受',streak7:'连续7天',streak30:'连续30天',grant_available:'获得积分',grant_frozen:'积分冻结',unfreeze:'积分解冻',debt_created:'待抵扣积分',questionnaire:'首次建档',care_day:'今日护理',care_note:'护理感受',care_streak:'连续护理',shopping:'购物奖励',first_order:'首单奖励',signup:'注册奖励',spend:'积分使用',reserve:'订单预占',release:'预占释放',expire:'积分到期',reversal:'积分退回',issue:'获得积分',grant:'获得积分',debt_offset:'抵扣待冲积分'};
// Request states belong to the privacy workflow. In particular "received"
// also exists in shipping, where it has a completely different meaning.
const privacyLabels:Record<string,string>={
 received:'待受理',verifying:'待核验',reviewing:'处理中',approved:'已批准',executing:'执行中',
 completed:'已完成',partially_completed:'部分完成',failed:'执行失败',rejected:'已拒绝',canceled:'已取消',responded:'已回复'
};
export function recordView(r:any){let title=r.title,amount='',meta=[r.number,date(r.occurredAt)].filter(Boolean).join(' · '),details=[] as string[];
 let status=r.kind==='sharing_order'?officerOrderStatus(r):'';
 if(r.kind==='audit'){const names:Record<string,string>={'member.profile_updated':'更新个人资料','care.usage.save':'保存护理记录','consent.accept':'同意服务条款','consent.revoke':'撤回授权','care.profile.save':'更新护理档案','care.profile.complete':'完成首次建档','care_profile.save':'更新护理档案','care_profile.complete':'完成首次建档','commerce.quote.create':'确认商品与数量','commerce.order.create':'提交订单','commerce.order.cancel':'取消订单','reward.quote':'选择洗护套','reward.claim':'领取活动奖励','reward.receive':'确认奖励收货','reward.cancel':'取消奖励领取','sharing.apply':'申请分享官','sharing.bind_visit':'记录分享链接访问','sharing.change_referrer':'确认推荐人',
   'sharing.confirm_profit':'确认分享官合作协议','sharing.confirm_supplement':'签署补发确认书',
   'sharing.request_profit':'申请提取单笔佣金','sharing.request_all_profit':'申请提取分账佣金',
   'sharing.request_supplement':'申请提取补发佣金','sharing.request_all_earnings':'申请全部提取'};title=names[r.title]||(/^care/.test(r.title)?'更新护理记录':/^sharing/.test(r.title)?'更新分享官资料':/^commerce|^order/.test(r.title)?'订单操作':/^support/.test(r.title)?'联系客服':/^ugc|^editorial|^community/.test(r.title)?'社区互动':/^privacy/.test(r.title)?'资料权利申请':'账号操作');}
 else if(r.kind==='points'){title=pointTitles[r.title]||pointTitles[r.component]||pointTitles[r.state]||'积分变动';const sum=(r.changes.available||0)+(r.changes.frozen||0)+(r.changes.reserved||0);amount=sum?(sum>0?'+':'')+number(sum):'';details=Object.entries(r.changes).filter(([,v])=>Number(v)!==0).map(([k,v])=>({available:'可用',frozen:'冻结',reserved:'预占',debt:'待抵扣',used:'已用',expired:'到期'} as Record<string,string>)[k]+' '+(Number(v)>0?'+':'')+number(v));}
 else if(r.kind==='care'){meta=r.day+' · '+date(r.updatedAt,true);amount=r.rewards?`${Math.max(0,r.rewards.pointsGranted-r.rewards.pointsReversed-r.rewards.debtOffset)} 分`:'';}
 else if(r.kind==='settlement'){amount=r.netCents==null?'':money(r.netCents);details=['税前 '+money(r.grossCents),r.taxCents==null?'税额未核定':'扣税 '+money(r.taxCents),...(r.offsetCents?['抵扣 '+money(r.offsetCents)]:[]),...(r.paidAt?['付款 '+date(r.paidAt)]:[])];}
 else if(r.kind==='sharing_order'){
  const profit=managedOfficerProfit(r),legacy=legacyGross(r);
  if(status==='补发待申请'&&profit)status=profit.label;
  const facts=officerOrderFacts(r);
  amount=money(facts.retained);
  details=legacy?['原单不支持微信分账',(r.paymentHeldCents?'未预占税前佣金 ':'未付税前佣金 ')+legacy]
   :profit?[...(profit.label===status?[]:[profit.label]),...(profit.net?['税前 ¥'+profit.gross,'预留税费 ¥'+profit.tax,
   ...(profit.offset?['抵扣 ¥'+profit.offset]:[]),profit.amountLabel+' ¥'+profit.net]:[]),
   ...(profit.paidAt?['到账 '+profit.paidAt]:[])]:[
  ...((r.attributionReviewCents||r.pendingCents)?['待处理税前佣金 '+money((r.attributionReviewCents??0)+(r.pendingCents??0))]:[]),
  ...(r.availableCents?['已解冻税前佣金 '+money(r.availableCents)]:[])];
  if(r.attributionReviewPending&&status!=='待归属审核')details.unshift('归属待财务审核');
  if(facts.stage&&facts.stage!==status)details.unshift(facts.stage);
  if(r.refundedMerchandiseCents>0)details.push('已退商品款 '+money(r.refundedMerchandiseCents));
  for(const part of facts.balances)details.push(part.label+' ¥'+part.value);
 }
 else if(r.kind==='order'){
  const paymentKnown=r.verifiedPayment??(r.paidCents>0);
  amount=money(paymentKnown?r.paidCents:r.amountCents);
  if(r.refundedCents>0)details.push('已退款 '+money(r.refundedCents));
  if(r.couponDiscountCents>0)details.push('优惠券 '+money(r.couponDiscountCents));
  if(r.pointsSpent>0)details.push('使用 '+number(r.pointsSpent)+' 积分');
 }
 else if(r.kind==='purchase_coupon'){amount=money(r.amount);details=['满 '+money(r.threshold)+' 可用'];}
 else if(r.kind==='points_gift')amount=number(r.amount)+' 分';
 else if(r.amountCents!=null)amount=money(r.amountCents);
 if(r.expiresAt)details.push('有效至 '+date(r.expiresAt));
 const stateLabel=r.kind==='privacy'?(privacyLabels[r.state]||'待核对'):r.kind==='order'&&r.state==='expired'?'已超时':r.kind==='address'?(r.isDefault?'默认':''):r.kind==='audit'||r.kind==='points'?'':r.kind==='sharing_order'?status:r.kind==='settlement'?officerLabels[r.state]||r.state:labels[r.state]||r.state||'';
 const source=r.promotionSource??r.source;
 const commerce=['order','sharing_order','aftersale'].includes(r.kind);
 const snapshots=r.lines?.length?r.lines:commerce?[{productName:r.title,skuLabel:r.skuLabel,quantity:r.quantity,image:r.productImage}]:[];
 const products=snapshots.map((line:any,index:number)=>({
  key:line.lineNumber??index,name:line.productName,photo:orderThumbnail(line.productCode,line.image,'/pages/management-members/assets'),
  spec:[catalogSkuLabel(line.productName,line.skuLabel),line.quantity?'× '+line.quantity:''].filter(Boolean).join(' · ')
 }));
 const amountLabel=r.kind==='aftersale'?'售后金额':r.kind==='sharing_order'?(r.refundedMerchandiseCents?'退款后实付':'商品实付'):
   r.kind==='order'?(r.verifiedPayment??(r.paidCents>0))?'实付':r.state==='pending_payment'?'待付':'订单金额':'';
 const linkLabel=r.kind==='address'?'复制':r.kind==='sharing_order'?'推广详情':commerce?'订单详情':'查看来源';
 return {...r,source,title,meta,amount,details,products,commerce,amountLabel,linkLabel,when:date(r.occurredAt),body:r.note??r.body??'',stateLabel,actor:r.actor??'',navigable:Boolean(source)};
}

// Exact phone search is a read-only POST so phone values never enter URL/access logs.
const searches=new WeakMap<object,Set<()=>void>>();
export function cancelUserReads(owner:object){cancelPageReads(owner);for(const cancel of searches.get(owner)??[])cancel();searches.delete(owner);}
export async function userSearch<T=any>(owner:object,q:UserQuery,cursor?:string|null):Promise<T>{
 if(!q.referrer&&!q.linkSource&&!/^(?:1\d{10}|\+[1-9]\d{4,18})$/.test(q.q))return userRead<T>(owner,'/v1/management/users?'+queryString(q)+(cursor?'&cursor='+encodeURIComponent(cursor):''));
 let handles=searches.get(owner);if(!handles){handles=new Set();searches.set(owner,handles);}let cancel:(()=>void)|undefined;
 try{return await request<T>({path:'/v1/management/users/search',method:'POST',data:{...q,...(cursor?{cursor}:{})},registerAbort:fn=>{cancel=fn;handles!.add(fn);}});}catch(e){if((e as {code?:string}).code==='NETWORK_TIMEOUT')throw {code:'NETWORK_TIMEOUT',title:'加载超时，请重试'};throw e;}finally{if(cancel)handles.delete(cancel);}
}

/** Use the existing native JPEG cache; never put authenticated Base64 images in setData. */
export function prepareUserRows(rows:UserRow[]):Promise<UserRow[]>{return Promise.all(rows.map(async r=>({...r,avatar:await localMemberAvatar(r.avatar,r.avatarRevision)})));}

/** Permission dependencies are supplied by the authorized server editor. */
export function administratorSelection(groups:any[],values:string[],removed?:string){
 const permissions=groups.flatMap(g=>g.items),selected=new Set(values);
 for(let n=0;n<permissions.length;n++){
  let changed=false;
  if(removed){for(const p of permissions)if(selected.has(p.capability)&&(p.requires??[]).some((cap:string)=>cap===removed||!selected.has(cap))){selected.delete(p.capability);changed=true;}}
  else for(const p of permissions)if(selected.has(p.capability))for(const cap of p.requires??[])if(!selected.has(cap)){selected.add(cap);changed=true;}
  if(!changed)break;
 }
 return [...selected].sort();
}
