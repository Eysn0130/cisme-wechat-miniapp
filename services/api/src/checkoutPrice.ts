// A price rule is recorded verbatim on the quote, payment attempt and order.
// These are fixed editions. A new retail reference requires a new edition.
// Never infer an old comparison from the current catalog or alter payable cents.
const memberB1 = [
  ['01', '100 mL', 1, 16800, 29800],
  ['02', '280 mL', 1, 12800, 19800],
  ['03', '280 mL', 1, 12800, 19800],
  ['04', '洗护各 280 mL', 1, 19800, 29800],
  ['04_SS', '洗发水 280 mL × 2', 1, 19800, 29800],
  ['04_CC', '护发乳 280 mL × 2', 1, 19800, 29800],
  ['05', '洗护各 280 mL · 精华 100 mL', 1, 32800, 45800],
  ['06', '100 mL × 2', 2, 29800, 52800]
] as const;
type Sku = {product_code:string;sku_code:string;sku_label:string};
function match(item:Sku) {
  return memberB1.find(([id,label])=>item.product_code==='aigerong-v4-'+id.slice(0,2) &&
    item.sku_code==='AIGERONG_V4_'+id && item.sku_label===label);
}
const baseRules = ['launch-base-price-free-shipping-v1','activity-coupon-v1','member-points-discount-v1','r4b-synthetic-base-price-v1'];
const suffix = ([id,,version,,retail]:typeof memberB1[number])=>`+b1-${id}-v${version}-r${retail}`;

export function checkoutRule(base:string,item:Sku & {source_kind:string;amount_cents:number;price_version:number;currency:string}) {
  const row=match(item);
  if(!row || item.source_kind!=='admin'||item.currency!=='CNY'||item.price_version!==row[2]||
    item.amount_cents!==row[3]||!baseRules.includes(base))return base;
  return base+suffix(row);
}

export function baseRule(rule:string) {
  // Match complete recognized versions only. Unknown rules still fail closed.
  return baseRules.find(base=>memberB1.some(entry=>rule===base+suffix(entry)))??rule;
}

export function referencePrice(rule:string,lines:readonly (Sku & {unit_price_cents:number})[]) {
  if(lines.length!==1)return;
  const line=lines[0]!,entry=match(line);
  if(entry && line.unit_price_cents===entry[3] && rule===baseRule(rule)+suffix(entry))return entry[4];
}
