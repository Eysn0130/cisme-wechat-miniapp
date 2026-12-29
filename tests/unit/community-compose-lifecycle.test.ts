import {beforeEach,afterEach,describe,expect,it,vi} from "vitest";
const m=vi.hoisted(()=>({request:vi.fn(),upload:vi.fn(),token:"member-a"}));
vi.mock("../../apps/miniprogram/services/api",()=>({request:m.request,uploadAuthorized:m.upload,resumeAuthentication:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({shouldReduceMotion:()=>false,currentChromeStyle:()=>""}));
vi.mock("../../apps/miniprogram/services/commerce-command-store",()=>({commerceContextRevision:()=>1,commerceUuid:/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i}));
const owner="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",post="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",image="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
let definition:any,wxMock:any,storage:Map<string,unknown>,pages:any[];
const deferred=()=>{let resolve!:(value:any)=>void,reject!:(error:any)=>void;return{promise:new Promise<any>((yes,no)=>{resolve=yes;reject=no;}),resolve,reject};};
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
const draft=(patch:Record<string,unknown>={})=>({id:post,ownerId:owner,state:"draft",version:1,revision:1,title:"",body:"",publicVersionActive:false,media:[],...patch});
function instance(patch:Record<string,unknown>={}){const page={...definition,data:{...structuredClone(definition.data),...patch},readRevision:1,lastSessionToken:m.token,
  setData(value:Record<string,unknown>,callback?:()=>void){Object.assign(this.data,value);callback?.();}};pages.push(page);return page;}
function editor(patch:Record<string,unknown>={}){return instance({postId:post,ownerId:owner,version:1,loading:false,body:"本次真实感受",dirty:true,publicGateEnabled:true,draftsEnabled:true,...patch});}
beforeEach(async()=>{
  vi.resetModules();m.request.mockReset();m.upload.mockReset().mockResolvedValue(undefined);m.token="member-a";storage=new Map();pages=[];
  wxMock={getStorageSync:(key:string)=>storage.get(key),setStorageSync:(key:string,value:unknown)=>storage.set(key,structuredClone(value)),removeStorageSync:(key:string)=>storage.delete(key),
    enableAlertBeforeUnload:vi.fn(),disableAlertBeforeUnload:vi.fn(),showActionSheet:vi.fn(),showModal:vi.fn(),navigateBack:vi.fn(),switchTab:vi.fn(),navigateTo:vi.fn(),redirectTo:vi.fn(),hideKeyboard:vi.fn(),
    requirePrivacyAuthorize:({success}:any)=>success(),chooseMedia:vi.fn(),previewImage:vi.fn(),getFileSystemManager:()=>({readFile:({success}:any)=>success({data:new Uint8Array([255,216,255]).buffer})})};
  Object.assign(globalThis,{wx:wxMock,getApp:()=>({globalData:{sessionToken:m.token}}),getCurrentPages:()=>[],Page:(value:any)=>{definition=value;}});
  await import("../../apps/miniprogram/pages/community-compose/index");
});
afterEach(()=>{for(const page of pages){page.stopPublicationTracking();if(page.backupTimer)clearTimeout(page.backupTimer);}vi.useRealTimers();});

describe("appeals for a hidden published work",()=>{
  const published={title:"被下架的原作",body:"合成作品正文"};
  const appealId="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  function hiddenPost(){
    const page=editor({state:"hidden",hiddenPublished:published,dirty:false,version:7,requestedDraftId:post});
    page.mediaVisible=true;
    return page;
  }

  it("cancels the scheduled appeal readback on hide and checks once on return",async()=>{
    vi.useFakeTimers();
    const page=hiddenPost();page.shown=true;
    wxMock.showModal.mockResolvedValue({confirm:true,content:"请核对原作的公开事实"});
    m.request.mockRejectedValueOnce({status:504});await page.submitAppeal();
    page.onHide();await vi.advanceTimersByTimeAsync(3000);expect(m.request).toHaveBeenCalledOnce();
    m.request.mockImplementation(async({path})=>path==='/v1/ugc/status'?{publicEnabled:true}:draft({state:'hidden',hiddenPublished:published,appeal:{id:appealId,state:'received'}}));
    page.onShow();await flush();
    expect(page.data.appeal?.id).toBe(appealId);
    expect(m.request.mock.calls.filter(([options])=>options.path===`/v1/me/ugc/posts/${post}`)).toHaveLength(1);
    expect(m.request.mock.calls.filter(([options])=>options.method==='POST')).toHaveLength(1);
  });

  it("opens one reason prompt and sends one appeal for the displayed version",async()=>{
    const page=hiddenPost(),prompt=deferred();wxMock.showModal.mockReturnValue(prompt.promise);
    m.request.mockResolvedValue({id:appealId,state:"received"});
    const submit=page.submitAppeal();await page.submitAppeal();
    expect(wxMock.showModal).toHaveBeenCalledOnce();expect(m.request).not.toHaveBeenCalled();
    prompt.resolve({confirm:true,content:"  已征得素材原作者同意  "});await submit;
    expect(m.request).toHaveBeenCalledWith(expect.objectContaining({path:`/v1/me/ugc/posts/${post}/appeals`,method:"POST",data:{reason:"已征得素材原作者同意",expectedVersion:7}}));
    expect(page.data).toMatchObject({appeal:{id:appealId,state:"received"},busy:false});
    await page.submitAppeal();expect(m.request).toHaveBeenCalledOnce();
  });

  it("requires a readback after an unknown result and shows the existing appeal without writing again",async()=>{
    vi.useFakeTimers();const page=hiddenPost();wxMock.showModal.mockResolvedValue({confirm:true,content:"请核对原作的公开事实"});
    m.request.mockRejectedValueOnce({code:"NETWORK_TIMEOUT"});await page.submitAppeal();
    expect(page.data.appealCheckNeeded).toBe(true);expect(page.data.appeal).toBeNull();
    await page.submitAppeal();expect(m.request).toHaveBeenCalledOnce();
    m.request.mockResolvedValueOnce(draft({state:"hidden",version:7,hiddenPublished:published,appeal:{id:appealId,state:"received"}}));
    await vi.advanceTimersByTimeAsync(1500);
    expect(page.data).toMatchObject({appeal:{id:appealId,state:"received"},appealCheckNeeded:false});
    expect(m.request.mock.calls.filter(([options])=>options.method==="POST")).toHaveLength(1);
  });

  it("rejects a confirmation delivered after the author leaves or switches accounts",async()=>{
    const page=hiddenPost(),prompt=deferred();wxMock.showModal.mockReturnValue(prompt.promise);
    const submit=page.submitAppeal();page.onHide();m.token="member-b";
    prompt.resolve({confirm:true,content:"请核对原作的公开事实"});await submit;
    expect(m.request).not.toHaveBeenCalled();
  });

  it("clears the private takedown and appeal projection when the session ends",()=>{
    const page=hiddenPost();
    page.setData({hiddenReason:"合成下架说明",appeal:{id:appealId,state:"received"}});
    page.lastSessionToken=m.token;m.token="";
    page.onShow();
    expect(page.data).toMatchObject({postId:"",hiddenReason:"",hiddenPublished:null,appeal:null,appealCheckNeeded:false});
  });
});

describe("community composer command ownership",()=>{
  it("keeps upload transfer completion separate from server media confirmation",async()=>{
    const transfer=deferred(),complete=deferred(),page=editor({files:[{id:"local",localPath:"/synthetic/picture.jpg",size:100,state:"uploading",progress:0,error:""}]});page.mediaVisible=true;
    let state!:(value:any)=>void;
    m.request.mockImplementation(async({path}:any)=>path.endsWith("/authorize")?{mediaId:image,url:"https://synthetic.invalid",method:"POST",fields:{}}:path.endsWith("/complete")?complete.promise:{url:"synthetic-preview"});
    m.upload.mockImplementation((_path,_authorization,options)=>{state=options.onState;state({phase:"uploading",percent:null});return transfer.promise;});
    const pending=page.uploadImage("local","/synthetic/picture.jpg",100,page.data.epoch,m.token,page.mediaEpoch);await flush();
    expect(page.data.files[0]).toMatchObject({state:"uploading",progressKnown:false});
    state({phase:"uploading",percent:47});expect(page.data.files[0]).toMatchObject({progress:47,progressKnown:true,uploadPhase:"uploading"});
    state({phase:"uploaded",percent:100});transfer.resolve(undefined);await flush();
    expect(page.data.files[0]).toMatchObject({state:"uploading",uploadPhase:"confirming",progressKnown:false});
    complete.resolve({});await pending;expect(page.data.files[0].state).toBe("uploaded");
    state({phase:"uploading",percent:3});expect(page.data.files[0]).toMatchObject({state:"uploaded",progress:100,progressKnown:false,uploadPhase:"confirming"});
  });
  it("does not send confirmation if its recovery snapshot cannot be stored",async()=>{
    m.request.mockImplementation(async({path}:any)=>{
      if(path.endsWith("/preview-url"))throw {status:404,code:"UGC_MEDIA_NOT_FOUND"};
      if(path.endsWith("/complete"))return {id:image,state:"uploaded"};
      return {mediaId:image,url:"https://synthetic.invalid/upload",method:"POST",fields:{}};
    });
    wxMock.setStorageSync=()=>{throw Error("storage full");};
    const page=editor({files:[{id:"local-source",localPath:"/synthetic/picture.jpg",previewUrl:"",size:100,state:"uploading",progress:0,error:""}]});page.mediaVisible=true;
    await page.uploadImage("local-source","/synthetic/picture.jpg",100,page.data.epoch,m.token,page.mediaEpoch);
    expect(m.request.mock.calls.some(([value])=>value.path.endsWith("/complete"))).toBe(false);
    expect(page.data.files[0]).toMatchObject({id:image,state:"failed",confirmationPending:true,error:expect.stringContaining("本机保存失败")});
    expect(page.data.notice).toContain("清理存储空间");
    wxMock.setStorageSync=(key:string,value:unknown)=>storage.set(key,structuredClone(value));
    await page.retryImage({currentTarget:{dataset:{id:image}}});expect(page.data.files[0].confirmationRetryReady).toBe(true);
    await page.retryImage({currentTarget:{dataset:{id:image}}});expect(page.data.files[0].state).toBe("uploaded");
    expect(page.data.notice).toBe("");expect(m.upload).toHaveBeenCalledTimes(1);
    expect(m.request.mock.calls.filter(([value])=>value.path.endsWith("/complete"))).toHaveLength(1);
  });
  it("persists the original pending confirmation before the write, without relying on onHide",async()=>{
    const completion=deferred();
    m.request.mockImplementation(({path}:any)=>path.endsWith("/authorize")?Promise.resolve({mediaId:image,url:"https://synthetic.invalid/upload",method:"POST",fields:{}}):path.endsWith("/complete")?completion.promise:Promise.resolve({url:"verified-preview"}));
    const first=editor({files:[{id:"local-source",localPath:"/synthetic/picture.jpg",previewUrl:"",size:100,state:"uploading",progress:0,error:""}]});first.mediaVisible=true;
    first.flushLocalBackup();
    const uploading=first.uploadImage("local-source","/synthetic/picture.jpg",100,first.data.epoch,m.token,first.mediaEpoch);await flush();
    expect(m.request.mock.calls.some(([value])=>value.path.endsWith("/complete"))).toBe(true);
    // Simulate termination without onHide/onUnload or another manual backup.
    first.pageAlive=false;first.mediaVisible=false;
    const restored=editor();restored.mediaVisible=true;restored.applyDraft(draft());
    expect(restored.data.files[0]).toMatchObject({id:image,confirmationPending:true,state:"failed"});
    completion.reject({code:"NETWORK_TIMEOUT"});await uploading;m.request.mockClear();
    await restored.retryImage({currentTarget:{dataset:{id:image}}});
    expect(restored.data.files[0]).toMatchObject({id:image,state:"uploaded",confirmationPending:false});
    expect(m.request.mock.calls.every(([value])=>!value.method)).toBe(true);expect(m.upload).toHaveBeenCalledTimes(1);
  });
  it("keeps the read-only confirmation recovery when the local preview expires",()=>{
    const page=editor({files:[{id:image,localPath:"/synthetic/expired.jpg",previewUrl:"",size:100,state:"failed",progress:100,error:"",confirmationPending:true}]});page.mediaVisible=true;
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:page.data.epoch,preview:"/synthetic/expired.jpg"}}});
    expect(page.data.files[0]).toMatchObject({id:image,localPath:"",confirmationPending:true,error:expect.stringContaining("核对")});
    expect(page.data.files[0].error).not.toContain("重新选择");expect(m.request).not.toHaveBeenCalled();
  });
  it("retains every selected local image in order when the first serial upload is interrupted",async()=>{
    const transfer=deferred();m.upload.mockReturnValue(transfer.promise);
    m.request.mockResolvedValue({mediaId:image,url:"https://synthetic.invalid/upload",method:"POST",fields:{}});
    const page=editor();page.mediaVisible=true;
    const selected=[1,2,3].map(n=>({path:`/synthetic/${n}.jpg`,size:100}));
    const importing=page.importLocalImages(selected);await flush();page.onHide();
    transfer.reject({errMsg:"upload:fail abort"});await importing;
    expect(page.data.files.map((file:any)=>file.localPath)).toEqual(selected.map(file=>file.path));
    expect(page.data.files.every((file:any)=>file.state==="failed")).toBe(true);
    expect(m.upload).toHaveBeenCalledTimes(1);
  });
  it("rechecks a lost media confirmation by its original ID without another authorization or upload",async()=>{
    const page=editor({files:[{id:"local",localPath:"/synthetic/picture.jpg",previewUrl:"",size:100,state:"uploading",progress:0,error:""}]});page.mediaVisible=true;
    m.request.mockImplementation(async({path}:any)=>{
      if(path.endsWith("/authorize"))return {mediaId:image,url:"https://synthetic.invalid/upload",method:"POST",fields:{}};
      if(path.endsWith("/complete"))throw {code:"NETWORK_TIMEOUT"};
      if(path.endsWith("/preview-url"))return {url:"verified-preview"};
      throw Error("Unexpected request "+path);
    });
    await page.uploadImage("local","/synthetic/picture.jpg",100,page.data.epoch,m.token,page.mediaEpoch);
    expect(page.data.files[0]).toMatchObject({id:image,confirmationPending:true,state:"failed"});
    await page.retryImage({currentTarget:{dataset:{id:image}}});
    expect(page.data.files[0]).toMatchObject({id:image,state:"uploaded",confirmationPending:false});
    expect(m.upload).toHaveBeenCalledTimes(1);
    expect(m.request.mock.calls.filter(([value])=>value.path.endsWith("/authorize"))).toHaveLength(1);
    expect(m.request.mock.calls.filter(([value])=>value.path.endsWith("/complete"))).toHaveLength(1);
  });
  it("restores the original confirmation intent with its exact draft backup, even without a local file",async()=>{
    const first=editor({files:[{id:image,localPath:"",previewUrl:"",size:100,state:"failed",progress:100,error:"待核对",confirmationPending:true}]});
    first.mediaVisible=true;first.flushLocalBackup();first.onUnload();
    const restored=editor();restored.mediaVisible=true;restored.applyDraft(draft());
    expect(restored.data.files[0]).toMatchObject({id:image,localPath:"",confirmationPending:true});
    m.request.mockResolvedValue({url:"verified-preview"});
    await restored.retryImage({currentTarget:{dataset:{id:image}}});
    expect(restored.data.files[0]).toMatchObject({id:image,state:"uploaded",confirmationPending:false});
    expect(m.request.mock.calls.every(([value])=>!value.method)).toBe(true);expect(m.upload).not.toHaveBeenCalled();
    const differentVersion=editor();differentVersion.mediaVisible=true;differentVersion.applyDraft(draft({version:2}));
    expect(differentVersion.data.files).toEqual([]);
  });
  it("offers a fresh upload only after the existing confirmation is explicitly rejected",async()=>{
    const page=editor({files:[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"",size:100,state:"failed",progress:100,error:"待核对",confirmationPending:true}]});page.mediaVisible=true;
    m.request.mockImplementation(async({path}:any)=>{
      if(path.endsWith("/preview-url"))throw {status:404,code:"UGC_MEDIA_NOT_FOUND"};
      if(path.endsWith("/complete"))throw {status:409,code:"UGC_MEDIA_EXPIRED",title:"图片上传授权已过期，请重新选择"};
      throw Error("Unexpected request "+path);
    });
    await page.retryImage({currentTarget:{dataset:{id:image}}});
    expect(page.data.files[0]).toMatchObject({confirmationPending:true,confirmationRetryReady:true});
    expect(m.request.mock.calls.every(([value])=>!value.method)).toBe(true);
    await page.retryImage({currentTarget:{dataset:{id:image}}});
    expect(page.data.files[0]).toMatchObject({id:image,state:"failed",confirmationPending:false});
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.request.mock.calls.map(([value])=>value.path)).toEqual([`/v1/me/ugc/posts/${post}/media/${image}/preview-url`,`/v1/me/ugc/posts/${post}/media/${image}/complete`]);
  });
  it("rechecks the original media after leaving an explicitly retried confirmation before its response",async()=>{
    const page=editor({files:[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"",size:100,state:"failed",progress:100,error:"待核对",confirmationPending:true,confirmationRetryReady:true}]});page.mediaVisible=true;
    const completion=deferred();m.request.mockImplementation(({path}:any)=>path.endsWith('/complete')?completion.promise:Promise.resolve({url:'verified-preview'}));
    const retrying=page.retryImage({currentTarget:{dataset:{id:image}}});await flush();
    expect(page.data.files[0].confirmationRetryReady).toBe(false);page.onHide();
    completion.resolve({id:image,state:'uploaded'});await retrying;
    page.mediaVisible=true;m.request.mockClear();await page.retryImage({currentTarget:{dataset:{id:image}}});
    expect(page.data.files[0]).toMatchObject({id:image,state:'uploaded'});
    expect(m.request.mock.calls.every(([value])=>!value.method)).toBe(true);expect(m.upload).not.toHaveBeenCalled();
  });
  it("uses a distinct creation key per new page and creates only once across onLoad/onShow",async()=>{
    m.request.mockImplementation(async({path,method}:any)=>path==="/v1/ugc/status"?{publicEnabled:false,draftsEnabled:true}:method==="POST"?draft():{items:[],matchingTotal:0,nextCursor:null});
    const first=instance();first.onLoad({new:"1"});first.onShow();await flush();
    const second=instance();second.onLoad({new:"1"});second.onShow();await flush();
    const writes=m.request.mock.calls.map(([value])=>value).filter(value=>value.method==="POST");
    expect(writes).toHaveLength(2);expect(writes[0].idempotencyKey).not.toBe(writes[1].idempotencyKey);
    expect(first.data).toMatchObject({postId:post,requestedNew:false,publicGateEnabled:false,draftsEnabled:true});
  });
  it("retries an unknown create with the same intent key",async()=>{
    let creates=0;m.request.mockImplementation(async({path,method}:any)=>{if(path==="/v1/ugc/status")return {publicEnabled:false,draftsEnabled:true};if(method==="POST"){if(++creates===1)throw {code:"NETWORK_TIMEOUT"};return draft();}return {items:[]};});
    const page=instance();page.onLoad({new:"1"});page.onShow();await flush();expect(page.data.requestedNew).toBe(true);
    page.retryLoad();await flush();const writes=m.request.mock.calls.map(([value])=>value).filter(value=>value.method==="POST");
    expect(writes).toHaveLength(2);expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);expect(page.data.postId).toBe(post);
  });
  it("keeps unknown draft capability from creating private data",async()=>{
    m.request.mockImplementation(async({path}:any)=>{if(path==="/v1/ugc/status")throw {code:"NETWORK_ERROR"};return {items:[],matchingTotal:0,nextCursor:null};});
    const page=instance();page.onLoad({new:"1"});page.onShow();await flush();
    expect(page.data.draftsEnabled).toBe(false);expect(m.request.mock.calls.some(([value])=>value.method==="POST")).toBe(false);
  });
  it("confirms a committed save after a lost response without repeating the PUT",async()=>{
    const page=editor();page.mediaVisible=true;
    m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {code:"NETWORK_TIMEOUT"};return draft({version:2,body:page.data.body,aiUsage:"generated",rightsConfirmed:true,publicConsentConfirmed:true});});
    const saved=await page.saveDraft();expect(saved?.version).toBe(2);expect(page.data).toMatchObject({version:2,dirty:false,writeRecovery:"",busy:false});
    expect(m.request.mock.calls.filter(([value])=>value.method==="PUT")).toHaveLength(1);
  });
  it("confirms an unknown submission from the server state without resubmitting",async()=>{
    const page=editor();page.mediaVisible=true;const content={body:page.data.body};
    m.request.mockImplementation(async({path,method}:any)=>{if(method==="PUT")return draft({...content,version:2});if(method==="POST")throw {code:"NETWORK_TIMEOUT"};return draft({...content,publicConsentConfirmed:true,state:"pending_review",version:3,revision:3});});
    await page.submit();expect(page.data).toMatchObject({state:"pending_review",version:3,writeRecovery:"",busy:false});
    const submit=m.request.mock.calls.map(([value])=>value).filter(value=>value.path.endsWith("/submit"));expect(submit).toHaveLength(1);expect(submit[0].data).not.toHaveProperty("aiDeclarationChosen");
  });
  it("preserves local text on a version conflict until explicit reload",async()=>{
    const page=editor();page.mediaVisible=true;m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {status:409,code:"UGC_VERSION_CONFLICT"};return draft({body:"另一处更新",version:2});});
    await page.saveDraft();expect(page.data).toMatchObject({body:"本次真实感受",dirty:true,writeRecovery:"conflict"});
    await page.submit();expect(m.request.mock.calls.filter(([value])=>value.method==="POST")).toHaveLength(0);
  });
  it("does not chain a submit after its save completes on an unloaded page",async()=>{
    const save=deferred(),page=editor();page.mediaVisible=true;m.request.mockImplementation(()=>save.promise);
    const pending=page.submit();page.onUnload();save.resolve(draft({version:2}));await pending;
    expect(m.request.mock.calls.map(([value])=>value.method)).toEqual(["PUT"]);
  });
  it("saves a private draft without rights, public-consent or public-intent facts",async()=>{
    const page=editor({publicGateEnabled:false});page.mediaVisible=true;
    page.flushLocalBackup();const backup=[...storage.entries()].find(([key])=>key.startsWith("cisme.ugcDraftBackup.v2."))?.[1];
    expect(backup).toMatchObject({ownerId:owner,body:page.data.body});
    expect(backup).not.toHaveProperty("rightsConfirmed");expect(backup).not.toHaveProperty("publicConsentConfirmed");
    m.request.mockResolvedValue(draft({body:page.data.body,version:2}));
    const saved=await page.saveDraft();expect(saved?.version).toBe(2);expect(m.request).toHaveBeenCalledOnce();
    expect(m.request.mock.calls[0]![0]).toMatchObject({method:"PUT",path:`/v1/me/ugc/posts/${post}/draft`,data:{title:"",body:page.data.body,mediaIds:[],expectedVersion:1}});
    expect(Object.keys(m.request.mock.calls[0]![0].data).sort()).toEqual(["body","expectedVersion","experienceDays","experienceProductCode","mediaIds","rewardKind","title"]);
    expect(page.data).toMatchObject({state:"draft",publicVersionActive:false,dirty:false,notice:"草稿已保存。"});
  });
  it("publishes directly through save and submit without a settings step or legacy flags",async()=>{
    const page=editor();page.mediaVisible=true;
    m.request.mockImplementation(async({method,data}:any)=>method==="PUT"?draft({...data,version:2}):draft({body:page.data.body,state:"pending_review",version:3,revision:3,publicConsentConfirmed:true}));
    await page.submit();
    expect(m.request.mock.calls.map(([request])=>({method:request.method,path:request.path}))).toEqual([
      {method:"PUT",path:`/v1/me/ugc/posts/${post}/draft`},{method:"POST",path:`/v1/me/ugc/posts/${post}/submit`}]);
    expect(m.request.mock.calls[1]![0].data).toEqual({expectedVersion:2});
    expect(page.data).toMatchObject({state:"pending_review",publicVersionActive:false,busy:false,writeRecovery:""});
    expect(page.data.notice).toContain("安全检查完成后自动公开");
    for(const [request] of m.request.mock.calls)for(const field of ["rightsConfirmed","publicConsentConfirmed","publicIntent","aiUsage","aiDeclarationChosen"])expect(request.data).not.toHaveProperty(field);
  });
  it("keeps the public gate authoritative without turning a publish tap into public consent or a write",async()=>{
    const page=editor({publicGateEnabled:false});page.mediaVisible=true;await page.submit();
    expect(m.request).not.toHaveBeenCalled();expect(page.data).toMatchObject({state:"draft",publicVersionActive:false,dirty:true});
    expect(page.data.error).toContain("仍可保存仅自己可见的草稿");
  });
  it("keeps a saved draft private when direct submission fails",async()=>{
    const page=editor();page.mediaVisible=true;
    m.request.mockImplementation(async({method,data}:any)=>{if(method==="PUT")return draft({...data,version:2});throw {status:422,title:"本次提交未完成，请重试。"};});
    await page.submit();expect(page.data).toMatchObject({state:"draft",version:2,publicVersionActive:false,busy:false,writeRecovery:"",error:"本次提交未完成，请重试。"});
    expect(page.data.notice).not.toContain("公开");expect(page.data.notice).not.toContain("已发布");
  });
  it("retains a genuine chooser result across native hide/show without uploading in the background",async()=>{
    const chosen=deferred(),page=editor({files:[]});page.mediaVisible=true;wxMock.chooseMedia.mockReturnValue(chosen.promise);
    m.request.mockImplementation(async({path}:any)=>path==="/v1/ugc/status"?{draftsEnabled:true,publicEnabled:true}:path.endsWith("/authorize")?{mediaId:image,url:"synthetic",method:"PUT",fields:{}}:path.endsWith("preview-url")?{url:"synthetic-preview"}:{});
    const choosing=page.chooseImages();await flush();page.onHide();chosen.resolve({tempFiles:[{tempFilePath:"/synthetic/picture.jpg",size:100}]});await flush();
    expect(m.upload).not.toHaveBeenCalled();page.onShow();await choosing;
    expect(m.upload).not.toHaveBeenCalled();expect(page.data).toMatchObject({photoEditorVisible:true,photoEditorFiles:[{path:"/synthetic/picture.jpg",size:100}]});
    await page.photoEditorConfirmed({detail:{contextKey:page.data.photoEditorContext,files:page.data.photoEditorFiles}});
    expect(page.data.files).toEqual([expect.objectContaining({id:image,state:"uploaded"})]);expect(page.data).toMatchObject({uploadBusy:false,dirty:true});
  });
  it("drops a chooser result after unload or account change",async()=>{
    const chosen=deferred(),page=editor();page.mediaVisible=true;wxMock.chooseMedia.mockReturnValue(chosen.promise);
    const choosing=page.chooseImages();await flush();page.onUnload();chosen.resolve({tempFiles:[{tempFilePath:"/synthetic/private.jpg",size:100}]});await choosing;
    expect(m.upload).not.toHaveBeenCalled();expect(page.data.files).toEqual([]);
  });
  it("restores failed local image choices honestly with their owning text backup",async()=>{
    const page=editor({files:[{id:"local-image",localPath:"/synthetic/picture.jpg",previewUrl:"",size:100,state:"failed",progress:0,error:"上传失败"}]});page.mediaVisible=true;page.flushLocalBackup();
    const restored=instance();restored.mediaVisible=true;restored.applyDraft(draft());
    expect(restored.data).toMatchObject({body:"本次真实感受",dirty:true});
    expect(restored.data.files).toEqual([expect.objectContaining({state:"failed",localPath:"/synthetic/picture.jpg"})]);
    await restored.saveDraft();expect(m.request).not.toHaveBeenCalled();
  });
  it("restores legacy text without replaying retired consent facts or crossing owner/version scope",()=>{
    const page=editor();page.mediaVisible=true;page.flushLocalBackup();
    const key=[...storage.keys()].find(value=>value.startsWith("cisme.ugcDraftBackup.v2."))!;
    storage.set(key,{...(storage.get(key) as Record<string,unknown>),aiUsage:"generated",aiDeclarationChosen:true,rightsConfirmed:true,publicConsentConfirmed:true});
    const restored=instance();restored.mediaVisible=true;restored.applyDraft(draft({aiUsage:"assisted"}));
    expect(restored.data).toMatchObject({body:"本次真实感受",dirty:true});
    for(const field of ["aiUsage","aiIndex","aiDeclarationChosen","rightsConfirmed","publicConsentConfirmed"])expect(restored.data).not.toHaveProperty(field);
    restored.flushLocalBackup();const rewritten=storage.get(key);
    for(const field of ["aiUsage","aiDeclarationChosen","rightsConfirmed","publicConsentConfirmed"])expect(rewritten).not.toHaveProperty(field);
    const nextVersion=instance();nextVersion.mediaVisible=true;nextVersion.applyDraft(draft({version:2,body:"服务端较新版本"}));
    expect(nextVersion.data).toMatchObject({body:"服务端较新版本",dirty:false});
    m.token="member-b";const anotherOwner=instance();anotherOwner.mediaVisible=true;
    anotherOwner.applyDraft(draft({ownerId:"dddddddd-dddd-4ddd-8ddd-dddddddddddd",body:"另一账号的内容"}));
    expect(anotherOwner.data).toMatchObject({body:"另一账号的内容",dirty:false});
  });
  it("does not navigate away when an asynchronous exit save returns after unload",async()=>{
    const save=deferred(),page=editor();page.mediaVisible=true;wxMock.showActionSheet.mockResolvedValue({tapIndex:0});m.request.mockReturnValue(save.promise);
    const leaving=page.back();await flush();page.onUnload();save.resolve(draft({version:2}));await leaving;expect(wxMock.navigateBack).not.toHaveBeenCalled();
  });
  it("requests state filtering from the server and drops the old filter page",async()=>{
    const old=deferred(),page=instance();page.mediaVisible=true;
    m.request.mockImplementation(({path}:any)=>path.includes("state=all")?old.promise:Promise.resolve({items:[{id:post,title:"审核稿",state:"pending_review",version:3,imageCount:0}],matchingTotal:1,nextCursor:null}));
    const first=page.loadList();page.selectDraftFilter({currentTarget:{dataset:{state:"pending_review"}}});await flush();old.resolve({items:[{id:"old",title:"旧草稿",state:"draft"}],matchingTotal:8,nextCursor:"old"});await first;
    expect(page.data).toMatchObject({draftFilter:"pending_review",listTotal:1,listCursor:null});expect(page.data.drafts.map((item:any)=>item.id)).toEqual([post]);
    expect(m.request.mock.calls.some(([value])=>value.path.includes("state=pending_review"))).toBe(true);
  });
  it("restores the editor after native preview without losing dirty text",async()=>{
    const page=editor({files:[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"",size:100,state:"uploaded",progress:100,error:""}]});page.mediaVisible=true;
    m.request.mockResolvedValue({draftsEnabled:true,publicEnabled:false});page.previewImage({currentTarget:{dataset:{id:image}}});page.onHide();
    expect(page.nativeMedia).toBe("preview");page.onShow();await flush();expect(page.data).toMatchObject({body:"本次真实感受",dirty:true,uploadBusy:false});expect(page.data.files[0].id).toBe(image);
  });
  it("keeps another account's late creation response out of the editor",async()=>{
    const created=deferred(),page=instance();page.mediaVisible=true;
    m.request.mockImplementation(({method}:any)=>method==="POST"?created.promise:Promise.resolve({publicEnabled:false,draftsEnabled:true,items:[],matchingTotal:0,nextCursor:null}));
    page.onLoad({new:"1"});page.onShow();await flush();m.token="member-b";page.onShow();created.resolve(draft({body:"member-a private"}));await flush();
    expect(page.data.postId).toBe("");expect(page.data.body).toBe("");expect(page.data.listMode).toBe(true);
  });
  it("clears only the confirmed deleted post backup after an unknown delete result",async()=>{
    const page=editor();page.mediaVisible=true;page.flushLocalBackup();
    const other=editor({postId:"dddddddd-dddd-4ddd-8ddd-dddddddddddd",body:"另一篇仍需保留"});other.flushLocalBackup();
    page.data.listMode=true;page.data.drafts=[{id:post,title:"我的草稿",state:"draft",version:1,imageCount:0}];wxMock.showModal.mockResolvedValue({confirm:true});
    let ownReads=0;m.request.mockImplementation(async({path,method}:any)=>{if(method==="DELETE")throw {code:"NETWORK_TIMEOUT"};if(path===`/v1/me/ugc/posts/${post}`)return draft({state:++ownReads===1?"draft":"deleted",version:ownReads});return {items:[],matchingTotal:0,nextCursor:null};});
    await page.deleteListDraft({currentTarget:{dataset:{id:post}}});await flush();
    expect([...storage.keys()].some(key=>key.includes(post))).toBe(false);expect([...storage.keys()].some(key=>key.includes(other.data.postId))).toBe(true);
    expect(m.request.mock.calls.filter(([value])=>value.method==="DELETE")).toHaveLength(1);
  });
  it("never deletes an existing public version through a draft deletion, including a stale list row",async()=>{
    const page=instance({listMode:true,loading:false,drafts:[{id:post,title:"新版草稿",state:"draft",version:3,imageCount:0,publicVersionActive:true}]});page.mediaVisible=true;
    await page.deleteListDraft({currentTarget:{dataset:{id:post}}});expect(wxMock.showModal).not.toHaveBeenCalled();expect(m.request).not.toHaveBeenCalled();
    page.data.drafts[0].publicVersionActive=undefined;wxMock.showModal.mockResolvedValue({confirm:true});m.request.mockResolvedValue(draft({version:3,publicVersionActive:true}));
    await page.deleteListDraft({currentTarget:{dataset:{id:post}}});expect(page.data.error).toContain("仍有已发布版本");
    expect(m.request.mock.calls.filter(([value])=>value.method==="DELETE")).toHaveLength(0);expect(page.data.busy).toBe(false);
  });
  it("uses the same dirty guard for the list and community exits",async()=>{
    const page=editor();page.mediaVisible=true;wxMock.showActionSheet.mockResolvedValue({tapIndex:1});
    await page.showMyPosts();await page.returnToCommunity();expect(wxMock.showActionSheet).toHaveBeenCalledTimes(2);expect(wxMock.switchTab).not.toHaveBeenCalled();expect(page.data.postId).toBe(post);
    wxMock.showActionSheet.mockResolvedValue({tapIndex:2});await page.returnToCommunity();expect(wxMock.switchTab).toHaveBeenCalledWith(expect.objectContaining({url:"/pages/community/index"}));
  });
  it("allows an informed exit from an unresolved write without claiming to discard an already sent operation",async()=>{
    const page=editor();page.mediaVisible=true;m.request.mockRejectedValue({code:"NETWORK_TIMEOUT"});await page.saveDraft();
    wxMock.showModal.mockResolvedValue({confirm:true});await page.showMyPosts();
    expect(wxMock.showActionSheet).not.toHaveBeenCalled();expect(wxMock.showModal).toHaveBeenCalledWith(expect.objectContaining({content:expect.stringContaining("离开不会撤销"),cancelText:"继续核对"}));
    expect(page.data.listMode).toBe(true);expect(page.pendingWrite).toBeNull();expect([...storage.keys()].some(key=>key.includes(post))).toBe(true);
  });
  it("ignores a delayed image error from an older preview URL or page epoch",()=>{
    const page=editor({epoch:3,files:[{id:image,localPath:"",previewUrl:"new-preview",size:100,state:"uploaded",progress:100,error:""}]});page.mediaVisible=true;
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:2,preview:"new-preview"}}});
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:3,preview:"old-preview"}}});expect(page.data.files[0].previewUrl).toBe("new-preview");
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:3,preview:"new-preview"}}});expect(page.data.files[0].previewUrl).toBe("");
  });
  it("releases the chooser busy state when a native chooser is cancelled while hidden",async()=>{
    const chosen=deferred(),page=editor();page.mediaVisible=true;wxMock.chooseMedia.mockReturnValue(chosen.promise);m.request.mockResolvedValue({draftsEnabled:true,publicEnabled:false});
    const choosing=page.chooseImages();await flush();page.onHide();chosen.reject({errMsg:"chooseMedia:fail cancel"});await flush();page.onShow();await choosing;
    expect(page.data).toMatchObject({uploadBusy:false,body:"本次真实感受"});
  });
  it("releases recovery controls when a delayed known rejection settles during a return-state check",async()=>{
    const saving=deferred(),checking=deferred(),page=editor();page.mediaVisible=true;
    m.request.mockImplementation(({method,path}:any)=>method==="PUT"?saving.promise:path==="/v1/ugc/status"?Promise.resolve({draftsEnabled:true,publicEnabled:true}):checking.promise);
    const pending=page.saveDraft();page.onHide();page.onShow();await flush();expect(page.data.recoveryBusy).toBe(true);
    saving.reject({status:422,title:"请修正内容"});await pending;expect(page.data).toMatchObject({busy:false,recoveryBusy:false,writeRecovery:"",dirty:true});
    checking.resolve(draft());await flush();expect(page.data.error).toBe("请修正内容");
  });
  it("keeps an unchanged server version unresolved and allows a retained-input exit",async()=>{
    const page=editor();page.mediaVisible=true;m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {code:"NETWORK_TIMEOUT"};return draft();});
    await page.saveDraft();expect(page.data).toMatchObject({writeRecovery:"save",recoveryBusy:false,dirty:true});expect(page.pendingWrite).not.toBeNull();
    wxMock.showModal.mockResolvedValue({confirm:true});expect(await page.confirmLeave()).toBe(true);expect(wxMock.showActionSheet).not.toHaveBeenCalled();
    expect(m.request.mock.calls.filter(([value])=>value.method==="PUT")).toHaveLength(1);
  });
  it("resumes a readonly preview cancelled by hide even when a valid local image still exists",async()=>{
    const first=deferred(),page=editor({state:"pending_review",dirty:false,files:[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"",size:100,state:"uploaded",progress:100,error:""}]});page.mediaVisible=true;
    let previews=0;m.request.mockImplementation(({path,registerAbort}:any)=>{
      if(path.endsWith("preview-url")){if(++previews===1){registerAbort?.(()=>first.reject({code:"REQUEST_ABORTED"}));return first.promise;}return Promise.resolve({url:"fresh-preview"});}
      return Promise.resolve({draftsEnabled:true,publicEnabled:false});});
    const loading=page.loadMediaPreviews([image],page.data.epoch,m.token,post);page.onHide();await loading;
    expect(page.data.files[0]).toMatchObject({localPath:"/synthetic/image.jpg",previewUrl:"",error:""});
    page.onShow();await flush();expect(previews).toBe(2);expect(page.data.files[0]).toMatchObject({localPath:"/synthetic/image.jpg",previewUrl:"fresh-preview",error:""});
  });
  it("compares readonly image errors against their actual remote-first source and preserves a local fallback",()=>{
    const page=editor({state:"pending_review",epoch:4,files:[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"fresh-preview",size:100,state:"uploaded",progress:100,error:""}]});page.mediaVisible=true;
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:4,preview:"/synthetic/image.jpg"}}});expect(page.data.files[0].previewUrl).toBe("fresh-preview");
    page.previewFailed({currentTarget:{dataset:{id:image,epoch:4,preview:"fresh-preview"}}});expect(page.data.files[0]).toMatchObject({previewUrl:"",localPath:"/synthetic/image.jpg"});
  });
  it.each(["pending_review","awaiting_publication"])("opens %s images using the rendered remote-first source and a local fallback when needed",state=>{
    const second="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const page=editor({state,files:[{id:image,localPath:"/synthetic/expired.jpg",previewUrl:"fresh-preview",size:100,state:"uploaded",progress:100,error:""},
      {id:second,localPath:"/synthetic/local-fallback.jpg",previewUrl:"",size:100,state:"uploaded",progress:100,error:""}]});page.mediaVisible=true;
    page.previewImage({currentTarget:{dataset:{id:image}}});
    expect(wxMock.previewImage).toHaveBeenLastCalledWith(expect.objectContaining({current:"fresh-preview",urls:["fresh-preview","/synthetic/local-fallback.jpg"]}));
    page.previewImage({currentTarget:{dataset:{id:second}}});
    expect(wxMock.previewImage).toHaveBeenLastCalledWith(expect.objectContaining({current:"/synthetic/local-fallback.jpg",urls:["fresh-preview","/synthetic/local-fallback.jpg"]}));
  });
  it("reloads the exact post after its public detail returns and reflects a confirmed deletion",async()=>{
    const page=editor({state:"published",publicVersionActive:true,dirty:false});page.mediaVisible=true;
    m.request.mockImplementation(async({path}:any)=>path==="/v1/ugc/status"?{draftsEnabled:true,publicEnabled:true}:draft({state:"deleted",version:5,publicVersionActive:false}));
    page.openPublishedPost();page.onHide();page.onShow();await flush();
    expect(page.data).toMatchObject({state:"deleted",publicVersionActive:false,version:5,dirty:false,recoveryBusy:false});
    expect(m.request.mock.calls.some(([value])=>value.path===`/v1/me/ugc/posts/${post}`)).toBe(true);expect(m.request.mock.calls.some(([value])=>value.method)).toBe(false);
  });
  it("keeps dirty text and images when public-detail deletion returns, and exits without offering an impossible save",async()=>{
    const files=[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"known-preview",size:100,state:"uploaded",progress:100,error:""}];
    const page=editor({state:"published",publicVersionActive:true,title:"未保存标题",files});page.mediaVisible=true;
    m.request.mockImplementation(async({path}:any)=>path==="/v1/ugc/status"?{draftsEnabled:true,publicEnabled:true}:path===`/v1/me/ugc/posts/${post}`?draft({state:"deleted",version:5,body:"旧服务端正文",publicVersionActive:false}):{items:[],matchingTotal:0,nextCursor:null});
    page.openPublishedPost();page.onHide();page.onShow();await flush();
    expect(page.data).toMatchObject({state:"deleted",publicVersionActive:false,version:1,dirty:true,title:"未保存标题",body:"本次真实感受",files});
    await page.saveDraft();expect(m.request.mock.calls.some(([value])=>value.method)).toBe(false);
    wxMock.showModal.mockResolvedValue({confirm:true});await page.showMyPosts();await flush();
    expect(wxMock.showActionSheet).not.toHaveBeenCalled();expect(wxMock.showModal).toHaveBeenCalledWith(expect.objectContaining({title:"这篇内容已删除",content:expect.stringContaining("离开后无法从投稿列表找回")}));
    expect([...storage.keys()].some(key=>key.includes(post))).toBe(true);expect(page.data.listMode).toBe(true);
  });
  it("drops a public-detail return read after its account changes",async()=>{
    const latest=deferred(),page=editor({state:"published",publicVersionActive:true,dirty:false});page.mediaVisible=true;
    m.request.mockImplementation(({path}:any)=>path===`/v1/me/ugc/posts/${post}`?latest.promise:Promise.resolve({draftsEnabled:true,publicEnabled:true,items:[],matchingTotal:0,nextCursor:null}));
    page.openPublishedPost();page.onHide();page.onShow();await flush();m.token="member-b";page.onShow();
    latest.resolve(draft({state:"deleted",version:5}));await flush();expect(page.data).toMatchObject({postId:"",ownerId:"",body:"",listMode:true});
  });
  it("preserves hidden dirty input across hide/show and refuses a stale-version appeal without discarding it",async()=>{
    const files=[{id:image,localPath:"/synthetic/image.jpg",previewUrl:"known-preview",size:100,state:"uploaded",progress:100,error:""}];
    const page=editor({state:"hidden",title:"未保存修改",files});page.mediaVisible=true;page.shown=true;
    m.request.mockResolvedValue({draftsEnabled:true,publicEnabled:false});page.onHide();page.onShow();await flush();
    expect(page.data).toMatchObject({state:"hidden",dirty:true,title:"未保存修改",body:"本次真实感受",files,version:1});
    expect(m.request.mock.calls.some(([value])=>value.path===`/v1/me/ugc/posts/${post}`)).toBe(false);
    await page.submitAppeal();expect(m.request.mock.calls.some(([value])=>value.method==="POST")).toBe(false);expect(wxMock.showModal).not.toHaveBeenCalled();
    expect(page.data.error).toContain("重新打开后再申请申诉");
    page.syncUnloadWarning();expect(wxMock.enableAlertBeforeUnload).toHaveBeenLastCalledWith({message:"修改尚未保存，请先保留需要的内容。"});
  });
  it.each(["hidden","deleted"])("preserves dirty local input when an unknown save reads a different %s snapshot and blocks reloading it away",async state=>{
    const files=[{id:image,localPath:"/synthetic/local.jpg",previewUrl:"known-preview",size:100,state:"uploaded",progress:100,error:""}];
    const page=editor({title:"本机未保存标题",files,publicVersionActive:true});page.mediaVisible=true;
    m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {status:409,code:"UGC_VERSION_CONFLICT"};return draft({state,version:4,title:"服务端旧标题",body:"服务端已有正文",hiddenReason:"处理记录",publicVersionActive:false});});
    expect(await page.saveDraft()).toBeNull();expect(page.data).toMatchObject({state,publicVersionActive:false,version:1,dirty:true,title:"本机未保存标题",body:"本次真实感受",files,writeRecovery:"",recoveryBusy:false,hiddenReason:"处理记录"});
    expect(page.pendingWrite).toBeNull();expect(page.data.notice).toContain("离开后无法从投稿列表找回");
    const reads=m.request.mock.calls.length;await page.reloadRemoteDraft();await page.submit();await page.submitAppeal();
    expect(page.data).toMatchObject({dirty:true,title:"本机未保存标题",body:"本次真实感受",files,version:1});expect(m.request.mock.calls).toHaveLength(reads);
    expect(m.request.mock.calls.some(([value])=>value.method==="POST")).toBe(false);
  });
  it.each(["hidden","deleted"])("prioritizes a matching %s terminal fact over marking an uncertain save successful",async state=>{
    const page=editor();page.mediaVisible=true;
    m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {code:"NETWORK_TIMEOUT"};return draft({state,version:4,body:page.data.body,rightsConfirmed:true,publicConsentConfirmed:true});});
    expect(await page.saveDraft()).toBeNull();expect(page.data).toMatchObject({state,version:1,dirty:true,writeRecovery:"",busy:false});
    expect([...storage.keys()].some(key=>key.includes(post))).toBe(true);expect(page.data.notice).not.toBe("草稿已保存。");
  });
  it.each(["hidden","deleted"])("keeps local input when %s is first discovered inside reload's asynchronous exit check",async state=>{
    const files=[{id:image,localPath:"/synthetic/local.jpg",previewUrl:"known-preview",size:100,state:"uploaded",progress:100,error:""}];
    const page=editor({title:"本机未保存标题",files});page.mediaVisible=true;let reads=0;
    m.request.mockImplementation(async({method}:any)=>{if(method==="PUT")throw {code:"NETWORK_TIMEOUT"};if(++reads===1)throw {code:"NETWORK_ERROR"};return draft({state,version:5,title:"服务端标题",body:"服务端正文"});});
    await page.saveDraft();expect(page.data).toMatchObject({state:"draft",writeRecovery:"save",dirty:true});expect(page.pendingWrite).not.toBeNull();
    const load=vi.spyOn(page,"loadDraft");wxMock.showModal.mockResolvedValue({confirm:true});await page.reloadRemoteDraft();
    expect(load).not.toHaveBeenCalled();expect(page.data).toMatchObject({state,dirty:true,title:"本机未保存标题",body:"本次真实感受",files,version:1,writeRecovery:""});
    expect(wxMock.showModal).toHaveBeenCalledOnce();expect(wxMock.showModal).toHaveBeenCalledWith(expect.objectContaining({title:state==="deleted"?"这篇内容已删除":"这篇内容已下架",content:expect.stringContaining("离开后无法从投稿列表找回")}));
    expect(reads).toBe(2);expect(m.request.mock.calls.some(([value])=>value.method==="POST")).toBe(false);
  });
});

