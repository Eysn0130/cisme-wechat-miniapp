import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {emptyAddressDraft,mergeAddressDraft} from '../../apps/miniprogram/pages/settings/address-draft';

const request=vi.hoisted(()=>vi.fn());
vi.mock('../../apps/miniprogram/services/api',()=>({request}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>'',motionDuration:()=>0,shouldReduceMotion:()=>false}));
const saved={id:'address-a',isDefault:false,version:3,province:'上海市',city:'上海市',district:'浦东新区',detail:'合成地址 1 号',label:'home'};
const event={currentTarget:{dataset:{id:saved.id}}};
const draft=()=>mergeAddressDraft(emptyAddressDraft(),{recipientName:'合成收件人',phone:'13800000001',
  region:['上海市','上海市','浦东新区'],regionCodes:['310000','310100','310115'],regionSource:'picker',regionNeedsConfirmation:false,detail:saved.detail},false);
function waitFor<T>(){
  let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
let page:any,session:string;
const host={removeStorageSync:vi.fn(),setStorageSync:vi.fn(),showModal:vi.fn(),getClipboardData:vi.fn()};
beforeEach(async()=>{
  vi.resetModules();vi.clearAllMocks();request.mockReset();session='test-session-a';
  vi.stubGlobal('getApp',()=>({globalData:{sessionToken:session}}));
  vi.stubGlobal('wx',host);
  vi.stubGlobal('Page',(def:any)=>{
    page={...def,data:{...structuredClone(def.data),memberId:'test-a',addresses:[saved],addressesReady:true,editingAddresses:true},
      syncUnloadGuard:vi.fn(),setData(patch:object,cb?:()=>void){Object.assign(this.data,patch);cb?.();}};
  });
  await import('../../apps/miniprogram/pages/settings/index');
});
afterEach(()=>vi.unstubAllGlobals());
function replaceMember(){
  session='test-session-b';
  page.clearMemberSnapshot();
  page.setData({memberId:'test-b',addressBusy:true,addressDirty:true,addressEditorOpen:true,
    addressDraft:draft(),operationStatus:'新会话正在保存',addressRecoveryAvailable:true});
}
it.each(['save','default','conflict'])('does not release another session’s address lock after a delayed %s operation',async task=>{
  const pending=waitFor<any>();
  request.mockReturnValueOnce(pending.promise);
  page.setData({addressEditorOpen:task!=='default',addressDraft:task==='conflict'?{...draft(),id:saved.id}:draft(),addressDirty:true});
  const write=task==='save'?page.saveAddress():task==='default'?page.setDefaultAddress(event):page.loadConflictedAddress();
  expect(request).toHaveBeenCalledTimes(1);
  replaceMember();
  pending.resolve({enabled:true,addresses:[saved]});await write;
  expect(page.data).toMatchObject({addressBusy:true,addressDirty:true,operationStatus:'新会话正在保存',addressesError:'',addresses:[]});
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.removeStorageSync).not.toHaveBeenCalled();
});
it('a stale leave confirmation cannot delete a different account’s draft',async()=>{
  const answer=waitFor<{confirm:boolean}>();
  host.showModal.mockReturnValueOnce(answer.promise);
  page.setData({addressEditorOpen:true,addressDraft:draft(),addressDirty:true});
  const close=page.cancelAddressEdit();
  replaceMember();answer.resolve({confirm:true});await close;
  expect(host.removeStorageSync).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({memberId:'test-b',addressEditorOpen:true,addressDirty:true,addressRecoveryAvailable:true});
});
it.each(['replace','type','save'])('does not apply a late clipboard callback after %s',async change=>{
  page.setData({addressEditorOpen:true,addressDraft:draft()});
  page.pasteAndRecognizeAddress();
  const callback=host.getClipboardData.mock.calls[0]![0].success;
  if(change==='replace'){await page.cancelAddressEdit();await page.newAddress();}
  if(change==='type')page.editAddressQuickInput({detail:{value:'手动填写'}});
  if(change==='save')page.setData({addressBusy:true});
  const before=structuredClone(page.data);
  callback({data:'上次剪贴板 13800000003 上海市浦东新区旧地址'});
  expect(page.data).toEqual(before);
});
it.each([true,false])('uses the refreshed address book to reconcile a default change without resubmitting (%s)',async changed=>{
  request.mockRejectedValueOnce({title:'暂时无法确认修改结果'}).mockResolvedValueOnce({enabled:true,addresses:[{...saved,isDefault:changed}]});
  await page.setDefaultAddress(event);
  expect(request.mock.calls.map(([o])=>o.method||'GET')).toEqual(['POST','GET']);
  expect(page.data.addressBusy).toBe(false);
  if(changed)expect(page.data.operationStatus).toBe('默认地址已更新');
  else expect(page.data.addressesError).toBe('暂时无法确认修改结果');
});
it.each([true,false])('retains deletion outcome after the confirming address read (%s)',async deleted=>{
  host.showModal.mockResolvedValueOnce({confirm:true});
  request.mockRejectedValueOnce({title:'删除未完成'}).mockResolvedValueOnce({enabled:true,addresses:deleted?[]:[saved]});
  await page.deleteAddress(event);
  expect(request.mock.calls.map(([o])=>o.method||'GET')).toEqual(['DELETE','GET']);
  expect(page.data.addressBusy).toBe(false);
  if(deleted)expect(page.data.operationStatus).toBe('收货地址已删除');
  else expect(page.data.addressesError).toBe('删除未完成');
});
it.each(['copy','parse'])('does not transfer a deferred %s callback to another editor',operation=>{
  page.setData({addressEditorOpen:true,addressConflict:true,addressDraft:{...draft(),id:saved.id},addressQuickInput:'合成地址 2 号'});
  let delayed!:(()=>void);
  page.setData=function(patch:any,cb?:()=>void){Object.assign(page.data,patch);if(cb)delayed=cb;};
  if(operation==='copy')page.saveConflictedAsNew();else page.recognizeAddressText();
  expect(delayed).toBeTypeOf('function');
  replaceMember();
  page.data.addressBusy=false;
  const before=structuredClone(page.data);
  delayed();
  expect(page.data).toEqual(before);
  expect(request).not.toHaveBeenCalled();
  expect(host.setStorageSync).not.toHaveBeenCalled();
});
it('does not discard another member’s recovered draft after a delayed new-address choice',async()=>{
  const answer=waitFor<{confirm:boolean;cancel:boolean}>();
  host.showModal.mockReturnValueOnce(answer.promise);
  page.setData({addressRecoveryAvailable:true});
  const opening=page.newAddress();
  replaceMember();answer.resolve({confirm:false,cancel:true});await opening;
  expect(host.removeStorageSync).not.toHaveBeenCalled();
  expect(page.data).toMatchObject({addressEditorOpen:true,addressRecoveryAvailable:true,addressDirty:true});
});
it('keeps the original submission key when an interrupted create is retried',async()=>{
  page.setData({addressEditorOpen:true,addressDirty:true,addressDraft:draft()});
  request.mockRejectedValueOnce({status:504});
  const key=page.data.addressDraft.clientRequestKey;
  await page.saveAddress();
  expect(page.data).toMatchObject({addressBusy:false,addressDirty:true,addressEditorOpen:true});
  expect(host.setStorageSync).toHaveBeenCalledWith('cisme.addressDraft.v1',expect.objectContaining({ownerMemberId:'test-a'}));
  request.mockResolvedValueOnce({id:saved.id}).mockResolvedValueOnce({enabled:true,addresses:[saved]});
  await page.saveAddress();
  expect(request.mock.calls.filter(([o])=>o.method==='POST').map(([o])=>o.idempotencyKey)).toEqual([key,key]);
  expect(page.data).toMatchObject({addressBusy:false,addressDirty:false,addressEditorOpen:false});
});
