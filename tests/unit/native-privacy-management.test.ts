import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({request:vi.fn(),authority:vi.fn(),requireMemberAccess:vi.fn(),resumeAuthentication:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:mocks.request,requireMemberAccess:mocks.requireMemberAccess,resumeAuthentication:mocks.resumeAuthentication}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:mocks.authority,hasCapability:(a:any,c:string)=>a?.capabilities.includes(c)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>0}));
let definition:any,token:string;
const row={id:'synthetic-request',kind:'access',message:'Synthetic private request',status:'received',response:null,version:1,due_at:'2026-10-22T00:00:00Z',execution:null};
beforeEach(()=>{vi.resetModules();vi.useFakeTimers();token='synthetic-operator';mocks.request.mockReset();mocks.requireMemberAccess.mockReset();mocks.resumeAuthentication.mockReset();mocks.authority.mockReset().mockResolvedValue({version:1,managementAvailable:true,capabilities:['privacy.request.manage']});(globalThis as any).getApp=()=>({globalData:{sessionToken:token}});(globalThis as any).Page=(p:any)=>definition=p;(globalThis as any).wx={navigateBack:vi.fn(),redirectTo:vi.fn()};});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();});
async function page(){await import('../../apps/miniprogram/pages/management-privacy/index');return {...definition,data:structuredClone(definition.data),setData(p:any){Object.assign(this.data,p);}};}
const select=(p:any)=>p.select({currentTarget:{dataset:{id:row.id}}});
describe('native privacy management lifecycle',()=>{
 it('opens authentication for a guest and lets an explicit retry resume it without reading private requests',async()=>{
  const p=await page();token='';await p.onShow();
  expect(mocks.requireMemberAccess).toHaveBeenCalledOnce();expect(mocks.authority).not.toHaveBeenCalled();expect(mocks.request).not.toHaveBeenCalled();
  expect(p.data.items).toEqual([]);expect(p.data.coreReady).toBe(false);expect(p.timer).toBeNull();
  p.retry();expect(mocks.resumeAuthentication).toHaveBeenCalledOnce();expect(mocks.request).not.toHaveBeenCalled();
 });
 it('clears sensitive rows and drafts on hide and rejects a late queue result',async()=>{const p=await page();let finish!:(x:any)=>void;mocks.request.mockImplementationOnce(()=>new Promise(r=>finish=r));const read=p.onShow();await Promise.resolve();p.onHide();finish({items:[row],nextCursor:null});await read;expect(p.data.items).toEqual([]);expect(p.data.selected).toBeNull();expect(p.data.response).toBe('');expect(p.data.coreReady).toBe(false);});
 it('shows only current capability data and clears it when a polling read is revoked',async()=>{const p=await page();mocks.request.mockResolvedValueOnce({items:[row],nextCursor:null});await p.onShow();select(p);p.onResponse({detail:{value:'private draft'}});mocks.request.mockRejectedValueOnce({status:403});await p.load(true);expect(p.data.items).toEqual([]);expect(p.data.response).toBe('');expect(p.data.coreReady).toBe(false);expect(p.timer).toBeNull();});
 it('never accepts an old account result after the session changes',async()=>{const p=await page();let finish!:(x:any)=>void;mocks.request.mockImplementationOnce(()=>new Promise(r=>finish=r));const read=p.onShow();await Promise.resolve();token='different-account';finish({items:[row],nextCursor:null});await read;expect(p.data.items).toEqual([]);expect(p.data.coreReady).toBe(false);});
 it('sends one versioned reply for repeated taps and refreshes the saved fact',async()=>{const p=await page();mocks.request.mockResolvedValueOnce({items:[row],nextCursor:null});await p.onShow();select(p);p.onResponse({detail:{value:'已受理，尚未执行导出。'}});let finish!:(x:any)=>void;mocks.request.mockImplementationOnce(()=>new Promise(r=>finish=r));const first=p.submit();await p.submit();const writes=mocks.request.mock.calls.filter(([x])=>x.method==='POST');expect(writes).toHaveLength(1);expect(writes[0]![0].data).toMatchObject({expectedVersion:1,status:'reviewing'});mocks.request.mockResolvedValueOnce({items:[{...row,status:'reviewing',version:2}],nextCursor:null});finish({version:2});await first;expect(p.data.busy).toBe(false);expect(p.data.selected).toBeNull();expect(p.data.items[0].version).toBe(2);});
 it('does not resubmit an uncertain reply and requires a fresh read before another action',async()=>{const p=await page();mocks.request.mockResolvedValueOnce({items:[row],nextCursor:null});await p.onShow();select(p);p.onResponse({detail:{value:'Test reply'}});let finish!:(r:unknown)=>void;
  mocks.request.mockRejectedValueOnce({status:504}).mockImplementationOnce(()=>new Promise(resolve=>finish=resolve));
  const attempt=p.submit();await vi.advanceTimersByTimeAsync(0);await p.submit();
  expect(p.data.coreReady).toBe(false);expect(mocks.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);
  finish({items:[{...row,status:'responded',version:2}],nextCursor:null});await attempt;
  expect(p.data.coreReady).toBe(true);expect(p.data.items[0].version).toBe(2);expect(p.data.actionError).toContain('待核对');
  expect(mocks.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);});
 it('keeps approved execution facts read-only and refreshes version conflicts without another write',async()=>{const p=await page();mocks.request.mockResolvedValueOnce({items:[{...row,status:'approved'}],nextCursor:null});await p.onShow();select(p);await p.submit();expect(mocks.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(0);
 mocks.request.mockResolvedValueOnce({items:[row],nextCursor:null});await p.load();select(p);p.onResponse({detail:{value:'Stale reply'}});mocks.request.mockRejectedValueOnce({status:409});mocks.request.mockResolvedValueOnce({items:[{...row,status:'responded',version:2}],nextCursor:null});await p.submit();expect(mocks.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);expect(p.data.selected).toBeNull();expect(p.data.items[0].version).toBe(2);});
 it('shows execution results in readable terms while preserving the underlying status',async()=>{const p=await page();mocks.request.mockResolvedValueOnce({items:[{...row,execution:{type:'export',status:'partially_succeeded'}}],nextCursor:null});await p.onShow();select(p);expect(p.data.selected.execution.status).toBe('partially_succeeded');expect(p.data.selected.executionLabel).toBe('部分完成');});
});

describe('correction and targeted privacy queue',()=>{
 const correction={...row,kind:'correct',message:'昵称：合成资料',profileVersion:3};
 const first={items:[correction],nextCursor:null};
 const next={items:[{...row,id:'second'}],nextCursor:null};
 const writes=()=>mocks.request.mock.calls.filter(([x])=>x.method==='POST');
 async function ready(){
  const p=await page();
  mocks.request.mockResolvedValueOnce(first);
  await p.onShow();select(p);
  (wx as any).showModal=vi.fn().mockResolvedValue({confirm:true});
  return p;
 }
 it('unlocks after a successful correction and polls the queue without repeating the write',async()=>{
  const p=await ready();
  mocks.request.mockResolvedValueOnce({}).mockResolvedValue(next);
  await p.executeCorrection();
  expect(p.data).toMatchObject({coreReady:true,busy:false,selected:null});
  p.select({currentTarget:{dataset:{id:'second'}}});
  expect(p.data.selected?.id).toBe('second');
  await vi.advanceTimersByTimeAsync(6000);
  expect(mocks.request).toHaveBeenCalledTimes(4);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]![0]).toMatchObject({data:{expectedVersion:1,expectedProfileVersion:3}});
 });
 it('allows read-only recovery if the correction succeeds but the queue fails',async()=>{
  const p=await ready();
  mocks.request.mockResolvedValueOnce({}).mockRejectedValueOnce({status:503}).mockResolvedValueOnce(next);
  await p.executeCorrection();
  expect(p.data).toMatchObject({coreReady:false,busy:false,selected:null,notice:''});
  p.retry();await vi.advanceTimersByTimeAsync(0);
  expect(p.canAct()).toBe(true);
  expect(writes()).toHaveLength(1);
 });
 it.each([409,504])('reads back a %i once and does not replay the correction',async status=>{
  const p=await ready();
  mocks.request.mockRejectedValueOnce({status}).mockResolvedValueOnce(next);
  await p.executeCorrection();
  expect(p.canAct()).toBe(true);expect(p.data.actionError).toBeTruthy();
  expect(writes()).toHaveLength(1);expect(p.data.items[0].id).toBe('second');
 });
 it('does not reuse the same request confirmation after re-entry',async()=>{
  const p=await ready();
  let finish!:(r:unknown)=>void;
  (wx as any).showModal=()=>new Promise(resolve=>finish=resolve);
  const attempt=p.executeCorrection();p.onHide();
  mocks.request.mockResolvedValueOnce(first);await p.onShow();select(p);
  finish({confirm:true});await attempt;expect(writes()).toHaveLength(0);
 });
 it('clears the private queue immediately on owner change during the write',async()=>{
  const p=await ready();
  mocks.request.mockImplementationOnce(async()=>{token='another-operator';return {};});
  await p.executeCorrection();
  expect(p.data).toMatchObject({busy:false,coreReady:false,selected:null,items:[],notice:''});
  expect(p.timer).toBeNull();expect(writes()).toHaveLength(1);
 });
 it('ignores the late success of a hidden page after a second queue has opened',async()=>{
  const p=await ready();
  let finish!:(r:unknown)=>void;
  mocks.request.mockImplementationOnce(()=>new Promise(resolve=>finish=resolve)).mockResolvedValueOnce(next);
  const attempt=p.executeCorrection();await vi.advanceTimersByTimeAsync(0);
  p.onHide();token='another-operator';await p.onShow();
  finish({});await attempt;
  expect(p.data).toMatchObject({coreReady:true,busy:false,notice:''});
  expect(p.data.items[0].id).toBe('second');expect(mocks.request).toHaveBeenCalledTimes(3);
 });
 it('hydrates the targeted reply once, preserves edits and respects manual close',async()=>{
  const p=await page();p.onLoad({memberId:'fixture',requestId:row.id});
  const target={...row,status:'responded',response:'已记录',waitingOn:'member'};
  mocks.request.mockResolvedValue({items:[target],nextCursor:null});
  await p.onShow();
  expect(p.data).toMatchObject({selected:{id:row.id},response:'已记录',statusIndex:2});
  p.onResponse({detail:{value:'新草稿'}});p.onStatus({detail:{value:1}});
  await vi.advanceTimersByTimeAsync(6000);
  expect(p.data).toMatchObject({response:'新草稿',statusIndex:1});
  p.closeDetail();await vi.advanceTimersByTimeAsync(6000);
  expect(p.data).toMatchObject({selected:null,response:''});
  p.onHide();await p.onShow();expect(p.data.selected).toBeNull();
  expect(writes()).toHaveLength(0);
 });
 it('never opens a different request and only consumes the target on a matching read',async()=>{
  const p=await page();p.onLoad({memberId:'fixture',requestId:row.id});
  mocks.request.mockResolvedValueOnce(next).mockResolvedValueOnce(first);
  await p.onShow();expect(p.data.selected).toBeNull();
  expect(p.data.actionError).toContain('不存在');
  await vi.advanceTimersByTimeAsync(6000);
  expect(p.data.selected?.id).toBe(row.id);
 });
});
