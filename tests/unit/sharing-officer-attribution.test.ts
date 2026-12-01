import {beforeEach,it,expect,vi} from 'vitest';
const m=vi.hoisted(()=>({request:vi.fn(),token:'',origin:'https://staging-api.cisme.cn'}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request}));
let storage:Map<string,any>;
const a='a'.repeat(32),b='b'.repeat(32),tokenA='A'.repeat(43),tokenB='B'.repeat(43),key='cisme.officer-visits.v1';
function deferred(){let resolve!:(v:any)=>void;const promise=new Promise<any>(yes=>resolve=yes);return {promise,resolve};}
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();m.token='';m.origin='https://staging-api.cisme.cn';storage=new Map();
 (globalThis as any).wx={getStorageSync:(k:string)=>storage.get(k),setStorageSync:(k:string,v:any)=>storage.set(k,structuredClone(v))};
 (globalThis as any).getApp=()=>({globalData:{sessionToken:m.token,apiBaseUrl:m.origin}});
});
it('persists a failed anonymous visit and retries the same visit key before binding on login',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');m.request.mockRejectedValueOnce({code:'NETWORK_ERROR'});
 await expect(api.incomingOfficerShare(a,'test-product')).rejects.toMatchObject({code:'NETWORK_ERROR'});const original=m.request.mock.calls[0]![0].data.visitKey;expect(storage.get(key)).toHaveLength(1);
 m.token='owner-a';m.request.mockImplementation(async(o:any)=>{
  if(o.path==='/v1/me/share-visits/recover')throw {status:404};
  return o.path.includes('/visits')?{productCode:'test-product',visitToken:tokenA}:{recorded:true};
 });
 await api.flushOfficerVisits();expect(m.request.mock.calls[2]![0].data.visitKey).toBe(original);expect(m.request.mock.calls[3]![0]).toMatchObject({idempotencyKey:'touch-'+tokenA,data:{action:'bind_visit',input:{visitToken:tokenA}}});expect(storage.get(key)).toHaveLength(0);
});

it('sends both clicks in original capture order and retains unacknowledged data on a lost response',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');
 const store=await import('../../apps/miniprogram/services/share-visit-store');
 m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'}).mockResolvedValueOnce({productCode:null,visitToken:tokenB});
 await expect(api.incomingOfficerShare(a)).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});
 await api.incomingOfficerShare(b);
 const original=store.shareRecoveryEntries(true).map(x=>x.payload);
 expect(original.map(x=>x.shareId)).toEqual([a,b]);
 expect(original[0]?.capture?.stream).toBe(original[1]?.capture?.stream);
 m.token='verified-session';
 store.identifyShareVisitor(m.token,'verified-member');
 m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'});
 await expect(api.flushOfficerVisits()).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});
 expect(storage.get(key)).toHaveLength(2);
 m.request.mockResolvedValueOnce({settledShareVisits:[0,1]});
 await api.flushOfficerVisits();
 expect(m.request).toHaveBeenLastCalledWith(expect.objectContaining({path:'/v1/me/share-visits/recover',data:{visits:original}}));
 expect(storage.get(key)).toEqual([]);
});
it('keeps a gift or community referral that has no catalog product',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');
 m.request.mockResolvedValueOnce({productCode:null,visitToken:tokenA});
 await api.incomingOfficerShare(a);
 expect(storage.get(key)).toEqual([expect.objectContaining({shareId:a,token:tokenA})]);
 m.token='signed-in-member';m.request.mockResolvedValueOnce({recorded:true});
 await api.flushOfficerVisits();
 expect(m.request.mock.calls.at(-1)?.[0].data.input.visitToken).toBe(tokenA);
 expect(storage.get(key)).toEqual([]);
});
it('drains visits arriving during a current flush without deadlocking or dropping a recommendation',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution'),first=deferred();m.token='owner-a';
 m.request.mockImplementation((o:any)=>o.path.includes(a)?first.promise:o.path.includes(b)?Promise.resolve({productCode:'test-product',visitToken:tokenB}):Promise.resolve({recorded:true}));
 const one=api.incomingOfficerShare(a,'test-product'),two=api.incomingOfficerShare(b,'test-product');
 first.resolve({productCode:'test-product',visitToken:tokenA});await Promise.all([one,two,api.flushOfficerVisits()]);
 const binds=m.request.mock.calls.map(c=>c[0]).filter(c=>c.data.action==='bind_visit');expect(binds).toHaveLength(2);expect(new Set(binds.map(c=>c.data.input.visitToken))).toEqual(new Set([tokenA,tokenB]));expect(storage.get(key)).toHaveLength(0);
});
it('keeps staging recommendations out of another API environment after a late response',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution'),pending=deferred();m.request.mockReturnValue(pending.promise);
 const op=api.incomingOfficerShare(a,'test-product');m.origin='https://api.cisme.cn';m.token='other-owner';pending.resolve({productCode:'test-product',visitToken:tokenA});await op;await api.flushOfficerVisits();
 expect(m.request).toHaveBeenCalledTimes(1);expect(storage.get(key)[0]).not.toHaveProperty('token');
});
it('retains a failed identity binding and reuses its idempotency key',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');m.request.mockResolvedValue({productCode:'test-product',visitToken:tokenA});await api.incomingOfficerShare(a,'test-product');m.token='owner-a';
 m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'});await expect(api.flushOfficerVisits()).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});expect(storage.get(key)).toHaveLength(1);
 m.request.mockResolvedValue({recorded:true});await api.flushOfficerVisits();expect(m.request.mock.calls[1]![0].idempotencyKey).toBe(m.request.mock.calls[2]![0].idempotencyKey);expect(storage.get(key)).toHaveLength(0);
});
it('binds the checkout visit independently of other queued shares and preserves it on timeout',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');
 m.request.mockResolvedValueOnce({productCode:null,visitToken:tokenA}).mockResolvedValueOnce({productCode:'test-product',visitToken:tokenB});
 await api.incomingOfficerShare(a);
 await api.incomingOfficerShare(b,'test-product');
 const selected={shareId:b,visitKey:storage.get(key)[1].visitKey};
 m.token='checkout-owner';
 m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'}).mockResolvedValueOnce({recorded:true});
 await expect(api.flushOfficerVisits(selected)).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});
 expect(storage.get(key)).toHaveLength(2);
 await api.flushOfficerVisits(selected);
 expect(m.request.mock.calls.slice(2).map(([call])=>call.idempotencyKey)).toEqual(['touch-'+tokenB,'touch-'+tokenB]);
 expect(storage.get(key)).toEqual([expect.objectContaining({shareId:a})]);
});
it('drops a definitively invalid link without blocking unrelated checkout, and rejects corrupted recovery data',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');m.request.mockRejectedValue({code:'SHARING_LINK_NOT_FOUND'});expect(await api.incomingOfficerShare(a)).toBeNull();expect(storage.get(key)).toHaveLength(0);
 storage.set(key,[{shareId:'bad'}]);m.token='owner-a';await expect(api.flushOfficerVisits()).rejects.toMatchObject({code:'SHARING_RECOVERY_INVALID'});
});

