import {shouldReduceMotion} from "./layout";

// Reveal only the obscured portion, keeping the opener in view on a short screen.
export function revealFreight(page:{data:{fulfillmentOpen:boolean}},bar:string){
  const active=()=>page.data.fulfillmentOpen&&Object.is(getCurrentPages().slice(-1)[0],page);
  if(!active())return;
  const q=wx.createSelectorQuery();
  for(const selector of ['.delivery-terms',bar,'.freight-strip','.product-nav','.topbar'])q.select(selector).boundingClientRect();
  q.selectViewport().scrollOffset();
  q.exec(([terms,footer,toggle,nav,header,offset])=>{
    if(!active()||!terms||!toggle||!offset)return;
    const bottom=footer?.top??wx.getWindowInfo().windowHeight;
    const delta=Math.min(terms.bottom+12-bottom,toggle.top-(nav?.bottom??header?.bottom??0));
    if(delta>1)wx.pageScrollTo({scrollTop:Math.ceil(offset.scrollTop+delta),duration:shouldReduceMotion()?0:180});
  });
}