it('shows published success only for the actual published response, without a human-review stage',async()=>{
 const page=editor();page.mediaVisible=true;
 m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):draft({state:'published',version:4,revision:3,publishedRevision:3,publicVersionActive:true,directPublication:true,body:page.data.body}));
 await page.submit();expect(page.data).toMatchObject({state:'published',publicVersionActive:true,notice:'已发布。',busy:false});
 expect(page.data.notice).not.toContain('审核');
 expect(page.data.publicationComplete).toBe(true);
 expect(wxMock.redirectTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:`/pages/post/index?id=${post}&source=formal`}));
});
it('keeps an automatic check failure editable and does not label it published',async()=>{
 const page=editor();page.mediaVisible=true;const body=page.data.body;
 m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body}):draft({state:'rejected',version:4,body,directPublication:true,reviewNote:'检查未完成'}));
 await page.submit();expect(page.data).toMatchObject({state:'rejected',publicVersionActive:false,body,reviewNote:'检查未完成',notice:'发布未完成，请修改内容后重试。'});
});
it('lets an author revise a pending publication using a versioned draft without republishing it',async()=>{
 const page=editor({state:'pending_review',dirty:false,version:3});page.mediaVisible=true;
 m.request.mockResolvedValue(draft({version:4,body:page.data.body}));await page.editPendingPublication();
 expect(m.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({method:'PUT',path:`/v1/me/ugc/posts/${post}/draft`,data:expect.objectContaining({expectedVersion:3})}));
 expect(page.data).toMatchObject({state:'draft',publicVersionActive:false,notice:'草稿已保存。'});
});

