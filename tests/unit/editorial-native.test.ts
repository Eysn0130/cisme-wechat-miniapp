import { beforeEach, describe, expect, it, vi } from "vitest";
import {defaultEditorialPublisherName,defaultEditorialPublisherAvatar,officialEditorialPublisherId} from '../../apps/miniprogram/services/editorial-publisher';

const mocks=vi.hoisted(()=>({request:vi.fn(),resume:vi.fn(),renew:vi.fn(),token:"",share:vi.fn(),incoming:vi.fn(),prepare:vi.fn()}));
vi.mock("../../apps/miniprogram/services/api",async(importOriginal)=>({requireGuestCommunityAccess:(await importOriginal<any>()).requireGuestCommunityAccess,wasSessionRejected:(await importOriginal<any>()).wasSessionRejected,request:mocks.request,resumeAuthentication:mocks.resume,requireMemberAccess:(url:string)=>{if(mocks.token)return true;mocks.resume(url);return false;},beginLegalRenewal:mocks.renew,clearAuthenticationRedirectSuppression:vi.fn()}));
// Comment transport has its own actual-Page and real-HTTP suites. These
// media/article tests isolate that independent read with its valid empty DTO.
vi.mock("../../apps/miniprogram/services/page-requests",()=>({pageRead:(_page:unknown,options:{path:string})=>
 /\/editorial\/articles\/[^/]+\/comments\?/.test(options.path)?Promise.resolve({comments:[],authors:{},commentCount:0,commentsEnabled:true,commentsPolicyVersion:0,canModerate:false,loadedCount:0,hasMore:false,nextCursor:null,truncated:false,preview:false,asOf:"2026-10-28T00:00:00Z"}):mocks.request(options),cancelPageReads:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>"",motionDuration:()=>0}));
vi.mock("../../apps/miniprogram/services/share",()=>({prepareShareDetails:mocks.prepare,prepareShareLink:mocks.share,registerIncomingShare:mocks.incoming}));
const articleId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",authorId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",secondId="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const mediaPath=`/v1/editorial/media/${articleId}/${"d".repeat(64)}`;
const card=(id=articleId)=>({id,title:"经授权的精选标题",excerpt:"来源清楚的摘要",authorId,author:"公开作者名",avatar:"",coverUrl:mediaPath,publishedAt:"2026-10-26T09:00:00Z",likeCount:0,saveCount:0});
const article=()=>({...card(),version:1,body:"第一段正文\n第二段正文",media:[{id:"d".repeat(64),url:mediaPath}],liked:false,saved:false,following:false,isMine:false,interactionsEnabled:true,sourceUrl:"https://example.org/original",provenanceLabel:"作者授权发布"});
const authorPage=()=>({author:{id:authorId,name:"公开作者名",avatar:"",avatarRevision:null,membershipLabel:"CISME会员",bio:"",bioRevision:null,postCount:1,following:false,isMine:false,canFollow:true,followArticleId:articleId},items:[{...card(),kind:"editorial"}],nextCursor:null});
const delayed=()=>{let resolve!:(value:any)=>void,reject!:(value:any)=>void;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
let page:any;
function patch(target:any,key:string,value:any){const parts=key.replace(/\[(\d+)\]/g,".$1").split(".");let current=target;for(const [i,name] of parts.entries()){if(i===parts.length-1)current[name]=structuredClone(value);else current=current[name!]??=(/^\d+$/.test(parts[i+1]!)?[]:{});}}
async function mount(name:"post"|"community"|"community-author",query:Record<string,string>={}){
 if(name==="post")await import("../../apps/miniprogram/pages/post/index");
 else if(name==="community")await import("../../apps/miniprogram/pages/community/index");
 else await import("../../apps/miniprogram/pages/community-author/index");
 if(page.onLoad)page.onLoad(query);
 return page;
}
beforeEach(()=>{
 vi.resetModules();mocks.request.mockReset();mocks.resume.mockReset();mocks.renew.mockReset();mocks.share.mockReset();mocks.incoming.mockReset();mocks.prepare.mockReset().mockResolvedValue(null);mocks.token="";
 (globalThis as any).getApp=()=>({globalData:{sessionToken:mocks.token,apiBaseUrl:"https://synthetic.invalid"}});
 (globalThis as any).Page=(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(updates:any,callback?:()=>void){for(const [key,value]of Object.entries(updates))patch(this.data,key,value);callback?.();}};};
 (globalThis as any).wx={hideShareMenu:vi.fn(),showShareMenu:vi.fn(),showToast:vi.fn(),navigateTo:vi.fn(),navigateBack:vi.fn(),switchTab:vi.fn(),setClipboardData:vi.fn(),getStorageSync:vi.fn(),pageScrollTo:vi.fn()};
});
const imageEvent=(src=page.data.media[0],identity=page.data.imageEventId,index=0)=>({currentTarget:{dataset:{src,imageIdentity:identity,index,round:page.data.mediaRounds[index]??0}},detail:{width:750,height:1000}});
function exhaustMedia(){
 vi.useFakeTimers();
 try{
  const start=mocks.request.mock.calls.length,first=imageEvent();
  page.mediaFailed(first);vi.advanceTimersByTime(599);expect(page.data.mediaRounds).toEqual([]);
  vi.advanceTimersByTime(1);expect(page.data.mediaRounds[0]).toBe(1);page.mediaFailed(first);vi.advanceTimersByTime(3000);
  expect(page.data.mediaRounds[0]).toBe(1);page.mediaFailed(imageEvent());vi.advanceTimersByTime(1800);
  page.mediaFailed(imageEvent());vi.advanceTimersByTime(5000);expect(page.data.mediaRounds[0]).toBe(2);
  expect(mocks.request.mock.calls).toHaveLength(start);
 }finally{vi.useRealTimers();}
}


