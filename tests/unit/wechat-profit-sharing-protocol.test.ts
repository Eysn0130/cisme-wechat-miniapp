import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { expect, it, vi } from "vitest";
import { WechatPayV3Client } from "../../services/api/src/wechatPayV3";
import type { ProfitSharingBinding, ProfitSharingReceiver } from "../../services/api/src/wechatProfitSharingProtocol";

const merchant=generateKeyPairSync("rsa",{modulusLength:2048});
const platform=generateKeyPairSync("rsa",{modulusLength:2048});
const merchantKey=merchant.privateKey.export({format:"pem",type:"pkcs8"}).toString();
const platformKey=platform.publicKey.export({format:"pem",type:"spki"}).toString();
const publicId="PUB_KEY_ID_3000000001";
const appId="wx0000000000000001",merchantId="1234567890",transactionId="420000000000000000000001";
const receiver:ProfitSharingReceiver={appId,merchantId,receiverOpenid:"synthetic_recipient",relationType:"PARTNER"};
const binding:ProfitSharingBinding={appId,merchantId,transactionId,receiverOpenid:receiver.receiverOpenid,
  outOrderNo:"SHARE_test-01",amountCents:2700};
const person={type:"PERSONAL_OPENID",account:receiver.receiverOpenid,amount:2700,result:"SUCCESS",
  finish_time:"2026-12-01T22:11:09.200+08:00",detail_id:"DETAIL_01"};
const self={...person,type:"MERCHANT_ID",account:merchantId,amount:7240,detail_id:"DETAIL_02"};
const fact={transaction_id:transactionId,out_order_no:binding.outOrderNo,order_id:"SHARE_WX_01",
  state:"FINISHED",receivers:[person],future_field:{value:1}};
const prepay={appId,outTradeNo:"ORDER_01",payerOpenid:"synthetic_buyer",totalCents:10_000,
  description:"订单",notifyUrl:"https://test.invalid/pay",expiresAt:new Date("2027-01-01T00:00:00Z")};
const invalid={code:"WECHAT_PROFIT_SHARING_INVALID"};
const prefix="/v3/profitsharing/";
function channel(payload:unknown,status=200,mode:"valid"|"bad"|"stale"|"unsigned"="valid",serial=publicId,
  download?:{content:string;status?:number}) {
  const raw=JSON.stringify(payload);
  const fetcher=vi.fn<typeof fetch>(async(url,init)=>{
    const {pathname,search}=new URL(String(url)),method=init?.method,body=String(init?.body??"");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers=new Headers(init?.headers);
    expect(headers.get("Wechatpay-Serial")).toBe(serial);
    const fields=Object.fromEntries([...headers.get("Authorization")!.matchAll(/(\w+)="([^"]+)"/g)]
      .map(match=>[match[1],match[2]]));
    expect(fields).toMatchObject({mchid:merchantId,serial_no:"MERCHANT_SYNTHETIC"});
    expect(verify("RSA-SHA256",Buffer.from([method,pathname+search,fields.timestamp,fields.nonce_str,body,""].join("\n")),
      merchant.publicKey,Buffer.from(fields.signature!,"base64"))).toBe(true);
    if(download&&headers.get("Accept")==="application/octet-stream")
      return new Response(download.content,{status:download.status??200});
    const t=String(Math.floor(Date.now()/1000)-(mode==="stale"?360:0)),nonce="response";
    const signature=sign("RSA-SHA256",Buffer.from([t,nonce,raw,""].join("\n")),platform.privateKey).toString("base64");
    return new Response(mode==="bad"?raw+" ":raw,{status,headers:mode==="unsigned"?{}:{
      "Wechatpay-Serial":serial,"Wechatpay-Timestamp":t,"Wechatpay-Nonce":nonce,"Wechatpay-Signature":signature}});
  });
  const client=new WechatPayV3Client(merchantId,"MERCHANT_SYNTHETIC",merchantKey,new Map([[serial,platformKey]]),fetcher);
  function checkRequest(path:string,body?:object){
    const [url,init]=fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.mch.weixin.qq.com"+path);
    expect(init?.method).toBe(body?"POST":"GET");
    if(body)expect(JSON.parse(String(init?.body))).toEqual(body);
    else expect(init?.body).toBeUndefined();
  }
  return {client,fetcher,checkRequest,rawSha256:createHash("sha256").update(raw).digest("hex")};
}