it('resolves a queued anonymous visit before identity creation and blocks only a transient unresolved visit',async()=>{
 const api=await import('../../apps/miniprogram/services/officer-attribution');m.request.mockRejectedValue({code:'NETWORK_TIMEOUT'});await expect(api.incomingOfficerShare(a)).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});
 const original=m.request.mock.calls[0]![0].data.visitKey;await expect(api.prepareOfficerLoginVisits()).rejects.toMatchObject({code:'NETWORK_TIMEOUT'});expect(m.token).toBe('');
 m.request.mockResolvedValue({productCode:'test-product',visitToken:tokenA});await api.prepareOfficerLoginVisits();expect(m.request.mock.calls.at(-1)![0].data.visitKey).toBe(original);expect(storage.get(key)[0].token).toBe(tokenA);expect(m.request.mock.calls.every(([o])=>o.path.endsWith('/visits'))).toBe(true);
 m.token='newly-created-member';m.request.mockResolvedValue({recorded:true});await api.flushOfficerVisits();expect(storage.get(key)).toHaveLength(0);
});

it('preserves a pending visit when App.onShow runs before the app instance exists, then binds once after readiness',async()=>{const api=await import('../../apps/miniprogram/services/officer-attribution'),entry={origin:JSON.stringify([m.origin,null]),shareId:a,visitKey:'synthetic-startup-visit-key',token:tokenA};storage.set(key,[entry]);(globalThis as any).getApp=()=>undefined;await expect(api.flushOfficerVisits()).resolves.toBeUndefined();expect(storage.get(key)).toEqual([entry]);expect(m.request).not.toHaveBeenCalled();m.token='confirmed-owner';(globalThis as any).getApp=()=>({globalData:{sessionToken:m.token,apiBaseUrl:m.origin}});m.request.mockResolvedValue({recorded:true});await api.flushOfficerVisits();expect(m.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({idempotencyKey:'touch-'+tokenA}));expect(storage.get(key)).toEqual([]);});

