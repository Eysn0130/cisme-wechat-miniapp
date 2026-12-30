import type {ProductDetailImage,ProductMedia} from './product-details';

// One complete cover + five square slides. Each detail screen keeps its own
// height so deep linking to reviews does not jump as the images arrive.
const heights:Record<string,number[]>={
  "01":[1100,950,930,1250,1000,990,900,900,890,880,990],
  "02":[1100,1000,990,1220,1000,1000,1070,900,890,860,1020],
  "03":[1100,1000,990,1470,1000,1000,1070,900,890,860,1020],
  "04":[1000,1000,1000,1220,1470,1000,1160,1000,900,890,1060],
  "05":[1100,1240,1000,930,1370,1000,1000,1280,1230,890,1240],
  "06":[1100,950,930,1250,1000,990,900,1190,890,880,990],
  "07":[1000,1110,1040,1000,1120,830,870,1080]
};

export function editionMedia(id:string,cover:string,title:string){
  const photo=(kind:string,n:number)=>cover.replace(/cover\.jpg(?=\?|$)/,kind+"-"+String(n).padStart(2,"0")+".jpg");
  const gallery:ProductMedia[]=Array.from({length:6},(_,index)=>({
    src:index?photo("main",index):cover,label:title+(index?"主图 "+index:"封面"),width:1000,height:1000
  }));
  const details:ProductDetailImage[]=heights[id]!.map((height,index)=>({
    src:photo("detail",index+1),label:title+"详情 "+(index+1),width:750,height
  }));
  return {gallery,details};
}
