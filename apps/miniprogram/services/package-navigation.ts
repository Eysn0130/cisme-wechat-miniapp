import { commerceContextRevision } from "./commerce-command-store";

// Only import an inert module, never a Page or a data service. Static paths let
// the WeChat compiler resolve the package even when the network is offline.
const packages:Record<string,[string,()=>Promise<{shape:string}>]> = {
  "points": ["points",()=>require.async("../pages/points/ready.js")],
  "sharing-officer": ["promotion",()=>require.async("../pages/sharing-officer/ready.js")],
  "management": ["menu",()=>require.async("../pages/management/ready.js")],
  "support": ["chat",()=>require.async("../pages/support/ready.js")],
  "community-author": ["author",()=>require.async("../pages/community-author/ready.js")],
  "community-compose": ["editor",()=>require.async("../pages/community-compose/ready.js")],
  "invite": ["invite",()=>require.async("../pages/invite/ready.js")],
  "settings": ["menu",()=>require.async("../pages/settings/ready.js")],
  "orders": ["orders",()=>require.async("../pages/orders/ready.js")],
  "rewards": ["tickets",()=>require.async("../pages/rewards/ready.js")],
  "commission": ["wallet",()=>require.async("../pages/commission/ready.js")],
  "post": ["story",()=>require.async("../pages/post/ready.js")],
  "product": ["product",()=>require.async("../pages/product/ready.js")],
  "records": ["calendar",()=>require.async("../pages/records/ready.js")],
  "management-community": ["list",()=>require.async("../pages/management-community/ready.js")],
  "management-sharing": ["promotion",()=>require.async("../pages/management-sharing/ready.js")],
  "management-support": ["people",()=>require.async("../pages/management-support/ready.js")],
  "management-catalog": ["products",()=>require.async("../pages/management-catalog/ready.js")],
  "management-orders": ["orders",()=>require.async("../pages/management-orders/ready.js")],
  "management-fulfillment": ["orders",()=>require.async("../pages/management-fulfillment/ready.js")],
  "management-members": ["people",()=>require.async("../pages/management-members/ready.js")],
  "management-privacy": ["list",()=>require.async("../pages/management-privacy/ready.js")],
  "management-rewards": ["tickets",()=>require.async("../pages/management-rewards/ready.js")],
  "management-points": ["products",()=>require.async("../pages/management-points/ready.js")],
  "management-finance": ["list",()=>require.async("../pages/management-finance/ready.js")],
  "aftersale": ["orders",()=>require.async("../pages/aftersale/ready.js")],
  "community-review": ["list",()=>require.async("../pages/community-review/ready.js")],
};

type Owner = {
  setData(patch:{packageOpening:string; navigating?:boolean; accountOpening?:boolean}):void;
  getTabBar?(): {setData(patch:{externalBusy:boolean}):void} | undefined;
  lastPackageLoad?:{outcome:string;ms:number};
};
const jobs=new WeakMap<Owner,()=>void>();

export function stopOpening(page:Owner){
  jobs.get(page)?.();
}

export function openPackage(page:Owner, options:WechatMiniprogram.NavigateToOption, current=()=>true){
  if(jobs.has(page))return;
  const root=/^\/pages\/([a-z-]+)\/index(?:[?#]|$)/.exec(options.url)?.[1] || "";
  const spec=packages[root];
  if(!Array.isArray(spec)){
    page.lastPackageLoad={outcome:"unsupported",ms:0};
    wx.navigateTo(options);
    return;
  }

  const [shape,load]=spec, token=getApp<IAppOption>().globalData.sessionToken;
  const revision=commerceContextRevision(), start=Date.now();
  let handedOff=false, visible=false;
  const release=()=>{
    if(jobs.get(page)!==release)return;
    jobs.delete(page);
    clearTimeout(hint);
    clearTimeout(limit);
    if(!handedOff) {
      page.setData({packageOpening:"",navigating:false,accountOpening:false});
      page.getTabBar?.()?.setData({externalBusy:false});
    } else if(visible) page.setData({packageOpening:""});
  };
  const valid=()=>token===getApp<IAppOption>().globalData.sessionToken && revision===commerceContextRevision() && current();
  const finish=(outcome:string)=>{
    if(jobs.get(page)!==release||handedOff)return;
    clearTimeout(hint);
    clearTimeout(limit);
    page.lastPackageLoad={outcome,ms:Date.now()-start};
    if(!valid())return release();
    handedOff=true;
    const fail=(err:WechatMiniprogram.GeneralCallbackResult)=>{
      if(jobs.get(page)!==release)return;
      handedOff=valid();
      release();
      if(handedOff){
        // The custom tab bar can latch this lock on a tap during navigation.
        page.getTabBar?.()?.setData({externalBusy:false});
        options.fail?.(err);
      }
    };
    try{wx.navigateTo({...options,fail});}
    catch{fail({errMsg:"navigateTo:fail"});}
  };
  const hint=setTimeout(()=>{
    if(!handedOff&&jobs.get(page)===release&&valid()){
      visible=true;
      page.setData({packageOpening:shape});
    }
  },120);
  // Navigation is never gated on an arbitrary minimum duration. Fall back
  // once to native navigation if async loading is unavailable or stalls.
  const limit=setTimeout(()=>finish("timeout"),3500);
  jobs.set(page,release);
  if(typeof require==="undefined"||typeof require.async!=="function")return finish("unsupported");
  try{load().then(m=>finish(m?.shape===shape?"ready":"error"),()=>finish("error"));}
  catch{finish("error");}
}
