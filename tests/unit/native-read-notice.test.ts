// @vitest-environment jsdom
import {createRequire} from 'node:module';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,vi,beforeEach,afterEach} from 'vitest';
import {nativePageComponents} from '../helpers/native-page-template';
import {noteReadFailure,watchReadRecovery,transientReadFailure} from '../../apps/miniprogram/services/read-recovery';
import {invalidateCommerceRecoveryContext} from '../../apps/miniprogram/services/commerce-command-store';

const simulator=createRequire(import.meta.url)('miniprogram-simulate');
const shared=nativePageComponents(simulator);
const mounted:any[]=[];
let owner:{data:Record<string,unknown>};
let context:{sessionToken:string;apiBaseUrl:string;privacyRightsToken:string};
const listeners=new Set<(e:{isConnected:boolean})=>void>();
const network=(isConnected:boolean)=>listeners.forEach(fn=>fn({isConnected}));
beforeEach(()=>{
  owner={data:{id:'A',visible:true}};
  context={sessionToken:'A',apiBaseUrl:'https://synthetic.invalid',privacyRightsToken:''};
  vi.stubGlobal('getApp',()=>({globalData:context}));
  vi.stubGlobal('getCurrentPages',()=>[owner]);
  vi.stubGlobal('wx',{onNetworkStatusChange:(fn:any)=>listeners.add(fn),offNetworkStatusChange:(fn:any)=>listeners.delete(fn)});
});
afterEach(()=>{
  mounted.splice(0).forEach(c=>c.detach());
  listeners.clear();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();
});
function render(){
  const recovered=vi.fn(),navigate=vi.fn();
  const view=simulator.render(simulator.load({
    template:'<read-notice id="notice" message="{{message}}" action="{{action}}" read-key="{{key}}" busy="{{busy}}" disabled="{{locked}}" bind:recover="recovered" bind:navigate="navigate"/>',
    usingComponents:shared,data:{message:'服务暂不可用，请重试。',key:'load',action:'',busy:false,locked:false},methods:{recovered,navigate}
  }));
  view.attach(document.body);
  mounted.push(view);
  return {view,recovered,navigate};
}
it('keeps a failed read passive, clears redundant instructions and exposes only explicit navigation',async()=>{
  const {view,recovered,navigate}=render();
  expect(view.dom.querySelector('.read-notice__copy').textContent).toBe('服务暂不可用');
  expect(view.dom.querySelector('wx-button')).toBeNull();
  expect(view.dom.querySelector('.read-notice__action')).toBeNull();
  expect(listeners.size).toBe(0);
  view.setData({message:'请先登录',action:'重新登录',key:''});
  view.querySelector('#notice').querySelector('.read-notice__action').dispatchEvent('tap');
  await simulator.sleep(15);
  expect(navigate).toHaveBeenCalledOnce();
  expect(recovered).not.toHaveBeenCalled();
  view.setData({action:'',message:''});
  expect(view.dom.querySelector('.read-notice')).toBeNull();
});
const fail=()=>noteReadFailure(owner,{status:503},'/v1/catalog');
it('runs a delayed read only after a real transient failure, including a remount, and bounds repeated failures',async()=>{
  vi.useFakeTimers();
  const run=vi.fn();
  expect(watchReadRecovery('load',run)).toBeUndefined();
  for(const step of [2600,9000,30000]){
    fail();
    const stop=watchReadRecovery('load',run);
    await vi.advanceTimersByTimeAsync(step-1);
    expect(run).toHaveBeenCalledTimes(step===2600?0:step===9000?1:2);
    await vi.advanceTimersByTimeAsync(250);
    stop?.();
  }
  expect(run).toHaveBeenCalledTimes(2);
  expect(listeners.size).toBe(0);
});
it('a transient outage can recover without a tap, duplicates or polling while offline',async()=>{
  vi.useFakeTimers();
  fail();const run=vi.fn();
  watchReadRecovery('load',run);watchReadRecovery('load',run);
  network(false);
  await vi.advanceTimersByTimeAsync(360000);
  expect(run).not.toHaveBeenCalled();
  network(true);network(true);
  await vi.advanceTimersByTimeAsync(600);
  expect(run).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
});
it.each(['account','rights','origin','revision','route','order','tab','locked','hide','rejected','cancel'])('prevents stale retries after %s changes',async change=>{
  vi.useFakeTimers();
  fail();const run=vi.fn();const stop=watchReadRecovery('load',run);
  if(change==='account')context.sessionToken='B';
  if(change==='rights')context.privacyRightsToken='B';
  if(change==='origin')context.apiBaseUrl='https://other.invalid';
  if(change==='revision')invalidateCommerceRecoveryContext();
  if(change==='route')owner={data:{...owner.data}};
  if(change==='order')owner.data.id='B';
  if(change==='tab')owner.data.tab='another';
  if(change==='locked')owner.data.submitting=true;
  if(change==='hide')owner.data.visible=false;
  if(change==='rejected')noteReadFailure(owner,{status:403},'/v1/catalog');
  if(change==='cancel')stop?.();
  await vi.advanceTimersByTimeAsync(60000);
  expect(run).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});