describe('publication completion navigation',()=>{
 const pending=(body='本次真实感受')=>draft({state:'pending_review',version:3,revision:3,directPublication:true,body});
 const published=(body='本次真实感受')=>draft({state:'published',version:4,revision:3,publishedRevision:3,publicVersionActive:true,directPublication:true,body});
 it('opens a confirmed lost-response publication without submitting twice',async()=>{
  const page=editor();page.mediaVisible=true;
  m.request.mockImplementation(async({method}:any)=>{if(method==='PUT')return draft({version:2,body:page.data.body});if(method==='POST')throw {code:'NETWORK_TIMEOUT'};return published();});
  await page.submit();
  expect(wxMock.redirectTo).toHaveBeenCalledOnce();
  expect(m.request.mock.calls.filter(([r])=>r.method==='POST')).toHaveLength(1);
 });
 it('automatically follows pending image checks into the published post',async()=>{
  vi.useFakeTimers();const page=editor({files:[{id:image,localPath:'wxfile://photo',previewUrl:'',size:100,state:'uploaded',progress:100,error:''}]});page.mediaVisible=true;
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):method==='POST'?pending():published());
  await page.submit();expect(wxMock.redirectTo).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(page.data).toMatchObject({state:'published',publicationComplete:true});
  expect(wxMock.redirectTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({url:`/pages/post/index?id=${post}&source=formal`}));
  expect(m.request.mock.calls.filter(([r])=>r.method==='POST')).toHaveLength(1);
 });
 it('pauses on hide, ignores the old read and resumes on return',async()=>{
  vi.useFakeTimers();const result=deferred(),page=editor();page.mediaVisible=true;let ownReads=0;
  m.request.mockImplementation(async({path,method}:any)=>path==='/v1/ugc/status'?{publicEnabled:true,draftsEnabled:true}:method==='PUT'?draft({version:2,body:page.data.body}):method==='POST'?pending():++ownReads===1?result.promise:published());
  await page.submit();await vi.advanceTimersByTimeAsync(2000);page.onHide();result.resolve(published());await flush();
  expect(wxMock.redirectTo).not.toHaveBeenCalled();
  page.onShow();await flush();expect(wxMock.redirectTo).toHaveBeenCalledOnce();
 });
 it('does not navigate an unloaded page or a different signed-in member',async()=>{
  vi.useFakeTimers();const result=deferred(),page=editor();page.mediaVisible=true;
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):method==='POST'?pending():result.promise);
  await page.submit();await vi.advanceTimersByTimeAsync(2000);m.token='member-b';page.onUnload();result.resolve(published());await flush();
  expect(wxMock.redirectTo).not.toHaveBeenCalled();expect(page.data.publicationComplete).toBe(false);
 });
 it('keeps private edits and an existing published editor out of completion navigation',async()=>{
  const page=editor();page.mediaVisible=true;
  page.applyDraft(published(),false);expect(wxMock.redirectTo).not.toHaveBeenCalled();
  page.data.dirty=true;m.request.mockResolvedValue(draft({version:5,revision:4,publicVersionActive:true,body:page.data.body}));
  await page.saveDraft();expect(page.data.publicationComplete).toBe(false);expect(wxMock.redirectTo).not.toHaveBeenCalled();
 });
 it('cancels tracking before editing and ignores a late published result',async()=>{
  vi.useFakeTimers();const result=deferred(),page=editor();page.mediaVisible=true;let saves=0;
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:++saves===1?2:5,revision:saves===1?2:4,body:page.data.body}):method==='POST'?pending():result.promise);
  await page.submit();await vi.advanceTimersByTimeAsync(2000);await page.editPendingPublication();result.resolve(published());await flush();
  expect(page.data).toMatchObject({state:'draft',version:5,publicationComplete:false});expect(wxMock.redirectTo).not.toHaveBeenCalled();
 });
 it('retains a failed check and never opens the previous public revision',async()=>{
  vi.useFakeTimers();const page=editor();page.mediaVisible=true;
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):method==='POST'?pending():draft({state:'rejected',version:4,revision:3,publicVersionActive:true,body:page.data.body,directPublication:true,reviewNote:'请修改内容'}));
  await page.submit();await vi.advanceTimersByTimeAsync(2000);
  expect(page.data).toMatchObject({state:'rejected',publicationComplete:false,body:'本次真实感受',reviewNote:'请修改内容'});expect(wxMock.redirectTo).not.toHaveBeenCalled();
 });
 it('bounds automatic reads and rechecks the same publication on return',async()=>{
  vi.useFakeTimers();const page=editor();page.mediaVisible=true;let done=false;
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):done?published():pending());
  await page.submit();await vi.advanceTimersByTimeAsync(60000);
  expect(m.request.mock.calls.filter(([r])=>!r.method)).toHaveLength(15);expect(wxMock.redirectTo).not.toHaveBeenCalled();
  page.onHide();done=true;page.onShow();await flush();expect(wxMock.redirectTo).toHaveBeenCalledOnce();
  expect(m.request.mock.calls.filter(([r])=>r.method==='POST')).toHaveLength(1);
 });
 it('offers navigation retry without making a second publication',async()=>{
  const page=editor();page.mediaVisible=true;wxMock.redirectTo.mockImplementationOnce(({fail}:any)=>fail());
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):published());
  await page.submit();expect(page.data).toMatchObject({publicationComplete:true,error:'帖子已发布，可稍后查看。'});
  await page.submit();await page.saveDraft();page.openPublicationResult();
  expect(wxMock.redirectTo).toHaveBeenCalledTimes(2);expect(m.request).toHaveBeenCalledTimes(2);
 });
 it('returns to the same post after editing without adding another detail page',async()=>{
  const page=editor();page.mediaVisible=true;
  Object.assign(globalThis,{getCurrentPages:()=>[{route:'pages/community-post/index',data:{postId:post}},page]});
  m.request.mockImplementation(async({method}:any)=>method==='PUT'?draft({version:2,body:page.data.body}):published());
  await page.submit();expect(wxMock.navigateBack).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({delta:1}));
  expect(wxMock.redirectTo).not.toHaveBeenCalled();
 });
 it('keeps content on a failed status read and retries without resubmitting',async()=>{
  vi.useFakeTimers();const page=editor();page.mediaVisible=true;let reads=0;
  m.request.mockImplementation(async({method}:any)=>{if(method==='PUT')return draft({version:2,body:page.data.body});if(method==='POST')return pending();if(++reads===1)throw {code:'NETWORK_TIMEOUT'};return published();});
  await page.submit();await vi.advanceTimersByTimeAsync(2000);
  expect(page.data).toMatchObject({state:'pending_review',body:'本次真实感受',publicationComplete:false,error:'暂时无法确认发布结果，请稍后查看。'});
  await vi.advanceTimersByTimeAsync(2000);expect(wxMock.redirectTo).toHaveBeenCalledOnce();
  expect(m.request.mock.calls.filter(([r])=>r.method==='POST')).toHaveLength(1);
 });
});