it.each([true,false,undefined])("sets the JSAPI settlement flag only for a locked sharing order (%s)",async flag=>{
  const {client,fetcher}=channel({prepay_id:"prepay_synthetic"});
  await client.createJsapiPrepay({...prepay,...(flag===undefined?{}:{profitSharing:flag})});
  const body=JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
  expect(body.payer).toEqual({openid:prepay.payerOpenid});
  if(flag)expect(body.settle_info).toEqual({profit_sharing:true});
  else expect(body).not.toHaveProperty("settle_info");
});

it.each(["PARTNER","DISTRIBUTOR","CUSTOM","USER"] as const)("adds the authenticated OpenID as %s without name or bank data",async relation=>{
  const row={type:"PERSONAL_OPENID",account:receiver.receiverOpenid,relation_type:relation,
    ...(relation==="CUSTOM"?{custom_relation:"分享官"}:{})};
  const {client,rawSha256,checkRequest}=channel(row,200,"valid",relation==="USER"?"AABBCCDD00112233":publicId);
  await expect(client.addProfitSharingReceiver({...receiver,relationType:relation})).resolves.toEqual({rawSha256});
  checkRequest(prefix+"receivers/add",{appid:appId,...row});
});
it("does not trust mismatched echoes on signed add or balance calls",async()=>{
  const row={type:"PERSONAL_OPENID",account:receiver.receiverOpenid,relation_type:"PARTNER"};
  for(const diff of [{type:"MERCHANT_ID"},{account:"another"},{relation_type:"USER"},{mchid:"other"},{appid:"other"}])
    await expect(channel({...row,...diff}).client.addProfitSharingReceiver(receiver)).rejects.toMatchObject(invalid);
  for(const diff of [{unsplit_amount:-1},{unsplit_amount:0.1},{unsplit_amount:"2700"},{transaction_id:"other"}])
    await expect(channel({transaction_id:transactionId,unsplit_amount:2700,...diff}).client.queryProfitSharingAmount(binding))
      .rejects.toMatchObject(invalid);
  const {client,rawSha256,checkRequest}=channel({transaction_id:transactionId,unsplit_amount:2720});
  await expect(client.queryProfitSharingAmount(binding)).resolves.toEqual({unsplitCents:2720,rawSha256});
  checkRequest(prefix+"transactions/"+transactionId+"/amounts");
});

