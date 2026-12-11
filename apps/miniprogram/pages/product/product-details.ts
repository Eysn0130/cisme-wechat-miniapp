import type { ProductMedia } from "../../services/commerce-content";

export interface ProductDetailImage extends ProductMedia {
  previewOnly?: boolean;
}

// Source sheets are preserved under docs/design/commerce-20261110/assets/products.
// Each packaged image preserves the full approved sheet at its native aspect ratio.
const moistureDetails: ProductDetailImage[] = [
  {src:"/pages/product/assets/1-5359.jpg",label:"净润小紫瓶配方",width:960,height:1200},
  {src:"/pages/product/assets/1-5360.jpg",label:"柔光强韧护发乳配方",width:960,height:1314},
  {src:"/pages/product/assets/1-5361.jpg",label:"香调",width:960,height:1200},
  {src:"/pages/product/assets/1-5363.jpg",label:"洗护使用方法",width:960,height:1200},
  {src:"/pages/product/assets/1-5362.jpg",label:"试用与退货说明",width:960,height:640},
  {src:"/pages/product/assets/1-5364.jpg",label:"试用与退货说明另一版式",width:960,height:640,previewOnly:true},
];

const essenceDetails: ProductDetailImage[] = [
  {src:"/pages/product/assets/2-5366.jpg",label:"头皮精华产品介绍",width:934,height:1684},
  {src:"/pages/product/assets/2-5368.jpg",label:"精华液、梳齿与质地",width:960,height:960},
  {src:"/pages/product/assets/2-5369.jpg",label:"头皮精华配方亮点",width:960,height:1200},
  {src:"/pages/product/assets/2-5370.jpg",label:"精华液配方与包装展示",width:960,height:1440},
  {src:"/pages/product/assets/2-5367.jpg",label:"梳齿导头使用方法",width:960,height:960},
  {src:"/pages/product/assets/2-5371.jpg",label:"使用答疑",width:960,height:960},
];

export function productDetailImages(code: string): ProductDetailImage[] {
  switch(code){
    case "aigerong-moisture-shampoo-280": return moistureDetails;
    case "aigerong-scalp-repair-essence-100": return essenceDetails;
    default: return [];
  }
}