it.each(['recovered','hidden','revoked','changed','expired'])('keeps automatic preview renewal read-only when %s',async kind=>{
 vi.useFakeTimers();
 try{
  const page=editor({epoch:6,files:[{id:image,localPath:'',previewUrl:'stale-preview',size:100,state:'uploaded',progress:100,error:''}]});
  page.mediaVisible=true;
  m.request.mockImplementation(async({path,method}:any)=>{
    expect(path).toBe(`/v1/me/ugc/posts/${post}/media/${image}/preview-url`);expect(method).toBeUndefined();
    if(kind==='revoked')throw {status:403};
    return {url:'renewed-preview',expiresAt:new Date(Date.now()+(kind==='expired'?-100:60000)).toISOString()};
  });
  const event={currentTarget:{dataset:{id:image,epoch:6,preview:'stale-preview',round:0}}};
  page.previewFailed(event);page.previewFailed(event);
  if(kind==='hidden')page.onHide();if(kind==='changed')m.token='another';
  await vi.advanceTimersByTimeAsync(6000);await flush();
  expect(m.request).toHaveBeenCalledTimes(['hidden','changed'].includes(kind)?0:kind==='expired'?2:1);
  expect(page.data.files[0].previewUrl).toBe(kind==='recovered'?'renewed-preview':'');
  expect(m.upload).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
