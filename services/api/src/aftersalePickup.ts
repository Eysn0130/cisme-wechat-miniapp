import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import type pg from 'pg';
import {DomainError} from '@cisme/domain';
import {requireHistoricalMemberWithClient} from './authority.js';
import {transaction,type DbClient} from './db.js';
import {type AddressPayload,type DeliveryAddressService} from './deliveryAddress.js';
import type {JdContact,JdPickupReference,JdReturnParcel,JdReturnPickup,PickupWindow} from './jdReturnPickup.js';

type Destination={version:number;recipientName:string;phone:string;region:string;address:string;freightPayer:string};
type Case={
  id:string; member_id:string; order_id:string; version:number; kind:string; state:string;
  lines:Array<{lineId:string; productName:string; quantity:number}>;
  return_destination:Destination|null; return_tracking:string|null; shipped_instruction_version:number|null;
};
type EligibilityCase=Omit<Case,'lines'|'return_destination'>&{return_destination:unknown};
type PickupState='creating'|'uncertain'|'rejected'|'booked'|'canceling'|'cancel_pending'|'canceled'|'collected'|'delivered';
type Booking={
  id:string; case_id:string; instruction_version:number; channel_binding:string; request_key:string; offer_digest:string;
  state:PickupState; order_code:string|null; waybill_code:string|null; provider_status:string|null;
  slot_start:Date; slot_end:Date; checked_at:Date|null; next_check_at:Date|null; updated_at:Date;
};
type AddressReference={id:string;version:number}|null;
type Offer={caseId:string;caseVersion:number;address:AddressReference;start:number;end:number;expires:number;nonce:string};
type OfferSource={parcel:JdReturnParcel;address:AddressPayload};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const requestKey=/^[A-Za-z0-9._:-]{8,200}$/;
const active="state NOT IN ('canceled','rejected')";
const checks = "state IN ('booked','cancel_pending','collected') AND order_code IS NOT NULL AND next_check_at<=clock_timestamp()";
const moving=new Set(['420','430','440','510','530']);
const carrierExceptions=new Set(['480','500','530']);
const checkInterval=45_000;
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
function fail(code:string,title:string,status=409):never{throw new DomainError(code,title,status);}
function addressReference(value:unknown,version:unknown):AddressReference {
  if(value===undefined&&version===undefined)return null;
  if(typeof value!=='string'||!uuid.test(value)||!Number.isSafeInteger(version)||Number(version)<1)
    fail('JD_RETURN_ADDRESS_INVALID','请重新选择取件地址',422);
  return {id:value,version:Number(version)};
}
function contact(name:string,phone:string,address:string):JdContact {
  const fullAddress=address.trim(), digits=phone.replace(/[\s-]/g,'');
  if(!name.trim()||name.length>50||fullAddress.length<10||fullAddress.length>200||!/^\+?[0-9]{7,15}$/.test(digits))
    fail('JD_RETURN_ADDRESS_INVALID','请核对姓名、联系电话和完整地址',422);
  return {name,fullAddress,...(/^1\d{10}$/.test(digits)?{mobile:digits}:{phone:phone.trim()})};
}
function shipper(address:AddressPayload) {
  const area=[address.province,address.city,address.district].filter((part,index,all)=>part&&part!==all[index-1]);
  return contact(address.recipientName,address.phone,[...area,address.detail].join(''));
}
function bookingReference(row:Booking):JdPickupReference|null{
  return row.order_code&&row.waybill_code?{orderCode:row.order_code,waybillCode:row.waybill_code}:null;
}
function clientView(row:Booking) {
  const now=Date.now(), elapsed=now-row.updated_at.getTime()>30_000;
  const state=row.state==='creating'&&elapsed?'uncertain':row.state==='canceling'&&elapsed?'cancel_pending':row.state;
  const exception=Boolean(row.provider_status&&carrierExceptions.has(row.provider_status)&&['booked','cancel_pending','collected'].includes(state));
  return {id:row.id,state:exception?'exception':state,waybill:row.waybill_code,start:row.slot_start.toISOString(),end:row.slot_end.toISOString(),
    canCancel:!exception&&(state==='booked'||(state==='uncertain'&&now<row.slot_start.getTime())),
    canRefresh:['booked','cancel_pending','collected'].includes(state)&&Boolean(row.order_code),
    checkedAt:row.checked_at?.toISOString()??null};
}

