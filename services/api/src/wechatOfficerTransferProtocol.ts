import { createHash } from "node:crypto";
import { DomainError } from "@cisme/domain";
import type { TransferCallbackResult, TransferState } from "./wechatPayV3.js";

export interface OfficerTransferBinding {
  appId:string;
  merchantId:string;
  outBillNo:string;
  payeeOpenid:string;
  amountCents:number;
  notifyUrl:string;
  providerBillNo?:string|null;
}
export interface OfficerTransferResult {
  state:TransferState;
  providerBillNo:string;
  packageInfo:string|null;
  createdAt:string;
  updatedAt:string|null;
  failReason:string|null;
  rawSha256:string;
}
export interface WechatOfficerTransferClient {
  createOfficerTransfer(input:OfficerTransferBinding):Promise<OfficerTransferResult>;
  queryOfficerTransfer(input:OfficerTransferBinding):Promise<OfficerTransferResult>;
}

export const officerTransferPath="/v3/fund-app/mch-transfer/transfer-bills";
export const officerQueryPath=officerTransferPath+"/out-bill-no/";
export const officerBillNumber=/^OF[A-Za-z0-9]{6,30}$/;
export const officerTransferRemark="分享官推广佣金";
const states=new Set<unknown>(["ACCEPTED","PROCESSING","WAIT_USER_CONFIRM","TRANSFERING","SUCCESS","FAIL","CANCELING","CANCELLED"]);
const knownFailures=new Set([
  "ACCOUNT_FROZEN","ACCOUNT_NOT_EXIST","BLOCK_B2C_USERLIMITAMOUNT_BSRULE_MONTH","BLOCK_B2C_USERLIMITAMOUNT_MONTH",
  "DAY_RECEIVED_COUNT_EXCEED","DAY_RECEIVED_QUOTA_EXCEED","EXCEEDED_ESTIMATED_AMOUNT","ID_CARD_NOT_CORRECT",
  "MCH_CANCEL","MERCHANT_REJECT","MERCHANT_NOT_CONFIRM","NAME_NOT_CORRECT","OPENID_INVALID","OTHER_FAIL_REASON_TYPE",
  "OVERDUE_CLOSE","PAYEE_ACCOUNT_ABNORMAL","PAYER_ACCOUNT_ABNORMAL","PRODUCT_AUTH_CHECK_FAIL",
  "REALNAME_ACCOUNT_RECEIVED_QUOTA_EXCEED","REAL_NAME_CHECK_FAIL","RECEIVE_ACCOUNT_NOT_CONFIGURE",
  "RESERVATION_INFO_NOT_MATCH","RESERVATION_SCENE_NOT_MATCH","RESERVATION_STATE_INVALID","TRANSFER_QUOTA_EXCEED",
  "TRANSFER_REMARK_SET_FAIL","TRANSFER_RISK","TRANSFER_SCENE_INVALID","TRANSFER_SCENE_UNAVAILABLE",
  "RELATED_ORDER_TRANSFER_AMOUNT_EXCEED","RELATED_ORDER_TRANSFER_COUNT_EXCEED","BUDGET_NOT_ENOUGH"
]);

function invalid():never {
  throw new DomainError("WECHAT_OFFICER_TRANSFER_INVALID","微信转账参数或渠道事实与分享官原单不符",422);
}
function timestamp(value:unknown){
  if(typeof value!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)||
     !Number.isFinite(Date.parse(value)))invalid();
  return new Date(value).toISOString();
}
function validProviderNo(value:unknown):value is string {
  return typeof value==="string"&&/^[A-Za-z0-9_-]{8,64}$/.test(value);
}
function validate(input:OfficerTransferBinding) {
  // This flow never collects an identity name. At >= ¥2,000 WeChat requires
  // an encrypted name, so do not dispatch, split or route around that limit.
  if(typeof input.merchantId!=="string"||!/^\d{8,15}$/.test(input.merchantId)||
    typeof input.appId!=="string"||!/^wx[A-Za-z0-9]{16}$/.test(input.appId)||
    typeof input.outBillNo!=="string"||!officerBillNumber.test(input.outBillNo)||
    typeof input.payeeOpenid!=="string"||!/^[-A-Za-z0-9_]{1,64}$/.test(input.payeeOpenid)||
    !Number.isSafeInteger(input.amountCents)||input.amountCents<10||input.amountCents>=200_000||
    typeof input.notifyUrl!=="string"||input.notifyUrl.length>256||
    !/^https:\/\/[A-Za-z0-9.-]+\/v1\/payments\/wechat\/transfer-callback$/.test(input.notifyUrl)||
    (input.providerBillNo!=null&&!validProviderNo(input.providerBillNo)))invalid();
}

/** Ordinary merchant, user-confirmation mode only. Scene 1005 requires both
 * reports. Never accept a custom scene, description, name or callback from UI. */
export function officerTransferBody(input:OfficerTransferBinding){
  validate(input);
  return JSON.stringify({appid:input.appId,out_bill_no:input.outBillNo,transfer_scene_id:"1005",
    openid:input.payeeOpenid,transfer_amount:input.amountCents,transfer_remark:officerTransferRemark,
    notify_url:input.notifyUrl,transfer_scene_report_infos:[
      {info_type:"岗位类型",info_content:"分享官"},{info_type:"报酬说明",info_content:"商品推广成交佣金"}
    ]});
}

/** An error describes this request only. Even a signed refusal is not evidence
 * that a previous submission failed. Only the original bill may be queried. */
