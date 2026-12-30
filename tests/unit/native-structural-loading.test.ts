// @vitest-environment jsdom
import {readFileSync, readdirSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {createRequire, stripTypeScriptTypes} from "node:module";
import {runInNewContext} from "node:vm";
import {afterEach, describe, expect, it} from "vitest";
import {nativePageComponents, nativePageTemplate} from "../helpers/native-page-template";

const simulate=createRequire(import.meta.url)("miniprogram-simulate");
const root=resolve("apps/miniprogram"), component="components/read-skeleton/index";
const read=(file:string)=>readFileSync(resolve(root,file),"utf8");
const markup=read(component+".wxml"), style=read(component+".wxss");
// miniprogram-simulate's inline parser does not resolve named templates.
// Expand the production fragments recursively, retaining conditions and loops.
function resolveFragments(text:string){
  const templates=new Map<string,string>();
  const entry=text.replace(/<template name="([^"]+)">([\s\S]*?)<\/template>/g,(_,name,body)=>{templates.set(name,body);return "";});
  const expand=(source:string):string=>source.replace(/<template([^>]*?) is="([^"]+)"\s*\/>/g,(_,attrs,name)=>{
    const fragment=templates.get(name);
    if(!fragment)throw Error("missing native template "+name);
    return "<block"+attrs+">"+expand(fragment)+"</block>";
  });
  const result=expand(entry);
  if(result.includes("<template"))throw Error("unresolved native skeleton markup");
  return result;
}
const skeletonTemplate=resolveFragments(markup);
const attached:any[]=[];
function mount(options:any){
  const view=simulate.render(simulate.load(options));
  view.attach(document.body);attached.push(view);
  return view;
}
function definition(low:boolean){
  let value:any;
  runInNewContext(stripTypeScriptTypes(read(component+".ts").replace(/^import .*$/gm,"")),{
    Component:(input:any)=>{value=input;},shouldReduceMotion:()=>low
  });
  return value;
}
function shell(name:string,data:Record<string,unknown>){
  return mount({template:nativePageTemplate(resolve(root,"pages",name,"index.wxml")),usingComponents:nativePageComponents(simulate),data});
}
afterEach(()=>{for(const view of attached.splice(0))if(view.dom?.parentNode)view.detach();document.body.innerHTML="";});

