import {createCipheriv,createHash,generateKeyPairSync,randomBytes,sign,verify} from "node:crypto";
import {expect,it,vi} from "vitest";
import {decodeTransferNotification,WechatPayV3Client} from "../../services/api/src/wechatPayV3";
import {assertOfficerTransferNotification,type OfficerTransferBinding} from "../../services/api/src/wechatOfficerTransferProtocol";

const merchant=generateKeyPairSync("rsa",{modulusLength:2048});
const platform=generateKeyPairSync("rsa",{modulusLength:2048});
const merchantKey=merchant.privateKey.export({format:"pem",type:"pkcs8"}).toString();
const serial="PUB_KEY_ID_3000000001";
const publicKeys=new Map([[serial,platform.publicKey.export({format:"pem",type:"spki"}).toString()]]);
const apiV3Key=randomBytes(16).toString("hex");
const binding:OfficerTransferBinding={appId:"wx0000000000000001",merchantId:"1234567890",
  outBillNo:"OF0123456789abcd",payeeOpenid:"synthetic_openid",amountCents:5346,
  notifyUrl:"https://example.invalid/v1/payments/wechat/transfer-callback"};
const submitted={out_bill_no:binding.outBillNo,transfer_bill_no:"1330000071100999991182020050700019480001",
  create_time:"2026-12-01T12:00:00+08:00",state:"WAIT_USER_CONFIRM",package_info:"opaque+/package=="};
const posted={appid:binding.appId,out_bill_no:binding.outBillNo,openid:binding.payeeOpenid,transfer_amount:5346,
  transfer_scene_id:"1005",transfer_remark:"分享官推广佣金",notify_url:binding.notifyUrl,
  transfer_scene_report_infos:[{info_type:"岗位类型",info_content:"分享官"},{info_type:"报酬说明",info_content:"商品推广成交佣金"}]};
const query={mch_id:binding.merchantId,appid:binding.appId,transfer_amount:binding.amountCents,openid:binding.payeeOpenid,
  out_bill_no:binding.outBillNo,transfer_bill_no:submitted.transfer_bill_no,transfer_remark:posted.transfer_remark,
  state:"SUCCESS",create_time:submitted.create_time,update_time:"2026-12-01T12:00:20+08:00"};
const callback={out_bill_no:query.out_bill_no,transfer_bill_no:query.transfer_bill_no,mch_id:query.mch_id,
  state:query.state,transfer_amount:query.transfer_amount,openid:query.openid,create_time:query.create_time,update_time:query.update_time};
