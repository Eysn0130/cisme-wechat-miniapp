import {readFileSync} from 'node:fs';
import {afterEach,expect,it,vi} from 'vitest';

const access=vi.hoisted(()=>vi.fn());
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:access,requireGuestCommunityAccess:()=>true}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce',()=>({catalogList:vi.fn()}));
vi.mock('../../apps/miniprogram/services/commerce-content',()=>({commerceShopItems:()=>[]}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/read-presentation',()=>({retainReadPresentation:()=>false}));

afterEach(()=>{vi.unstubAllGlobals();vi.resetModules();vi.resetAllMocks();});
it('keeps personal orders behind membership and unlocks the shared tab bar after a failed navigation',async()=>{
 const navigateTo=vi.fn(),tab={setData:vi.fn()};
 let page:any;
 vi.stubGlobal('getApp',()=>({globalData:{sessionToken:"shop-member"}}));
 vi.stubGlobal('wx',{navigateTo,showToast:vi.fn()});
 vi.stubGlobal('Page',(options:any)=>{page={...options,getTabBar:()=>tab,setData(patch:object){Object.assign(this.data,patch)}}});
 await import('../../apps/miniprogram/pages/shop/index');
 access.mockReturnValue(false);
 page.openOrders();
 expect(access).toHaveBeenCalledWith('/pages/orders/index');
 expect(navigateTo).not.toHaveBeenCalled();
 expect(tab.setData).not.toHaveBeenCalled();
 access.mockReturnValue(true);
 page.openOrders();page.openOrders();
 expect(navigateTo).toHaveBeenCalledTimes(1);
 expect(navigateTo.mock.calls[0]![0].url).toBe('/pages/orders/index');
 expect(tab.setData).toHaveBeenLastCalledWith({externalBusy:true});
 navigateTo.mock.calls[0]![0].fail();
 expect(tab.setData).toHaveBeenLastCalledWith({externalBusy:false});
 page.openOrders();
 expect(navigateTo).toHaveBeenCalledTimes(2);
 page.onUnload();
 navigateTo.mock.calls[1]![0].fail();
 expect(tab.setData).toHaveBeenCalledTimes(3);
});

it('wraps long continuous product names and subtitles inside the text half of each shop card',()=>{
 const css=readFileSync('apps/miniprogram/pages/shop/index.wxss','utf8');
 const copy=css.match(/\.shop-product__copy\s*\{([^}]+)\}/)?.[1]??'';
 expect(copy).toContain('width:50%');
 const texts=css.match(/\.shop-product__name,\.shop-product__subtitle\s*\{([^}]+)\}/)?.[1]??'';
 for(const rule of ['max-width:100%','white-space:normal','word-break:break-all','overflow-wrap:anywhere'])expect(texts).toContain(rule);
 expect(texts).not.toContain('line-clamp');
});
