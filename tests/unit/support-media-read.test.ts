import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";

const env=vi.hoisted(()=>({
  token:"test-owner",revision:1,closed:false,download:vi.fn(),read:vi.fn(),auth:vi.fn(),request:vi.fn(),
  preview:vi.fn(),toast:vi.fn()
}));
vi.mock("../../apps/miniprogram/services/api",()=>({
  request:env.request,downloadPrivateMedia:env.download,requireMemberAccess:()=>true,
  historicalCommerceToken:()=>env.token,historicalCommerceClosed:()=>env.closed,
  requireHistoricalCommerceAccess:()=>true,retainMemberSnapshot:()=>true,uploadAuthorized:vi.fn()
}));
vi.mock("../../apps/miniprogram/services/commerce-command-store",()=>({commerceContextRevision:()=>env.revision}));
vi.mock("../../apps/miniprogram/services/authority",()=>({
  authorityProjection:env.auth,hasCapability:(_:unknown,cap:string)=>cap==="support.read"
}));
vi.mock("../../apps/miniprogram/services/page-requests",()=>({pageRead:env.read,cancelPageReads:vi.fn()}));
vi.mock("../../apps/miniprogram/services/layout",()=>({currentChromeStyle:()=>""}));

const conversation={id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",version:6,status:"human_active"};
const file=(id:string,extra:Record<string,unknown>={})=>({id,previewPath:"/v1/support/media/"+id,mimeType:"image/jpeg",sizeBytes:1024,...extra});
const message=(n=1,attachments=[file("a")])=>({id:"message-"+n,sequence:n,attachments,body:"",senderType:"user",
  createdAt:"2026-12-26T01:00:00.000Z",contentType:"image",orderCard:null});
const fresh=()=>({conversation:{...conversation},messages:[],latestCursor:1,olderCursor:null,contextVersion:4,contextStartSequence:0,assignedToMe:false});
function deferred<T>(){
  let resolve!:(v:T)=>void,reject!:(e:unknown)=>void;
  const promise=new Promise<T>((ok,fail)=>{resolve=ok;reject=fail;});
  return {resolve,reject,promise,abort:vi.fn()};
}
const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve();};
const event=(mediaId="a")=>({currentTarget:{dataset:{mediaId}}});
const jobs:ReturnType<typeof deferred<string>>[]=[];
type Role="member"|"operator";
const definitions:Record<Role,any>={member:null,operator:null};
function mount(role:Role,rows=[message()]){
  const def=definitions[role];
  for(const row of rows)for(const a of row.attachments)if(a.previewPath.startsWith("/v1/support/media/"))
    a.previewPath=(role==="member"?"/v1/me/support/media/":`/v1/management/support/conversations/${conversation.id}/media/`)+a.id;
  const p={...def,mediaDownloads:[],snapshotToken:env.token,viewOwner:env.token,
    viewEnvironment:JSON.stringify(["https://mock.invalid",null,null]),readRevision:env.revision,
    data:{...structuredClone(def.data),id:conversation.id,conversation:{...conversation},contextVersion:4,contextStartSequence:0,
      historyLoaded:true,loading:false,visible:true,pageAlive:true,messages:rows,syncCursor:1,readCursor:1,maxSeenSequence:1,closedRights:env.closed},
    setData:vi.fn(function(this:any,patch:Record<string,unknown>,done?:()=>void){
      for(const [path,value]of Object.entries(patch)){
        const trail=path.replace(/\[(\d+)\]/g,".$1").split(".");
        let current=this.data;
        for(const key of trail.slice(0,-1))current=current[key];
        current[trail.at(-1)!]=structuredClone(value);
      }
      done?.();
    }),
    loadOwnIdentity:vi.fn(),publishPresence:vi.fn(),markRead:vi.fn(),startPolling:vi.fn(),schedulePoll:vi.fn(),loadAftersales:vi.fn()
  };
  return p;
}
beforeEach(async()=>{
  vi.resetModules();vi.useFakeTimers();vi.clearAllMocks();jobs.length=0;
  env.token="test-owner";env.revision=1;env.closed=false;
  env.auth.mockReset().mockResolvedValue({version:1,managementAvailable:true});
  env.read.mockReset().mockImplementation(async()=>fresh());
  env.download.mockReset().mockImplementation(()=>{const job=deferred<string>();jobs.push(job);return job;});
  vi.stubGlobal("wx",{nextTick:(f:()=>void)=>f(),previewImage:env.preview,showToast:env.toast});
  vi.stubGlobal("getApp",()=>({globalData:{sessionToken:env.token,apiBaseUrl:"https://mock.invalid"}}));
  let registered:any;
  vi.stubGlobal("Page",(page:any)=>{registered=page;});
  await import("../../apps/miniprogram/pages/support/index");definitions.member=registered;
  await import("../../apps/miniprogram/pages/management-support-chat/index");definitions.operator=registered;
});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();});