const bound={...binding,providerBillNo:submitted.transfer_bill_no};
const invalid={code:"WECHAT_OFFICER_TRANSFER_INVALID"};
const unavailable={code:"WECHAT_PAY_CHANNEL_UNAVAILABLE"};
const endpoint="https://api.mch.weixin.qq.com/v3/fund-app/mch-transfer/transfer-bills";
const sha256=(input:string)=>createHash("sha256").update(input).digest("hex");
function signature(raw:string){
  const t=String(Math.floor(Date.now()/1000)),nonce=randomBytes(12).toString("hex");
  return {"Wechatpay-Serial":serial,"Wechatpay-Timestamp":t,"Wechatpay-Nonce":nonce,
    "Wechatpay-Signature":sign("RSA-SHA256",Buffer.from([t,nonce,raw,""].join("\n")),platform.privateKey).toString("base64")};
}
function channel(payload:unknown,status=200,mode:"valid"|"tampered"|"unsigned"|"unknown"="valid",file?:string){
  const raw=JSON.stringify(payload);
  const fetcher=vi.fn<typeof fetch>(async(url,init)=>{
    const {pathname,search}=new URL(String(url)),headers=new Headers(init?.headers);
    const fields=Object.fromEntries([...headers.get("Authorization")!.matchAll(/(\w+)="([^"]+)"/g)].map(m=>[m[1],m[2]]));
    expect(fields).toMatchObject({mchid:binding.merchantId,serial_no:"MERCHANT_SERIAL"});
    expect(headers.get("Wechatpay-Serial")).toBe(serial);
    const signed=[init?.method,pathname+search,fields.timestamp,fields.nonce_str,init?.body??"",""].join("\n");
    expect(verify("RSA-SHA256",Buffer.from(signed),merchant.publicKey,Buffer.from(fields.signature!,"base64"))).toBe(true);
    expect(init).toMatchObject({redirect:"error",signal:expect.any(AbortSignal)});
    if(file!==undefined&&headers.get("Accept")==="application/octet-stream")return new Response(file);
    if(mode==="unknown")throw new Error("private transport detail");
    return new Response(mode==="tampered"?raw+" ":raw,{status,headers:mode==="unsigned"?{}:signature(raw)});
  });
  return {client:new WechatPayV3Client(binding.merchantId,"MERCHANT_SERIAL",merchantKey,publicKeys,fetcher),
    fetcher,rawSha256:sha256(raw)};
}

it("signs the fixed scene 1005 user-confirmation body and returns the opaque package only from POST",async()=>{
  const {client,fetcher,rawSha256}=channel(submitted);
  await expect(client.createOfficerTransfer(binding)).resolves.toEqual({state:"WAIT_USER_CONFIRM",
    providerBillNo:submitted.transfer_bill_no,packageInfo:submitted.package_info,
    createdAt:"2026-12-01T04:00:00.000Z",updatedAt:null,failReason:null,rawSha256});
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url,init]=fetcher.mock.calls[0]!;
  expect(url).toBe(endpoint);expect(init?.method).toBe("POST");
  expect(JSON.parse(String(init?.body))).toEqual(posted);
  const pending=channel({...query,state:"WAIT_USER_CONFIRM",package_info:"not-a-post"});
  await expect(pending.client.queryOfficerTransfer(bound)).resolves.toMatchObject({state:"WAIT_USER_CONFIRM",packageInfo:null});
  await expect(channel({...submitted,state:"ACCEPTED"}).client.createOfficerTransfer(binding))
    .resolves.toMatchObject({state:"ACCEPTED",packageInfo:null});
});
it("queries the original bill and checks all required fields including the recipient and timestamp",async()=>{
  const {client,fetcher,rawSha256}=channel({...query,extra_field:true});
  await expect(client.queryOfficerTransfer(bound)).resolves.toEqual({state:"SUCCESS",providerBillNo:bound.providerBillNo,
    packageInfo:null,createdAt:"2026-12-01T04:00:00.000Z",updatedAt:"2026-12-01T04:00:20.000Z",failReason:null,rawSha256});
  expect(fetcher).toHaveBeenCalledWith(endpoint+"/out-bill-no/"+binding.outBillNo,expect.objectContaining({method:"GET"}));
  for(const diff of [{mch_id:"another"},{appid:undefined},{appid:"other"},{openid:undefined},{openid:"other"},
    {transfer_amount:"5346"},{transfer_amount:5347},{transfer_bill_no:"13300000002"},{out_bill_no:"OF1234567890"},
    {transfer_remark:"bonus"},{transfer_scene_id:"1000"},{update_time:undefined},{create_time:"yesterday"},
    {update_time:"2026-12-01T11:59:59+08:00"},{state:"UNKNOWN"},{state:["SUCCESS"]}])
    await expect(channel({...query,...diff}).client.queryOfficerTransfer(bound)).rejects.toMatchObject(invalid);
});
it("does not turn signed POST mismatches into an acknowledgement",async()=>{
  for(const diff of [{mch_id:"another"},{appid:"other"},{openid:"other"},{transfer_amount:1},
    {transfer_scene_id:"1000"},{out_bill_no:"OFwrong123"},{transfer_bill_no:"13300000002"},
    {create_time:"invalid"},{state:"PAID"},{package_info:"broken\npackage"}])
    await expect(channel({...submitted,...diff}).client.createOfficerTransfer(bound)).rejects.toMatchObject(invalid);
});
it("retains nonterminal statuses and returns only recognized failure codes",async()=>{
  for(const state of ["ACCEPTED","PROCESSING","TRANSFERING","CANCELING"]){
    await expect(channel({...query,state}).client.queryOfficerTransfer(bound)).resolves.toMatchObject({state,failReason:null});
  }
  for(const [state,fail_reason] of [["FAIL","PAYEE_ACCOUNT_ABNORMAL"],["CANCELLED","OVERDUE_CLOSE"],["FAIL","private text"]])
    await expect(channel({...query,state,fail_reason}).client.queryOfficerTransfer(bound))
      .resolves.toMatchObject({state,failReason:fail_reason==="private text"?"UNKNOWN":fail_reason});
});
it("rejects invalid bindings before dispatch and cannot reuse the legacy command channel",async()=>{
  const {client,fetcher}=channel(submitted);
  for(const diff of [{amountCents:0},{amountCents:9},{amountCents:10.25},{amountCents:200000},{merchantId:"9876543210"},
    {payeeOpenid:""},{outBillNo:"CS12345678"},{outBillNo:"OF../../query"},{outBillNo:"OF"+"a".repeat(31)},
    {appId:"invalid"},{notifyUrl:binding.notifyUrl+"?leak=yes"},{notifyUrl:"https://example.invalid/callback"},
    {notifyUrl:binding.notifyUrl.replace("https","http")}]){
    await expect(client.createOfficerTransfer({...binding,...diff})).rejects.toMatchObject(invalid);
    await expect(client.queryOfficerTransfer({...binding,...diff})).rejects.toMatchObject(invalid);
  }
  const legacy={...binding,sceneId:"1005",remark:posted.transfer_remark,sceneReportInfos:posted.transfer_scene_report_infos};
  await expect(client.createTransfer(legacy)).rejects.toThrow();
  await expect(client.queryTransferByMerchantBillNumber(legacy)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
it("distinguishes only signed GET NOT_FOUND from refusals, existing bills and uncertain responses",async()=>{
  await expect(channel({code:"NOT_FOUND"},404).client.queryOfficerTransfer(binding)).rejects.toMatchObject({code:"WECHAT_OFFICER_TRANSFER_NOT_FOUND"});
  await expect(channel({code:"NOT_FOUND"},404).client.createOfficerTransfer(binding)).rejects.toMatchObject(unavailable);
  for(const [status,code] of [[400,"INVALID_REQUEST"],[400,"PARAM_ERROR"],[401,"SIGN_ERROR"],[403,"NOT_ENOUGH"],[403,"NO_AUTH"]] as const){
    const {client}=channel({code,message:"private refusal"},status);
    await expect(client.createOfficerTransfer(binding)).rejects.toMatchObject({code:"WECHAT_OFFICER_TRANSFER_REJECTED"});
    await expect(client.queryOfficerTransfer(binding)).rejects.toMatchObject(unavailable);
  }
  for(const [status,code] of [[400,"ALREADY_EXISTS"],[429,"FREQUENCY_LIMIT_EXCEED"],[500,"SYSTEM_ERROR"],[404,"ORDER_NOT_EXIST"]] as const){
    await expect(channel({code},status).client.createOfficerTransfer(binding)).rejects.toMatchObject(unavailable);
  }
  await expect(channel({},200,"unknown").client.createOfficerTransfer(binding)).rejects.toMatchObject(unavailable);
  for(const mode of ["tampered","unsigned"] as const){
    await expect(channel({code:"NOT_FOUND"},404,mode).client.queryOfficerTransfer(binding)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
    await expect(channel(query,200,mode).client.queryOfficerTransfer(binding)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
  }
});

function envelope(payload:unknown,corrupt=false){
  const nonce=randomBytes(6).toString("hex"),aad="mch_payment";
  const cipher=createCipheriv("aes-256-gcm",Buffer.from(apiV3Key),Buffer.from(nonce));
  cipher.setAAD(Buffer.from(aad));
  const bytes=Buffer.concat([cipher.update(JSON.stringify(payload)),cipher.final(),cipher.getAuthTag()]);
  if(corrupt)bytes[0]=bytes[0]!^1;
  const raw=JSON.stringify({id:"officer-event-01",event_type:"MCHTRANSFER.BILL.FINISHED",resource_type:"encrypt-resource",
    resource:{algorithm:"AEAD_AES_256_GCM",original_type:"mch_payment",associated_data:aad,nonce,ciphertext:bytes.toString("base64")}});
  return {rawBody:Buffer.from(raw),headers:signature(raw),publicKeys,apiV3Key};
}
it("accepts only authenticated, decrypted and original-bill-bound terminal notifications",()=>{
  const message=envelope(callback);
  const decoded=decodeTransferNotification(message);
  expect(assertOfficerTransferNotification(decoded.transfer,bound)).toMatchObject({state:"SUCCESS",providerBillNo:bound.providerBillNo});
  expect(()=>decodeTransferNotification({...message,rawBody:Buffer.concat([message.rawBody,Buffer.from(" ")])})).toThrow();
  expect(()=>decodeTransferNotification(envelope(callback,true))).toThrow();
  for(const state of ["WAIT_USER_CONFIRM",["SUCCESS"]])expect(()=>decodeTransferNotification(envelope({...callback,state}))).toThrow();
  for(const diff of [{openid:"other"},{mch_id:"wrong"},{appid:"wrong"},{out_bill_no:"OFwrong123"},
    {transfer_bill_no:"13300000002"},{transfer_amount:1}]){
    const fact=decodeTransferNotification(envelope({...callback,...diff})).transfer;
    expect(()=>assertOfficerTransferNotification(fact,bound)).toThrow();
  }
});
it("requests only the operation account, signs the download and verifies the exact unsigned bytes",async()=>{
  const date=new Date(Date.now()-2*86_400_000).toISOString().slice(0,10);
  const bytes="synthetic statement\n",sourceSha1=createHash("sha1").update(bytes).digest("hex");
  const application={hash_type:"SHA1",hash_value:sourceSha1,download_url:"https://api.mch.weixin.qq.com/v3/bill/downloadurl?token=testToken"};
  const {client,fetcher}=channel(application,200,"valid",bytes);
  await expect(client.downloadOfficerTransferBill(date)).resolves.toEqual({bytes:Buffer.from(bytes),sourceSha1,sourceSha256:sha256(bytes)});
  expect(fetcher.mock.calls[0]![0]).toBe("https://api.mch.weixin.qq.com/v3/bill/fundflowbill?bill_date="+date+"&account_type=OPERATION");
  expect(String(fetcher.mock.calls[1]![0])).toBe(application.download_url);
  await expect(channel(application,200,"valid",bytes+"!").client.downloadOfficerTransferBill(date)).rejects.toThrow();
  await expect(channel(application,200,"unsigned",bytes).client.downloadOfficerTransferBill(date)).rejects.toThrow();
  await expect(channel({code:"NO_STATEMENT_EXIST"},400).client.downloadOfficerTransferBill(date))
    .rejects.toMatchObject({code:"WECHAT_OFFICER_TRANSFER_BILL_NOT_FOUND"});
  await expect(channel({code:"STATEMENT_CREATING"},400).client.downloadOfficerTransferBill(date))
    .rejects.toMatchObject({code:"WECHAT_OFFICER_TRANSFER_BILL_CREATING"});
});
