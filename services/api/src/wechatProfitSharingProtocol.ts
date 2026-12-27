import { createHash } from "node:crypto";
import { DomainError } from "@cisme/domain";

export type ProfitSharingRelation = "PARTNER" | "DISTRIBUTOR" | "USER" | "CUSTOM";
export interface ProfitSharingReceiver {
  merchantId:string;
  appId:string;
  receiverOpenid:string;
  relationType:ProfitSharingRelation;
}
export interface ProfitSharingTransaction {
  merchantId:string;
  transactionId:string;
}
export interface ProfitSharingBinding extends ProfitSharingTransaction {
  appId:string;
  outOrderNo:string;
  receiverOpenid:string|null;
  amountCents:number;
  providerOrderId?:string|null;
}
export interface ProfitSharingResult {
  state:"PROCESSING"|"SUCCESS"|"CLOSED";
  providerOrderId:string;
  detailId:string|null;
  finishedAt:string|null;
  failReason:string|null;
  rawSha256:string;
}
export interface WechatProfitSharingClient {
  addProfitSharingReceiver(input:ProfitSharingReceiver):Promise<{rawSha256:string}>;
  queryProfitSharingAmount(input:ProfitSharingTransaction):Promise<{unsplitCents:number;rawSha256:string}>;
  createProfitSharing(input:ProfitSharingBinding):Promise<ProfitSharingResult>;
  queryProfitSharing(input:ProfitSharingBinding):Promise<ProfitSharingResult>;
}

const orders="/v3/profitsharing/orders";
const personal="PERSONAL_OPENID";
const allowedFailures=new Set(["ACCOUNT_ABNORMAL","NO_RELATION","RECEIVER_HIGH_RISK",
  "RECEIVER_REAL_NAME_NOT_VERIFIED","NO_AUTH","RECEIVER_RECEIPT_LIMIT","PAYER_ACCOUNT_ABNORMAL","INVALID_REQUEST"]);

/** Called only after verification of WeChat's signature over the exact response bytes.
 * A missing balance is not evidence that the merchant's sharing order is absent. */
export function rejectProfitSharingResponse(method:string,path:string,status:number,code:unknown):never {
  if(method==="GET"&&path.startsWith("/v3/profitsharing/bills?")&&status===400&&code==="NO_STATEMENT_EXIST")
    throw new DomainError("WECHAT_PROFIT_SHARING_BILL_NOT_FOUND","微信分账账单暂未生成，请稍后重新核对",404);
  if(method==="GET"&&path.startsWith(orders+"/")&&status===404&&code==="RESOURCE_NOT_EXISTS")
    throw new DomainError("WECHAT_PROFIT_SHARING_NOT_FOUND","微信暂未查到该分账单",404);
  if(method==="POST"&&path===orders+"/unfreeze"&&status===403&&code==="NOT_ENOUGH")
    throw new DomainError("WECHAT_PROFIT_SHARING_EMPTY","微信反馈无可解冻余额，请核对原单",409);
  if((status===400&&(code==="PARAM_ERROR"||code==="INVALID_REQUEST"))||
     (status===401&&code==="SIGN_ERROR")||
     (status===403&&(code==="NO_AUTH"||code==="RULE_LIMIT"||code==="NOT_ENOUGH")))
    throw new DomainError("WECHAT_PROFIT_SHARING_REJECTED","微信拒绝本次分账请求，请核对权限、参数和可分金额",409);
  throw new DomainError("WECHAT_PAY_CHANNEL_UNAVAILABLE","微信分账结果不确定，请按原单核实",503);
}

function invalid():never {
  throw new DomainError("WECHAT_PROFIT_SHARING_INVALID","微信分账参数或渠道事实与原单不符",422);
}
function validId(value:unknown,max=64):value is string {
  return typeof value==="string"&&value.length<=max&&/^[A-Za-z0-9_-]+$/.test(value);
}
function validApp(value:unknown):value is string {
  return typeof value==="string"&&/^wx[A-Za-z0-9]{16}$/.test(value);
}
function cents(value:unknown):value is number {
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0&&value<=9_900_000_000;
}
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))invalid();
  return value as Record<string,unknown>;
}
function finishTime(value:unknown) {
  if(typeof value!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)||
    !Number.isFinite(Date.parse(value)))invalid();
  return new Date(value).toISOString();
}
type VerifiedRequest=(method:"GET"|"POST",path:string,body?:string)=>Promise<{status:number;raw:Buffer}>;

/** Ordinary-merchant APIv3. The transport is the existing WechatPayV3Client
 * signed, bounded, verified request, including for unsuccessful responses. */
