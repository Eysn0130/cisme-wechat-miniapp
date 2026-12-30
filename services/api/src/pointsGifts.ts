import {pointsBodyOnly,pointsWarehouseSeed,pointsWarehouseView,publicPointsItem} from './pointsWarehouse.js';
import {mappedOffer,offerImage,unverifiedReleases,publicStockSql} from './aigerongCatalog.js';
import {giftAutoReceiptAt} from './rewardLedger.js';
import {createHash,randomUUID} from 'node:crypto';
import type pg from 'pg';
import {DomainError} from '@cisme/domain';
import {transaction,type DbClient} from './db.js';
import {AuthorityService,requireActiveMemberWithClient} from './authority.js';
import {DeliveryAddressService} from './deliveryAddress.js';
import {enqueue} from './outbox.js';
import {launchFulfillmentPolicy} from './fulfillmentPolicy.js';
import {deliveryParcel} from './deliveryCarrier.js';
import {noParcelTracking,type ParcelLookup,type ParcelTracking} from './parcelTracking.js';
import {activePointPolicy,pointPolicyByVersion,lockPointWallet,sweepMemberPoints,pointTransaction,pointEntry,offsetPointDebt,returnSpentMemberLot} from './pointsLedger.js';
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function fail(code:string,title:string,status=422):never{throw new DomainError(code,title,status);}
function id(v:unknown){if(typeof v!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)))fail('POINTS_GIFT_ID_INVALID','兑换编号无效');return v;}
function int(v:unknown,min=1,max=10000000){if(!Number.isSafeInteger(v)||Number(v)<min||Number(v)>max)fail('POINTS_GIFT_INPUT_INVALID','请核对兑换数量、积分或版本');return Number(v);}
function key(v:string){if(!/^[A-Za-z0-9._:-]{8,200}$/.test(v))fail('IDEMPOTENCY_KEY_INVALID','操作编号无效');return v;}
function body(v:unknown,allowed:string[]){if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!allowed.includes(k)))fail('POINTS_GIFT_INPUT_INVALID','请核对兑换内容');return v as Record<string,unknown>;}
function owner(v:string|undefined){return v||fail('MEMBER_REQUIRED','请先登录',401);}
type Lot={id:string;grant_id:string;available_amount:number;expires_at:Date|null;used_amount:number};
export class PointsGiftService{
 constructor(private pool:pg.Pool,private authority:AuthorityService,private addresses:DeliveryAddressService,private environment:string,
  private queryTracking?:ParcelLookup){}
 private view(r:any){return {id:r.id,skuId:r.sku_id,quantity:r.quantity,pointsCost:r.points_cost,item:publicPointsItem(r.item_snapshot),...pointsWarehouseView(r),state:r.state,version:r.version,
   signedAt:r.jd_signed_at??null,autoReceiptAt:r.state==='shipped'?giftAutoReceiptAt(r.jd_signed_at):null,
   carrierName:r.carrier_name,...(r.carrier_code?{carrierCode:r.carrier_code}:{}),trackingNumber:r.tracking_number,createdAt:r.created_at,updatedAt:r.updated_at};}
 async offers(memberId:string|undefined,now=new Date(),management=false){
  const member=owner(memberId);if(management)await this.authority.require(member,'commerce.product.manage');return transaction(this.pool,async c=>{await lockPointWallet(c,member,true);const policy=await activePointPolicy(c,now);
   const rows=(await c.query(`SELECT p.code AS product_code,s.code AS sku_code,s.id AS sku_id,p.id AS product_id,p.version AS product_version,effective_shopping_points_multiplier(p.id,$3::timestamptz) AS shopping_points_multiplier,p.points_promotion_starts_at,p.points_promotion_ends_at,p.points_discount_enabled,p.publication_status,p.qualification_status,p.name,p.image_path,s.label,s.version AS sku_version,s.points_price,s.points_redeemable,s.points_member_limit,(pr.version+s.version-1) AS version,pr.amount_cents AS unit_price_cents,
    GREATEST(0,${publicStockSql}-i.reserved_quantity)::int AS available_quantity
    FROM catalog_sku s JOIN catalog_product p ON p.id=s.product_id JOIN catalog_price pr ON pr.sku_id=s.id
    JOIN catalog_inventory_level i ON i.sku_id=s.id WHERE ($2::boolean OR p.qualification_status='eligible' AND p.publication_status='published' AND s.active AND s.points_redeemable)
     AND ($1::boolean OR p.source_kind='admin') ORDER BY p.created_at DESC,p.id,s.sort_order,s.id`,[this.environment==='test'||management,management,now])).rows;
   return {enabled:Boolean(policy),items:policy?rows.filter(r=>management||mappedOffer(r.product_code,r.sku_code,r.unit_price_cents)).map(r=>({publicationStatus:r.publication_status,qualificationStatus:r.qualification_status,productId:r.product_id,productVersion:r.product_version,shoppingPointsMultiplier:r.shopping_points_multiplier,promotionStartsAt:r.points_promotion_starts_at,promotionEndsAt:r.points_promotion_ends_at,discountEnabled:r.points_discount_enabled,skuVersion:r.sku_version,redeemable:r.points_redeemable,memberLimit:r.points_member_limit,skuId:r.sku_id,name:r.name,label:r.label,productCode:r.product_code,image:!management&&pointsBodyOnly(r.product_code)?null:offerImage(r.product_code,r.image_path,this.environment),
    points:r.points_price??this.unitPoints(r.unit_price_cents,policy.rules.pointsPerYuan),version:r.version,policyVersion:policy.version,availableQuantity:r.available_quantity})):[]};
  });
 }
 private unitPoints(cents:unknown,ratio:number){const n=Number(cents);if(!Number.isSafeInteger(n)||n<1)fail('POINTS_PRICE_INVALID','商品价格需重新核对',409);
  return int(Number((BigInt(n)*BigInt(ratio)+99n)/100n),1,2147483647);}
 async managementOffers(memberId:string|undefined){await this.authority.require(memberId,'commerce.product.manage');return this.offers(memberId,new Date(),true);}
 async configureMultiplier(memberId:string|undefined,productId:string,input:unknown){
  const b=body(input,['expectedVersion','multiplier','reason','startsAt','endsAt','discountEnabled']),version=int(b.expectedVersion);if(![1,3].includes(Number(b.multiplier))||typeof b.multiplier!=='number')fail('POINTS_MULTIPLIER_INVALID','请选择日常积分或已公示的预售3倍');
  const reason=typeof b.reason==='string'?b.reason.trim():'';if(reason.length<4||reason.length>500)fail('POINTS_MULTIPLIER_REASON_REQUIRED','请填写至少4字的商品积分公示依据');
  return transaction(this.pool,async c=>{const actor=await this.authority.requireWithClient(c,memberId,'commerce.product.manage');
   const previous=(await c.query('SELECT * FROM catalog_product WHERE id=$1 FOR UPDATE',[id(productId)])).rows[0];if(!previous)fail('CATALOG_PRODUCT_NOT_FOUND','商品不存在',404);
   if(previous.version!==version)fail('CATALOG_VERSION_CONFLICT','商品已有更新，请重新核对',409);
   const starts=b.multiplier===3?new Date(String(b.startsAt)):null,ends=b.multiplier===3?new Date(String(b.endsAt)):null;
   if(b.multiplier===3&&(!Number.isFinite(+starts!)||!Number.isFinite(+ends!)||ends!<=starts!||ends!<=new Date()))fail('POINTS_PROMOTION_WINDOW_INVALID','请填写真实的预售开始与结束时间');
   if(b.discountEnabled!==undefined&&typeof b.discountEnabled!=='boolean')fail('POINTS_OFFER_INVALID','请核对积分抵扣开关');
   const updated=(await c.query('UPDATE catalog_product SET shopping_points_multiplier=$2,version=version+1,updated_by=$3,updated_at=now(),points_promotion_starts_at=$4,points_promotion_ends_at=$5,points_discount_enabled=$6 WHERE id=$1 RETURNING version',[productId,b.multiplier,`member:${actor}`,starts,ends,b.discountEnabled??previous.points_discount_enabled])).rows[0];
   await c.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id) VALUES($1,'points.product_multiplier_changed','catalog_product',$2,'EXPLICIT_PRODUCT_PROMOTION',$3,$4,$5)`,[`member:${actor}`,productId,{version,multiplier:previous.shopping_points_multiplier},{version:updated.version,multiplier:b.multiplier,reason},randomUUID()]);
   await enqueue(c,{eventType:'catalog.product.changed.v1',aggregateType:'catalog_product',aggregateId:productId,aggregateVersion:updated.version,businessKey:`catalog-product:${productId}:v${updated.version}`,payload:{productId,action:'points_multiplier_updated'},occurredAt:new Date()});
   return {productId,version:updated.version,multiplier:b.multiplier,replayed:false};
  });
 }
 async configureOffer(memberId:string|undefined,skuId:string,input:unknown){
  const b=body(input,['expectedVersion','points','enabled','memberLimit']);if(typeof b.enabled!=='boolean')fail('POINTS_OFFER_INVALID','请核对兑换开关');
  const price=b.points===null?null:int(b.points,1,2147483647),limit=int(b.memberLimit,0,9999),version=int(b.expectedVersion);
  return transaction(this.pool,async c=>{const actor=await this.authority.requireWithClient(c,memberId,'commerce.product.manage'),sku=(await c.query('SELECT * FROM catalog_sku WHERE id=$1 FOR UPDATE',[id(skuId)])).rows[0];
   if(!sku||sku.version!==version)fail('POINTS_OFFER_CHANGED','商品已有更新，请刷新',409);
   await c.query('UPDATE catalog_sku SET points_price=$2,points_redeemable=$3,points_member_limit=$4,version=version+1,updated_at=clock_timestamp(),updated_by=$5 WHERE id=$1',[skuId,price,b.enabled,limit,`member:${actor}`]);
   await c.query(`INSERT INTO audit_log(principal_id,action,object_type,object_id,reason_code,before_state,after_state,trace_id) VALUES($1,'points.offer_configured','catalog_sku',$2,'EXPLICIT_ADMIN_CONFIGURATION',$3,$4,gen_random_uuid()::text)`,[`member:${actor}`,skuId,{points:sku.points_price,enabled:sku.points_redeemable,memberLimit:sku.points_member_limit},{points:price,enabled:b.enabled,memberLimit:limit}]);
   return {skuId,version:version+1};
  });
 }
 async redeem(memberId:string|undefined,keyInput:string,input:unknown,now=new Date()){
  const member=owner(memberId),operation=key(keyInput),b=body(input,['skuId','offerVersion','policyVersion','expectedPoints','quantity','addressId','addressVersion']);
  const args={skuId:id(b.skuId),offerVersion:int(b.offerVersion),policyVersion:typeof b.policyVersion==='string'?b.policyVersion:fail('POINTS_POLICY_INVALID','请重新确认积分规则'),expectedPoints:int(b.expectedPoints,1,2147483647),quantity:int(b.quantity,1,99),addressId:id(b.addressId),addressVersion:int(b.addressVersion)},fingerprint=hash(args);
  return transaction(this.pool,async c=>{
   await lockPointWallet(c,member,true);const old=(await c.query('SELECT * FROM member_points_redemption WHERE member_id=$1 AND operation_id=$2',[member,operation])).rows[0];
   if(old){if(old.request_sha256!==fingerprint)fail('IDEMPOTENCY_CONFLICT','同一操作编号不能兑换不同内容',409);return {...this.view(old),replayed:true};}
   const priorCommand=(await c.query('SELECT action FROM member_points_command WHERE member_id=$1 AND operation_id=$2',[member,operation])).rows[0];
   if(priorCommand)fail(priorCommand.action==='abandoned'?'POINTS_COMMAND_ABANDONED':'IDEMPOTENCY_CONFLICT',priorCommand.action==='abandoned'?'该待确认兑换已取消，请重新核对后再兑换':'该操作编号已用于其他业务',409);
   const policy=await activePointPolicy(c,now);if(!policy)fail('POINTS_POLICY_UNAVAILABLE','积分兑换当前未开放',503);
   await sweepMemberPoints(c,member,now);
   const offer=(await c.query(`SELECT p.code AS product_code,s.code AS sku_code,(pr.version+s.version-1) AS version,s.points_price,s.points_redeemable,s.points_member_limit,pr.amount_cents AS unit_price_cents,p.name,p.image_path,p.source_kind,p.publication_status,p.qualification_status,s.label,s.active
    FROM catalog_sku s JOIN catalog_product p ON p.id=s.product_id JOIN catalog_price pr ON pr.sku_id=s.id
    WHERE s.id=$1 FOR SHARE OF pr,p,s`,[args.skuId])).rows[0];
   if(!offer||!mappedOffer(offer.product_code,offer.sku_code,offer.unit_price_cents)||!offer.active||!offer.points_redeemable||offer.publication_status!=='published'||offer.qualification_status!=='eligible'||this.environment!=='test'&&offer.source_kind!=='admin')fail('POINTS_GIFT_UNAVAILABLE','商品当前不可兑换',409);
   const unitPoints=offer.points_price??this.unitPoints(offer.unit_price_cents,policy.rules.pointsPerYuan);
   if(offer.points_member_limit){const used=(await c.query<{n:number}>(`SELECT COALESCE(sum(quantity),0)::int AS n FROM member_points_redemption WHERE member_id=$1 AND sku_id=$2 AND state NOT IN ('cancelled','returned')`,[member,args.skuId])).rows[0]!.n;if(used+args.quantity>offer.points_member_limit)fail('POINTS_GIFT_LIMIT','已达到这件商品的兑换数量上限',409);}
   if(offer.version!==args.offerVersion||policy.version!==args.policyVersion||unitPoints!==args.expectedPoints)fail('POINTS_OFFER_CHANGED','商品价格或积分规则已有更新，请重新确认',409);
   const cost=int(unitPoints*args.quantity,1,2147483647),wallet=await lockPointWallet(c,member,true);
   if(wallet.debt||wallet.available<cost)fail('POINTS_INSUFFICIENT','可用积分不足或存在待冲抵欠分',409);
   const redemptionId=randomUUID(),route=await pointsWarehouseSeed(c,this.environment,redemptionId,offer,now);
   const address=await this.addresses.checkoutSnapshot(c,member,args.addressId,args.addressVersion);const fulfillment=launchFulfillmentPolicy(address.payload);
   if(offer.product_code.startsWith('aigerong-v4-')){
    const level=(await c.query('SELECT stock_on_hand-reserved_quantity AS available FROM catalog_inventory_level WHERE sku_id=$1 FOR UPDATE',[args.skuId])).rows[0];
    if(!level||level.available-await unverifiedReleases(c,offer.product_code,args.skuId)<args.quantity)
      fail('POINTS_GIFT_SOLD_OUT','礼品库存不足，请重新选择',409);
   }
   const stock=await c.query(`UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand-$2,version=version+1,updated_by=$3,updated_at=$4
    WHERE sku_id=$1 AND stock_on_hand-reserved_quantity>=$2 RETURNING sku_id`,[args.skuId,args.quantity,`member:${member}`,now]);
   if(!stock.rowCount)fail('POINTS_GIFT_SOLD_OUT','礼品库存不足，请重新选择',409);
   const sealed=this.addresses.sealOrderSnapshot(member,redemptionId,address.payload);
   const row=(await c.query(`INSERT INTO member_points_redemption(id,member_id,sku_id,policy_version,offer_version,quantity,points_cost,item_snapshot,
    encrypted_address,address_hmac,key_version,operation_id,request_sha256,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING *`,[redemptionId,member,args.skuId,policy.version,offer.version,args.quantity,cost,
    {...route,productCode:offer.product_code,name:offer.name,label:offer.label,image:pointsBodyOnly(offer.product_code)?null:offerImage(offer.product_code,offer.image_path,this.environment),unitPoints,cashPriceCents:Number(offer.unit_price_cents),pointsPerYuan:policy.rules.pointsPerYuan,fulfillmentPolicy:fulfillment},sealed.encryptedPayload,sealed.payloadHmac,sealed.keyVersion,operation,fingerprint,now])).rows[0];
   const tx=(await pointTransaction(c,member,`gift-spend:${redemptionId}`,'spend',now,'纯积分礼品兑换',policy.version))!;
   const lots=(await c.query<Lot>(`SELECT l.* FROM points_lot l JOIN points_grant g ON g.id=l.grant_id WHERE g.member_id=$1 AND l.available_amount>0 AND NOT g.blocked_for_use
    ORDER BY l.expires_at NULLS LAST,l.id FOR UPDATE OF l`,[member])).rows;let remaining=cost;
   for(const lot of lots){const take=Math.min(remaining,lot.available_amount);if(!take)break;
    await c.query('UPDATE points_lot SET available_amount=available_amount-$2,used_amount=used_amount+$2 WHERE id=$1',[lot.id,take]);
    await c.query('INSERT INTO member_points_gift_allocation(redemption_id,lot_id,amount) VALUES($1,$2,$3)',[redemptionId,lot.id,take]);
    await pointEntry(c,member,tx,'spend',`${tx}:${lot.id}`,now,{available:-take,used:take},lot,{amount:take,redemptionId});remaining-=take;
   }
   if(remaining)throw new Error('POINTS_GIFT_LOTS_DRIFT');
   await c.query(`INSERT INTO member_points_redemption_event(redemption_id,action,operation_id,actor_member_id,request_sha256,reason,occurred_at)
    VALUES($1,'redeem',$2,$3,$4,'会员主动兑换',$5)`,[redemptionId,`redeem:${redemptionId}`,member,fingerprint,now]);
   await c.query(`INSERT INTO member_points_command(member_id,operation_id,action,source_id,request_sha256,created_at) VALUES($1,$2,'gift',$3,$4,$5)`,[member,operation,redemptionId,fingerprint,now]);
   return {...this.view(row),replayed:false};
  });
 }
 async commandReceipt(memberId:string|undefined,operationId:string,abandon=false,now=new Date()){
  const member=owner(memberId),operation=key(operationId);return transaction(this.pool,async c=>{
   await lockPointWallet(c,member,true);
   const r=(await c.query('SELECT * FROM member_points_redemption WHERE member_id=$1 AND operation_id=$2',[member,operation])).rows[0];
   if(r)return {status:'found',record:this.view(r)};
   const command=(await c.query('SELECT action FROM member_points_command WHERE member_id=$1 AND operation_id=$2',[member,operation])).rows[0];
   if(command?.action==='abandoned')return {status:'abandoned'};
   if(command)fail('IDEMPOTENCY_CONFLICT','该操作编号属于其他业务，请核对',409);
   if(!abandon)return {status:'not_found'};
   await c.query(`INSERT INTO member_points_command(member_id,operation_id,action,source_id,request_sha256,created_at)
    VALUES($1,$2,'abandoned',$3,$4,$5)`,[member,operation,randomUUID(),hash(['abandoned',operation]),now]);
   return {status:'abandoned'};
  });
 }
 async list(memberId:string|undefined,management=false,query:{cursor?:string;state?:string;memberId?:string;redemptionId?:string}={}){
  const member=owner(memberId);if(management)await this.authority.require(member,'commerce.fulfillment.manage');
  const target=management&&query.memberId?id(query.memberId):null,redemption=management&&query.redemptionId?id(query.redemptionId):null;
  const state=query.state??'all';if(!['all','placed','shipped','received','cancelled','return_requested','returned'].includes(state))fail('POINTS_GIFT_FILTER_INVALID','兑换状态筛选无效');
  let cursor:{at:string;id:string}|null=null;
  if(query.cursor){try{const v=JSON.parse(Buffer.from(query.cursor,'base64url').toString('utf8'));if((v.target??null)!==target||(v.redemption??null)!==redemption)throw Error();if(query.cursor.length>600||typeof v.at!=='string'||!Number.isFinite(Date.parse(v.at)))throw Error();cursor={at:v.at,id:id(v.id)};}catch{fail('POINTS_GIFT_CURSOR_INVALID','兑换分页无效');}}
  const rows=(await this.pool.query(`SELECT *,created_at::text AS cursor_at FROM member_points_redemption
    WHERE ($1::uuid IS NULL OR member_id=$1) AND ($2='all' OR state=$2) AND ($3::timestamptz IS NULL OR (created_at,id)<($3,$4::uuid))
    AND ($5::uuid IS NULL OR id=$5) ORDER BY created_at DESC,id DESC LIMIT 26`,[management?target:member,state,cursor?.at??null,cursor?.id??null,redemption])).rows;
  const page=rows.slice(0,25),last=rows.length>25?page[page.length-1]:null;
  return {items:page.map(r=>({...this.view(r),...(management?{address:this.addresses.openOrderSnapshot(r.member_id,r.id,r.encrypted_address,r.address_hmac,r.key_version)}:{})})),
    nextCursor:last?Buffer.from(JSON.stringify({at:last.cursor_at,id:last.id,...(target?{target}:{}),...(redemption?{redemption}:{})})).toString('base64url'):null};
 }
 async tracking(actor:string|undefined,redemptionId:string,expectedVersion:unknown):Promise<ParcelTracking>{
  const redemption=id(redemptionId),version=int(typeof expectedVersion==='string'&&/^\d{1,8}$/.test(expectedVersion)?Number(expectedVersion):NaN);
  const read=()=>transaction(this.pool,async c=>{
   const member=await requireActiveMemberWithClient(c,actor);
   const row=(await c.query<{version:number;carrier_name:string|null;carrier_code:string|null;tracking_number:string|null;member_id:string;encrypted_address:string;address_hmac:string;key_version:string}>(
    'SELECT version,carrier_name,carrier_code,tracking_number,member_id,encrypted_address,address_hmac,key_version FROM member_points_redemption WHERE id=$1 AND member_id=$2',[redemption,member])).rows[0];
   if(!row)fail('POINTS_GIFT_NOT_FOUND','兑换记录不存在',404);
   if(row.version!==version)fail('POINTS_GIFT_CHANGED','兑换记录已更新，请刷新后重试',409);
   return row;
  });
  const row=await read();
  if(!row.tracking_number||!this.queryTracking)return noParcelTracking;
  const result=await this.queryTracking({carrierCode:row.carrier_code,carrierName:row.carrier_name,trackingNumber:row.tracking_number},async()=>{
    const current=await read();
    if(current.tracking_number!==row.tracking_number)return null;
    return this.addresses.orderPhoneSuffix(current.member_id,redemption,current.encrypted_address,current.address_hmac,current.key_version);
  });
  const current=await read();
  if(current.tracking_number!==row.tracking_number||current.carrier_code!==row.carrier_code||current.carrier_name!==row.carrier_name)
   fail('POINTS_GIFT_CHANGED','物流资料已更新，请刷新后重试',409);
  return result;
 }
 async operate(memberId:string|undefined,redemptionId:string,keyInput:string,action:string,input:unknown,now=new Date()){
  const actor=owner(memberId),operation=key(keyInput),b=body(input,['expectedVersion','carrierCode','carrierName','trackingNumber','reason']),version=int(b.expectedVersion);
  if(!['cancel','ship','receive','request_return','return_received'].includes(action))fail('POINTS_GIFT_ACTION_INVALID','兑换操作无效');
  const reason=typeof b.reason==='string'?b.reason.trim():'';if(reason.length<4||reason.length>500)fail('POINTS_GIFT_REASON_REQUIRED','请填写至少4字的操作说明');
  const fingerprint=hash({redemptionId,action,...b});
  return transaction(this.pool,async c=>{
   const base=(await c.query('SELECT member_id FROM member_points_redemption WHERE id=$1',[id(redemptionId)])).rows[0];if(!base)fail('POINTS_GIFT_NOT_FOUND','兑换记录不存在',404);
   const isManagement=['ship','return_received'].includes(action);
   if(isManagement)await this.authority.requireWithClient(c,actor,'commerce.fulfillment.manage');else if(base.member_id!==actor)fail('POINTS_GIFT_NOT_FOUND','兑换记录不存在',404);
   await lockPointWallet(c,base.member_id);
   const old=(await c.query('SELECT * FROM member_points_redemption_event WHERE operation_id=$1',[operation])).rows[0];
   const r=(await c.query('SELECT * FROM member_points_redemption WHERE id=$1 FOR UPDATE',[redemptionId])).rows[0];
   if(old){if(old.redemption_id!==redemptionId||old.actor_member_id!==actor||old.request_sha256!==fingerprint)fail('IDEMPOTENCY_CONFLICT','操作编号已用于其他内容',409);return this.view(r);}
   if(r.version!==version)fail('POINTS_GIFT_CHANGED','兑换状态已有更新，请重新核对',409);
   const next:Record<string,[string,string]>={cancel:['placed','cancelled'],ship:['placed','shipped'],receive:['shipped','received'],request_return:[r.state==='shipped'?'shipped':'received','return_requested'],return_received:['return_requested','returned']};
   if(r.state!==next[action]![0])fail('POINTS_GIFT_STATE_INVALID','当前状态不能执行此操作',409);
   const ownership=pointsWarehouseView(r);
   if(action==='ship'&&ownership.warehouseManaged)fail('POINTS_WAREHOUSE_MANAGED','已由云仓安排发货',409);
   if(action==='cancel'&&!ownership.canCancel)fail('POINTS_WAREHOUSE_LOCKED','已进入发货流程，无法取消兑换',409);
   const parcel=action==='ship'?deliveryParcel(b,{requireCode:false,trackingLimit:80,problem:'POINTS_GIFT_TRACKING_REQUIRED'}):undefined;
   if(action==='cancel'||action==='return_received')await this.refund(c,r,now,action==='cancel');
   const updated=(await c.query(`UPDATE member_points_redemption SET state=$2,version=version+1,
    updated_at=CASE WHEN $2='cancelled' AND item_snapshot ? 'wdt' THEN clock_timestamp() ELSE $3 END,
    carrier_name=COALESCE($4,carrier_name),tracking_number=COALESCE($5,tracking_number),carrier_code=COALESCE($6,carrier_code)
    WHERE id=$1 RETURNING *`,[redemptionId,next[action]![1],now,parcel?.carrierName??null,parcel?.trackingNumber??null,parcel?.carrierCode||null])).rows[0];
   await c.query(`INSERT INTO member_points_redemption_event(redemption_id,action,operation_id,actor_member_id,request_sha256,reason,occurred_at)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[redemptionId,action,operation,actor,fingerprint,reason,now]);return this.view(updated);
  });
 }
 private async refund(c:DbClient,r:any,now:Date,restock:boolean){
  const policy=await pointPolicyByVersion(c,r.policy_version),tx=(await pointTransaction(c,r.member_id,`gift-return:${r.id}`,'refund_return',now,'礼品取消或退回原积分',r.policy_version))!;
  if(!tx)return;
  const rows=(await c.query(`SELECT * FROM member_points_gift_allocation WHERE redemption_id=$1 AND NOT returned ORDER BY lot_id FOR UPDATE`,[r.id])).rows;
  if(rows.reduce((n,a)=>n+a.amount,0)!==r.points_cost)throw new Error('POINTS_GIFT_REFUND_DRIFT');
  await sweepMemberPoints(c,r.member_id,now);
  for(const a of rows){
   await returnSpentMemberLot(c,r.member_id,a.lot_id,a.amount,tx,now,policy?.rules.refundGraceDays??30,{redemptionId:r.id});
   await c.query('UPDATE member_points_gift_allocation SET returned=true WHERE redemption_id=$1 AND lot_id=$2',[r.id,a.lot_id]);
  }
  if(restock)await c.query(`UPDATE catalog_inventory_level SET stock_on_hand=stock_on_hand+$2,version=version+1,updated_by='points:gift-return',updated_at=clock_timestamp() WHERE sku_id=$1`,[r.sku_id,r.quantity]);
  // Returned parcels are not presumed resellable. Stock is restored only for
  // cancellation before dispatch; inspected returns use existing stock controls.
  await offsetPointDebt(c,r.member_id,tx,now);
 }
}
