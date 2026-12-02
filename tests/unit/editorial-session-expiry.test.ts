import {beforeEach,describe,expect,it,vi} from "vitest";

// Keep the real API/coordinator/HTTP/page-read layers: synthetic native HTTP
// callbacks below must actually revoke the captured token on a 401.
vi.mock("../../apps/miniprogram/services/layout",()=>({readChromeMetrics:()=>({}),chromeStyle:()=>"",shouldReduceMotion:()=>false,currentChromeStyle:()=>"",motionDuration:()=>0}));
vi.mock("../../apps/miniprogram/services/member-avatar",()=>({clearPreviousAvatarFiles:vi.fn(),defaultMemberAvatar:"local-default",clearMemberAvatarCache:vi.fn(),localMemberAvatar:async()=>"local-default",prepareFeedAuthors:async(items:unknown)=>items,prepareFeedPage:async()=>[]}));
const share=vi.hoisted(()=>({prepare:vi.fn()}));
vi.mock("../../apps/miniprogram/services/share",()=>({attributePendingShare:vi.fn(async()=>{}),prepareShareDetails:share.prepare,prepareShareLink:vi.fn(),registerIncomingShare:vi.fn()}));
const articleId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",authorId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const card={id:articleId,title:"公开精选",excerpt:"公开摘要",authorId,author:"公开作者",avatar:"",coverUrl:null,publishedAt:"2026-10-26T00:00:00Z",likeCount:0,saveCount:0};
const article={...card,version:1,body:"公开正文",media:[],liked:false,saved:false,following:false,isMine:false,interactionsEnabled:true,sourceUrl:null,provenanceLabel:"AI辅助配图"};
const author={author:{id:authorId,name:"公开作者",avatar:"",avatarRevision:null,membershipLabel:"CISME会员",bio:"",bioRevision:null,postCount:1,following:false,isMine:false,canFollow:true,followArticleId:articleId},items:[{...card,kind:"editorial"}],nextCursor:"next"};
let page:any,runtime:any,requests:any[],storage:Map<string,unknown>,expirePath:string|null,holdPath:string|null,held:any[],patches:any[],ugcEnabled:boolean,expireCode:string;
function payload(path:string):unknown {
 if(path===`/v1/editorial/articles/${articleId}`)return article;
 if(path.startsWith(`/v1/editorial/articles/${articleId}/comments?`))return {comments:[{id:"cccccccc-cccc-4ccc-8ccc-cccccccccccc",version:1,body:"只对登录会员展示的评论",status:"published",parentId:null,replyToId:null,replyRootId:"cccccccc-cccc-4ccc-8ccc-cccccccccccc",createdAt:"2026-10-26T00:00:00Z",authorId,authorName:"会员昵称",replyToName:null,isMine:false,likeCount:0,liked:false}],authors:{[authorId]:{name:"会员昵称",avatar:"",avatarRevision:null}},commentCount:1,commentsEnabled:true,commentsPolicyVersion:0,canModerate:false,loadedCount:1,hasMore:false,nextCursor:null,truncated:false,preview:false,asOf:"2026-10-26T00:00:00Z"};
 if(path.startsWith("/v1/community/authors/"))return author;
 if(path.startsWith("/v1/community/featured?"))return {items:[card],nextCursor:"next"};
 if(path==="/v1/capabilities")return {communityPreviewEnabled:false};
 if(path==="/v1/ugc/status")return {publicEnabled:ugcEnabled};
 if(path.startsWith("/v1/me/community/following?"))return {items:[{...card,kind:"editorial"}],nextCursor:"next"};
 if(path.startsWith("/v1/ugc/posts?"))return {items:[card],nextCursor:"next"};
 if(path==="/v1/me/community-access")return {canReview:false};
 if(path==="/v1/me/tasks")return [];
 return {items:[],nextCursor:null};
}
function pathOf(options:any){const url=new URL(options.url);return url.pathname+url.search;}
function deliver(options:any){
 const path=pathOf(options);
 const expired=options.header.Authorization && expirePath && path.startsWith(expirePath);
 options.success({statusCode:expired?401:200,data:expired?{code:expireCode}:payload(path)});
}
async function expectGuestFeatured(){
 await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,mode:"featured",signedIn:false,feedReady:true,formalLoadingMore:false,displayFeedCount:1,error:""}));
 expect(patches.some(p=>p.signedIn===false&&p.feedReady===false&&p.loading===true&&p.error==="")).toBe(true);
 expect(patches.some(p=>p.error?.includes("登录状态已失效"))).toBe(false);
 expect(requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")).at(-1).header.Authorization).toBe("");
}
function releaseHeld(){for(const options of held.splice(0))deliver(options);}
async function mount(route:"post"|"community"|"community-author"){
 (globalThis as any).getCurrentPages=()=>[{route:`pages/${route}/index`,options:{id:route==="community-author"?authorId:articleId,source:"editorial"}}];
 if(route==="post")await import("../../apps/miniprogram/pages/post/index");
 else if(route==="community-author")await import("../../apps/miniprogram/pages/community-author/index");
 else await import("../../apps/miniprogram/pages/community/index");
 page.onLoad?.({id:route==="community-author"?authorId:articleId,source:"editorial"});return page;
}
beforeEach(()=>{
 vi.resetModules();vi.clearAllMocks();requests=[];held=[];patches=[];storage=new Map();expirePath=null;holdPath=null;ugcEnabled=false;expireCode="AUTH_EXPIRED";
 share.prepare.mockReset().mockResolvedValue(null);
 runtime={globalData:{sessionToken:"synthetic-expired-session",privacyRightsToken:"",apiBaseUrl:"https://synthetic.invalid",sessionStorageKey:"synthetic.session"}};
 (globalThis as any).getApp=()=>runtime;
 (globalThis as any).Page=(definition:any)=>{page={...definition,data:structuredClone(definition.data),setData(update:any,callback?:()=>void){patches.push(structuredClone(update));for(const [name,value]of Object.entries(update)){if(name.includes("["))continue;this.data[name]=structuredClone(value);}callback?.();}};};
 (globalThis as any).wx={getStorageSync:(key:string)=>storage.get(key)||"",setStorageSync:vi.fn((key:string,value:unknown)=>storage.set(key,value)),removeStorageSync:vi.fn((key:string)=>storage.delete(key)),getStorageInfoSync:()=>({keys:[...storage.keys()]}),hideShareMenu:vi.fn(),showShareMenu:vi.fn(),navigateTo:vi.fn(),reLaunch:vi.fn(),showToast:vi.fn(),
  request:vi.fn((options:any)=>{requests.push(options);if(holdPath&&pathOf(options).startsWith(holdPath)&&(!pathOf(options).startsWith("/v1/community/featured?")||options.header.Authorization))held.push(options);else queueMicrotask(()=>deliver(options));return {abort:vi.fn(()=>options.fail({code:"REQUEST_ABORTED"}))};})};
});

