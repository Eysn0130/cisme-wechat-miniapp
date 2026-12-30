import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
const read=(path:string)=>readFileSync('apps/miniprogram/'+path,'utf8');
const markup=read('templates/fulfillment-policy.wxml');
const style=read('styles/fulfillment-policy.wxss');
it('keeps the shipping deadline in the disclosure, off the price row and order heading',()=>{
  const product=read('pages/product/index.wxml'),checkout=read('pages/checkout/index.wxml');
  expect(product+checkout+markup).not.toMatch(/云仓发货|付款后30天内发货|收货后到账|product-shipping/);
  expect(markup).toMatch(/class="freight-clip">\s*<view class="delivery-terms">\s*<text class="delivery-line">支付成功后 {{policy.dispatchWithinHoursAfterPaid===72\?'72 小时':'30 天'}}内发货/);
  expect(markup).toMatch(/class="delivery-head">\s*<text>配送与售后<\/text>\s*<\/view>/);
  expect(markup).toContain('{{policy.dispatchPromise}}');
});
it('keeps the same tappable service row in both states and only expands its contents',()=>{
  expect(markup).toContain('aria-expanded="{{open}}"');
  expect(markup).toContain('aria-hidden="{{!open}}"');
  expect(markup).not.toContain('wx:if="{{open}}"');
  expect(markup).toContain("{{policy?'freight-strip--order':''}}");
  expect(style).toContain('.freight-strip--order{padding:20rpx 0 0}');
  expect(style).toMatch(/\.freight-fold\{[^}]*grid-template-rows:0fr[^}]*transition:grid-template-rows var\(--cisme-motion-sheet/);
  expect(style).toContain('.freight-fold--open{grid-template-rows:1fr}');
  expect(style).toContain('.freight-clip{min-height:0;overflow:hidden}');
  expect(style).not.toMatch(/transition:\s*all\b/);
});
it.each(['product','checkout','order-detail'])('toggles %s delivery details without a competing page scroll',name=>{
  const handler=read('pages/'+name+'/index.ts').split('toggleFulfillment(){')[1]?.split('\n  },')[0]?.split('},\n')[0];
  expect(handler).toContain('this.setData({fulfillmentOpen:!this.data.fulfillmentOpen})');
  expect(handler).not.toMatch(/pageScrollTo|revealFreight|setTimeout/);
});
