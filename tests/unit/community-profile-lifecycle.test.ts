import {beforeEach,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({token:'synthetic-owner',revision:0,read:vi.fn(),write:vi.fn(),access:vi.fn(),resume:vi.fn(),renew:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',async(importOriginal)=>({requireGuestCommunityAccess:(await importOriginal<any>()).requireGuestCommunityAccess,request:m.write,requireMemberAccess:m.access,resumeAuthentication:m.resume,beginLegalRenewal:m.renew}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({pageRead:(_p:any,options:any)=>m.read(options),cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>m.revision}));
vi.mock('../../apps/miniprogram/services/member-avatar',()=>({localMemberAvatar:async()=>'/synthetic-avatar'}));
const authorId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',postId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const officialId='fe841ebb-1db1-57de-988b-4ff1534f23e6';
const response=(mine=true,kind='formal')=>({author:{id:authorId,name:'合成会员',avatar:'',avatarRevision:null,membershipLabel:'CISME会员',bio:'已保存的合成简介',bioRevision:mine?2:null,postCount:1,following:false,isMine:mine,canFollow:true,followArticleId:kind==='editorial'?postId:null},items:[{id:postId,authorId,kind,title:'自己的合成故事',author:'合成会员',avatar:'',coverUrl:null}],nextCursor:null});
const ownerPath='/v1/me/community-profile?limit=20&includeHidden=1';
const hiddenId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const coverId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const coverPath=`/v1/me/ugc/posts/${hiddenId}/media/${coverId}/preview-url`;
const mixedProfile=(nextCursor:string|null=null)=>{
 const profile=response();
 return {...profile,nextCursor,items:[...profile.items,{
  ...profile.items[0]!,id:hiddenId,title:'原公开作品',hidden:true,hiddenCoverId:coverId
 }]};
};
const pending=()=>{let resolve!:(v:any)=>void,reject!:(v:any)=>void;const promise=new Promise<any>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
let page:any,wx:any;
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();m.token='synthetic-owner';m.revision=0;m.access.mockReturnValue(true);m.read.mockResolvedValue(response());
 Object.assign(globalThis,{getApp:()=>({globalData:{sessionToken:m.token,apiBaseUrl:'https://synthetic.invalid'}}),getCurrentPages:()=>[],Page:(def:any)=>{page={...def,data:structuredClone(def.data),setData(patch:any){for(const [path,value]of Object.entries(patch)){const keys=path.replace(/\[(\d+)\]/g,'.$1').split('.');let target=this.data;for(const key of keys.slice(0,-1))target=target[key];target[keys.at(-1)!]=structuredClone(value);}}};}});
 wx={getStorageSync:()=>'',navigateTo:vi.fn(),navigateBack:vi.fn(),switchTab:vi.fn(),showToast:vi.fn()};(globalThis as any).wx=wx;
 await import('../../apps/miniprogram/pages/community-author/index');page.onLoad({mine:'1'});
});
it('uses the authenticated owner route and supports zero stories without creating any content',async()=>{
 m.read.mockResolvedValue({...response(),author:{...response().author,postCount:0},items:[]});await page.load();
 expect(m.read).toHaveBeenNthCalledWith(1,{path:ownerPath,authMode:'required'});expect(page.data.author.id).toBe(authorId);expect(page.data.feedColumns).toEqual([[],[]]);expect(m.write).not.toHaveBeenCalled();
 m.access.mockReturnValue(false);m.read.mockClear();page.onShow();expect(m.read).not.toHaveBeenCalled();
});
it('places a hidden work in the owner’s normal grid and signs its cover using the own-post endpoint',async()=>{
 const hiddenCover=`https://synthetic.invalid/v1/ugc/own-preview/${authorId}/${coverId}?token=${Date.now()+60_000}.${hiddenId}.${'a'.repeat(43)}`;
 m.read.mockImplementation(({path})=>Promise.resolve(path===coverPath?{url:hiddenCover}:mixedProfile()));
 await page.load();
 await vi.waitFor(()=>expect(page.data.feedColumns[1][0]).toMatchObject({id:hiddenId,title:'原公开作品',hidden:true,image:hiddenCover}));
 expect(m.read).toHaveBeenCalledWith({path:ownerPath,authMode:'required'});
 expect(m.read).toHaveBeenCalledWith({path:coverPath,authMode:'required'});
 expect(page.data.feedColumns[0][0]).toMatchObject({id:postId});expect(page.data.author.postCount).toBe(1);
 page.openPost({currentTarget:{dataset:{id:hiddenId}}});
 expect(wx.navigateTo).toHaveBeenCalledWith(expect.objectContaining({url:`/pages/community-compose/index?id=${hiddenId}`}));
});
it('rejects a private card returned on another member’s public page',async()=>{
 const mixed=mixedProfile();page.onLoad({id:authorId});m.read.mockResolvedValue({...mixed,author:response(false).author});
 await page.load();
 expect(m.read).toHaveBeenCalledExactlyOnceWith({path:`/v1/community/authors/${authorId}?limit=20`,authMode:'optional'});
 expect(page.data.feedColumns).toEqual([[],[]]);
});
it('clears hidden cards and ignores a cover response from the previous account',async()=>{
 const oldCover=pending();
 m.read.mockImplementation(({path})=>path===coverPath?oldCover.promise:Promise.resolve(mixedProfile()));
 await page.load();expect(page.data.feedColumns[1][0].hidden).toBe(true);page.onHide();m.token='other-member';
 m.read.mockResolvedValue(response());
 page.onShow();
 oldCover.resolve({url:`https://synthetic.invalid/v1/ugc/own-preview/${authorId}/${coverId}?token=${Date.now()+60_000}.${hiddenId}.${'a'.repeat(43)}`});
 await vi.waitFor(()=>expect(page.data.loading).toBe(false));
 expect(page.data.feedColumns[1]).toEqual([]);
});
it('keeps the masked work when its cover is unavailable and on a transient page error',async()=>{
 m.read.mockImplementation(({path})=>path===coverPath?Promise.reject({status:404}):Promise.resolve(mixedProfile('more')));
 await page.load();
 await vi.waitFor(()=>expect(m.read).toHaveBeenCalledWith({path:coverPath,authMode:'required'}));
 m.read.mockRejectedValueOnce({status:503});await page.onReachBottom();
 expect(page.data.moreError).toContain('重试');
 expect(page.data.feedColumns[1][0]).toMatchObject({id:hiddenId,hidden:true,image:''});
 expect(m.read).toHaveBeenLastCalledWith({path:ownerPath+'&cursor=more',authMode:'required'});
});
it.each(['editorial','formal','ugc'])('keeps the correct detail route for %s while using one author page',async(kind)=>{
 page.onLoad({id:authorId,source:'editorial'});m.read.mockResolvedValue(response(false,kind));await page.load();
 expect(m.read).toHaveBeenCalledWith({path:`/v1/community/authors/${authorId}?limit=20`,authMode:'optional'});
 page.openPost({currentTarget:{dataset:{id:postId}}});page.openPost({currentTarget:{dataset:{id:postId}}});
 expect(wx.navigateTo).toHaveBeenCalledOnce();expect(wx.navigateTo.mock.calls[0][0].url).toBe(`/pages/post/index?id=${postId}${kind==='editorial'?'&source=editorial':kind==='formal'?'&source=formal':''}`);
});
it('preserves an ordinary member portrait even when their nickname matches the brand signature',async()=>{
 const dto=response();dto.author.name='CISME头皮实验室';dto.items[0]!.author=dto.author.name;m.read.mockResolvedValue(dto);await page.load();
 expect(page.data.author.avatar).toBe('/synthetic-avatar');expect(page.data.feedColumns.flat()[0].avatar).toBe('/synthetic-avatar');
});
it('opens an administrator’s official biography editor without treating the official account as their personal profile',async()=>{
 const dto=response(false,'editorial');Object.assign(dto.author,{id:officialId,accountType:'official',canManage:true,isMine:false,bioRevision:2,name:'CISME头皮实验室'});dto.items[0]!.authorId=officialId;
 page.onLoad({id:officialId});m.read.mockResolvedValue(dto);await page.load();
 page.openSettings();page.openDrafts();page.openActivity();expect(wx.navigateTo).not.toHaveBeenCalled();
 page.openBio();expect(page.data.bioOpen).toBe(true);page.editBio({detail:{value:'独立官方简介'}});m.write.mockResolvedValue({bio:'独立官方简介',bioRevision:3});await page.saveBio();
 expect(m.write).toHaveBeenCalledExactlyOnceWith({path:'/v1/management/community/official-profile',method:'PUT',data:{bio:'独立官方简介',expectedVersion:2}});
 expect(page.data.author).toMatchObject({id:officialId,isMine:false,accountType:'official',bio:'独立官方简介'});
});
it('does not permit ordinary visitors to edit another member or the official profile, and closes an editor after authority revocation',async()=>{
 const dto=response(false);m.read.mockResolvedValue(dto);page.onLoad({id:authorId});await page.load();page.openBio();page.openSettings();page.openDrafts();page.openActivity();expect(page.data.bioOpen).toBe(false);expect(wx.navigateTo).not.toHaveBeenCalled();
 Object.assign(dto.author,{id:officialId,accountType:'official',canManage:true,bioRevision:2});dto.items[0]!.authorId=officialId;
 page.onLoad({id:officialId});await page.load();page.openBio();expect(page.data.bioOpen).toBe(true);
 Object.assign(dto.author,{canManage:false,bioRevision:null});await page.load();expect(page.data).toMatchObject({bioOpen:false,bioDraft:'',bioVersion:0});page.openBio();expect(page.data.bioOpen).toBe(false);expect(m.write).not.toHaveBeenCalled();
});
it('follows the independent official account with zero stories without following its operator',async()=>{
 const dto=response(false,'editorial');Object.assign(dto.author,{id:officialId,accountType:'official',canManage:false,postCount:0,followArticleId:null});dto.items=[];
 page.onLoad({id:officialId});m.read.mockResolvedValue(dto);await page.load();
 m.write.mockResolvedValue({authorId:officialId,following:true});await page.toggleFollow();
 expect(m.write).toHaveBeenCalledExactlyOnceWith({path:`/v1/me/follows/${officialId}`,method:'PUT',data:{active:true}});
 expect(page.data.author).toMatchObject({id:officialId,isMine:false,following:true});
});
it('saves only after an explicit tap, trims the bio and sends its independent version once',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:' 新合成简介 '}});expect(m.write).not.toHaveBeenCalled();
 const write=pending();m.write.mockReturnValue(write.promise);const saving=page.saveBio();await page.saveBio();expect(m.write).toHaveBeenCalledExactlyOnceWith({path:'/v1/me/community-profile',method:'PUT',data:{bio:'新合成简介',expectedVersion:2}});
 write.resolve({bio:'新合成简介',bioRevision:3});await saving;expect(page.data).toMatchObject({bioOpen:false,bioBusy:false,author:{bio:'新合成简介',bioRevision:3}});
});
it('keeps a failed edit, requires explicit conflict recovery and uses the newly loaded version',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'我的未保存修改'}});m.write.mockRejectedValue({code:'COMMUNITY_BIO_CHANGED',title:'简介已更新'});await page.saveBio();
 expect(page.data).toMatchObject({bioOpen:true,bioDraft:'我的未保存修改',bioConflict:true,bioBusy:false,author:{bio:'已保存的合成简介'}});
 m.write.mockClear();await page.saveBio();expect(m.write).not.toHaveBeenCalled();
 m.read.mockResolvedValue({...response(),author:{...response().author,bio:'并发保存的简介',bioRevision:3}});await page.reloadBio();expect(page.data).toMatchObject({bioDraft:'并发保存的简介',bioVersion:3,bioConflict:false});
});
it('preserves unsaved input across backgrounding and ignores a hidden save completion',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'背景前的合成输入'}});const write=pending();m.write.mockReturnValue(write.promise);const saving=page.saveBio();page.onHide();write.resolve({bio:'背景前的合成输入',bioRevision:3});await saving;
 expect(page.data).toMatchObject({bioOpen:true,bioDraft:'背景前的合成输入',author:{bio:'已保存的合成简介'}});
});
it('clears owner bio and old cards immediately on account change before a pending new read',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'旧会员未保存简介'}});page.onHide();m.token='different-member';const read=pending();m.read.mockReturnValue(read.promise);page.onShow();
 expect(page.data).toMatchObject({author:null,feedColumns:[[],[]],bioOpen:false,bioDraft:''});read.resolve(response());await vi.waitFor(()=>expect(page.data.loading).toBe(false));
});
it('clears private owner data before redirecting an expired session to login',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'退出前的私人编辑'}});page.onHide();m.token='';
 m.access.mockImplementation(()=>{expect(page.data).toMatchObject({author:null,feedColumns:[[],[]],bioOpen:false,bioDraft:'',bioVersion:0});return false;});
 m.read.mockClear();page.onShow();expect(m.read).not.toHaveBeenCalled();expect(page.data.loading).toBe(false);
});
it('preserves a confirmed profile on temporary refresh failure but removes it on revocation',async()=>{
 await page.load();m.read.mockRejectedValueOnce({status:503});await page.load();expect(page.data.author.id).toBe(authorId);page.openBio();expect(page.data.bioOpen).toBe(false);
 m.read.mockRejectedValueOnce({status:404});await page.load();expect(page.data).toMatchObject({author:null,feedColumns:[[],[]],loading:false});
});
it('keeps conflict recovery available while typing and ignores a read superseded by a new edit',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'我的草稿'}});
 m.write.mockRejectedValueOnce({code:'COMMUNITY_BIO_CHANGED',title:'简介已更新'});await page.saveBio();
 page.editBio({detail:{value:'修改中的简介'}});expect(page.data.bioError).toBe('简介已更新');
 const pendingRead=pending();m.read.mockReturnValueOnce(pendingRead.promise);
 const reload=page.reloadBio();page.editBio({detail:{value:'等待时继续编辑'}});
 pendingRead.resolve({...response(),author:{...response().author,bio:'另一设备的简介',bioRevision:3}});await reload;
 expect(page.data).toMatchObject({bioOpen:true,bioConflict:true,bioVersion:2,bioDraft:'等待时继续编辑'});
 await page.saveBio();expect(m.write).toHaveBeenCalledTimes(1);
});
it('recovers an interrupted profile read inside the editor without overwriting input or changing owners',async()=>{
 await page.load();page.openBio();page.editBio({detail:{value:'尚未保存'}});
 m.read.mockRejectedValueOnce({status:503});await page.load();
 expect(page.data.error).toBeTruthy();expect(page.data.bioOpen).toBe(true);
 await page.reloadBio();expect(page.data).toMatchObject({error:'',bioDraft:'尚未保存',bioVersion:2});
 m.token='other';await page.saveBio();expect(m.write).not.toHaveBeenCalled();
});

