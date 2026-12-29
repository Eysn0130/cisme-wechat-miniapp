import {request} from './api';
import {pageRead} from './page-requests';
import {clientOperationKey} from './orders';
import {commerceUuid} from './commerce-command-store';
export const fulfillmentOptions=[{id:'',label:'全部状态'},{id:'unshipped',label:'待发货'},{id:'shipped',label:'待收货'},{id:'received',label:'已收货'}];
export const allOrderMonths={id:'',label:'全部月份'};
export function orderMonths(walletMonths:unknown){
 const months=Array.isArray(walletMonths)?walletMonths.filter((month):month is string=>typeof month==='string'&&/^20\d\d-(0[1-9]|1[0-2])$/.test(month)):[];
 return [allOrderMonths,...months.map(id=>({id,label:id.slice(0,4)+'年'+Number(id.slice(5))+'月'}))];
}
export function timelineQuery(limit:number,month:string|undefined,fulfillmentIndex:number){
 const query=['limit='+limit,'view=timeline'];
 const fulfillment=fulfillmentOptions[fulfillmentIndex]?.id;
 if(month)query.push('month='+month);
 if(fulfillment)query.push('fulfillment='+fulfillment);
 return query;
}
export function orderDay(date:string,withYear:boolean){
 if(!date)return '';
 const [year,month,day]=date.split('-');
 return (withYear?year+'年':'')+Number(month)+'月'+Number(day)+'日';
}

export const officerLabels:Record<string,string>={pending:'待审核',rejected:'未通过',active:'已开通',promotion_only:'已开通推广',suspended:'已暂停',terminated:'已终止',prepared:'未审核',reviewed:'已审核',paying:'已锁款待核对',unknown:'结果待查',paid:'已付款',voided:'已撤销'};
export const officerMoney=(value:number|null|undefined)=>value==null?'—':(value/100).toFixed(2);
export function officerSupplement(s:any){
 if(!s||typeof s.consentRequired!=='boolean')return null;
 const {orderCount,claimableCount:n,consentRequired,agreement,awaitingOrderId:id}=s;
 if(!Number.isInteger(orderCount)||orderCount<1||orderCount>33)return null;
 return {orderCount,consentRequired,claimableCount:!consentRequired&&Number.isInteger(n)&&n>0&&n<=orderCount?n:0,
  agreement:consentRequired&&agreement?.version==='V2.0.5'?agreement:null,
  awaitingOrderId:!consentRequired&&commerceUuid.test(id)?id:null};
}
type ProfitSharing={
 state:'waiting'|'processing'|'paid'|'closed'|'review'|'expired'|'awaiting_confirmation';
 channel?:'merchant_transfer'|'profit_sharing';requested?:boolean;transferDeadline?:string|null;
 grossCents:number;taxCents:number;netCents:number;offsetCents?:number;paidAt?:string|null;
};
export function officerProfit(profit?:ProfitSharing|null){
 if(!profit)return null;
 const {state,grossCents:gross,taxCents:tax,netCents:net,offsetCents:offset=0}=profit;
 const transfer=profit.channel==='merchant_transfer';
 const valid=(transfer||profit.channel==null||profit.channel==='profit_sharing')&&[gross,tax,net,offset].every(n=>Number.isSafeInteger(n)&&n>=0)
  &&gross===tax+net+offset;
 const paidAt=state==='paid'&&valid&&net>0?officerDate(profit.paidAt):'';
 const closed=state==='closed'&&valid&&net===0;
 const processing=state==='processing'&&valid;
 const waiting=state==='waiting'&&valid;
 const deadline=transfer&&state==='awaiting_confirmation'?officerDate(profit.transferDeadline):'';
 const awaiting=!!deadline&&valid&&net>0&&!profit.paidAt&&Date.parse(profit.transferDeadline!)>Date.now();
 const review=!paidAt&&!closed&&!processing&&!waiting&&!awaiting;
 const label=paidAt?(transfer?'补发已到账':'零钱已到账'):closed?(offset?'已全额抵扣':transfer?'无需补发':'无需分账'):
  review?(transfer?(state==='expired'?'补发已超时':'补发待核对'):state==='expired'?'分账已超时':'分账待核对'):
  !net?(offset?(waiting?'待抵扣':'抵扣中'):(waiting?'待处理':'处理中')):
  transfer?(awaiting?'补发待收款':processing?'补发中':profit.requested?'补发已申请':'补发待申请'):
  processing?'微信分账中':profit.requested===true?'已申请':'待分账';
 const amountLabel=paidAt||closed?'实收':review?'待核对金额':offset?'抵扣后收益':
  !net?'净收益':waiting?'抵扣前收益':'预计到账';
 return {label,review,transfer,awaiting,deadline,paidAt,waiting,closed,amountLabel,gross:valid?officerMoney(gross):'',
  tax:valid?officerMoney(tax):'',offset:valid&&offset?officerMoney(offset):'',net:valid?officerMoney(net):''};
}
export function legacyGross(r:any){
 if(r.profitSharing||r.legacyWechatPending!==true)return '';
 const value=r.legacyUnpaidGrossCents;
 return Number.isSafeInteger(value)&&value>0?'¥'+officerMoney(value):'待核对';
}
const fulfillment:Record<string,string>={unshipped:'待发货',shipped:'待收货',received:'已收货'};
export function officerOrderFacts(r:any){
 const receipt=officerDate(r.receiptAt),end=officerDate(r.eligibleAt);
 const stage=fulfillment[r.fulfillmentState];
 const cash=r.cashMerchandiseCents;
 const retained=cash==null?null:Math.max(0,cash-(r.refundedMerchandiseCents??0));
 const balances:{label:string;value:string}[]=[];
 if(!r.profitSharing){
  const add=(label:string,v:number)=>{if(v>0)balances.push({label,value:officerMoney(v)});};
  add('已结清税前佣金',r.settledCents);
  add('预占税前佣金',r.paymentHeldCents);
  add('其中退款冲回',r.reservedRecoveryCents);
 }
 return {stage,balances,retained,receipt,waitEnd:receipt&&end>receipt?end:''};
}
export function officerOrderStatus(r:any){
 if(r.orderStatus==='pending_payment')return '待付款';
 if(['cancelled','expired','closed'].includes(r.orderStatus))return '已关闭';
 if(r.disputed)return '售后处理中';
 if(r.outstandingRecoveryCents)return r.recoveryCashCents===0?'待核税':'待抵扣';
 if(r.refundedMerchandiseCents>0&&r.refundedMerchandiseCents>=r.cashMerchandiseCents)return '已退款';
 const stage=r.fulfillmentState==='received'?'':fulfillment[r.fulfillmentState];
 if(legacyGross(r))return stage||'待核对';
 const profit=officerProfit(r.profitSharing);
 if(profit&&(!profit.waiting||!stage))return profit.label;
 if(r.paymentHeldCents)return '结算中';
 if(r.settledCents)return '已结算';
 if(r.availableCents&&!profit)return '可结算';
 if(stage)return stage;
 if(r.attributionReviewPending)return '待归属审核';
 return r.pendingCents?'待计酬':r.paidAt?'无可结算佣金':'未计佣';
}
export function officerDate(value:string|null|undefined){if(!value)return'';const d=new Date(value);if(!Number.isFinite(d.getTime()))return'';const n=new Date(d.getTime()+8*3600_000);return n.toISOString().slice(0,16).replace('T',' ');}
export const officerError=(error:unknown)=>String((error as {title?:string})?.title||'暂未完成，请重试');
export function officerHistoryRow(r:any,wechat=false){const label:Record<string,string>={accrual:'计提佣金',refund_reversal:'佣金冲回',release:'税前佣金解冻',settlement:wechat?'微信结清 · 税前':'财务已结算',refund_record:'已退商品款',payment_record:'付款记录',recovery_record:'冲回已核对',offset_record:'退款抵扣'};
 const amount=officerMoney(r.kind==='refund_record'?r.merchandiseCents:r.amountCents);
 return {...r,label:label[r.kind]||'佣金记录',date:officerDate(r.at),amount,
  displayAmount:amount[0]==='-'?'−¥'+amount.slice(1):'¥'+amount,
  received:officerMoney(r.receivedCents),taxAdjustment:officerMoney(r.taxAdjustmentCents)};}