it("keeps the community share menu hidden until the officer link is ready",async()=>{
 const prepared=delayed();mocks.token="member-session";mocks.prepare.mockReturnValue(prepared.promise);
 await mount("community");
 const ready=page.prepareCommunityShare();
 expect((globalThis as any).wx.hideShareMenu).toHaveBeenCalled();
 expect((globalThis as any).wx.showShareMenu).not.toHaveBeenCalled();
 prepared.resolve({shareId:"a".repeat(32),officerShareId:"b".repeat(32)});await ready;
 expect((globalThis as any).wx.showShareMenu).toHaveBeenCalled();
 expect(page.onShareAppMessage().path).toBe("/pages/community/index?share_id="+"a".repeat(32)+"&officer_share="+"b".repeat(32));
 expect(page.onShareTimeline().query).toContain("officer_share="+"b".repeat(32));
 mocks.token="replaced-session";
 expect(page.onShareAppMessage().path).toBe("/pages/community/index");
});

describe("published editorial native contracts",()=>{
 it.each(['community','post','community-author'] as const)('shows the brand portrait on %s while preserving the real article and author relationships',async(name)=>{
  if(name==='community')mocks.request.mockImplementation(({path}:any)=>{
   if(path==='/v1/community/featured?limit=20')return Promise.resolve({items:[{...card(),author:defaultEditorialPublisherName,authorId:officialEditorialPublisherId}],nextCursor:null});
   if(path==='/v1/capabilities')return Promise.resolve({communityPreviewEnabled:false});
   if(path==='/v1/ugc/status')return Promise.resolve({publicEnabled:false});
   return Promise.reject({status:403});
  });
  else if(name==='post')mocks.request.mockResolvedValueOnce({...article(),author:defaultEditorialPublisherName,authorId:officialEditorialPublisherId,following:true});
  else mocks.request.mockResolvedValueOnce({...authorPage(),author:{...authorPage().author,name:defaultEditorialPublisherName,id:officialEditorialPublisherId,accountType:'official',following:true},items:[{...card(),kind:'editorial',authorId:officialEditorialPublisherId,author:defaultEditorialPublisherName}]});
  await mount(name,name==='post'?{id:articleId,source:'editorial'}:name==='community-author'?{id:officialEditorialPublisherId,source:'editorial'}:{});await page.load();
  if(name==='community')expect(page.data.feedColumns.flat()).toEqual([expect.objectContaining({id:articleId,kind:'editorial',author:defaultEditorialPublisherName,avatar:defaultEditorialPublisherAvatar})]);
  else if(name==='post')expect(page.data).toMatchObject({authorId:officialEditorialPublisherId,following:true,item:{id:articleId,authorId:officialEditorialPublisherId,author:defaultEditorialPublisherName,avatar:defaultEditorialPublisherAvatar}});
  else expect(page.data).toMatchObject({author:{canFollow:true,followArticleId:articleId,id:officialEditorialPublisherId,name:defaultEditorialPublisherName,accountType:'official',avatar:defaultEditorialPublisherAvatar,following:true}});
  expect(mocks.request.mock.calls.every(([input])=>input.method===undefined)).toBe(true);
 });
 it.each([["generated","AI生成"],["not_declared",""]] as const)("uses the stored selected-media AI flag %s for its short label",async(aiUsage,label)=>{
  const {editorialAiLabel}=await import("../../apps/miniprogram/services/editorial");
  expect(editorialAiLabel({media:[{id:"d".repeat(64),url:mediaPath,aiUsage}],provenanceLabel:"AI辅助配图"})).toBe(label);
 });
 it("uses optional public reads and required authenticated writes on the independent API",async()=>{
  const api=await import("../../apps/miniprogram/services/editorial");mocks.request.mockResolvedValue({items:[],nextCursor:null});
  await api.publishedEditorialArticles(undefined,"opaque cursor");await api.publishedEditorialArticle(articleId);await api.publishedEditorialAuthor(authorId);
  expect(mocks.request.mock.calls.slice(0,3).map(([x])=>[x.path,x.authMode])).toEqual([["/v1/editorial/articles?limit=20&cursor=opaque%20cursor","optional"],[`/v1/editorial/articles/${articleId}`,"optional"],[`/v1/editorial/authors/${authorId}?limit=20`,"optional"]]);
  mocks.request.mockResolvedValueOnce({kind:"like",active:true,count:1,liked:true,saved:false,likeCount:1,saveCount:0}).mockResolvedValueOnce({authorId,following:true});
  await api.reactToEditorialArticle(articleId,"like",true);await api.followEditorialArticle(articleId,true);
  expect(mocks.request).toHaveBeenNthCalledWith(4,{path:`/v1/editorial/articles/${articleId}/reaction`,method:"PUT",data:{kind:"like",active:true}});
  expect(mocks.request).toHaveBeenNthCalledWith(5,{path:`/v1/editorial/articles/${articleId}/follow`,method:"PUT",data:{active:true}});
 });
 it("only resolves licensed same-origin media paths and never returns a bundled demo",async()=>{
  const api=await import("../../apps/miniprogram/services/editorial");
  expect(api.editorialMediaSrc(mediaPath)).toBe("https://synthetic.invalid"+mediaPath);
  for(const value of ["object/key","https://foreign.invalid/image.jpg","//foreign.invalid/image.jpg",mediaPath+"?token=unexpected","/v1/ugc/media/other"]){expect(api.editorialMediaSrc(value)).toBe("");}
  expect(api.editorialStoriesForRuntime()).toEqual([]);expect(api.editorialStory("brand-scalp-ritual")).toBeNull();
 });
 it("rejects malformed counts and foreign follow identities instead of reporting a saved interaction",async()=>{
  const api=await import("../../apps/miniprogram/services/editorial");
  mocks.request.mockResolvedValueOnce({kind:"like",active:true,count:1,liked:true,saved:false,likeCount:-1,saveCount:0});
  await expect(api.reactToEditorialArticle(articleId,"like",true)).rejects.toThrow("EDITORIAL_REACTION_RESPONSE_INVALID");
  mocks.request.mockResolvedValueOnce({authorId:"brand:cisme",following:true});
  await expect(api.followEditorialArticle(articleId,true)).rejects.toThrow("EDITORIAL_FOLLOW_RESPONSE_INVALID");
 });
 it.each(["brand-scalp-ritual","brand-night-routine","brand-care-journal","brand-roots-check","brand-product-ritual"])("keeps retired %s unavailable even with the new source query",async(id)=>{
  await mount("post",{id,source:"editorial"});await page.load();expect(page.data.item).toBeNull();expect(page.data.errorKind).toBe("missing");expect(mocks.request).not.toHaveBeenCalled();expect(mocks.incoming).not.toHaveBeenCalled();
 });
 it("loads real article fields while keeping comments and legacy source attribution separate",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  expect(mocks.request).toHaveBeenCalledOnce();expect(mocks.request).toHaveBeenCalledWith({path:`/v1/editorial/articles/${articleId}`,authMode:"optional"});
  expect(page.data).toMatchObject({loading:false,editorialSource:true,authorId,socialEnabled:true,media:["https://synthetic.invalid"+mediaPath],item:{kind:"editorial",author:"公开作者名",avatar:'/assets/icons/user-circle-plum.svg',body:"第一段正文\n第二段正文"},social:{likeCount:0,saveCount:0,liked:false,saved:false,comments:[]}});
  expect(page.data.item.readingSegments.map((segment:{text:string})=>segment.text).join("")).toBe(page.data.item.body);
  expect(mocks.incoming).not.toHaveBeenCalled();expect(mocks.share).not.toHaveBeenCalled();expect(page.onShareAppMessage().path).toBe(`/pages/post/index?id=${articleId}&source=editorial`);
 });
 it("selects a share destination for the currently loaded story", async () => {
  mocks.request.mockResolvedValueOnce(article());
  await mount("post", {id:articleId, source:"editorial"});
  await page.load();
  const wx = (globalThis as any).wx;
  const query = `id=${articleId}&source=editorial`;
  const card = {title:article().title,imageUrl:"https://synthetic.invalid"+mediaPath+"?format=jpeg"};
  page.openShareDestinations();
  expect(page.data).toMatchObject({shareOverlay:"destinations", shareReady:true});
  expect(page.onShareAppMessage()).toEqual({...card,path:`/pages/post/index?${query}`});
  expect(page.data.shareOverlay).toBe("");

  page.openShareDestinations();
  page.showTimelineGuide();
  const setup = wx.showShareMenu.mock.lastCall[0];
  expect(setup.menus).toEqual(["shareAppMessage","shareTimeline"]);
  setup.fail();
  expect(page.data.shareOverlay).toBe("destinations");
  expect(wx.showToast).toHaveBeenCalledOnce();
  page.showTimelineGuide();
  wx.showShareMenu.mock.lastCall[0].success();
  expect(page.data.shareOverlay).toBe("timeline-guide");
  expect(page.onShareTimeline()).toEqual({...card,imageUrl:card.imageUrl+"&shape=square",query});
  expect(page.data.shareOverlay).toBe("");
 });
 it("uses the configured image cover, and the poster when sharing a video", async () => {
  const cover=`/v1/editorial/media/${articleId}/${"e".repeat(64)}`;
  mocks.request.mockResolvedValueOnce({...article(),coverUrl:cover,media:[...article().media,{id:"e".repeat(64),url:cover}]});
  await mount("post",{id:articleId,source:"editorial"});await page.load();
  expect(page.onShareAppMessage().imageUrl).toBe("https://synthetic.invalid"+cover+"?format=jpeg");
  mocks.request.mockResolvedValueOnce({...article(),coverUrl:"https://foreign.invalid/image.jpg",media:[{
    id:"d".repeat(64),url:mediaPath,type:"video",mimeType:"video/mp4",width:750,height:1000,durationMs:1000,posterUrl:cover
  }]});
  await page.load();
  expect(page.onShareTimeline().imageUrl).toBe("https://synthetic.invalid"+cover+"?format=jpeg&shape=square");
 });
 it("reads the original article in the WeChat Moments single-page scene", async () => {
  const wx = (globalThis as any).wx;
  wx.getEnterOptionsSync = vi.fn(() => ({scene:1154}));
  mocks.request.mockResolvedValueOnce(article());
  await mount("post", {id:articleId, source:"editorial"});
  const comments = vi.spyOn(page, "loadEditorialComments");
  await page.load();
  expect(page.data).toMatchObject({timelineReading:true, item:{id:articleId, body:article().body}, media:["https://synthetic.invalid"+mediaPath]});
  page.openShareDestinations();
  page.onReachBottom();
  expect(page.data.shareOverlay).toBe("");
  expect(comments).not.toHaveBeenCalled();
  expect(wx.hideShareMenu).not.toHaveBeenCalled();
  expect(wx.showShareMenu).not.toHaveBeenCalled();
 });
 it("returns guests to the same editorial article before like, save, or follow",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();mocks.request.mockClear();
  await page.toggleLike();await page.toggleSave();await page.toggleFollow();
  expect(mocks.request).not.toHaveBeenCalled();expect(mocks.resume.mock.calls).toEqual(Array.from({length:3},()=>[`/pages/post/index?id=${articleId}&source=editorial`]));
 });
 it("only adopts a confirmed reaction, serializes taps, and keeps failed saves unchanged",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const first=page.toggleLike();await page.toggleLike();
  expect(page.data.social.liked).toBe(false);expect(page.data.social.likeCount).toBe(0);expect(mocks.request).toHaveBeenCalledTimes(2);
  pending.resolve({kind:"like",active:true,count:1,liked:true,saved:false,likeCount:1,saveCount:0});await first;
  expect(page.data.social).toMatchObject({liked:true,likeCount:1,saved:false,saveCount:0});
  mocks.request.mockRejectedValueOnce(new Error("offline"));await page.toggleSave();expect(page.data.social.saved).toBe(false);expect(page.data.social.saveCount).toBe(0);expect(page.data.socialBusy).toBe(false);expect(page.data.socialError).toContain("尚未确认");
 });
 it("displays server-owned reaction totals rather than synthesizing an increment",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce({...article(),likeCount:17,saveCount:9});
  await mount("post",{id:articleId,source:"editorial"});await page.load();
  expect(page.data.social).toMatchObject({liked:false,saved:false,likeCount:17,saveCount:9});
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const request=page.toggleLike();
  expect(page.data.social).toMatchObject({liked:false,likeCount:17,saveCount:9});
  pending.resolve({kind:"like",active:true,count:25,liked:true,saved:false,likeCount:25,saveCount:9});await request;
  expect(page.data.social).toMatchObject({liked:true,saved:false,likeCount:25,saveCount:9});
  mocks.request.mockResolvedValueOnce({kind:"save",active:true,count:14,liked:true,saved:true,likeCount:25,saveCount:14});await page.toggleSave();
  expect(page.data.social).toMatchObject({liked:true,saved:true,likeCount:25,saveCount:14});
 });
 it.each(["","member-a"])("opens the member comment section or guest wall without writing or starting authentication for session %j",async(token)=>{
  mocks.token=token;mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  mocks.request.mockClear();mocks.resume.mockClear();mocks.renew.mockClear();const before=structuredClone(page.data.social);
  await page.showComments();
  expect((globalThis as any).wx.showToast).not.toHaveBeenCalled();
  expect(mocks.request).not.toHaveBeenCalled();expect(mocks.resume).not.toHaveBeenCalled();expect(mocks.renew).not.toHaveBeenCalled();
  expect((globalThis as any).wx.pageScrollTo).toHaveBeenCalledWith({selector:"#post-comments",duration:0});expect(page.data.composerFocused).toBe(false);expect(page.data.draft).toBe("");expect(page.data.social).toEqual(before);
 });
 it("does not revive an old operator's reaction or follow result after leaving",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  const reaction=delayed(),follow=delayed();mocks.request.mockReturnValueOnce(reaction.promise).mockReturnValueOnce(follow.promise);
  const one=page.toggleLike(),two=page.toggleFollow();page.onHide();mocks.token="member-b";
  reaction.resolve({kind:"like",active:true,count:99,liked:true,saved:true,likeCount:99,saveCount:99});follow.resolve({authorId,following:true});await Promise.all([one,two]);
  expect(page.data.social).toMatchObject({liked:false,saved:false,likeCount:0,saveCount:0});expect(page.data.following).toBe(false);
 });
 it("routes only the current editorial legal 409 to renewal and leaves reactions unchanged",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  mocks.request.mockRejectedValueOnce({status:409,code:"CURRENT_LEGAL_CONSENT_REQUIRED"});await page.toggleLike();
  expect(mocks.renew).toHaveBeenCalledExactlyOnceWith(`/pages/post/index?id=${articleId}&source=editorial`);expect(page.data.social).toMatchObject({liked:false,likeCount:0});
  mocks.renew.mockClear();mocks.request.mockRejectedValueOnce({status:409,code:"CONCURRENT_OPERATION_RETRY"});await page.toggleSave();expect(mocks.renew).not.toHaveBeenCalled();
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const following=page.toggleFollow();page.onHide();pending.reject({status:409,code:"CURRENT_LEGAL_CONSENT_REQUIRED"});await following;expect(mocks.renew).not.toHaveBeenCalled();
 });
 it("distinguishes a withdrawn article from transport failure and lets the same route retry",async()=>{
  mocks.request.mockRejectedValueOnce({status:404});await mount("post",{id:articleId,source:"editorial"});await page.load();expect(page.data).toMatchObject({loading:false,item:null,errorKind:"missing"});
  mocks.request.mockRejectedValueOnce(new Error("offline"));await page.load();expect(page.data).toMatchObject({loading:false,item:null,errorKind:"load"});
  mocks.request.mockResolvedValueOnce(article());await page.load();expect(page.data.item.id).toBe(articleId);expect(page.data.error).toBe("");
 });
 it("keeps a failed licensed image honest and clears the warning only on a fresh content read",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();
  page.mediaFailed(imageEvent("https://foreign.invalid/old.jpg"));expect(page.data.mediaError).toBe("");
  exhaustMedia();expect(page.data.mediaError).toBe("部分图片暂时无法显示。");expect(page.data.item.id).toBe(articleId);
  page.mediaLoaded(imageEvent());expect(page.data.mediaError).toBe("部分图片暂时无法显示。");
  mocks.request.mockResolvedValueOnce(article());await page.load();expect(page.data.mediaError).toBe("");
 });
 it("ignores a prior image error with the same URL after a new content read",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();const stale=imageEvent();
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const read=page.load();
  expect(page.data.imageEventId).toBe("");page.mediaFailed(stale);expect(page.data.mediaError).toBe("");
  pending.resolve(article());await read;expect(page.data.imageEventId).not.toBe(stale.currentTarget.dataset.imageIdentity);
  page.mediaFailed(stale);expect(page.data.mediaError).toBe("");
  exhaustMedia();expect(page.data.mediaError).toBe("部分图片暂时无法显示。");
 });
 it.each(["onHide","onUnload"])("ignores image load and error callbacks after %s",async(lifecycle)=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();const event=imageEvent();
  page[lifecycle]();const before=structuredClone(page.data);page.mediaFailed(event);page.mediaLoaded(event);expect(page.data).toEqual(before);expect(page.data.mediaError).toBe("");
 });
 it.each(["member-b",""])("rejects an image callback after its owning member-a session becomes %j",async(token)=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();const event=imageEvent();
  mocks.token=token;page.mediaFailed(event);expect(page.data.mediaError).toBe("");
 });
 it("does not apply old-publication image errors when the new version reuses the same URL",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();const old=imageEvent();
  mocks.request.mockResolvedValueOnce({...article(),version:2});await page.load();page.mediaFailed(old);
  expect(page.data.item.version).toBe(2);expect(page.data.mediaError).toBe("");exhaustMedia();expect(page.data.mediaError).toBe("部分图片暂时无法显示。");
 });
 it("checks the current image URL in addition to its read identity after media replacement",async()=>{
  mocks.request.mockResolvedValueOnce(article());await mount("post",{id:articleId,source:"editorial"});await page.load();const oldSrc=page.data.media[0];
  const hash="e".repeat(64);mocks.request.mockResolvedValueOnce({...article(),media:[{id:hash,url:`/v1/editorial/media/${articleId}/${hash}`}]});await page.load();
  expect(page.data.media[0]).not.toBe(oldSrc);page.mediaFailed(imageEvent(oldSrc));expect(page.data.mediaError).toBe("");
  exhaustMedia();expect(page.data.mediaError).toBe("部分图片暂时无法显示。");
 });
 it("shows published featured content while ordinary UGC and preview remain closed",async()=>{
  mocks.request.mockImplementation(({path}:any)=>{
   if(path==="/v1/community/featured?limit=20")return Promise.resolve({items:[card()],nextCursor:null});
   if(path==="/v1/capabilities")return Promise.resolve({communityPreviewEnabled:false});if(path==="/v1/ugc/status")return Promise.resolve({publicEnabled:false});
   return Promise.reject({status:403});
  });
  await mount("community");await page.load();expect(page.data).toMatchObject({mode:"featured",ugcFeedEnabled:false,socialPreviewEnabled:false,loading:false,error:"",displayFeedCount:1});
  expect(page.data.feedColumns.flat()).toEqual([expect.objectContaining({id:articleId,kind:"editorial",author:"公开作者名",avatar:'/assets/icons/user-circle-plum.svg',engagementLabel:"0 赞",image:"https://synthetic.invalid"+mediaPath})]);
  page.openPost({currentTarget:{dataset:{id:articleId}}});expect((globalThis as any).wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/post/index?id=${articleId}&source=editorial`}));
 });
 it.each([["member-session",true,false,true,"写仅自己可见的草稿"],["member-session",true,true,true,"创作护理故事"],["",true,false,true,"写仅自己可见的草稿"],["member-session",false,false,false,"写仅自己可见的草稿"]] as const)("uses the real private-draft capability and current identity for the community entry (%s/%s/%s)",async(token,draftsEnabled,publicEnabled,available,label)=>{
  mocks.token=token;
  mocks.request.mockImplementation(({path}:any)=>Promise.resolve(path==="/v1/ugc/status"?{publicEnabled,draftsEnabled}:path==="/v1/capabilities"?{communityPreviewEnabled:false}:path==="/v1/me/tasks"?[]:{items:[],nextCursor:null,canReview:false}));
  await mount("community");
  const entry=vi.fn();page.getTabBar=()=>({setCommunityPublisherAvailable:entry});
  await page.load();
  expect(page.data).toMatchObject({ugcFeedEnabled:publicEnabled,ugcDraftsEnabled:draftsEnabled});
  expect(entry).toHaveBeenLastCalledWith(available,label);
  expect(mocks.request.mock.calls.every(([input])=>!input.method)).toBe(true);
  if(available){
    page.openPublisher();
    expect(page.data.publishEntryOpen).toBe(Boolean(token));
    if(!token)expect(mocks.resume).toHaveBeenCalledWith("/pages/community/index");
    expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
  }
  page.setData({mode:"review"});page.syncPublisherEntry();expect(entry).toHaveBeenLastCalledWith(false,label);
 });
 it("keeps the creation entry closed when its current capability cannot be confirmed",async()=>{
  mocks.token="member-session";
  mocks.request.mockImplementation(({path}:any)=>path==="/v1/ugc/status"?Promise.reject(new Error("offline")):Promise.resolve(path==="/v1/me/tasks"?[]:{items:[],nextCursor:null,canReview:false}));
  await mount("community");const entry=vi.fn();page.getTabBar=()=>({setCommunityPublisherAvailable:entry});await page.load();
  expect(page.data.ugcDraftsEnabled).toBe(false);expect(entry).toHaveBeenLastCalledWith(false,"写仅自己可见的草稿");
  page.openPublisher();expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
 });
 it("keeps featured empty and error separate and deduplicates real pagination",async()=>{
  mocks.request.mockImplementation(({path}:any)=>Promise.resolve(path==="/v1/community/featured?limit=20"?{items:[],nextCursor:null}:{}));
  await mount("community");await page.load();expect(page.data).toMatchObject({loading:false,error:"",displayFeedCount:0});
  mocks.request.mockImplementation(({path}:any)=>path.startsWith("/v1/editorial/")?Promise.reject(new Error("offline")):Promise.resolve({}));await page.load();expect(page.data.error).toContain("暂时无法加载");
  mocks.request.mockImplementation(({path}:any)=>Promise.resolve(path==="/v1/community/featured?limit=20"?{items:[card()],nextCursor:"next"}:{}));await page.load();
  mocks.request.mockResolvedValueOnce({items:[card(),card(secondId),card(secondId)],nextCursor:null});await page.onReachBottom();
  expect(page.data.feedColumns.flat().map((item:any)=>item.id).sort()).toEqual([articleId,secondId].sort());expect(page.data.editorialNextCursor).toBeNull();
 });
 it("drops a late featured response after the visible session changes",async()=>{
  const pending=delayed();mocks.request.mockImplementation(({path}:any)=>path.startsWith("/v1/editorial/")?pending.promise:Promise.resolve({}));await mount("community");const load=page.load();page.onHide();mocks.token="new-member";pending.resolve({items:[card()],nextCursor:null});await load;
  expect(page.data.feedColumns.flat()).toEqual([]);
 });
 it("loads the independent author page and uses a published article to confirm following",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(authorPage());await mount("community-author",{id:authorId,source:"editorial"});await page.load();
  expect(page.data).toMatchObject({loading:false,author:{canFollow:true,followArticleId:articleId,id:authorId,name:"公开作者名",avatar:'/assets/icons/user-circle-plum.svg',following:false}});
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const follow=page.toggleFollow();expect(page.data.author.following).toBe(false);
  pending.resolve({authorId,following:true});await follow;expect(page.data.author.following).toBe(true);
  page.openPost({currentTarget:{dataset:{id:articleId}}});expect((globalThis as any).wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/post/index?id=${articleId}&source=editorial`}));
 });
 it("retains the editorial author return path for a guest and ignores late author data after hide",async()=>{
  mocks.request.mockResolvedValueOnce(authorPage());await mount("community-author",{id:authorId,source:"editorial"});await page.load();
  await page.toggleFollow();expect(mocks.resume).toHaveBeenCalledWith(`/pages/community-author/index?id=${authorId}`);expect(mocks.request).toHaveBeenCalledOnce();
  const pending=delayed();mocks.request.mockReturnValueOnce(pending.promise);const next=page.load();page.onHide();mocks.token="other-member";
  pending.resolve({...authorPage(),author:{...authorPage().author,following:true}});await next;
  expect(page.data.author.following).toBe(false);
  const recheck=delayed();mocks.request.mockReturnValueOnce(recheck.promise);page.onShow();expect(page.data.author).toBeNull();recheck.resolve(authorPage());await vi.waitFor(()=>expect(page.data.loading).toBe(false));
 });
 it("keeps the unified author return path when a live following action requires current legal consent",async()=>{
  mocks.token="member-a";mocks.request.mockResolvedValueOnce(authorPage());await mount("community-author",{id:authorId,source:"editorial"});await page.load();
  mocks.request.mockRejectedValueOnce({status:409,code:"CURRENT_LEGAL_CONSENT_REQUIRED"});await page.toggleFollow();expect(mocks.renew).toHaveBeenCalledExactlyOnceWith(`/pages/community-author/index?id=${authorId}`);expect(page.data.author.following).toBe(false);
 });
});
