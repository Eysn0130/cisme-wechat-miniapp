import {readFileSync} from "node:fs";
import {expect,it} from "vitest";
import {inspectMiniProgramPackage} from "../../scripts/miniprogram-package-lib";

it("keeps native next-page code preloads within the shared source-package budget",async()=>{
  const app=JSON.parse(readFileSync("apps/miniprogram/app.json","utf8"));
  const inspection=await inspectMiniProgramPackage();
  const roots=new Set<string>(app.subPackages.map((pack:any)=>pack.root));
  const routes=new Set(inspection.routes), groups=new Map<string,Set<string>>();
  for(const [route,rule]of Object.entries(app.preloadRule) as Array<[string,{network:string;packages:string[]}]>){
    expect(routes.has(route),route).toBe(true);
    expect(["all","wifi"]).toContain(rule.network);
    expect(rule.packages.length,route).toBeGreaterThan(0);
    expect(new Set(rule.packages).size,route).toBe(rule.packages.length);
    const source=[...roots].find(root=>route.startsWith(root+"/"))??"main";
    const targets=groups.get(source)??new Set<string>();groups.set(source,targets);
    for(const target of rule.packages){
      expect(roots.has(target),target).toBe(true);expect(target).not.toBe(source);
      expect(target,route).toMatch(/^pages\//);
      expect(["pages/task","pages/submit","pages/progress"]).not.toContain(target);
      // Large galleries must not silently consume mobile data during a tab visit.
      if(inspection.actual.subpackageBytes[target]!>400*1024)expect(rule.network).toBe("wifi");
      targets.add(target);
    }
    // Keep a single cellular trigger light even when several small packages are combined.
    if(rule.network==="all"){
      const bytes=rule.packages.reduce((sum,root)=>sum+inspection.actual.subpackageBytes[root]!,0);
      expect(bytes,route).toBeLessThanOrEqual(400*1024);
    }
  }
  // WeChat's 2 MB budget is the UNION for all trigger pages in the same package.
  for(const [source,targets]of groups){
    const bytes=[...targets].reduce((sum,root)=>sum+inspection.actual.subpackageBytes[root]!,0);
    expect(bytes,source).toBeLessThanOrEqual(2*1024*1024);
  }
});

it("warms the actual high-frequency next screens without requiring Wi-Fi for small hops",()=>{
  const {preloadRule,window}=JSON.parse(readFileSync("apps/miniprogram/app.json","utf8"));
  expect(window.handleWebviewPreload).toBe("auto");
  const expectTargets=(source:string,network:"all"|"wifi",...targets:string[])=>{
    const rule=preloadRule[`pages/${source}/index`];
    expect(rule?.network,source).toBe(network);
    expect(rule.packages,source).toEqual(expect.arrayContaining(targets.map(name=>"pages/"+name)));
  };
  expectTargets("home","wifi","records");
  expectTargets("shop","wifi","product");
  expectTargets("account","all","legal");
  expectTargets("community","all","post","points");
  expectTargets("post","all","community-author");
  expectTargets("community-author","all","post","community-activity");
  expectTargets("profile","all","orders","points","community-author","management");
  expectTargets("points","all","settings","invite");
  expectTargets("settings","all","legal","privacy-rights");
  expectTargets("sharing-officer","all","commission");
  expectTargets("product","all","checkout","support");
  expectTargets("checkout","all","settings","order-detail");
  expectTargets("orders","all","order-detail");
  expectTargets("order-detail","all","support","aftersale");
  expectTargets("management","wifi","management-rewards","management-sharing","management-orders");
  expectTargets("management-orders","all","management-order-detail","management-fulfillment","aftersale");
  expectTargets("management-support","all","management-support-chat");
  expectTargets("management-members","wifi","management-member","management-order-detail","management-sharing");
});