export async function guardPickupAction(client:DbClient,caseId:string,action:string) {
  if(!['cancel','ship_return','report_old_route','send_return_instruction','approve_refund_without_return'].includes(action))return;
  const result=await client.query(`SELECT 1 FROM commerce_aftersale_jd_pickup WHERE case_id=$1 AND ${active} LIMIT 1`,[caseId]);
  if(result.rowCount)fail('JD_RETURN_ACTIVE','本单已有京东取件，请先核对或取消预约');
}

/** A manually posted return has no active pickup. For a carrier handoff,
 * hold automated receipt when its waybill or latest status is in dispute. */
export async function guardWarehousePickup(client:DbClient,row:Pick<Case,'id'|'return_tracking'|'shipped_instruction_version'>){
  const pickups=(await client.query<Booking>(`SELECT instruction_version,state,waybill_code,provider_status
    FROM commerce_aftersale_jd_pickup WHERE case_id=$1 AND ${active} FOR SHARE`,[row.id])).rows;
  if(pickups.length>1||pickups.some(p=>p.instruction_version!==row.shipped_instruction_version||
    p.waybill_code!==row.return_tracking||!['collected','delivered'].includes(p.state)||!p.provider_status||
    !moving.has(p.provider_status)||carrierExceptions.has(p.provider_status)))
    fail('WDT_RETURN_REVIEW','请核对退货取件状态和运单');
}