it.each([403,404,503])('limits private-cover recovery to eligible owner reads after %i',async status=>{
 vi.useFakeTimers();
 try{
  let n=0;
  const url=`https://synthetic.invalid/v1/ugc/own-preview/${authorId}/${coverId}?token=${Date.now()+60_000}.${hiddenId}.${'a'.repeat(43)}`;
  m.read.mockImplementation(async({path})=>{if(path!==coverPath)return mixedProfile();if(++n===1)throw{status};return{url};});
  await page.load();await vi.advanceTimersByTimeAsync(3000);
  expect(n).toBe(status===503?2:1);
  expect(page.data.feedColumns[1][0].image).toBe(status===503?url:'');
  if(status===503){
    page.authorCoverFailed({currentTarget:{dataset:{id:hiddenId,index:1,round:1,epoch:page.data.epoch}}});
    m.token='changed';await vi.advanceTimersByTimeAsync(3000);expect(n).toBe(2);
  }
  expect(m.write).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
it('remounts only the affected public cover and ignores a removed owner generation',async()=>{
 vi.useFakeTimers();
 try{
  const profile=response();Object.assign(profile.items[0]!,{coverUrl:`/v1/ugc/media/${coverId}?variant=thumbnail`});
  m.read.mockResolvedValue(profile);await page.load();
  const old={currentTarget:{dataset:{id:postId,index:0,epoch:page.data.epoch,round:0}}};
  page.authorCoverFailed(old);page.authorCoverFailed(old);await vi.advanceTimersByTimeAsync(600);
  expect(page.data.coverRounds[0]).toBe(1);page.authorCoverFailed(old);await vi.advanceTimersByTimeAsync(2200);
  expect(page.data.coverRounds[0]).toBe(1);expect(m.read).toHaveBeenCalledTimes(1);expect(m.write).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});

const publicCover=(mediaId=coverId,mine=true)=> {
 const dto=response(mine);
 return {...dto,items:[{...dto.items[0]!,coverUrl:`/v1/ugc/media/${mediaId}?variant=thumbnail`}]};
};
const measuredCover=(i=0,width=120,height=640)=>{
 const card=page.data.feedColumns[i%2][i>>1];
 return {currentTarget:{dataset:{id:card.id,imageKey:card.imageKey,index:i,round:page.data.coverRounds[i]??0,epoch:page.data.epoch}},detail:{width,height}};
};
it.each([true,false])('preserves the measured native ratio and cover instance when refreshing the same author (mine %s)',async mine=>{
 if(!mine)page.onLoad({id:authorId});
 m.read.mockResolvedValue(publicCover(coverId,mine));
 const bridge=vi.spyOn(page,'setData');
 await page.load();
 expect(bridge).toHaveBeenCalledWith(expect.objectContaining({epoch:page.data.epoch}));
 const loaded=measuredCover();bridge.mockClear();
 page.authorCoverLoaded(loaded);
 expect(bridge).toHaveBeenCalledExactlyOnceWith({'feedColumns[0][0].imageRatio':640/120*100});
 page.authorCoverLoaded(measuredCover(0,640,360));
 expect(bridge).toHaveBeenCalledTimes(1);
 page.onHide();page.onShow();
 await vi.waitFor(()=>expect(page.data.loading).toBe(false));
 expect(page.data.feedColumns[0][0]).toMatchObject({imageKey:loaded.currentTarget.dataset.imageKey,imageRatio:640/120*100});
 expect(m.write).not.toHaveBeenCalled();
});
it('starts an unmeasured replacement at its placeholder while preserving measured neighbours on append',async()=>{
 const first=publicCover();
 m.read.mockResolvedValueOnce({...first,nextCursor:'next'});
 await page.load();
 const original=measuredCover();page.authorCoverLoaded(original);
 const second={...publicCover(hiddenId).items[0]!,id:hiddenId};
 m.read.mockResolvedValueOnce({...first,items:[first.items[0],second]});
 const bridge=vi.spyOn(page,'setData');
 await page.onReachBottom();
 expect(page.data.feedColumns[0][0]).toMatchObject({imageKey:original.currentTarget.dataset.imageKey,imageRatio:640/120*100});
 expect(bridge.mock.calls.some(([patch]:any)=>Object.keys(patch).some(k=>k.startsWith('feedColumns[0]')||k==='feedColumns'))).toBe(false);
 page.authorCoverLoaded(measuredCover(1,1000,400));
 expect(page.data.feedColumns[1][0].imageRatio).toBe(40);
 m.read.mockResolvedValueOnce(publicCover(hiddenId));
 await page.load();
 expect(page.data.feedColumns[0][0]).toMatchObject({id:postId,imageRatio:0});
 expect(page.data.feedColumns[0][0].imageKey).not.toBe(original.currentTarget.dataset.imageKey);
 page.authorCoverLoaded(original);
 const stale=measuredCover();stale.currentTarget.dataset.imageKey=original.currentTarget.dataset.imageKey;page.authorCoverLoaded(stale);
 expect(page.data.feedColumns[0][0].imageRatio).toBe(0);
 page.authorCoverLoaded(measuredCover(0,800,600));
 expect(page.data.feedColumns[0][0].imageRatio).toBe(75);
});
it('ignores measurements after hide, retry, account change or invalid image data',async()=>{
 vi.useFakeTimers();
 try{
  m.read.mockResolvedValue(publicCover());await page.load();
  const first=measuredCover();
  page.authorCoverFailed(first);await vi.advanceTimersByTimeAsync(600);
  page.authorCoverLoaded(first);
  page.authorCoverLoaded(measuredCover(0,0,30));
  page.authorCoverLoaded(measuredCover(0,24,Infinity));
  const renewed=measuredCover();
  m.revision++;page.authorCoverLoaded(renewed);m.revision--;
  m.token='different-user';page.authorCoverLoaded(renewed);
  expect(page.data.feedColumns[0][0].imageRatio).toBe(0);
  m.token='synthetic-owner';page.onHide();page.authorCoverLoaded(renewed);
  page.readVisible=true;await page.load();
  expect(page.data.feedColumns[0][0].imageKey).not.toBe(renewed.currentTarget.dataset.imageKey);
  page.authorCoverLoaded(renewed);
  expect(page.data.feedColumns[0][0].imageRatio).toBe(0);
  const now=measuredCover();
  page.authorCoverFailed(now);page.authorCoverLoaded(now);await vi.advanceTimersByTimeAsync(2400);
  expect(page.data.coverRounds).toEqual([]);
  expect(page.data.feedColumns[0][0].imageRatio).toBeCloseTo(640/120*100);
 }finally{vi.useRealTimers();}
});