describe("editorial reads after a real transport session revocation",()=>{
 it("does not let an old environment's session-change error reset the new view",async()=>{
  await mount("community");page.setData({mode:"following"});await page.loadFollowing();holdPath="/v1/me/community/following?";
  const reading=page.loadMoreFollowing();const api=await import("../../apps/miniprogram/services/api");
  runtime.globalData.apiBaseUrl="https://other.invalid";api.setSessionToken("");page.setData({error:"new environment",displayFeedCount:7});const before=patches.length;
  releaseHeld();await reading;expect(patches.slice(before)).toEqual([]);expect(page.data.error).toBe("new environment");
 });
 it.each(["before-pending-read","after-completed-read"])("clears a visible Following projection if share authentication is revoked %s",async stage=>{
  await mount("community");page.setData({mode:"following"});await page.loadFollowing();expect(page.data.displayFeedCount).toBe(1);
  const api=await import("../../apps/miniprogram/services/api");
  share.prepare.mockImplementation(async()=>{await api.request({path:"/v1/shares",method:"POST",data:{}}).catch(()=>{});return null;});
  if(stage==="before-pending-read")holdPath="/v1/me/community/following?";
  const reading=stage==="before-pending-read"?page.loadFollowing():Promise.resolve();
  expirePath="/v1/shares";expireCode="AUTH_REVOKED";await page.prepareCommunityShare();await reading;
  expect(runtime.globalData.sessionToken).toBe("");await expectGuestFeatured();
 });
 it("clears an in-flight public read when another real request revokes its session",async()=>{
  await mount("community");holdPath="/v1/community/featured?";const reading=page.load();
  const api=await import("../../apps/miniprogram/services/api");expirePath="/v1/shares";expireCode="AUTH_REVOKED";
  await api.request({path:"/v1/shares",method:"POST",data:{}}).catch(()=>{});await reading;
  await expectGuestFeatured();
 });
 it("reprojects cold-start Featured when the app rejects the retained session after first paint",async()=>{
  const wx=(globalThis as any).wx;
  wx.getDeviceInfo=()=>({platform:"devtools"});
  wx.getAccountInfoSync=()=>({miniProgram:{envVersion:"develop"}});
  const {miniProgramApiOrigins}=await import("../../apps/miniprogram/release-config");
  const storageKey="cisme.sessionToken.origin."+miniProgramApiOrigins.devtools;
  storage.set(storageKey,"synthetic-cold-member");
  vi.stubGlobal("App",(definition:any)=>{runtime=definition;});
  try{
   await mount("community");
   await import("../../apps/miniprogram/app");
   runtime.onLaunch({query:{}});
   expect(runtime.globalData.sessionToken).toBe("synthetic-cold-member");
   holdPath="/v1/me";runtime.onShow({});
   await vi.waitFor(()=>expect(held).toHaveLength(1));holdPath=null;
   page.onShow();
   await vi.waitFor(()=>expect(page.data).toMatchObject({mode:"featured",signedIn:true,feedReady:true,loading:false,displayFeedCount:1}));
   expirePath="/v1/me";releaseHeld();
   await expectGuestFeatured();
   expect(storage.get(storageKey)).toBe("");
   expect(requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")).map(r=>r.header.Authorization)).toEqual(["Bearer synthetic-cold-member",""]);
   expect(wx.navigateTo).not.toHaveBeenCalled();
  }finally{vi.unstubAllGlobals();}
 });
 it.each(["community","post","community-author"] as const)("recovers a settled %s view when independent member reads reject its session",async(route)=>{
  await mount(route);
  const api=await import("../../apps/miniprogram/services/api");
  const privateReads=["/v1/me","/v1/member-check"].map(path=>{
   holdPath=path;
   return api.request({path,authMode:"optional"}).catch(()=>{});
  });
  expect(held).toHaveLength(2);holdPath=null;
  if(route==="community")page.setData({mode:"following"});
  page.onShow();
  if(route==="community")await vi.waitFor(()=>expect(page.data).toMatchObject({signedIn:true,mode:"following",feedReady:true,loading:false,displayFeedCount:1}));
  if(route==="post")await vi.waitFor(()=>{
   expect(page.data).toMatchObject({item:{id:articleId},commentAuthenticated:true,commentsLoading:false});
   expect(page.data.threads[0].body).toBe("只对登录会员展示的评论");
  });
  if(route==="community-author"){
   await vi.waitFor(()=>expect(page.data).toMatchObject({author:{id:authorId},loading:false}));
   page.setData({author:{...page.data.author,following:true},bioOpen:true,bioDraft:"旧身份的简介"});
  }
  for(const options of held.splice(0))options.success({statusCode:401,data:{code:"AUTH_EXPIRED"}});
  await Promise.all(privateReads);
  expect(runtime.globalData.sessionToken).toBe("");
  if(route==="community"){
   await expectGuestFeatured();
   expect(patches).toContainEqual(expect.objectContaining({signedIn:false,loading:true,displayFeedCount:0,feedColumns:[[],[]]}));
  }
  if(route==="post")await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,item:{id:articleId,body:"公开正文"},commentAuthenticated:false,threads:[],canModerate:false}));
  if(route==="community-author")await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,author:{id:authorId,following:false,isMine:false},bioOpen:false,bioDraft:""}));
  const firstPage=route==="community"?"/v1/community/featured?":route==="post"?`/v1/editorial/articles/${articleId}`:`/v1/community/authors/${authorId}`;
  expect(requests.filter(r=>pathOf(r).startsWith(firstPage)&&!r.header.Authorization)).toHaveLength(1);
  expect(requests.filter(r=>!r.header.Authorization&&/\/comments\?|^\/v1\/me\//.test(pathOf(r)))).toHaveLength(0);
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
 });
 it.each(["hidden","unloaded","replacement","same-token-new-context"])("ignores an independent old 401 while the community view is %s",async(state)=>{
  await mount("community");
  const api=await import("../../apps/miniprogram/services/api");
  holdPath="/v1/me";const bootstrap=api.request({path:holdPath,authMode:"optional"}).catch(()=>{});holdPath=null;
  page.setData({mode:"following"});page.onShow();
  await vi.waitFor(()=>expect(page.data).toMatchObject({mode:"following",loading:false,displayFeedCount:1}));
  if(state==="hidden")page.onHide();
  else if(state==="unloaded")page.onUnload();
  else {
   const original=runtime.globalData.sessionToken;
   api.setSessionToken("next-session");
   if(state==="same-token-new-context")api.setSessionToken(original);
   page.onShow();
   await vi.waitFor(()=>expect(page.data).toMatchObject({mode:"following",loading:false,displayFeedCount:1}));
  }
  const token=runtime.globalData.sessionToken, before=patches.length;
  expirePath="/v1/me";releaseHeld();await bootstrap;
  expect(patches.slice(before)).toEqual([]);
  expect(requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")&&!r.header.Authorization)).toHaveLength(0);
  if(state==="hidden"){
   expect(runtime.globalData.sessionToken).toBe("");
   holdPath="/v1/capabilities";page.onShow();
   await vi.waitFor(()=>expect(page.data).toMatchObject({mode:"featured",signedIn:false,loading:false,displayFeedCount:1}));
   releaseHeld();
  }else if(state!=="unloaded")expect(runtime.globalData.sessionToken).toBe(token);
 });
 it.each(["account","environment","hidden"])("does not let a late share result clear a different %s view",async change=>{
  await mount("community");page.setData({mode:"following"});await page.loadFollowing();let finish!:(value:null)=>void;
  share.prepare.mockReturnValue(new Promise(resolve=>{finish=resolve;}));const sharing=page.prepareCommunityShare();
  if(change==="account")runtime.globalData.sessionToken="another-member";
  else if(change==="environment"){runtime.globalData.sessionToken="";runtime.globalData.apiBaseUrl="https://other.invalid";}
  else{page.onHide();runtime.globalData.sessionToken="";}
  const before=patches.length;finish(null);await sharing;expect(patches.slice(before)).toEqual([]);
 });
 it.each(["AUTH_EXPIRED","AUTH_REVOKED"])("clears Following refresh/pagination and recommendation pagination after real %s",async code=>{
  await mount("community");ugcEnabled=true;await page.load();page.setData({mode:"following"});await page.loadFollowing();
  expect(page.data.displayFeedCount).toBe(1);expireCode=code;expirePath="/v1/me/community/following?";
  await page.loadFollowing();
  expect(runtime.globalData.sessionToken).toBe("");await expectGuestFeatured();
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
  const api=await import("../../apps/miniprogram/services/api");api.setSessionToken("next-session");expirePath=null;page.setData({mode:"following"});await page.loadFollowing();
  expirePath="/v1/me/community/following?";await page.loadMoreFollowing();
  await expectGuestFeatured();
  api.setSessionToken("third-session");expirePath=null;page.setData({mode:"recommend"});await page.load();expect(page.data.displayFeedCount).toBe(1);
  expirePath="/v1/ugc/posts?";await page.onReachBottom();
  await expectGuestFeatured();
 });
 it.each(["like","follow"] as const)("clears private comments when an explicit article %s action detects session expiry",async(action)=>{
  await mount("post");await page.load();await vi.waitFor(()=>expect(page.data.commentsLoading).toBe(false));
  expect(page.data.threads).toHaveLength(1);
  expirePath=`/v1/editorial/articles/${articleId}/${action==="like"?"reaction":"follow"}`;
  if(action==="like")await page.toggleLike();else await page.toggleFollow();
  expect(runtime.globalData.sessionToken).toBe("");
  expect(page.data).toMatchObject({threads:[],editorialCommentItems:[],commentAuthenticated:false,canModerate:false});
  await vi.waitFor(()=>expect(page.data.item).toMatchObject({id:articleId,body:"公开正文"}));
 });
 it("locks only comments on actual comment HTTP401, preserves public text and logs in only from the explicit wall action",async()=>{
  await mount("post");await page.load();await vi.waitFor(()=>expect(page.data.commentsLoading).toBe(false));
  expect(page.data.threads[0].body).toBe("只对登录会员展示的评论");
  expirePath=`/v1/editorial/articles/${articleId}/comments`;await page.loadEditorialComments();
  expect(runtime.globalData.sessionToken).toBe("");await vi.waitFor(()=>expect(page.data.item).toMatchObject({id:articleId,body:"公开正文"}));
  expect(page.data).toMatchObject({threads:[],editorialCommentItems:[],commentAuthenticated:false,canModerate:false,commentsLoading:false,commentCursor:null,commentHasMore:false});
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
  const count=requests.length;await page.loadEditorialComments();expect(requests).toHaveLength(count);
  page.loginToViewComments();expect((globalThis as any).wx.navigateTo).toHaveBeenCalledOnce();
  expect(storage.get("cisme.authReturnUrl")).toBe(`/pages/post/index?id=${articleId}&source=editorial`);
 });
 it.each(["post","community-author"] as const)("clears %s private state and automatically reads as a guest after HTTP401",async(route)=>{
  await mount(route);expirePath=route==="post"?`/v1/editorial/articles/${articleId}`:`/v1/community/authors/${authorId}`;
  Object.assign(page.data,route==="post"?{following:true,social:{liked:true,saved:true},draft:"old private draft"}:{author:{following:true,isMine:true},articleContextId:articleId,busy:true});
  await page.load();
  expect(requests[0].header.Authorization).toBe("Bearer synthetic-expired-session");expect(runtime.globalData.sessionToken).toBe("");expect(storage.get("synthetic.session")).toBe("");
  await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,error:""}));
  expect(requests.filter(r=>pathOf(r).startsWith(expirePath!)).map(r=>r.header.Authorization)).toEqual(["Bearer synthetic-expired-session",""]);
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
  if(route==="post")expect(page.data).toMatchObject({item:{id:articleId},commentAuthenticated:false,threads:[],draft:"",following:false,social:{liked:false,saved:false}});
  else expect(page.data).toMatchObject({author:{id:authorId,isMine:false},bioDraft:"",busy:false,loadingMore:false});
 });
 it.each(["editorial-before-capabilities","access-after-capabilities","editorial-at-aggregate"])("settles Community when expiry occurs at %s",async(stage)=>{
  await mount("community");Object.assign(page.data,{signedIn:true,follows:["old-private-follow"],profileReviewQueue:[{private:true}],displayFeedCount:1});
  expirePath=stage.startsWith("access")?"/v1/me/community-access":"/v1/community/featured?";
  if(stage.includes("before-capabilities"))holdPath="/v1/capabilities";else if(stage==="editorial-at-aggregate")holdPath="/v1/community/featured?";
  const reading=page.load();
  if(holdPath==="/v1/capabilities"){await vi.waitFor(()=>expect(runtime.globalData.sessionToken).toBe(""));releaseHeld();}
  else if(holdPath){await vi.waitFor(()=>expect(requests.some(r=>pathOf(r)==="/v1/me/community-access")).toBe(true));releaseHeld();}
  await reading;expect(runtime.globalData.sessionToken).toBe("");await expectGuestFeatured();
  expect(page.data).toMatchObject({canReview:false,follows:[],profileReviewQueue:[]});
  const anonymous=requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")&&!r.header.Authorization);
  expect(anonymous).toHaveLength(1);
 });
 it.each(["community","community-author"] as const)("clears %s pagination busy and actor-specific projection on HTTP401",async(route)=>{
  await mount(route);await page.load();expirePath=route==="community"?"/v1/community/featured?":"/v1/community/authors/";
  await page.onReachBottom();expect(runtime.globalData.sessionToken).toBe("");
  if(route==="community")await expectGuestFeatured();
  else await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,loadingMore:false,author:{id:authorId,isMine:false},error:""}));
  expect(pathOf(requests.filter(r=>pathOf(r).startsWith(expirePath!)).at(-1))).not.toContain("cursor=");
 });
 it.each(["post","community-author","community"] as const)("does not recover a hidden %s view when an old transport subsequently expires",async(route)=>{
  await mount(route);holdPath=route==="post"?`/v1/editorial/articles/${articleId}`:route==="community-author"?"/v1/community/authors/":"/v1/community/featured?";
  const reading=page.load();page.onHide();const before=patches.length;expirePath=holdPath;releaseHeld();await reading;
  expect(patches.slice(before)).toEqual([]);expect(page.data.error).not.toContain("登录状态已失效");
 });
 it.each(["post","community-author","community"] as const)("does not let %s old HTTP401 overwrite a different nonempty session",async(route)=>{
  await mount(route);holdPath=route==="post"?`/v1/editorial/articles/${articleId}`:route==="community-author"?"/v1/community/authors/":"/v1/community/featured?";
  const reading=page.load();const api=await import("../../apps/miniprogram/services/api");api.setSessionToken("synthetic-different-session");const before=patches.length;
  expirePath=holdPath;releaseHeld();await reading;expect(runtime.globalData.sessionToken).toBe("synthetic-different-session");expect(patches.slice(before)).toEqual([]);expect(page.data.error).not.toContain("登录状态已失效");
 });
 it("ends the skeleton on a guest rejection without retrying an anonymous 401",async()=>{
  await mount("community");expirePath="/v1/community/featured?";
  const nativeRequest=(globalThis as any).wx.request;
  const normal=nativeRequest.getMockImplementation();
  nativeRequest.mockImplementation((options:any)=>{
   if(options.header.Authorization||!pathOf(options).startsWith(expirePath!))return normal(options);
   requests.push(options);
   queueMicrotask(()=>options.success({statusCode:401,data:{code:"AUTH_REQUIRED"}}));
   return {abort:vi.fn()};
  });
  page.onShow();
  await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,displayFeedCount:0,feedReady:false,error:"精选内容暂时无法加载，请重试。"}));
  expect(requests.filter(r=>pathOf(r).startsWith(expirePath!))).toHaveLength(2);
  expect((globalThis as any).wx.navigateTo).not.toHaveBeenCalled();
 });
 it.each(["reconnect","hidden","unloaded"])("handles network restoration after an offline Featured read while %s",async(stage)=>{
  await mount("community");runtime.globalData.sessionToken="";
  const wx=(globalThis as any).wx;
  wx.onNetworkStatusChange=vi.fn();wx.offNetworkStatusChange=vi.fn();
  const normal=wx.request.getMockImplementation();
  let offline=true;
  wx.request.mockImplementation((options:any)=>{
   if(!offline||!pathOf(options).startsWith("/v1/community/featured?"))return normal(options);
   requests.push(options);queueMicrotask(()=>options.fail({errMsg:"request:fail network unavailable"}));return {abort:vi.fn()};
  });
  page.onShow();
  await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,feedReady:false,error:"精选内容暂时无法加载，请重试。"}));
  expect(wx.onNetworkStatusChange).toHaveBeenCalledTimes(1);
  const notify=wx.onNetworkStatusChange.mock.calls[0][0];
  const reads=()=>requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")).length;
  expect(reads()).toBe(2);
  if(stage==="hidden")page.onHide();
  if(stage==="unloaded")page.onUnload();
  offline=false;notify({isConnected:false});expect(reads()).toBe(2);
  notify({isConnected:true});notify({isConnected:true});
  if(stage==="reconnect")await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,error:"",displayFeedCount:1}));
  expect(reads()).toBe(stage==="reconnect"?3:2);
  expect(wx.offNetworkStatusChange).toHaveBeenCalledWith(notify);
 });
 it("handles reconnection before the last transport failure and keeps a valid member session",async()=>{
  await mount("community");
  const wx=(globalThis as any).wx;
  wx.onNetworkStatusChange=vi.fn();wx.offNetworkStatusChange=vi.fn();wx.getNetworkType=vi.fn();
  holdPath="/v1/community/featured?";
  const reading=page.load();
  expect(held).toHaveLength(1);
  const fail=()=>held.shift().fail({errMsg:"request:fail network unavailable"});
  fail();await vi.waitFor(()=>expect(held).toHaveLength(1));
  const notify=wx.onNetworkStatusChange.mock.calls[0]?.[0];
  notify?.({isConnected:false});notify?.({isConnected:true});notify?.({isConnected:true});
  wx.getNetworkType.mock.calls[0]?.[0].success({networkType:"none"});
  expect(held).toHaveLength(1);
  holdPath=null;fail();await reading;
  await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,feedReady:true,displayFeedCount:1,error:""}));
  const token=runtime.globalData.sessionToken;
  expect(token).toBe("synthetic-expired-session");
  expect(requests.filter(r=>pathOf(r).startsWith("/v1/community/featured?")).map(r=>r.header.Authorization)).toEqual(Array(3).fill(`Bearer ${token}`));
  expect(patches.some(p=>p.error==="精选内容暂时无法加载，请重试。")).toBe(false);
  expect(wx.offNetworkStatusChange).toHaveBeenCalledWith(notify);
 });
 it("leaves a retry button when the automatic reconnect read also fails",async()=>{
  await mount("community");
  const wx=(globalThis as any).wx;
  wx.onNetworkStatusChange=vi.fn();wx.offNetworkStatusChange=vi.fn();
  holdPath="/v1/community/featured?";void page.load();
  const fail=()=>held.shift().fail({errMsg:"request:fail DNS resolve host"});
  fail();await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,error:"精选内容暂时无法加载，请重试。"}));
  const notify=wx.onNetworkStatusChange.mock.calls[0][0];
  notify({isConnected:false});notify({isConnected:true});
  expect(held).toHaveLength(1);fail();await vi.waitFor(()=>expect(page.data).toMatchObject({loading:false,error:"精选内容暂时无法加载，请重试。"}));
  notify({isConnected:true});
  expect(held).toHaveLength(0);
  expect(wx.onNetworkStatusChange).toHaveBeenCalledOnce();
 });
 it("never retries a private own-profile request as a guest",async()=>{
  await mount("community-author");page.setData({mine:true});
  const {confirmMemberEntry}=await import("../../apps/miniprogram/services/member-entry");
  confirmMemberEntry(runtime.globalData.sessionToken);
  expirePath="/v1/me/community-profile";await page.load();
  expect(page.data).toMatchObject({author:null,loading:false,error:"请登录后查看我的社区。"});
  expect(requests.filter(r=>pathOf(r).startsWith(expirePath!)).map(r=>r.header.Authorization)).toEqual(["Bearer synthetic-expired-session"]);
 });
 it("only recognizes a server-rejected credential in the same environment",async()=>{
  const api=await import("../../apps/miniprogram/services/api");
  const token=runtime.globalData.sessionToken;
  expect(api.wasSessionRejected(token)).toBe(false);
  expirePath="/v1/shares";await api.request({path:expirePath,method:"POST",authMode:"optional"}).catch(()=>{});
  expect(api.wasSessionRejected(token)).toBe(true);
  expect(api.wasSessionRejected("")).toBe(false);
  runtime.globalData.apiBaseUrl="https://other.invalid";expect(api.wasSessionRejected(token)).toBe(false);
  runtime.globalData.apiBaseUrl="https://synthetic.invalid";api.setSessionToken("new");expect(api.wasSessionRejected(token)).toBe(false);
 });
});