export class AftersalePickup {
  constructor(private readonly pool:pg.Pool,private readonly addresses:DeliveryAddressService,
    private readonly channel?:JdReturnPickup,private readonly key?:string,
    private readonly warehouse?:Omit<Destination,'version'>){}
  private async readCase(client:DbClient,owner:string|undefined,caseId:string,lock=false) {
    await requireHistoricalMemberWithClient(client,owner);
    if(!uuid.test(caseId))fail('AFTERSALE_NOT_FOUND','售后案件不存在',404);
    const query='SELECT * FROM commerce_aftersale_case WHERE id=$1 AND member_id=$2';
    const pointer=(await client.query<Case>(query,[caseId,owner])).rows[0];
    if(!pointer)fail('AFTERSALE_NOT_FOUND','售后案件不存在',404);
    if(!lock)return pointer;
    await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[pointer.order_id]);
    return (await client.query<Case>(query+' FOR UPDATE',[caseId,owner])).rows[0]!;
  }
  private enabled(row:EligibilityCase) {
    const target=row.return_destination as Destination|null,warehouse=this.warehouse;
    return Boolean(this.channel?.available()&&this.key&&this.addresses.enabled()&&warehouse&&target&&
      row.kind==='return_refund'&&row.state==='awaiting_return'&&!row.return_tracking&&row.shipped_instruction_version===null&&
      target.freightPayer==='merchant'&&target.recipientName===warehouse.recipientName&&target.phone===warehouse.phone&&
      target.region===warehouse.region&&target.address===warehouse.address);
  }
  private async latest(client:DbClient,caseId:string) {
    return (await client.query<Booking>(`SELECT * FROM commerce_aftersale_jd_pickup WHERE case_id=$1
      ORDER BY created_at DESC,id DESC LIMIT 1`,[caseId])).rows[0];
  }
  async view(client:DbClient,row:EligibilityCase) {
    const booking=await this.latest(client,row.id);
    return {enabled:this.enabled(row),booking:booking?clientView(booking):null};
  }
  private async source(client:DbClient,row:Case,pickup:AddressReference):Promise<OfferSource> {
    if(!this.enabled(row))fail('JD_RETURN_UNAVAILABLE','本单暂不支持京东上门取件',422);
    const target=row.return_destination!;
    const sent=await client.query(`SELECT 1 FROM commerce_shipment WHERE order_id=$1
      UNION ALL SELECT 1 FROM commerce_shipping_sync WHERE order_id=$1 LIMIT 1`,[row.order_id]);
    if(!sent.rowCount)fail('JD_RETURN_UNAVAILABLE','本单尚未寄出，无需预约取件',422);
    let address:AddressPayload;
    if(pickup) {
      address=(await this.addresses.checkoutSnapshot(client,row.member_id,pickup.id,pickup.version)).payload;
    } else {
      const order=(await client.query<{encrypted_payload:string;payload_hmac:string;key_version:string}>(
        'SELECT encrypted_payload,payload_hmac,key_version FROM commerce_order_address WHERE order_id=$1',[row.order_id])).rows[0];
      if(!order||order.key_version==='erased')fail('JD_RETURN_ADDRESS_INVALID','请选择可用的取件地址',422);
      address=this.addresses.openOrderSnapshot(row.member_id,row.order_id,order.encrypted_payload,order.payload_hmac,order.key_version);
    }
    if(!row.lines.length||row.lines.length>20||row.lines.some(item=>!item.productName||item.productName.length>200
      ||!uuid.test(item.lineId)||!Number.isSafeInteger(item.quantity)||item.quantity<1))
      fail('JD_RETURN_UNAVAILABLE','本单商品暂不支持京东上门取件',422);
    const purchased=(await client.query<{id:string;product_code:string}>(`SELECT id,product_code FROM commerce_order_line
      WHERE order_id=$1 AND id=ANY($2::uuid[])`,[row.order_id,row.lines.map(line=>line.lineId)])).rows;
    const codes=new Map(purchased.map(item=>[item.id,item.product_code]));
    const goods=row.lines.map(line=>({name:line.productName,code:codes.get(line.lineId)??'',quantity:line.quantity}));
    if(goods.some(item=>!item.code||item.code.length>100))fail('JD_RETURN_UNAVAILABLE','本单商品暂不支持京东上门取件',422);
    return {address,parcel:{sender:shipper(address),receiver:contact(target.recipientName,target.phone,target.region+target.address),goods}};
  }
  private sign(encoded:string,owner:string) {
    return createHmac('sha256',this.key!).update('jd-return-offer:'+owner+':'+this.channel!.binding+':'+encoded).digest('base64url');
  }
  private token(offer:Offer,owner:string) {
    const encoded=Buffer.from(JSON.stringify(offer)).toString('base64url');
    return encoded+'.'+this.sign(encoded,owner);
  }
  private readOffer(token:string,owner:string,caseId:string):Offer {
    if(!this.key||!this.channel||token.length>900||!/^[-\w]+\.[-\w]{43}$/.test(token))
      fail('JD_RETURN_OFFER_INVALID','请重新查询可约时间',422);
    const [body,mac]=token.split('.') as [string,string];
    if(!timingSafeEqual(Buffer.from(mac),Buffer.from(this.sign(body,owner))))
      fail('JD_RETURN_OFFER_INVALID','请重新查询可约时间',422);
    const value=JSON.parse(Buffer.from(body,'base64url').toString('utf8')) as Offer;
    if(value.caseId!==caseId)fail('JD_RETURN_OFFER_INVALID','请重新查询可约时间',422);
    return value;
  }
  async options(owner:string|undefined,caseId:string,input:Record<string,unknown>) {
    const selection=addressReference(input.addressId,input.addressVersion);
    const {row,parcel,address}=await transaction(this.pool,async client=>{
      const row=await this.readCase(client,owner,caseId);
      if(row.version!==input.expectedVersion)fail('VERSION_CONFLICT','售后已更新，请刷新后再预约');
      const booking=await this.latest(client,caseId);
      if(booking&&!['canceled','rejected'].includes(booking.state))fail('JD_RETURN_ACTIVE','本单已有京东取件');
      return {row,...await this.source(client,row,selection)};
    });
    let slots:PickupWindow[];
    try{slots=await this.channel!.options(parcel);}
    catch{fail('JD_RETURN_CHECK_UNAVAILABLE','可约时间暂未查到，请重试',503);}
    const nonce=randomUUID(),expires=Date.now()+5*60_000;
    return {address:{name:address.recipientName,phone:address.phone,fullAddress:parcel.sender.fullAddress},
      slots:slots.map(({start,end})=>({start:new Date(start).toISOString(),end:new Date(end).toISOString(),
        offer:this.token({caseId,caseVersion:row.version,address:selection,nonce,start,end,expires},row.member_id)}))};
  }
  async book(owner:string|undefined,caseId:string,k:string,input:Record<string,unknown>) {
    if(!owner)fail('AUTH_REQUIRED','请先登录后继续',401);
    if(!requestKey.test(k)||typeof input.offer!=='string')fail('JD_RETURN_OFFER_INVALID','请重新选择可约时间',422);
    const offer=this.readOffer(input.offer,owner,caseId),offerDigest=digest(offer.nonce);
    const prepared=await transaction(this.pool,async client=>{
      const row=await this.readCase(client,owner,caseId,true);
      const existing=(await client.query<Booking>(`SELECT * FROM commerce_aftersale_jd_pickup
        WHERE case_id=$1 AND (request_key=$2 OR offer_digest=$3)
        ORDER BY (request_key=$2) DESC LIMIT 1`,[caseId,k,offerDigest])).rows[0];
      if(existing){
        if(existing.offer_digest!==offerDigest||existing.slot_start.getTime()!==offer.start||existing.slot_end.getTime()!==offer.end)
          fail('IDEMPOTENCY_CONFLICT','该预约请求已使用');
        return {row:existing,parcel:null};
      }
      if(offer.caseVersion!==row.version||offer.expires<=Date.now()||offer.start<=Date.now()+15_000)
        fail('JD_RETURN_OFFER_EXPIRED','可约时间已更新，请重新选择');
      const current=await this.latest(client,caseId);
      if(current&&!['rejected','canceled'].includes(current.state))fail('JD_RETURN_ACTIVE','本单已有京东取件');
      const {parcel}=await this.source(client,row,offer.address);
      const booking=(await client.query<Booking>(`INSERT INTO commerce_aftersale_jd_pickup
        (id,case_id,instruction_version,channel_binding,request_key,offer_digest,state,slot_start,slot_end)
        VALUES($1,$2,$3,$4,$5,$6,'creating',$7,$8) RETURNING *`,
        [randomUUID(),caseId,row.return_destination!.version,this.channel!.binding,k,offerDigest,new Date(offer.start),new Date(offer.end)])).rows[0]!;
      return {row:booking,parcel};
    });
    if(!prepared.parcel)return clientView(prepared.row);
    // The insert commits first. A lost acknowledgement must never issue another create.
    const receipt=await this.channel!.create(prepared.parcel,this.merchantId(prepared.row),offer);
    const reference=receipt.kind==='booked'?receipt.reference:null;
    const state=receipt.kind==='unknown'?'uncertain':receipt.kind;
    const saved=await this.update(prepared.row,state,reference,null,reference?checkInterval:null);
    return clientView(saved);
  }
  private merchantId(row:Booking){return 'CISMER'+row.id.replaceAll('-','');}
  private async update(row:Booking,state:PickupState,ref:JdPickupReference|null,provider:string|null,delay:number|null) {
    const result=await this.pool.query<Booking>(`UPDATE commerce_aftersale_jd_pickup
      SET state=$2,order_code=COALESCE(order_code,$3),waybill_code=COALESCE(waybill_code,$4),
        provider_status=COALESCE($5,provider_status),updated_at=clock_timestamp(),
        next_check_at=CASE WHEN $6::integer IS NULL THEN NULL ELSE clock_timestamp()+($6 * interval '1 millisecond') END
      WHERE id=$1 AND state=$7 AND ($3::text IS NULL OR order_code IS NULL OR (order_code=$3 AND waybill_code=$4))
      RETURNING *`,[row.id,state,ref?.orderCode??null,ref?.waybillCode??null,provider,delay,row.state]);
    if(result.rows[0])return result.rows[0];
    const current=(await this.pool.query<Booking>('SELECT * FROM commerce_aftersale_jd_pickup WHERE id=$1',[row.id])).rows[0];
    if(!current)fail('JD_RETURN_NOT_FOUND','找不到该次预约',404);
    return current;
  }
  private requireChannel(row:Booking) {
    if(!this.channel?.available()||row.channel_binding!==this.channel.binding)
      fail('JD_RETURN_CHECK_UNAVAILABLE','京东进度暂未更新，请联系售后',503);
    return this.channel;
  }
  private async observed(booking:Booking,status:string) {
    if(status==='690'&&!['collected','delivered'].includes(booking.state))
      return this.update(booking,'canceled',null,status,null);
    if(moving.has(status)){
      return transaction(this.pool,async client=>{
        const pointer=(await client.query<Case>('SELECT * FROM commerce_aftersale_case WHERE id=$1',[booking.case_id])).rows[0]!;
        await client.query('SELECT id FROM commerce_order WHERE id=$1 FOR UPDATE',[pointer.order_id]);
        const row=(await client.query<Case>('SELECT * FROM commerce_aftersale_case WHERE id=$1 FOR UPDATE',[booking.case_id])).rows[0]!;
        const current=(await client.query<Booking>('SELECT * FROM commerce_aftersale_jd_pickup WHERE id=$1 FOR UPDATE',[booking.id])).rows[0]!;
        if(['canceled','rejected','delivered'].includes(current.state))return current;
        if(row.state==='awaiting_return'&&current.waybill_code&&row.return_destination?.version===current.instruction_version){
          const updated=(await client.query<Case>(`UPDATE commerce_aftersale_case SET state='return_in_transit',
            return_carrier='京东快递',return_tracking=$2,shipped_instruction_version=$3,version=version+1,updated_at=clock_timestamp()
            WHERE id=$1 RETURNING *`,[row.id,current.waybill_code,current.instruction_version])).rows[0]!;
          await client.query(`INSERT INTO commerce_aftersale_event
            (case_id,actor_member_id,action,note,from_state,to_state,case_version,idempotency_key,request_hash)
            VALUES($1,$2,'jd_pickup_handoff','京东已揽收退货','awaiting_return','return_in_transit',$3,$4,$5)`,
            [row.id,row.member_id,updated.version,'jd-pickup:'+current.id,digest(current.id)]);
        }
        return (await client.query<Booking>(`UPDATE commerce_aftersale_jd_pickup SET
          state=$2,provider_status=$3,checked_at=clock_timestamp(),updated_at=clock_timestamp(),
          next_check_at=CASE WHEN $2='delivered' THEN NULL ELSE clock_timestamp()+interval '5 minutes' END
          WHERE id=$1 RETURNING *`,[booking.id,status==='510'?'delivered':'collected',status])).rows[0]!;
      });
    }
    if(carrierExceptions.has(status))return this.update(booking,booking.state==='canceling'?'cancel_pending':booking.state,null,status,5*60_000);
    if(['collected','delivered'].includes(booking.state))return booking;
    return this.update(booking,booking.state==='canceling'?'cancel_pending':booking.state,null,status,checkInterval);
  }
  private async claimCheck(row:Booking) {
    return (await this.pool.query<Booking>(`UPDATE commerce_aftersale_jd_pickup SET
      checked_at=clock_timestamp(),next_check_at=clock_timestamp()+interval '1 minute'
      WHERE id=$1 AND ${checks} RETURNING *`,[row.id])).rows[0]??null;
  }
  private async check(row:Booking) {
    const channel=this.requireChannel(row),ref=bookingReference(row);
    if(!ref)return row;
    const claimed=await this.claimCheck(row);
    if(!claimed)return row;
    const status=await channel.status(ref);
    return status?this.observed(claimed,status):claimed;
  }
  async status(owner:string|undefined,caseId:string){
    const row=await transaction(this.pool,async client=>{
      await this.readCase(client,owner,caseId);
      const booking=await this.latest(client,caseId);
      if(!booking)fail('JD_RETURN_NOT_FOUND','还没有预约记录',404);
      return booking;
    });
    return clientView(await this.check(row));
  }
  async cancel(owner:string|undefined,caseId:string,bookingId:unknown){
    const prepared=await transaction(this.pool,async client=>{
      await this.readCase(client,owner,caseId,true);
      const row=await this.latest(client,caseId);
      if(!row||row.id!==bookingId)fail('JD_RETURN_NOT_FOUND','预约已更新，请刷新后再操作',404);
      if(row.state==='canceled'||row.state==='cancel_pending')return {booking:row,send:false};
      if(row.state==='canceling'&&Date.now()-row.updated_at.getTime()<=30_000)return {booking:row,send:false};
      if(row.state==='canceling'){
        const recovered=(await client.query<Booking>(`UPDATE commerce_aftersale_jd_pickup SET state='cancel_pending',
          updated_at=clock_timestamp(),next_check_at=clock_timestamp() WHERE id=$1 RETURNING *`,[row.id])).rows[0]!;
        return {booking:recovered,send:false};
      }
      if(!clientView(row).canCancel)fail('JD_RETURN_CANCEL_UNAVAILABLE','当前暂无法取消本次取件');
      this.requireChannel(row);
      const changed=(await client.query<Booking>(`UPDATE commerce_aftersale_jd_pickup SET state='canceling',
        next_check_at=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[row.id])).rows[0]!;
      return {booking:changed,send:true};
    });
    const {booking}=prepared;
    if(!prepared.send)return clientView(booking.state==='cancel_pending'?await this.check(booking):booking);
    const channel=this.requireChannel(booking),ref=bookingReference(booking);
    const existing=ref?await channel.status(ref):null;
    if(existing==='690'||(existing&&moving.has(existing)))return clientView(await this.observed(booking,existing));
    if(ref&&existing!=='100'&&existing!=='390'){
      const unchanged=await this.update(booking,'booked',null,existing,checkInterval);
      return clientView(unchanged);
    }
    const receipt=await channel.cancel(ref??this.merchantId(booking));
    if(receipt.kind==='not_canceled'&&ref){
      const status=await channel.status(ref);
      if(status==='690'||(status&&moving.has(status)))return clientView(await this.observed(booking,status));
      if(status==='100'||status==='390')return clientView(await this.update(booking,'booked',null,status,checkInterval));
    }
    const acknowledged=receipt.kind==='accepted'?receipt.reference:ref;
    if(ref&&acknowledged&&(ref.orderCode!==acknowledged.orderCode||ref.waybillCode!==acknowledged.waybillCode))
      return clientView(await this.update(booking,'cancel_pending',null,null,checkInterval));
    const pending=await this.update(booking,'cancel_pending',acknowledged,null,acknowledged?0:null);
    return clientView(pending.order_code?await this.check(pending):pending);
  }
  async runCycle() {
    if(!this.channel?.available())return;
    const rows=(await this.pool.query<Booking>(`SELECT * FROM commerce_aftersale_jd_pickup
      WHERE channel_binding=$1 AND ${checks} ORDER BY next_check_at LIMIT 10`,[this.channel.binding])).rows;
    for(const row of rows)await this.check(row);
  }
}
