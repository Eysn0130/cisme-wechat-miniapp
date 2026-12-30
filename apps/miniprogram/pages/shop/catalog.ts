import {commerceShopItems as catalog} from "../../services/commerce-content";

export const categories=[
  {id:"all",label:"全部"},{id:"single",label:"单品"},{id:"set",label:"套装"},{id:"travel",label:"旅行装"}
];

// Presentation only. The validated catalog owns identity, specifications, price and stock.
const order=["02","03","01","05","04","06","07"];
const parts:Record<string,string[]>={
  "01":["serum"],"02":["shampoo"],"03":["conditioner"],"04":["shampoo","conditioner"],
  "05":["serum","shampoo","conditioner"],"06":["serum","serum"],"07":["bag","sachets"]
};
const shortNames:Record<string,string>={"02":"净润洗发水","03":"强韧护发乳","01":"头皮精华"};
function displayParts(text:string){
  return text.split(/(\d{1,4}(?:\.\d{1,2})? ?(?:ml|l|毫升|升)(?![a-z])|洗发水$|护发乳$|精华液$|两件套$|三件套$|双瓶套组$|旅行套装$|各 *\d+ *条|及.{1,10}$)/i);
}
export function commerceShopItems(raw:Parameters<typeof catalog>[0]){
  const byCode=new Map(raw.map(p=>[p.code,p]));
  const rank=(id?:string)=>id?order.indexOf(id):order.length;
  return catalog(raw).sort((a,b)=>rank(a.edition)-rank(b.edition)).map(c=>{
    const p=byCode.get(c.code)!, id=c.edition||"";
    const category=!id?"other":shortNames[id]?"single":id==="07"?"travel":"set";
    const sold=p.sellability==="out_of_stock"||!!id&&(!p.inStock||!p.variants[0]?.inStock||!(p.variants[0].availableQuantity>0));
    const eligible=!sold&&c.purchaseEnabled&&p.sellability==="purchasable"&&p.variants[0]?.purchaseEnabled;
    const subtitle=id==="07"&&c.subtitle==="10 mL × 10"?"洗护各 5 条 · 每条 10 mL":c.subtitle;
    return {...c,category,sold,eligible,parts:(parts[id]||[]).map((name,index)=>({name,key:name+index})),short:shortNames[id]||c.name,
      nameParts:displayParts(c.name),subtitleParts:displayParts(subtitle||""),giftParts:displayParts(c.gift||"")};
  });
}
export type ShopCard=ReturnType<typeof commerceShopItems>[number];
const normalize=(s:string)=>s.toLowerCase().replace(/\s/g,"").replace(/毫升/g,"ml");

export function shopResults(cards:ShopCard[],category:string,searching:boolean,query:string){
  const keyword=normalize(query);
  return cards.filter(c=>searching?normalize([c.name,c.short,c.subtitle,c.displayPrice].join(" ")).includes(keyword)
    :category==="all"||c.category===category);
}
export function recommendations(cards:ShopCard[]){
  return ["04","05","01"].flatMap(id=>{
    const c=cards.find(item=>item.edition===id&&item.eligible);
    if(!c)return [];
    const image=id==="01"?"shop-silver.jpg":"product"+(id==="04"?1:2)+"-hero-v2.jpg";
    return [{id:c.id,edition:id,name:id==="04"?"洗护两件套":id==="01"?"头皮修护精华液":c.name,
      subtitle:id==="05"?"洗发水 · 护发乳 · 精华":c.subtitle,displayPrice:c.displayPrice,image:"/assets/commerce/"+image}];
  });
}