export function rejectOfficerTransferResponse(method:string,path:string,status:number,code:unknown):never {
  if(method==="GET"&&path.startsWith(officerQueryPath)&&status===404&&code==="NOT_FOUND")
    throw new DomainError("WECHAT_OFFICER_TRANSFER_NOT_FOUND","微信暂未查到原分享官转账单",404);
  if(method==="POST"&&path===officerTransferPath&&(
    (status===400&&(code==="PARAM_ERROR"||code==="INVALID_REQUEST"))||
    (status===401&&code==="SIGN_ERROR")||(status===403&&(code==="NO_AUTH"||code==="NOT_ENOUGH"))))
    throw new DomainError("WECHAT_OFFICER_TRANSFER_REJECTED","微信拒绝本次转账请求，请核对原单及商户配置",409);
  if(method==="GET"&&path.startsWith("/v3/bill/fundflowbill?")&&status===400){
    if(code==="NO_STATEMENT_EXIST")
      throw new DomainError("WECHAT_OFFICER_TRANSFER_BILL_NOT_FOUND","微信运营账户账单暂不存在",404);
    if(code==="STATEMENT_CREATING")
      throw new DomainError("WECHAT_OFFICER_TRANSFER_BILL_CREATING","微信运营账户账单正在生成",503);
  }
  throw new DomainError("WECHAT_PAY_CHANNEL_UNAVAILABLE","微信请求结果不确定，请按原单核对",503);
}

function checkFact(result:Record<string,unknown>,binding:OfficerTransferBinding,source:"POST"|"GET"|"callback") {
  // The POST only acknowledges the outbound request. The signed callback
  // omits appid and remark. The signed GET must bind every field before posting.
  if(!result||typeof result!=="object"||!states.has(result.state)||result.out_bill_no!==binding.outBillNo||
    !validProviderNo(result.transfer_bill_no)||(binding.providerBillNo!=null&&result.transfer_bill_no!==binding.providerBillNo)||
    ((source!=="POST"||result.mch_id!==undefined)&&result.mch_id!==binding.merchantId)||
    ((source!=="POST"||result.openid!==undefined)&&result.openid!==binding.payeeOpenid)||
    ((source!=="POST"||result.transfer_amount!==undefined)&&result.transfer_amount!==binding.amountCents)||
    ((source==="GET"||result.appid!==undefined)&&result.appid!==binding.appId)||
    ((source==="GET"||result.transfer_remark!==undefined)&&result.transfer_remark!==officerTransferRemark)||
    (result.transfer_scene_id!==undefined&&result.transfer_scene_id!=="1005"))invalid();
  const createdAt=timestamp(result.create_time);
  const updatedAt=source==="POST"?null:timestamp(result.update_time);
  if(updatedAt!==null&&updatedAt<createdAt)invalid();
  const reason=result.fail_reason;
  return {state:result.state as TransferState,providerBillNo:result.transfer_bill_no,createdAt,updatedAt,
    failReason:result.state==="FAIL"||result.state==="CANCELLED"
      ?typeof reason==="string"&&knownFailures.has(reason)?reason:"UNKNOWN":null};
}

/** Pass the result of decodeTransferNotification after signature and GCM
 * verification. Wake an authenticated query, never post from this event alone. */
export function assertOfficerTransferNotification(transfer:TransferCallbackResult,binding:OfficerTransferBinding){
  validate(binding);
  const fact=checkFact(transfer,binding,"callback");
  if(fact.state!=="SUCCESS"&&fact.state!=="FAIL"&&fact.state!=="CANCELLED")invalid();
  return fact;
}

type VerifiedRequest=(method:"GET"|"POST",path:string,body:string)=>Promise<{status:number;raw:Buffer}>;
export function officerTransferProtocol(merchantId:string,request:VerifiedRequest):WechatOfficerTransferClient{
  async function exchange(method:"POST"|"GET",input:OfficerTransferBinding):Promise<OfficerTransferResult>{
    const binding={...input};
    if(binding.merchantId!==merchantId)invalid();
    validate(binding);
    let response;
    try{
      response=method==="POST"
        ?await request(method,officerTransferPath,officerTransferBody(binding))
        :await request(method,officerQueryPath+binding.outBillNo,"");
    }catch(error){
      if(error instanceof DomainError)throw error;
      throw new DomainError("WECHAT_PAY_CHANNEL_UNAVAILABLE","微信转账结果不确定，请按原单核对",503);
    }
    const {raw,status}=response;
    if(status!==200)invalid();
    let result:Record<string,unknown>;
    try{result=JSON.parse(raw.toString("utf8"));}catch{invalid();}
    const fact=checkFact(result,binding,method);
    // WeChat's query contract does not provide package_info. Only a signed
    // WAIT_USER_CONFIRM submission can supply the opaque confirmation package.
    let packageInfo:string|null=null;
    if(method==="POST"&&fact.state==="WAIT_USER_CONFIRM"&&result.package_info!=null){
      const value=result.package_info;
      if(typeof value!=="string"||!value.trim()||value.length>4096||/[\x00-\x1f\x7f]/.test(value))invalid();
      packageInfo=value;
    }
    return {...fact,packageInfo,rawSha256:createHash("sha256").update(raw).digest("hex")};
  }
  return {createOfficerTransfer:binding=>exchange("POST",binding),queryOfficerTransfer:binding=>exchange("GET",binding)};
}