it('does not arm a second control for a different read, an operation result, or a rate limit',()=>{
  for(const code of ['NETWORK_TLS_ERROR','NETWORK_DNS_ERROR','PERMISSION_DENIED','SHIPPING_OUTBOUND_NOT_AUTHORIZED','REQUEST_ABORTED','AUTH_EXPIRED']){
    expect(transientReadFailure({status:503,code})).toBe(false);
  }
  for(const status of [400,401,403,404,409,429])expect(transientReadFailure({status,code:'NETWORK_TIMEOUT'})).toBe(false);
  expect(transientReadFailure({status:503,retryAfterSeconds:60})).toBe(false);
  noteReadFailure(owner,{status:503},'/v1/me/commerce/command-receipts/cancel');
  expect(watchReadRecovery('load',vi.fn())).toBeUndefined();
  fail();
  expect(watchReadRecovery('load',vi.fn(),'/v1/legal')).toBeUndefined();
  expect(listeners.size).toBe(0);
});
it('registers every notice, keeping auto recovery and explicit navigation separate',()=>{
  const root='apps/miniprogram';
  const files=readdirSync(root,{recursive:true,encoding:'utf8'}).filter(f=>f.endsWith('.wxml'));
  const hosts=new Set<string>();
  for(const file of files){
    const markup=readFileSync(join(root,file),'utf8');
    for(const [node] of markup.matchAll(/<read-notice\s(?:[^>"']|"[^"]*"|'[^']*')*>/g)){
      hosts.add(file);
      // Imported WXML uses the component registry of each page that imports it.
      const hostsForFile=file.startsWith('templates/')?files.filter(f=>
        readFileSync(join(root,f),'utf8').includes('/'+file+'"')):[file];
      expect(hostsForFile.length,file).toBeGreaterThan(0);
      for(const host of hostsForFile){
        const config=JSON.parse(readFileSync(join(root,host.replace(/\.wxml$/,'.json')),'utf8'));
        expect(config.usingComponents['read-notice'],host).toBe('/components/read-notice/index');
      }
      expect(node,file).toContain('message="');
      expect(node.includes('bind:navigate='),file).toBe(node.includes(' action="'));
      expect(node.includes('bind:recover='),file).toBe(node.includes(' read-key="'));
      expect(node,file).not.toMatch(/bind:retry=| action="[^"]*(?:重试|重新加载)/);
      if(node.includes('bind:recover='))expect(node,file).not.toMatch(/ action=|bind:recover="(?:submit|retryPending|approve|requestProfit|pay|refund|confirmOrder|save|claim|reconcile|send|transfer)"/);
    }
  }
  expect(hosts.size).toBeGreaterThanOrEqual(46);
});
