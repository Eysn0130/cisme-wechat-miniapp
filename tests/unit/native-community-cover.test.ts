// @vitest-environment jsdom
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { nativePageComponents, nativePageTemplate } from "../helpers/native-page-template";

const simulate = createRequire(import.meta.url)("miniprogram-simulate");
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