export function profitSharingProtocol(merchantId:string,request:VerifiedRequest):WechatProfitSharingClient {
  async function exchange(method:"GET"|"POST",path:string,body?:object,appId?:string) {
    const {status,raw}=await request(method,path,body?JSON.stringify(body):"");
    if(status!==200)invalid();
    let parsed:unknown;
    try{parsed=JSON.parse(raw.toString("utf8"));}catch{invalid();}
    const result=object(parsed);
    // These endpoints normally omit merchant and application identifiers.
    // Bind the signing merchant before dispatch, and check any echoes too.
    if((result.mchid!==undefined&&result.mchid!==merchantId)||
      (result.mch_id!==undefined&&result.mch_id!==merchantId)||
      (appId!==undefined&&result.appid!==undefined&&result.appid!==appId))invalid();
    return {result,rawSha256:createHash("sha256").update(raw).digest("hex")};
  }
  function checkTransaction(input:ProfitSharingTransaction){
    if(input.merchantId!==merchantId||!validId(input.transactionId,32))invalid();
  }
  async function order(method:"GET"|"POST",input:ProfitSharingBinding):Promise<ProfitSharingResult>{
    checkTransaction(input);
    const {appId,outOrderNo,transactionId,amountCents,receiverOpenid,providerOrderId}=input;
    if(!validApp(appId)||!validId(outOrderNo)||!cents(amountCents)||
      (providerOrderId!=null&&!validId(providerOrderId))||
      (amountCents===0?receiverOpenid!==null:!validId(receiverOpenid)))invalid();
    const ids={transaction_id:transactionId,out_order_no:outOrderNo};
    const {result,rawSha256}=method==="GET"
      ?await exchange(method,`${orders}/${outOrderNo}?transaction_id=${transactionId}`,undefined,appId)
      :amountCents===0
        ?await exchange(method,orders+"/unfreeze",{...ids,description:"解冻剩余资金"},appId)
        :await exchange(method,orders,{...ids,appid:appId,receivers:[{type:personal,account:receiverOpenid,
          amount:amountCents,description:"分享官推广收益"}],unfreeze_unsplit:true},appId);
    if(result.transaction_id!==transactionId||result.out_order_no!==outOrderNo||
       !validId(result.order_id)||(providerOrderId!=null&&providerOrderId!==result.order_id)||
       (result.state!=="PROCESSING"&&result.state!=="FINISHED")||!Array.isArray(result.receivers))invalid();

    // An automatic release to this merchant can accompany the personal detail.
    // A second person or a different merchant cannot originate from this request.
    let person:Record<string,unknown>|undefined,release:Record<string,unknown>|undefined;
    for(const row of result.receivers){
      const item=object(row);
      if(!cents(item.amount)||(item.result!=="PENDING"&&item.result!=="SUCCESS"&&item.result!=="CLOSED"))invalid();
      if(item.type===personal&&amountCents>0&&!person&&item.account===receiverOpenid&&item.amount===amountCents)
        person=item;
      else if(item.type==="MERCHANT_ID"&&item.account===merchantId&&!release)release=item;
      else invalid();
    }
    const target=amountCents===0?release:person;
    // The POST acknowledges receipt only. Even a FINISHED response must be
    // reconciled by a signed GET against the same transaction and order IDs.
    if(method==="POST"||result.state==="PROCESSING")
      return {state:"PROCESSING",providerOrderId:result.order_id,detailId:null,finishedAt:null,failReason:null,rawSha256};
    if(!target||!validId(target.detail_id)||(target.result!=="SUCCESS"&&target.result!=="CLOSED")||
       (person&&release&&release.result!=="SUCCESS"))invalid();
    const reason=target.fail_reason;
    return {state:target.result,providerOrderId:result.order_id,detailId:target.detail_id,
      finishedAt:finishTime(target.finish_time),rawSha256,
      failReason:target.result==="CLOSED"?(typeof reason==="string"&&allowedFailures.has(reason)?reason:"UNKNOWN"):null};
  }
  return {
    async addProfitSharingReceiver({merchantId:owner,appId,receiverOpenid,relationType}){
      if(owner!==merchantId||!validApp(appId)||!validId(receiverOpenid)||
        !["PARTNER","DISTRIBUTOR","USER","CUSTOM"].includes(relationType))invalid();
      const custom=relationType==="CUSTOM"?{custom_relation:"分享官"}:{};
      const {result,rawSha256}=await exchange("POST","/v3/profitsharing/receivers/add",{
        appid:appId,type:personal,account:receiverOpenid,relation_type:relationType,...custom
      },appId);
      if(result.type!==personal||result.account!==receiverOpenid||result.relation_type!==relationType||
        (relationType==="CUSTOM"&&result.custom_relation!==custom.custom_relation))invalid();
      return {rawSha256};
    },
    async queryProfitSharingAmount(input){
      checkTransaction(input);
      const {transactionId}=input;
      const {result,rawSha256}=await exchange("GET",`/v3/profitsharing/transactions/${transactionId}/amounts`);
      if(result.transaction_id!==transactionId||!cents(result.unsplit_amount))invalid();
      return {unsplitCents:result.unsplit_amount,rawSha256};
    },
    createProfitSharing:input=>order("POST",input),
    queryProfitSharing:input=>order("GET",input)
  };
}
