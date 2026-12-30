import {afterEach,expect,it,vi} from 'vitest';
import {revealFreight} from '../../apps/miniprogram/services/freight';
vi.mock('../../apps/miniprogram/services/layout',()=>({shouldReduceMotion:()=>true}));
afterEach(()=>vi.unstubAllGlobals());
it('reveals only the clipped shipping terms, honours reduced motion and drops stale navigation',()=>{
  const page={data:{fulfillmentOpen:true}};
  let visible:object=page;
  let done!:(rows:unknown[])=>void;
  const wx={pageScrollTo:vi.fn(),createSelectorQuery:()=>({
    select:()=>({boundingClientRect(){}}),selectViewport:()=>({scrollOffset(){}}),
    exec:(fn:typeof done)=>{done=fn;}
  })};
  vi.stubGlobal('getCurrentPages',()=>[visible]);
  vi.stubGlobal('wx',wx);
  const layout=[{bottom:820},{top:740},{top:690},{bottom:143},{bottom:85},{scrollTop:10}];
  revealFreight(page,'.product-buybar');done(layout);
  expect(wx.pageScrollTo).toHaveBeenCalledWith({scrollTop:102,duration:0});
  revealFreight(page,'.checkout-action');done([{bottom:680},...layout.slice(1)]);
  revealFreight(page,'.order-paymentbar');visible={};done(layout);
  visible=page;revealFreight(page,'.order-paymentbar');page.data.fulfillmentOpen=false;done(layout);
  expect(wx.pageScrollTo).toHaveBeenCalledTimes(1);
});
