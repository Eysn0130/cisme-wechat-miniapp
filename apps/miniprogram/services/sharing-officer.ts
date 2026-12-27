import {request} from './api';
import {pageRead} from './page-requests';
import {clientOperationKey} from './orders';
import {commerceUuid} from './commerce-command-store';
export const officerLabels:Record<string,string>={pending:'待审核',rejected:'未通过',active:'已开通',promotion_only:'已开通推广',suspended:'已暂停',terminated:'已终止',prepared:'未审核',reviewed:'已审核',paying:'已锁款待核对',unknown:'结果待查',paid:'已付款',voided:'已撤销'};
export const officerMoney=(value:number|null|undefined)=>value==null?'—':(value/100).toFixed(2);
type ProfitSharing={
 state:'waiting'|'processing'|'paid'|'closed'|'review'|'expired'|'awaiting_confirmation';
 channel?:'merchant_transfer'|'profit_sharing';
 grossCents:number;taxCents:number;netCents:number;offsetCents?:number;paidAt?:string|null;
};
export function officerProfit(profit?:ProfitSharing|null){
 if(!profit)return null;
 const {state,grossCents,taxCents,netCents,offsetCents=0}=profit;
 const valid=[grossCents,taxCents,netCents,offsetCents].every(n=>Number.isSafeInteger(n)&&n>=0)
  &&grossCents===taxCents+netCents+offsetCents;
 const paidAt=state==='paid'&&valid&&netCents>0?officerDate(profit.paidAt):'';
 const closed=state==='closed'&&valid&&netCents===0;
 const processing=state==='processing'&&valid;
 const waiting=state==='waiting'&&valid;
 const transfer=profit.channel==='merchant_transfer',route=transfer?'转账':'分账';
 const awaiting=transfer&&state==='awaiting_confirmation'&&valid&&netCents>0;
 const review=!paidAt&&!closed&&!processing&&!waiting&&!awaiting;
 const label=paidAt?'零钱已到账':closed?(offsetCents?'已全额抵扣':'无需'+route):awaiting?'待确认收款':
  processing?'微信'+route+'中':waiting?'待'+route:route+(state==='expired'?'已超时':'待核对');
 return {label,review,paidAt,waiting,closed,transfer,awaiting,
  gross:valid?officerMoney(grossCents):'',tax:valid?officerMoney(taxCents):'',
  offset:valid&&offsetCents?officerMoney(offsetCents):'',
  net:valid?officerMoney(netCents):'',amountLabel:paidAt||closed?'实收':review?'待核对金额':awaiting?'待收':'预计到账'};
}
export function legacyGross(r:any){
 if(r.profitSharing||r.legacyWechatPending!==true)return '';
 const value=r.legacyUnpaidGrossCents;
 return Number.isSafeInteger(value)&&value>0?'¥'+officerMoney(value):'待核对';
}
export function officerOrderStatus(r:any){
 if(r.orderStatus==='pending_payment')return '待付款';
 if(['cancelled','expired','closed'].includes(r.orderStatus))return '已关闭';
 if(r.disputed)return '售后处理中';
 if(r.outstandingRecoveryCents)return r.recoveryCashCents===0?'待核税':'待抵扣';
 if(r.refundedMerchandiseCents>0&&r.refundedMerchandiseCents>=r.cashMerchandiseCents)return '已退款';
 if(legacyGross(r))return r.fulfillmentState==='unshipped'?'待发货':r.fulfillmentState==='shipped'?'待收货':'历史待核对';
 const profit=officerProfit(r.profitSharing);
 if(profit&&(!profit.waiting||!['unshipped','shipped'].includes(r.fulfillmentState)))return profit.label;
 if(r.paymentHeldCents)return '结算中';
 if(r.settledCents)return '已结算';
 if(r.availableCents&&!profit)return '可结算';
 if(r.fulfillmentState==='unshipped')return '待发货';
 if(r.fulfillmentState==='shipped')return '待收货';
 if(r.attributionReviewPending)return '待归属审核';
 return r.pendingCents?'待计酬':r.paidAt?'无可结算佣金':'未计佣';
}
export function officerDate(value:string|null|undefined){if(!value)return'';const d=new Date(value);if(!Number.isFinite(d.getTime()))return'';const n=new Date(d.getTime()+8*3600_000);return n.toISOString().slice(0,16).replace('T',' ');}
export const officerError=(error:unknown)=>String((error as {title?:string})?.title||'暂未完成，请重试');
export function officerHistoryRow(r:any,wechat=false){const label:Record<string,string>={accrual:'计提佣金',refund_reversal:'佣金冲回',release:'税前佣金解冻',settlement:wechat?'微信结清 · 税前':'财务已结算',refund_record:'已退商品款',payment_record:'月结付款记录',recovery_record:'冲回已核对',offset_record:'退款抵扣'};
 return {...r,label:label[r.kind]||'佣金记录',offset:officerMoney(r.offsetCents),date:officerDate(r.at),amount:officerMoney(r.kind==='refund_record'?r.merchandiseCents:r.amountCents),
  gross:officerMoney(r.settlementGrossCents),tax:officerMoney(r.settlementTaxCents),net:officerMoney(r.settlementNetCents),received:officerMoney(r.receivedCents),taxAdjustment:officerMoney(r.taxAdjustmentCents),stateLabel:officerLabels[r.state]||''};}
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
 const result=await request<{state:string}>({path:`/v1/me/sharing-officer/commands/${p.key}${abandon?'/abandon':''}`,...(abandon?{method:'POST' as const}:{})});
 if(result.state==='completed'||result.state==='abandoned')clearOfficerPending(p);return result;
}
export function officerRead<T=any>(page:object,path:string){return pageRead<T>(page,{path});}

export function officerSettlement(r:any){
 return {month:r.period?r.period.slice(0,4)+'年'+Number(r.period.slice(5))+'月结算':'结算明细',
  offset:officerMoney(r.offsetCents),carry:officerMoney(r.carryCents),
  offsets:(r.offsets??[]).map((o:any)=>({...o,amount:officerMoney(o.amountCents)})),
  label:r.state==='paid'&&r.netCents===0?'已结清':officerLabels[r.state]||r.state,
  cashDue:officerMoney(r.recoveryCashCents),taxDue:officerMoney(r.recoveryTaxCents)};
}