it('keeps unfinished registration visits for the verified member through leaving and a new session', async () => {
 const shares = await import('../../apps/miniprogram/services/officer-attribution');
 const store = await import('../../apps/miniprogram/services/share-visit-store');
 m.request.mockResolvedValueOnce({productCode:null,visitToken:tokenA});
 await shares.incomingOfficerShare(a);
 m.token = 'first-session';
 store.identifyShareVisitor(m.token, 'first-member');
 m.request.mockRejectedValueOnce({code:'MEMBER_REGISTRATION_REQUIRED'});
 await expect(shares.flushOfficerVisits()).rejects.toMatchObject({code:'MEMBER_REGISTRATION_REQUIRED'});
 store.releaseShareVisitSession(false);
 expect(storage.get(key)).toEqual([expect.objectContaining({memberId:'first-member',token:tokenA})]);

 m.token = 'other-session';
 store.identifyShareVisitor(m.token, 'other-member');
 const before = m.request.mock.calls.length;
 await shares.flushOfficerVisits();
 expect(m.request).toHaveBeenCalledTimes(before);
 store.releaseShareVisitSession(false);

 // Simulate restoring the same identity after the original app process ended.
 vi.resetModules();
 const restoredShares = await import('../../apps/miniprogram/services/officer-attribution');
 const restoredStore = await import('../../apps/miniprogram/services/share-visit-store');
 m.token = 'fresh-session';
 restoredStore.identifyShareVisitor(m.token, 'first-member');
 m.request.mockResolvedValueOnce({recorded:true});
 await restoredShares.flushOfficerVisits();
 expect(m.request).toHaveBeenLastCalledWith(expect.objectContaining({idempotencyKey:'touch-'+tokenA}));
 expect(storage.get(key)).toEqual([]);
});

it('preserves a new anonymous click if the retained login expires before identity recovery', async () => {
 const shares = await import('../../apps/miniprogram/services/officer-attribution');
 const store = await import('../../apps/miniprogram/services/share-visit-store');
 m.token = 'expired-session';
 m.request.mockResolvedValueOnce({productCode:null,visitToken:tokenA});
 m.request.mockRejectedValueOnce({code:'AUTH_EXPIRED'});
 await expect(shares.incomingOfficerShare(a)).rejects.toMatchObject({code:'AUTH_EXPIRED'});
 store.releaseShareVisitSession(true);
 expect(storage.get(key)).toHaveLength(1);
 m.token = 'current-session';
 store.identifyShareVisitor(m.token, 'current-member');
 m.request.mockResolvedValueOnce({recorded:true});
 await shares.flushOfficerVisits();
 expect(m.request).toHaveBeenLastCalledWith(expect.objectContaining({idempotencyKey:'touch-'+tokenA}));
 expect(storage.get(key)).toEqual([]);
});

it('recovers earlier legacy-link clicks after offline resolution without crossing member logins', async () => {
 const shares = await import('../../apps/miniprogram/services/share');
 const store = await import('../../apps/miniprogram/services/share-visit-store');
 const visits = () => storage.get(store.contentVisitStorage);
 m.request.mockRejectedValueOnce({code:'NETWORK_TIMEOUT'});
 await shares.registerIncomingShare(a, 'invite', 'home');
 const firstKey = visits()[0].visitKey;
 m.request.mockResolvedValueOnce({targetType:'invite',targetRef:'home'}).mockResolvedValueOnce({recorded:true});
 await shares.registerIncomingShare(b, 'invite', 'home');
 expect(visits()).toHaveLength(2);
 m.token = 'first-session';
 store.identifyShareVisitor(m.token, 'first-member');
 store.releaseShareVisitSession(false);
 m.token = 'other-session';
 store.identifyShareVisitor(m.token, 'other-member');
 const before = m.request.mock.calls.length;
 await shares.attributePendingShare();
 expect(m.request).toHaveBeenCalledTimes(before);
 store.releaseShareVisitSession(false);
 m.token = 'new-first-session';
 store.identifyShareVisitor(m.token, 'first-member');
 m.request.mockImplementation(async options => options.method === 'POST'
  ? {recorded:true} : {targetType:'invite',targetRef:'home'});
 await shares.attributePendingShare();
 const submitted = m.request.mock.calls.slice(before).map(([options]) => options);
 expect(submitted.find(options => options.path.endsWith('/visits'))?.data.visitKey).toBe(firstKey);
 expect(submitted.filter(options => options.path.endsWith('/attributions/identity')).map(options => options.path))
  .toEqual([`/v1/shares/${a}/attributions/identity`, `/v1/shares/${b}/attributions/identity`]);
 expect(visits()).toEqual([]);
});

it('recovers the already-recorded legacy pending payload used before this version', async () => {
 const shares = await import('../../apps/miniprogram/services/share');
 const store = await import('../../apps/miniprogram/services/share-visit-store');
 storage.set(store.contentVisitStorage, {shareId:a,visitKey:'legacy-recorded-visit'});
 m.token = 'member-session';
 store.identifyShareVisitor(m.token, 'member');
 m.request.mockResolvedValueOnce({credited:true});
 await shares.attributePendingShare();
 expect(m.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
  path:`/v1/shares/${a}/attributions/identity`,data:{visitKey:'legacy-recorded-visit'}
 }));
 expect(storage.get(store.contentVisitStorage)).toEqual([]);
});
