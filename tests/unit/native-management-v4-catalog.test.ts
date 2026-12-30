// @vitest-environment jsdom
import {createRequire} from "node:module";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {nativePageComponents,nativePageTemplate} from "../helpers/native-page-template";

const mock=vi.hoisted(()=>({request:vi.fn()}));
vi.mock("../../apps/miniprogram/services/api",()=>({request:mock.request,retainMemberSnapshot:()=>false}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>""}));
vi.mock("../../apps/miniprogram/services/commerce-command-store",()=>({commerceContextRevision:()=>1}));
const simulate=createRequire(import.meta.url)("miniprogram-simulate");
const authority={version:1,managementAvailable:true,capabilities:["commerce.product.manage","commerce.qualification.manage","commerce.inventory.manage"]};
const origin="https://api.cisme.cn";
function offer(n:number){
 const id="0"+n,price=[16800,12800,12800,19800,32800,29800,3990][n-1]!;
 const code="aigerong-v4-"+id;
 return {id:code,code,productId:"managed-"+id,price,description:"每单赠洗护体验装",name:"隔离商品"+id,
   sourceKind:"admin",qualificationStatus:"eligible",publicationStatus:"published",currency:"CNY",
   image:origin+"/v1/catalog/aigerong-v4/"+id+"/cover.jpg",inStock:n<7,stockOnHand:n<7?3:0,
   variants:[{code:"AIGERONG_V4_"+id,priceCents:price,label:"合成规格",currency:"CNY",reservedQuantity:0,active:true}]};
}
let page:any,view:any;
beforeEach(()=>{
 vi.resetModules();mock.request.mockReset();
 vi.stubGlobal("getApp",()=>({globalData:{sessionToken:"operator",apiBaseUrl:origin}}));
 vi.stubGlobal("wx",{disableAlertBeforeUnload:vi.fn(),enableAlertBeforeUnload:vi.fn(),navigateTo:vi.fn()});
 vi.stubGlobal("Page",(definition:object)=>{page={...definition,setData(values:object){Object.assign(this.data,values);}};});
});
afterEach(()=>{view?.detach();view=null;page?.onUnload?.();page=null;vi.unstubAllGlobals();});
async function load(item:ReturnType<typeof offer>){
 mock.request.mockResolvedValueOnce(authority).mockResolvedValueOnce(item);
 await import("../../apps/miniprogram/pages/management-product/index");
 page.onLoad({id:item.productId});await page.onShow();
}
function render(){
 view=simulate.render(simulate.load({template:nativePageTemplate("apps/miniprogram/pages/management-product/index.wxml"),
   data:structuredClone(page.data),usingComponents:nativePageComponents(simulate)}));
 view.attach(document.body);return view;
}

it("keeps zero-stock published products distinct from sellable offers in the existing list",async()=>{
 await import("../../apps/miniprogram/pages/management-catalog/index");
 const rows=page.normalize([offer(5),offer(6),offer(7),{...offer(5),image:offer(6).image}]);
 expect(rows[0]).toMatchObject({publicationLabel:"已上架",image:offer(5).image,priceYuan:"¥328.00"});
 expect(rows[1]).toMatchObject({publicationLabel:"已上架",priceYuan:"¥298.00",image:offer(6).image+"?set=2"});
 expect(rows[2]).toMatchObject({publicationLabel:"已上架 · 暂时缺货",priceYuan:"¥39.90"});
 expect(rows[3].image).not.toContain("/06/");
});

it.each([1,2,3,4,5,6,7])("displays the bound images, price and gifts for managed offer %i without mutation controls",async n=>{
 const item=offer(n);await load(item);
 expect(page.data).toMatchObject({loading:false,canProduct:false,canQualify:false,canInventory:false});
 expect(page.data.offerPhotos).toHaveLength(6);
 const revision=n===6?"?set=2":"";
 expect(page.data.offerPhotos[0]).toBe(item.image+revision);
 expect(page.data.offerPhotos[5]).toBe(item.image.replace("cover.jpg","main-05.jpg")+revision);
 const detail=render();
 expect(detail.querySelector(".managed-offer").dom.textContent).toContain(item.description);
 expect(detail.querySelector(".managed-offer__price").dom.textContent).toContain("¥"+(item.price/100).toFixed(2));
 expect(detail.querySelector(".managed-offer__stock").dom.textContent.includes("暂时缺货")).toBe(n>=7);
 expect(detail.dom.querySelector("wx-input")).toBeFalsy();
 expect(detail.dom.querySelectorAll("wx-button")).toHaveLength(1);
 expect(detail.querySelector(".topbar__back")).toBeTruthy();
 page.priceChange({detail:{value:"2.00"}});
 expect(page.data.dirty).toBe(false);
 await page.save();await page.qualify({});await page.publication({});await page.inventory();
 expect(mock.request).toHaveBeenCalledTimes(2);
 page.onHide();
 expect(page.data).toMatchObject({product:null,offerPhotos:[],priceYuan:""});
});

it("does not display a different product's photos or fall back to the editor after a mismatched response",async()=>{
 await load({...offer(6),image:offer(7).image});
 expect(page.data).toMatchObject({product:null,offerPhotos:[],accessPending:true,canProduct:false});
 expect(page.data.error).toContain("不匹配");
});

it("cannot create a second reserved warehouse offering through the ordinary new product form",async()=>{
 mock.request.mockResolvedValueOnce(authority);
 await import("../../apps/miniprogram/pages/management-product/index");
 page.onLoad({});await page.onShow();page.codeChange({detail:{value:"AIGERONG-V4-07"}});await page.save();
 expect(page.data.error).toContain("更换编码");expect(mock.request).toHaveBeenCalledTimes(1);
});
