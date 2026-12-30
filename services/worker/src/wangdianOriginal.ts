import type {WdtCall} from './wangdianClient.js';
import type {WdtAftersale} from './wangdianAftersale.js';
import type {WdtTradeCheck} from './wangdianTrade.js';

type Row=Record<string,unknown>;
type Shop={shopId:string;shopNo:string};
type Line={oid:string;spec:string;num:number};

const row=(v:unknown):v is Row=>!!v&&typeof v==='object'&&!Array.isArray(v);
const eq=(v:unknown,expected:string|number)=>(typeof v==='string'||Number.isSafeInteger(v))&&String(v)===String(expected);
const units=(v:unknown,n:number)=>Number.isSafeInteger(n)&&n>0&&(typeof v==='string'||typeof v==='number')&&
  /^[1-9]\d{0,8}(?:\.0{1,6})?$/.test(String(v))&&Number(v)===n;
const cents=(v:unknown)=>{
  if((typeof v!=='number'&&typeof v!=='string')||!/^\d{1,10}(?:\.\d{1,2}0{0,2})?$/.test(String(v)))return;
  const [whole,fraction='']=String(v).split('.');
  return Number(whole)*100+Number((fraction+'00').slice(0,2));
};

function original(r:Row,shop:Shop,tid:string){
  if(!eq(r.code,0)||r.message!==''||r.error_count!=null&&!eq(r.error_count,0)||
     r.error_list!=null&&(!Array.isArray(r.error_list)||r.error_list.length)||
     r.errors!=null&&(!Array.isArray(r.errors)||r.errors.length))return;
  if(eq(r.total_count,0)&&(r.trade_list===null||Array.isArray(r.trade_list)&&r.trade_list.length===0))return null;
  if(!eq(r.total_count,1)||!Array.isArray(r.trade_list)||r.trade_list.length!==1)return;
  const v:unknown=r.trade_list[0];
  if(row(v)&&v.tid===tid&&eq(v.platform_id,127)&&eq(v.shop_id,shop.shopId)&&v.shop_no===shop.shopNo)return v;
}

function matches(r:Row,lines:Line[],status:number,refundNo?:string){
  if(!Array.isArray(r.goods_list)||r.goods_list.length!==lines.length||!lines.length)return false;
  const remaining=new Map(lines.map(x=>[x.oid,x]));
  for(const raw of r.goods_list as unknown[]){
    if(!row(raw)||raw.tid!==r.tid||!eq(raw.platform_id,127)||!eq(raw.status,status)||typeof raw.oid!=='string'||
      (refundNo?raw.refund_no!==refundNo:!eq(raw.refund_status,0)))return false;
    const line=remaining.get(raw.oid);
    if(!line||line.spec!==raw.spec_no||!units(raw.num,line.num))return false;
    remaining.delete(raw.oid);
  }
  return remaining.size===0;
}

// Original platform records can exist before ERP creates a system order.
// A match never attests routing, shipment, warehouse receipt or a money movement.
export async function originalTrade(call:WdtCall,shop:Shop,tid:string,expected?:WdtTradeCheck){
  const v=original(await call('vip_api_trade_query',{shop_id:shop.shopId,tid,page_no:'0',page_size:'2'}),shop,tid);
  if(v===null)return 'missing';
  if(v===undefined)return 'conflict';
  if(!expected)return 'exists';
  if(expected.tid!==tid||!eq(v.trade_status,30)||!eq(v.pay_status,2)||!eq(v.refund_status,0)||
    cents(expected.paid)===undefined||cents(v.paid)!==cents(expected.paid)||
    !matches(v,expected.order_list.map(l=>({oid:l.oid,num:l.num,spec:l.spec_no})),30))return 'conflict';
  return 'accepted';
}

export async function originalAftersale(call:WdtCall,shop:Shop,item:WdtAftersale){
  if(item.shopId!==shop.shopId||!item.refundFee||cents(item.refundFee)===undefined)return false;
  const v=original(await call('vip_api_refund_query',{shop_id:shop.shopId,platform_id:'127',
    refund_no:item.refundNo,page_no:'0',page_size:'2'}),shop,item.tid);
  return !!v&&v.refund_no===item.refundNo&&eq(v.type,item.type)&&eq(v.status,item.status)&&
    v.refund_time===item.refundTime&&cents(v.refund_amount)===cents(item.refundFee)&&
    (v.logistics_no||'')===(item.parcel?.number??'')&&(v.logistics_name||'')===(item.parcel?.name??'')&&
    matches(v,item.lines.map(l=>({oid:l.oid,num:l.num,spec:l.specNo})),item.status,item.refundNo);
}
