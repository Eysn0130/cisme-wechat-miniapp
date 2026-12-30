// @vitest-environment jsdom
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
const feedTemplate=readFileSync("apps/miniprogram/templates/community-feed.wxml","utf8")
  .match(/<template name="communityFeed">([\s\S]+?)<\/template>/)![1]!;

it.each([false,true])("fits both very long and very wide covers into bounded, undistorted slots (author %s)",authorPage=>{
  const card=(id:string)=>({id,title:"示例标题",image:"/assets/icons/star-muted.svg",author:"示例",imageKey:id,
    imageRatio:0,...(!authorPage?{imagePhase:"loading"}:{})});
  const feed=simulate.render(simulate.load({template:feedTemplate,usingComponents:nativePageComponents(simulate),data:{
    authorPage,coverRounds:[],epoch:3,feedColumns:[[card("a"),card("c")],[card("b"),card("d")]]
  }}));
  feed.attach(document.body);
  try{
    const slots=()=>feed.querySelectorAll(".feed-card__media").map((n:any)=>n.dom.style.paddingTop);
    expect(slots()).toEqual(authorPage?["113.5%","113.5%","95.7%","113.5%"]:["56.25%","75%","64%","83%"]);
    const pics=()=>feed.querySelectorAll(".feed-card__image").map((n:any)=>n.dom);
    const initial=pics();
    expect(initial).toHaveLength(4);
    feed.setData({"feedColumns[0][0].imageRatio":800,"feedColumns[0][1].imageRatio":25,
      "feedColumns[1][0].imageRatio":100,"feedColumns[1][1].imageRatio":75});
    expect(slots()).toEqual(["133.3333%","56.25%","100%","75%"]);
    pics().forEach((node:any,i:number)=>expect(node).toBe(initial[i]));
    const changed=card("c");
    feed.setData({"feedColumns[0][1]":{...changed,image:"",title:"纯文字"}});
    expect(slots()).toHaveLength(3);
    expect(feed.querySelectorAll(".feed-card__body")).toHaveLength(4);
  }finally{feed.detach();}
});

it("uses the smaller shared radius and aspect-fill for real feed images only",()=>{
  const covers=feedTemplate.match(/<image (?:wx:else )?class="feed-card__image(?: |")[^>]*?mode="[^"]+"/g);
  expect(covers).toHaveLength(3);
  for(const cover of covers!)expect(cover).toContain('mode="aspectFill"');
  expect(feedTemplate).toMatch(/class="feed-card__image-missing"[^>]*mode="aspectFit"/);
  expect(feedTemplate).not.toContain('mode="widthFix"');
  const shared=readFileSync("apps/miniprogram/styles/community-feed.wxss","utf8");
  const page=readFileSync("apps/miniprogram/pages/community/index.wxss","utf8");
  expect(shared).toMatch(/\.feed-card\s*\{[^}]*overflow:hidden;[^}]*border-radius:var\(--cisme-radius-control\)/);
  expect(shared).toMatch(/\.feed-card\.glass\s*\{\s*border:0;/);
  expect(shared).toMatch(/\.feed-card__image\s*\{[^}]*position:absolute;[^}]*width:100%;\s*height:100%/);
  expect(page).toMatch(/\.community-skeleton__card\s*\{[^}]*border-radius:var\(--cisme-radius-control\)/);
});
it("mounts only active cover nodes, keeps each card in place and remounts the failed image without an interactive fallback", () => {
  const item = (id:string,key:string) => ({
    id, title:"护理日记", author:"示例", image:"/assets/icons/star-muted.svg",
    imageRatio:0, imagePhase:"loading",imageKey:key
  });
  const template=nativePageTemplate("apps/miniprogram/pages/community/index.wxml");
  const feed = simulate.render(simulate.load({template,usingComponents:nativePageComponents(simulate),data:{
    mode:"featured",loading:true,motionActive:true,feedReady:true,displayFeedCount:3,
    feedColumns:[[item("a","first"),item("c","")],[item("b","second")]]
  }}));
  feed.attach(document.body);
  try {
    const cards=feed.querySelectorAll(".feed-card").map((r:any)=>r.dom);
    expect(cards).toHaveLength(3);
    expect(feed.querySelectorAll(".feed-card__media")).toHaveLength(3);
    expect(feed.querySelectorAll(".feed-card__image")).toHaveLength(2);
    expect(feed.querySelectorAll(".loading-bone")).toHaveLength(2);
    expect(feed.querySelector(".page-read-loading__indicator")).toBeFalsy();
    expect(feed.querySelector(".community-skeleton")).toBeFalsy();
    feed.setData({"feedColumns[1][0].imageRatio":75,"feedColumns[1][0].imagePhase":"arriving","feedColumns[0][1].imageKey":"third"});
    expect(feed.querySelectorAll(".feed-card__image")).toHaveLength(3);
    expect(feed.querySelectorAll(".feed-card__image--arriving")).toHaveLength(1);
    expect(feed.querySelectorAll(".loading-bone")).toHaveLength(2);
    feed.setData({"feedColumns[0][0].imagePhase":"error","feedColumns[1][0].imagePhase":"ready"});
    expect(feed.querySelectorAll(".feed-card__image")).toHaveLength(2);
    expect(feed.querySelectorAll(".feed-card__image-missing")).toHaveLength(1);
    expect(feed.querySelectorAll(".feed-card__image-retry")).toHaveLength(0);
    expect(feed.querySelectorAll(".loading-bone")).toHaveLength(1);
    feed.setData({"feedColumns[0][0].imagePhase":"loading","feedColumns[0][0].imageKey":"retry"});
    expect(feed.querySelectorAll(".feed-card__image")).toHaveLength(3);
    feed.querySelectorAll(".feed-card").forEach((r:any,i:number)=>expect(r.dom).toBe(cards[i]));
  } finally {feed.detach();}
});