export interface OfficerPending{owner:string;origin:string;key:string;management:boolean;action:string}
const storage='cisme.sharing-command.v1';
function origin(){const d=getApp<IAppOption>().globalData;return JSON.stringify([d.apiBaseUrl,d.cloudFunction??null]);}
function all():OfficerPending[]{const r=wx.getStorageSync(storage);if(r===''||r==null)return[];
 if(!Array.isArray(r)||r.some(v=>!v||!commerceUuid.test(v.owner)||typeof v.origin!=='string'||!/^[A-Za-z0-9._:-]{8,160}$/.test(v.key)||typeof v.action!=='string'||typeof v.management!=='boolean'))throw {title:'上次操作需要核对，请联系客服'};return r;}
export function officerPending(owner:string){return all().find(v=>v.owner===owner&&v.origin===origin())??null;}
export function clearOfficerPending(p:OfficerPending){wx.setStorageSync(storage,all().filter(v=>v.owner!==p.owner||v.origin!==p.origin||v.key!==p.key));}
export async function officerCommand<T=any>(owner:string,action:string,input:Record<string,unknown>,management=false):Promise<T>{
 if(!commerceUuid.test(owner))throw {title:'请重新登录'};
 if(officerPending(owner))throw {title:'请先核对上次操作'};
 const p:OfficerPending={owner,origin:origin(),key:clientOperationKey('sharing'),management,action};wx.setStorageSync(storage,[...all(),p]);
 try{const result=await request<T>({path:`/v1/${management?'management':'me'}/sharing-officer/commands`,method:'POST',idempotencyKey:p.key,data:{action,input}});clearOfficerPending(p);return result;}
 catch(error){const status=Number((error as {status?:number})?.status);if(status>=400&&status<500&&status!==408&&status!==429)clearOfficerPending(p);throw error;}
}
export async function resolveOfficerPending(p:OfficerPending,abandon=false){
 const result=await request<{state:string;redacted?:boolean}>({path:`/v1/me/sharing-officer/commands/${p.key}${abandon?'/abandon':''}`,...(abandon?{method:'POST' as const}:{})});
 if(result?.state==='completed'||result?.state==='abandoned')clearOfficerPending(p);
 else if(result?.state!=='not_found')throw {title:'上次操作待核对，请稍后查询'};
 return result;
}
export function officerRead<T=any>(page:object,path:string){return pageRead<T>(page,{path});}

export function managedOfficerProfit(r:any){
 const p=officerProfit(r.profitSharing);
 if(!p?.transfer||!p.waiting||r.profitSharing.requested||!r.profitSharing.netCents)return p;
 if(r.disputed||r.attributionReviewPending)p.label='提取暂停';
 else if(r.fulfillmentState==='unshipped')p.label='待发货';
 else if(r.fulfillmentState==='shipped')p.label='待买家确认收货';
 else if(r.receiptAt&&Date.parse(r.eligibleAt)>Date.now())p.label='等待期内';
 else if(r.fulfillmentState==='received'&&!r.availableCents)p.label='待解冻';
 return p;
}