it("keeps the same ID and path isolated across member and operator pages",async()=>{
  const a=mount("member"),b=mount("operator");
  a.downloadMedia(a.data.messages);b.downloadMedia(b.data.messages);
  expect(jobs).toHaveLength(2);
  a.abortDownloads();expect(jobs[0]!.abort).toHaveBeenCalledOnce();expect(jobs[1]!.abort).not.toHaveBeenCalled();
  jobs[1]!.resolve("wxfile://operator.jpg");jobs[0]!.resolve("wxfile://member-old.jpg");await flush();
  expect(a.setData).not.toHaveBeenCalled();
  expect(b.data.messages[0].attachments[0].localPath).toBe("wxfile://operator.jpg");
  expect(a.mediaDownloads).toHaveLength(0);expect(b.mediaDownloads).toHaveLength(0);
});
it("allows the closed-rights handle only on its owning member order conversation",()=>{
  env.closed=true;
  const member=mount("member"),operator=mount("operator");
  member.downloadMedia(member.data.messages);operator.downloadMedia(operator.data.messages);
  expect(env.download.mock.calls).toEqual([["/v1/me/support/media/a",true],[`/v1/management/support/conversations/${conversation.id}/media/a`]]);
});
describe.each(["member","operator"] as const)("%s support attachment lifecycle",role=>{
  it("deduplicates in-flight items and patches only the current row and file after history prepends and reorder",async()=>{
    const p=mount(role,[message(2,[file("a"),file("b")])]);
    p.downloadMedia(p.data.messages);p.downloadMedia(structuredClone(p.data.messages));
    expect(jobs).toHaveLength(2);
    p.data.messages.unshift(message(1,[file("x")]));p.data.messages[1].attachments.reverse();
    jobs[1]!.resolve("wxfile://b.jpg");await flush();
    expect(p.setData).toHaveBeenCalledWith({"messages[1].attachments[0].previewFailed":false,"messages[1].attachments[0].localPath":"wxfile://b.jpg"});
    expect(p.data.messages[1].attachments[1].localPath).toBeUndefined();
    expect(p.mediaDownloads).toHaveLength(1);
    jobs[0]!.reject({status:403});await flush();
    expect(p.setData).toHaveBeenLastCalledWith({"messages[1].attachments[1].previewFailed":true});
    expect(p.mediaDownloads).toHaveLength(0);
    p.previewImage(event("b"));
    expect(env.preview).toHaveBeenCalledWith({current:"wxfile://b.jpg",urls:["wxfile://b.jpg"]});
    expect(env.request).not.toHaveBeenCalled();
  });
  it("bounds automatic recovery, never downloads from a preview tap and preserves ready siblings",async()=>{
    const p=mount(role,[message(1,[file("a"),file("b"),file("gone",{previewPath:""}),file("cached",{localPath:"wxfile://cached.jpg"})])]);
    p.downloadMedia(p.data.messages);expect(jobs).toHaveLength(2);
    jobs[0]!.reject({status:503});jobs[1]!.resolve("");await flush();
    const files=p.data.messages[0].attachments;
    p.downloadMedia(p.data.messages);p.previewImage(event("gone"));p.previewImage(event());
    expect(env.toast).not.toHaveBeenCalled();expect(jobs).toHaveLength(2);expect(env.preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);expect(jobs).toHaveLength(4);expect(env.download.mock.calls[2]![0]).toBe(files[0].previewPath);
    jobs[2]!.resolve("wxfile://new.jpg");jobs[3]!.reject({status:503});await flush();
    await vi.advanceTimersByTimeAsync(1800);expect(jobs).toHaveLength(5);jobs[4]!.reject({status:503});await flush();
    expect(files[0].previewFailed).toBe(false);expect(files[1].previewFailed).toBe(true);
    p.downloadMedia(p.data.messages);p.previewImage(event("b"));await vi.advanceTimersByTimeAsync(9000);
    expect(jobs).toHaveLength(5);expect(p.mediaDownloads).toHaveLength(0);p.previewImage(event());
    expect(env.preview).toHaveBeenCalledWith({current:"wxfile://new.jpg",urls:["wxfile://new.jpg","wxfile://cached.jpg"]});
    expect(env.request).not.toHaveBeenCalled();
  });
  it.each([401,403,404,410])("does not retry a denied or expired attachment (%s)",async status=>{
    const p=mount(role);p.downloadMedia(p.data.messages);jobs[0]!.reject({status});await vi.advanceTimersByTimeAsync(5000);
    expect(jobs).toHaveLength(1);expect(p.data.messages[0].attachments[0].previewFailed).toBe(true);
  });
  it("refuses a different conversation or unauthorised media route",()=>{
    const p=mount(role,[message(1,[file("a",{previewPath:"/v1/management/support/conversations/other/media/a"}),file("b",{previewPath:"https://unrelated.invalid/other"})])]);
    p.downloadMedia(p.data.messages);expect(env.download).not.toHaveBeenCalled();
    expect(p.data.messages[0].attachments.every((a:any)=>a.previewFailed)).toBe(true);
  });
  it.each(["token","topic","abort"])("cancels scheduled media recovery on %s changes",async change=>{
    const p=mount(role);p.downloadMedia(p.data.messages);jobs[0]!.reject({status:503});await flush();
    if(change==="abort")p.abortDownloads();else if(change==="token")env.token="other";else p.data.contextVersion++;
    await vi.advanceTimersByTimeAsync(5000);expect(jobs).toHaveLength(1);expect(p.mediaDownloads).toHaveLength(0);
    expect(p.setData).not.toHaveBeenCalled();
  });
  it.each(["owner","revision","epoch","conversation","topic","hidden","removed","message-id","file-id","path","newer-local"])("discards delayed success and failure after %s changes",async change=>{
    const p=mount(role,[message(1,[file("a"),file("b")])]);
    p.downloadMedia(p.data.messages);
    const msg=p.data.messages[0];
    switch(change){
      case "owner":env.token="other-owner";break;
      case "revision":env.revision++;break;
      case "epoch":p.lifecycleEpoch++;break;
      case "conversation":p.data.id="different";p.data.conversation.id="different";break;
      case "topic":p.data.contextVersion++;break;
      case "hidden":p.data.visible=false;break;
      case "removed":p.data.messages=[];break;
      case "message-id":msg.id="another-row";break;
      case "file-id":for(const f of msg.attachments)f.id+="-new";break;
      case "path":for(const f of msg.attachments)f.previewPath+="/v2";break;
      case "newer-local":for(const f of msg.attachments)f.localPath="wxfile://newer.jpg";break;
    }
    jobs[0]!.resolve("wxfile://old.jpg");jobs[1]!.reject({status:404});await flush();
    expect(p.setData).not.toHaveBeenCalled();
    expect(p.mediaDownloads).toHaveLength(0);
    if(change==="newer-local")expect(msg.attachments[0].localPath).toBe("wxfile://newer.jpg");
  });
  it("does not preview cached bytes or invoke retry on behalf of a different account",()=>{
    const p=mount(role,[message(1,[file("a",{previewFailed:true}),file("b",{localPath:"wxfile://old.jpg"})])]);
    env.token="another-account";p.previewImage(event());p.previewImage(event("b"));
    expect(env.download).not.toHaveBeenCalled();expect(env.preview).not.toHaveBeenCalled();
  });
  it("resumes an interrupted pending attachment on an empty increment without restarting ready or failed ones",async()=>{
    const p=mount(role,[message(1,[file("a"),file("b",{previewFailed:true}),file("c",{localPath:"wxfile://cached.jpg"})])]);
    p.downloadMedia(p.data.messages);p.onHide();
    expect(jobs[0]!.abort).toHaveBeenCalledOnce();expect(p.mediaDownloads).toHaveLength(0);
    await p.onShow();await flush();
    expect(env.download.mock.calls.map(v=>v[0])).toEqual([p.data.messages[0].attachments[0].previewPath,p.data.messages[0].attachments[0].previewPath]);
    jobs[0]!.resolve("wxfile://retired.jpg");await flush();
    expect(p.mediaDownloads).toHaveLength(1);
    expect(p.data.messages[0].attachments[0].localPath).toBeUndefined();
    jobs[1]!.resolve("wxfile://active.jpg");await flush();
    expect(p.data.messages[0].attachments[0].localPath).toBe("wxfile://active.jpg");
    expect(p.data.messages[0].attachments[1].previewFailed).toBe(true);
    expect(p.mediaDownloads).toHaveLength(0);
  });
});
it("waits for both renewed support access and a fresh conversation before resuming an operator attachment",async()=>{
  const p=mount("operator"),permission=deferred<any>(),thread=deferred<any>();
  env.auth.mockReturnValueOnce(permission.promise);env.read.mockReturnValueOnce(thread.promise);
  p.onHide();const showing=p.onShow();await flush();
  expect(jobs).toHaveLength(0);
  permission.resolve({version:1,managementAvailable:true});await flush();
  expect(env.read).toHaveBeenCalledOnce();expect(jobs).toHaveLength(0);
  thread.resolve(fresh());await showing;expect(jobs).toHaveLength(1);
});
it.each([401,403,404])("leaves no operator media or requests after a denied thread read (%i)",async status=>{
  const p=mount("operator");
  env.read.mockRejectedValueOnce({status});
  p.onHide();await p.onShow();
  expect(p.data).toMatchObject({accessDenied:true,messages:[],conversation:null});
  expect(jobs).toHaveLength(0);
});