it("treats even a signed FINISHED submission as an acknowledgement and reconciles the exact detail by GET",async()=>{
  const posted=channel(fact);
  await expect(posted.client.createProfitSharing(binding)).resolves.toEqual({state:"PROCESSING",providerOrderId:fact.order_id,
    detailId:null,finishedAt:null,failReason:null,rawSha256:posted.rawSha256});
  posted.checkRequest(prefix+"orders",{transaction_id:transactionId,out_order_no:binding.outOrderNo,appid:appId,
    receivers:[{type:person.type,account:person.account,amount:person.amount,description:"分享官推广收益"}],unfreeze_unsplit:true});
  const query=channel({...fact,receivers:[self,person]});
  await expect(query.client.queryProfitSharing({...binding,providerOrderId:fact.order_id})).resolves.toEqual({
    state:"SUCCESS",providerOrderId:fact.order_id,detailId:person.detail_id,
    finishedAt:"2026-12-01T14:11:09.200Z",failReason:null,rawSha256:query.rawSha256});
  query.checkRequest(prefix+"orders/"+binding.outOrderNo+"?transaction_id="+transactionId);
});
it("separates pending, failed recipients, and an unknown reason without echoing private text",async()=>{
  const pending=channel({...fact,state:"PROCESSING",receivers:[{...person,result:"PENDING"}]});
  await expect(pending.client.queryProfitSharing(binding)).resolves.toMatchObject({state:"PROCESSING",finishedAt:null});
  for(const reason of ["RECEIVER_REAL_NAME_NOT_VERIFIED","NO_AUTH","private error"]) {
    const failed=channel({...fact,receivers:[self,{...person,result:"CLOSED",fail_reason:reason}]});
    await expect(failed.client.queryProfitSharing(binding)).resolves.toMatchObject({state:"CLOSED",
      failReason:reason==="private error"?"UNKNOWN":reason});
  }
});
it("uses a distinct release request for zero payout and requires the merchant's own detail",async()=>{
  const zero={...binding,outOrderNo:"UNFREEZE_test-01",amountCents:0,receiverOpenid:null};
  const result={...fact,out_order_no:zero.outOrderNo,receivers:[self]};
  const posted=channel(result);
  await expect(posted.client.createProfitSharing(zero)).resolves.toMatchObject({state:"PROCESSING"});
  posted.checkRequest(prefix+"orders/unfreeze",{transaction_id:transactionId,out_order_no:zero.outOrderNo,description:"解冻剩余资金"});
  await expect(channel(result).client.queryProfitSharing(zero)).resolves.toMatchObject({state:"SUCCESS",detailId:self.detail_id});
  for(const receivers of [[],[person],[self,person],[{...self,account:"other"}]])
    await expect(channel({...result,receivers}).client.queryProfitSharing(zero)).rejects.toMatchObject(invalid);
});
it("rejects signed results for other orders, other receivers, partial, duplicate or incomplete details",async()=>{
  const changes=[{transaction_id:"other"},{mchid:"other"},{mch_id:"other"},{appid:"other"},{out_order_no:"other"},
    {order_id:"other"},{state:"SUCCESS"},{receivers:null},{receivers:[]},{receivers:[self]},{receivers:[person,person]},
    {receivers:[person,{...self,account:"other"}]},{receivers:[person,{...self,result:"CLOSED"}]},
    ...[{amount:2701},{amount:"2700"},{account:"other"},{type:"MERCHANT_ID"},{result:"PENDING"},{result:"unexpected"},
      {finish_time:"invalid"},{detail_id:""}].map(diff=>({receivers:[{...person,...diff}]}))];
  for(const diff of changes)
    await expect(channel({...fact,...diff}).client.queryProfitSharing({...binding,providerOrderId:fact.order_id}))
      .rejects.toMatchObject(invalid);
});
it("rejects malformed identifiers and fractional or ambiguous payouts before making any request",async()=>{
  const {client,fetcher}=channel(fact);
  for(const diff of [{transactionId:"../path"},{transactionId:""},{outOrderNo:"foo?x=y"},{amountCents:NaN},
    {amountCents:1.1},{amountCents:0},{amountCents:-1},{amountCents:Number.MAX_SAFE_INTEGER},{receiverOpenid:null},
    {receiverOpenid:""},{merchantId:"another"},{appId:"wrong"}])
    await expect(client.createProfitSharing({...binding,...diff})).rejects.toMatchObject(invalid);
  await expect(client.addProfitSharingReceiver({...receiver,merchantId:"another"})).rejects.toMatchObject(invalid);
  await expect(client.queryProfitSharingAmount({...binding,merchantId:"another"})).rejects.toMatchObject(invalid);
  expect(fetcher).not.toHaveBeenCalled();
});
it.each(["bad","unsigned","stale"] as const)("rejects %s responses before interpreting success or absence",async mode=>{
  for(const [payload,status] of [[fact,200],[{code:"RESOURCE_NOT_EXISTS"},404]] as const)
    await expect(channel(payload,status,mode).client.queryProfitSharing(binding)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
});
it("distinguishes a verified order miss from all other 404s, low balances and uncertain replies",async()=>{
  const {client}=channel({code:"RESOURCE_NOT_EXISTS"},404);
  await expect(client.queryProfitSharing(binding)).rejects.toMatchObject({code:"WECHAT_PROFIT_SHARING_NOT_FOUND"});
  await expect(client.queryProfitSharingAmount(binding)).rejects.toMatchObject({code:"WECHAT_PAY_CHANNEL_UNAVAILABLE"});
  for(const [status,code] of [[404,"ORDER_NOT_EXIST"],[500,"SYSTEM_ERROR"],[429,"FREQUENCY_LIMITED"]] as const)
    await expect(channel({code},status).client.queryProfitSharing(binding)).rejects.toMatchObject({code:"WECHAT_PAY_CHANNEL_UNAVAILABLE"});
  for(const [status,code] of [[400,"PARAM_ERROR"],[403,"RULE_LIMIT"],[403,"NO_AUTH"],[403,"NOT_ENOUGH"]] as const)
    await expect(channel({code},status).client.createProfitSharing(binding)).rejects.toMatchObject({code:"WECHAT_PROFIT_SHARING_REJECTED"});
  await expect(channel({code:"NOT_ENOUGH"},403).client.createProfitSharing({...binding,amountCents:0,receiverOpenid:null}))
    .rejects.toMatchObject({code:"WECHAT_PROFIT_SHARING_EMPTY"});
});

const billDate=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
const statement="synthetic,bill\r\n\u0060id,\u006027.00\r\n";
const application={hash_type:"SHA1",hash_value:createHash("sha1").update(statement).digest("hex"),
  download_url:"https://api.mch.weixin.qq.com/v3/billdownload/file?token=synthetic_token%2B1"};
it.each([
  application.download_url,
  "https://api2.mch.weixin.qq.com/v3/bill/downloadurl?token=synthetic_token%2B2"
])("validates the signed sharing bill application and the digest of the unsigned file from %s",async download_url=>{
  const {client,checkRequest,fetcher}=channel({...application,download_url},200,"valid",publicId,{content:statement});
  await expect(client.downloadProfitSharingBill(billDate)).resolves.toEqual({bytes:Buffer.from(statement),
    sourceSha1:application.hash_value,sourceSha256:createHash("sha256").update(statement).digest("hex")});
  checkRequest(prefix+"bills?bill_date="+billDate);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(String(fetcher.mock.calls[1]![0])).toBe(download_url);
  expect(fetcher.mock.calls[1]![1]).toMatchObject({method:"GET",redirect:"error"});
});
it("never treats a missing or unsigned bill as a matched statement",async()=>{
  const missing={code:"NO_STATEMENT_EXIST",message:"untrusted detail"};
  const {client,fetcher}=channel(missing,400);
  await expect(client.downloadProfitSharingBill(billDate)).rejects.toMatchObject({code:"WECHAT_PROFIT_SHARING_BILL_NOT_FOUND"});
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(channel(missing,400,"bad").client.downloadProfitSharingBill(billDate))
    .rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
  await expect(channel(missing,404).client.downloadProfitSharingBill(billDate))
    .rejects.toMatchObject({code:"WECHAT_PAY_CHANNEL_UNAVAILABLE"});
  await expect(channel(missing,400).client.queryProfitSharing(binding))
    .rejects.toMatchObject({code:"WECHAT_PAY_CHANNEL_UNAVAILABLE"});
  const unsigned=channel(application,200,"unsigned");
  await expect(unsigned.client.downloadProfitSharingBill(billDate)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
  expect(unsigned.fetcher).toHaveBeenCalledTimes(1);
});
it("rejects cross-origin downloads, unknown paths, altered or incomplete files and invalid bill dates",async()=>{
  const {client,fetcher}=channel(application);
  for(const date of ["2025-02-29","2000-01-01","2099-12-31",new Date(Date.now()+28_800_000).toISOString().slice(0,10)])
    await expect(client.downloadProfitSharingBill(date)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
  expect(fetcher).not.toHaveBeenCalled();
  const url=application.download_url;
  for(const change of [{hash_type:"unknown"},{hash_value:"not-a-digest"},
    ...[url.replace("https:","http:"),url.replace("api.mch.weixin.qq.com","example.invalid"),url.replace(".com/",".com:444/"),
      url.replace("https://","https://user@"),url.replace("billdownload/file","profitsharing/orders/unfreeze"),
      url+"#fragment",url+"&token=second",url.split("?")[0]].map(download_url=>({download_url}))]){
    const unsafe=channel({...application,...change});
    await expect(unsafe.client.downloadProfitSharingBill(billDate)).rejects.toMatchObject({code:"WECHAT_PAY_FACT_INVALID"});
    expect(unsafe.fetcher).toHaveBeenCalledTimes(1);
  }
  for(const file of [{content:statement+"!"},{content:statement,status:206},{content:statement,status:503}]){
    const download=channel(application,200,"valid",publicId,file);
    await expect(download.client.downloadProfitSharingBill(billDate)).rejects.toThrow();
    expect(download.fetcher).toHaveBeenCalledTimes(2);
  }
});
it.each(["SUCCESS","REFUND"] as const)("retains the existing %s trade bill route and checksum",async type=>{
  const {client,checkRequest}=channel(application,200,"valid",publicId,{content:statement});
  await expect(client.downloadTradeBill(billDate,type)).resolves.toMatchObject({sourceSha1:application.hash_value});
  checkRequest("/v3/bill/tradebill?bill_date="+billDate+"&bill_type="+type);
});