// Verify the actual templates, including the inner product/member/lines templates.
// Counts distinguish a real variant from the generic list fallback.
const shapes:Record<string,Record<string,number>>={
  list:{list:4,chip:4,face:0},brief:{list:2,chip:0},menu:{icon:4,list:4},people:{face:4,list:4},
  person:{face:5,tabs:1,list:4},comments:{face:4,chip:0},points:{balance:1,tabs:1,list:4},
  wallet:{balance:1,tabs:0},promotion:{balance:1,product:3,tabs:1},invite:{balance:1,tabs:0},tickets:{tabs:1,ticket:2},
  calendar:{day:7,week:1,meta:1},chat:{message:3,bubble:3,face:3},media:{image:1,list:0},
  feed:{column:2,cover:4,meta:2},story:{feature:1,face:1,text:3},author:{face:1,text:2,column:2,cover:4,grid:1},
  shop:{"shop-hero":1,"shop-tab":4,"shop-card":3,"shop-set":2},product:{gallery:1,title:2},products:{paper:3,product:3,chip:0},orders:{product:3,chip:3,amount:3},
  detail:{paper:3,product:1,amount:4},checkout:{paper:3,product:1,amount:4},
  form:{field:3,control:3,feature:0},editor:{field:3,control:3,feature:1},line:{inline:1},hint:{inline:1}
};
describe("structural native read states",()=>{
  it.each(Object.keys(shapes))("renders %s without adding actions, data or a second shimmer",shape=>{
    const view=mount({...definition(false),template:skeletonTemplate});
    view.setData({shape});
    expect(view.querySelector(".sk--"+shape)).toBeTruthy();
    expect(view.querySelectorAll(".sk-shine")).toHaveLength(1);
    expect(view.querySelectorAll(".sk-bone").length).toBeGreaterThan(0);
    expect(view.dom.textContent.trim()).toBe("");
    for(const [name,n] of Object.entries(shapes[shape]!))expect(view.querySelectorAll(".sk-"+name),name).toHaveLength(n);
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).not.toMatch(/<(?:button|image|input|textarea|navigator)\b|(?:catch|bind)(?::)?tap=/);
  });

  it.each([true,false])("only animates while visible and motion is allowed (reduced=%s)",low=>{
    const model=definition(low),view=mount({...model,template:skeletonTemplate});
    const still=()=>Boolean(view.querySelector(".sk--still"));
    expect(still()).toBe(low);
    model.pageLifetimes.hide.call(view);expect(still()).toBe(true);
    view.setData({shape:"orders"});expect(still()).toBe(true);
    model.pageLifetimes.show.call(view);expect(still()).toBe(low);
    expect(style).toMatch(/\.sk--still\s*\.sk-shine\s*\{[^}]*display:\s*none/);
    expect(style).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.sk-shine\s*\{[^}]*display:\s*none/);
    expect(style).toMatch(/\.sk-shine\s*\{[^}]*pointer-events:\s*none[^}]*animation:[^}]*--cisme-load-sweep/);
    expect(style).toMatch(/@keyframes sk-slide[\s\S]*translateX\(-100%\)[\s\S]*translateX\(100%\)/);
    expect(style).toContain("var(--cisme-product-thumb");
    expect(style).toMatch(/\.sk--media,\.sk-image\s*\{[^}]*height:100%[^}]*width:100%/);
  });

  it("resolves each host's local registration and restricts loading rings to a deliberate create action",()=>{
    const hosts=new Set<string>(),used=new Set<string>();
    const exceptions:Record<string,RegExp>={
      "community-compose/index.wxml":/wx:if="{{busy && operation === 'creating'}}"[^>]*>\s*<view class="page-read-loading__indicator composer-handoff__spinner"/
    };
    for(const file of readdirSync(resolve(root,"pages"),{recursive:true,encoding:"utf8"}).filter(f=>f.endsWith(".wxml"))){
      const body=read("pages/"+file);
      expect(body,file).not.toMatch(/<loading\b|<icon\b[^>]*type="loading"/);
      const residue=exceptions[file]?body.replace(exceptions[file]!,""):body;
      expect(residue,file).not.toContain("page-read-loading__indicator");
      if(!body.includes("<read-skeleton"))continue;
      hosts.add(dirname(file));
      const config=JSON.parse(read("pages/"+file.replace(/\.wxml$/,".json")));
      const ref=config.usingComponents?.["read-skeleton"];
      expect(typeof ref,file).toBe("string");
      expect(resolve(ref.startsWith("/")?root:dirname(resolve(root,"pages",file)),ref.replace(/^\//,"")),file).toBe(resolve(root,component));
      for(const [tag] of body.matchAll(/<read-skeleton\b[^>]*>/g)){
        const value=tag.match(/shape="([^"]+)"/)?.[1];expect(value,file).toBeTruthy();
        const alternatives=value!.startsWith("{{")?Array.from(value!.matchAll(/[?:]\s*'([a-z]+)'/g),v=>v[1]!):[value!];
        expect(alternatives.length,file).toBeGreaterThan(0);
        for(const shape of alternatives){expect(shapes,file).toHaveProperty(shape);used.add(shape);}
      }
    }
    expect([...used].sort()).toEqual(Object.keys(shapes).sort());
    for(const [host,variant] of Object.entries({
      "community-author":"author","community-post":"story","commission":"wallet","sharing-officer":"promotion",
      "management-orders":"orders","order-detail":"detail","support":"chat","management-support-chat":"chat",
      "records":"calendar","management-support":"people","invite":"invite","management":"menu"
    }))expect(read("pages/"+host+"/index.wxml"),host).toContain('<read-skeleton shape="'+variant+'"');
    for(const host of ["community-author","management-community"]){
      expect(read("pages/"+host+"/index.wxml"),host).toMatch(/wx:if="{{loadingMore}}"[^>]*>\s*<read-skeleton shape="hint"/);
    }
    for(const host of ["community-compose","checkout","checkout/components/reward-checkout","post","management-sharing/components/customer-manager","product","points","records","support","management-support-chat","management-orders","sharing-officer","management-sharing"])expect(hosts.has(host),host).toBe(true);
  });

  it.each([false,true])("chooses the correct points layout for guideMode=%s and drops it on empty, error or retained content",guideMode=>{
    const view=shell("points",{guideMode,points:null,taskRows:[],loading:true,section:"tasks",gifts:[],redemptions:[]});
    const child=view.dom;
    expect(child.querySelector(guideMode?".sk--list":".sk--points")).toBeTruthy();
    view.setData({loading:false});expect(view.dom.querySelector(".sk")).toBeFalsy();
    view.setData({error:"读取失败"});expect(view.dom.querySelector(".sk")).toBeFalsy();
    view.setData({loading:true,error:"",taskRows:[{id:"task-1",title:"护理"}]});
    expect(view.dom.querySelector(".sk")).toBeFalsy();
    view.setData({points:{projectedBalance:0},taskRows:[]});
    expect(view.dom.querySelector(".sk")).toBeFalsy();
  });

  it.each(["support","management-support-chat"])("renders independent loading, preview, missing and retry branches on %s",name=>{
    const card=name==="support"?".support-media":".operator-media";
    const view=shell(name,{loading:true,historyLoaded:false,olderCursor:null,conversation:null,messages:[],presence:{},aftersaleCases:[],orderChoices:[]});
    expect(view.dom.querySelector(".sk--chat")).toBeTruthy();
    const files=[{id:"a",previewPath:"/private/a"},{id:"b",previewPath:"/private/b",previewFailed:true},
      {id:"c",previewPath:"/private/c",localPath:"wxfile://verified.jpg"},{id:"d",previewPath:""}];
    view.setData({conversation:{id:"thread",status:"human_active"},historyLoaded:true,
      messages:[{id:"m1",sequence:1,senderType:"user",kind:"message",attachments:files}]});
    const cells=view.querySelectorAll(card);
    expect(cells).toHaveLength(4);
    expect(view.dom.querySelectorAll(".sk")).toHaveLength(1);
    expect(cells[0].dom.querySelector(".sk--media")).toBeTruthy();
    expect(cells[1].dom.querySelector("wx-image")).toBeTruthy();
    expect(cells[1].dom.textContent).not.toContain("重新加载");
    expect(read("pages/"+name+"/index.wxml")).toContain('disabled="{{!media.localPath}}"');
    expect(cells[2].dom.querySelector("wx-image")).toBeTruthy();
    expect(cells[3].dom.querySelector("wx-image")).toBeTruthy();
    const source=read("pages/"+name+"/index.wxml");
    expect(source).toContain('wx:if="{{media.localPath}}" src="{{media.localPath}}"');
    expect(source).toContain('wx:elif="{{!media.previewPath}}" src="/assets/icons/images-plum.svg"');
    expect(source).not.toContain('src="{{media.previewPath}}"');
    view.setData({"messages[0].attachments[0].previewFailed":true});
    expect(view.dom.querySelector(".sk")).toBeFalsy();
    view.setData({"messages[0].attachments[0].previewFailed":false});
    expect(view.dom.querySelectorAll(".sk")).toHaveLength(1);
    view.setData({"messages[0].attachments[0].localPath":"wxfile://done.jpg"});
    expect(view.dom.querySelector(".sk")).toBeFalsy();
    expect(view.querySelectorAll(card)[0].dom.querySelector("wx-image")).toBeTruthy();
  });
});
