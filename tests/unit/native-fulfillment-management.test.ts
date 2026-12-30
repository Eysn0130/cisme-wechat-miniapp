import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';

it('gives batch identifiers the full row and preserves the permission guard on order lookup',()=>{
 const root='apps/miniprogram/pages/management-fulfillment/index.';
 const template=readFileSync(root+'wxml','utf8');
 const result=template.split('class="order batch-result">')[1]!.split('</view>')[0]!;
 expect(result).toContain('class="order-number">{{item.orderNumber || item.orderId}}');
 expect(result).toMatch(/wx:if="\{\{canOrders\}\}"[^>]+bindtap="openOrder" data-id="\{\{item.orderId\}\}"/);
 const styles=readFileSync(root+'wxss','utf8');
 expect(styles).toContain('.batch-result .order-number{grid-column:1 / -1;');
 expect(styles).toContain('.batch-result .text-button{grid-row:2}');
 expect(styles).toContain('.preview-row view{display:flex;flex-wrap:wrap;');
});
const m=vi.hoisted(()=>({request:vi.fn(),authority:vi.fn(),download:vi.fn(),release:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({request:m.request,downloadPrivateMedia:m.download}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:m.authority,hasCapability:(a:any,c:string)=>a?.capabilities.includes(c)}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/commerce-command-store',()=>({commerceContextRevision:()=>0}));
let def:any,token:string;
const rows='ORDER1\tSF\t顺丰\tSF12345\t2026-09-22T10:00:00.000Z';
beforeEach(()=>{vi.resetModules();vi.useFakeTimers();token='synthetic';m.request.mockReset().mockResolvedValue({items:[],nextCursor:null});m.authority.mockReset().mockResolvedValue({version:1,managementAvailable:true,capabilities:['commerce.fulfillment.manage']});m.release.mockReset();m.download.mockReset().mockReturnValue({promise:Promise.resolve('/tmp/synthetic.xlsx'),abort:m.release});(globalThis as any).getApp=()=>({globalData:{sessionToken:token}});(globalThis as any).Page=(p:any)=>def=p;(globalThis as any).wx={showModal:vi.fn((o:any)=>o.success({confirm:true})),openDocument:vi.fn((o:any)=>o.success()),navigateBack:vi.fn(),redirectTo:vi.fn()};});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();});
it('shows XLSX waybills verbatim and Beijing civil time without replacing the raw submission rows',async()=>{
 const p=await page();await p.onShow();
 const data='CM0001\tJD\t京东快递\t0000000123456789012345\t2026-12-28T23:59:48.000Z';
 Object.assign(wx,{
  chooseMessageFile:(o:any)=>o.success({tempFiles:[{path:'/synthetic.xlsx',size:128,name:'发货.xlsx'}]}),
  getFileSystemManager:()=>({readFile:(o:any)=>o.success({data:'ZmlsZQ=='})})
 });
 m.request.mockResolvedValueOnce({rows:data,rowCount:1,skippedRows:2});
 await p.chooseXlsx();
 expect(p.data).toMatchObject({confirmed:false,rows:data,skippedRows:2,previewRows:[{
  number:'CM0001',carrier:'京东快递',code:'JD',waybill:'0000000123456789012345',time:'2026-12-29 07:59:48'
 }]});
 p.onConfirm({detail:{value:['confirmed']}});
 p.editImportedRows();
 expect(p.data).toMatchObject({previewRows:[],fileName:'',confirmed:false,rows:data});
 expect(p.data.editorText).toBe(data.replace('2026-12-28T23:59:48.000Z','2026-12-29 07:59:48'));
 m.request.mockResolvedValueOnce({rows:data,rowCount:1,skippedRows:0});
 await p.chooseXlsx();
 p.onHide();
 expect(p.data).toMatchObject({rows:'',editorText:'',previewRows:[],fileName:'',confirmed:false});
 expect(m.request.mock.calls.some(([x])=>x.path.endsWith('/shipments/import'))).toBe(false);
});
async function page(){await import('../../apps/miniprogram/pages/management-fulfillment/index');return {...def,data:structuredClone(def.data),setData(p:any){Object.assign(this.data,p);}};}

it('requires a new confirmation after editing and freezes the Beijing-to-UTC conversion across retries',async()=>{
 const p=await page();await p.onShow();
 const input=['2026-12-29 07:59:48.123','2026-12-29T07:59:48+08:00','2026-12-28T23:59:48.000Z','2026-12-29 07:59'];
 const draft=input.map((time,i)=>['ORDER'+i,'SF','顺丰','0000000123456789012345',time].join('\t')).join('\r\n');
 p.onConfirm({detail:{value:['confirmed']}});
 p.onRows({detail:{value:draft}});
 m.request.mockClear();
 await p.submit();
 expect(m.request).not.toHaveBeenCalled();
 p.onConfirm({detail:{value:['confirmed']}});
 m.request.mockRejectedValueOnce({status:504}).mockResolvedValueOnce({results:input.map((_,i)=>({orderId:'order'+i,status:'accepted'}))});
 await p.submit();
 expect(p.frozenRows).toBe(draft);
 expect(m.request.mock.calls[0]![0].data.rows.split('\n').map((row:string)=>row.split('\t')[4])).toEqual([
  '2026-12-28T23:59:48.123Z','2026-12-28T23:59:48.000Z','2026-12-28T23:59:48.000Z','2026-12-28T23:59:00.000Z'
 ]);
 p.editImportedRows();
 p.onRows({detail:{value:'changed'}});
 await p.submit();
 expect(m.request.mock.calls[1]).toEqual(m.request.mock.calls[0]);
 expect(p.data).toMatchObject({rows:draft,batchLocked:true,batchPending:false});
 p.onHide();expect(p.frozenLines).toEqual([]);expect(p.frozenRows).toBe('');
});

it.each([
 [1,'S','快递代码'],[2,'  ','快递名称'],[2,'顺丰\u007f','快递名称'],[2,'运'.repeat(81),'快递名称'],
 [3,'12345','运单号'],[3,'1'.repeat(65),'运单号'],[4,'2026-02-29 10:01:02','北京时间'],
 [4,'2026-12-29 24:00','北京时间'],[4,'2026-12-29T00:00:61.000Z','北京时间'],[4,'2026-12-29T08:00:00-05:00','北京时间']
] as const)('rejects an invalid field in column %i of the last chunk before any writes (%s)',async(column,bad,copy)=>{
 const p=await page();await p.onShow();
 const lines=Array.from({length:26},(_,i)=>rows.replace('ORDER1','ORDER'+i));
 const cells=lines[25]!.split('\t');cells[column]=bad;lines[25]=cells.join('\t');
 p.onRows({detail:{value:lines.join('\n')}});
 p.onConfirm({detail:{value:['confirmed']}});
 m.request.mockClear();
 await p.submit();
 expect(m.request).not.toHaveBeenCalled();
 expect(p.data.notice).toContain('第 26 行');
 expect(p.data.notice).toContain(copy);
 expect(p.canEditBatch()).toBe(true);expect(p.batchKey).toBe('');
 expect(p.data.confirmed).toBe(false);
});
it('fulfillment-only capability can load without order-read permission',async()=>{const p=await page();await p.onShow();expect(p.data.coreReady).toBe(true);expect(m.request).toHaveBeenCalledWith(expect.objectContaining({path:expect.stringContaining('/v1/management/shipments?')}));});
it('clears sensitive drafts and late responses after hiding',async()=>{const p=await page();let done!:(x:any)=>void;m.request.mockImplementationOnce(()=>new Promise(r=>done=r));const load=p.onShow();await Promise.resolve();p.data.rows=rows;p.onHide();done({items:[{id:'old'}],nextCursor:null});await load;expect(p.data.items).toEqual([]);expect(p.data.rows).toBe('');expect(p.data.coreReady).toBe(false);});
it('keeps the same immutable key for uncertain batch retries and blocks duplicate taps',async()=>{const p=await page();await p.onShow();p.data.rows=rows;p.data.confirmed=true;let fail!:(x:any)=>void;m.request.mockImplementationOnce(()=>new Promise((_,r)=>fail=r));const first=p.submit();await p.submit();fail({status:504});await first;const key=p.batchKey;expect(p.data.batchPending).toBe(true);p.newBatch();expect(p.batchKey).toBe(key);m.request.mockResolvedValueOnce({results:[{orderId:'synthetic',status:'accepted'}]});await p.submit();const writes=m.request.mock.calls.map(([x])=>x).filter(x=>x.method==='POST');expect(writes).toHaveLength(2);expect(writes.every(x=>x.idempotencyKey===key&&x.data.rows===rows)).toBe(true);expect(p.data.results[0].status).toBe('accepted');});
it('does not register malformed rows or unconfirmed dispatch',async()=>{const p=await page();await p.onShow();p.data.rows=rows;await p.submit();p.data.confirmed=true;p.data.rows='bad';await p.submit();expect(m.request.mock.calls.some(([x])=>x.method==='POST')).toBe(false);});
it('revocation after download prevents opening and cleans the private file',async()=>{const p=await page();await p.onShow();m.authority.mockResolvedValueOnce({version:1,managementAvailable:false,capabilities:[]});await p.exportExcel();expect((globalThis as any).wx.openDocument).not.toHaveBeenCalled();expect(m.release).toHaveBeenCalled();expect(p.data.coreReady).toBe(false);});
it('session change while foreground clears drafts and releases downloads on polling',async()=>{const p=await page();await p.onShow();await p.exportExcel();p.data.rows=rows;token='changed';await p.recheck();expect(p.data.rows).toBe('');expect(p.data.coreReady).toBe(false);expect(m.release).toHaveBeenCalled();});
it('shows per-row partial results without treating Excel as shipping truth',async()=>{const p=await page();await p.onShow();p.data.rows=rows+'\n'+rows.replace('ORDER1','ORDER2').replace('SF12345','SF23456');p.data.confirmed=true;m.request.mockResolvedValueOnce({results:[{orderId:'one',status:'accepted'},{orderId:'two',status:'rejected',code:'SHIPMENT_ALREADY_EXISTS'}]});await p.submit();expect(p.data.results).toHaveLength(2);expect(p.data.notice).toBe('已登记 1 单，1 单未登记');expect(p.data.batchPending).toBe(false);});
it('does not invent a new retry key after an uncertain request is interrupted by navigation',async()=>{const p=await page();await p.onShow();p.data.rows=rows;p.data.confirmed=true;m.request.mockRejectedValueOnce({status:504});await p.submit();p.onHide();m.request.mockResolvedValueOnce({items:[],nextCursor:null});await p.onShow();p.data.rows=rows;p.data.confirmed=true;await p.submit();expect(m.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);expect(p.data.notice).toContain('中断');await p.reconcileBatch();expect(p.data.batchPending).toBe(false);expect(p.data.rows).toBe('');});
it('processes a workbook larger than 25 rows in stable idempotent chunks and retains partial results',async()=>{
 const p=await page();await p.onShow();p.data.rows=Array.from({length:51},(_,i)=>rows.replace('ORDER1',`ORDER${i}`)).join('\n');p.data.confirmed=true;
 m.request.mockImplementation(async(o:any)=>o.method==='POST'?{results:o.data.rows.split('\n').map((row:string)=>({orderId:row.split('\t')[0],status:'accepted'}))}:{items:[],nextCursor:null});
 await p.submit();const writes=m.request.mock.calls.map(([x])=>x).filter(x=>x.method==='POST');
 expect(writes.map(x=>x.data.rows.split('\n').length)).toEqual([25,25,1]);expect(new Set(writes.map(x=>x.idempotencyKey)).size).toBe(3);
 expect(p.data.completedRows).toBe(51);expect(p.data.results).toHaveLength(51);expect(p.data.batchPending).toBe(false);
 expect(p.data.confirmed).toBe(false);
 p.onConfirm({detail:{value:['confirmed']}});
 expect(p.data.confirmed).toBe(false);
 p.data.confirmed=true; // stale tap must also fail the method-level guard
 await p.submit();
 expect(m.request.mock.calls.map(([x])=>x).filter(x=>x.method==='POST')).toEqual(writes);
 p.newBatch();
 expect(p.data).toMatchObject({confirmed:false,rows:'',results:[],batchLocked:false,batchPending:false});
 expect(p.batchKey).toBe('');
 expect(p.frozenRows).toBe('');
});

it('replays a partially acknowledged workbook with identical chunk keys and rows until every answer is known',async()=>{
 const p=await page();await p.onShow();
 p.data.rows=Array.from({length:51},(_,i)=>rows.replace('ORDER1',`ORDER${i}`)).join('\n');p.data.confirmed=true;
 let attempts=0;
 m.request.mockImplementation(async(o:any)=>{
  if(o.method!=='POST')return{items:[],nextCursor:null};
  if(++attempts===3)throw {status:504};
  return{results:o.data.rows.split('\n').map((row:string)=>({orderId:row.split('\t')[0],status:'accepted'}))};
 });
 const posts=()=>m.request.mock.calls.map(([x])=>x).filter(x=>x.method==='POST');
 await p.submit();
 expect(p.data).toMatchObject({batchLocked:true,batchPending:true,completedRows:50});
 expect(p.data.results).toHaveLength(50);
 const first=posts();
 expect(first).toHaveLength(3);
 expect(new Set(first.map(o=>o.idempotencyKey)).size).toBe(3);
 p.onRows({detail:{value:'changed'}});
 expect(p.data.rows).toBe(p.frozenRows);
 await p.submit();
 expect(posts().slice(3)).toEqual(first);
 expect(p.data).toMatchObject({batchLocked:true,batchPending:false,confirmed:false,completedRows:51});
 expect(p.data.results).toHaveLength(51);
});

it('preserves a draft and requires a matching query and explicit acknowledgment to clear an uncertain batch',async()=>{
 const p=await page();await p.onShow();
 p.onRows({detail:{value:rows}});
 p.newBatch();
 expect(p.data.rows).toBe(rows);
 p.onConfirm({detail:{value:['confirmed']}});
 m.request.mockRejectedValueOnce({status:504});
 await p.submit();
 const key=p.batchKey;
 p.onNumber({detail:{value:'ORDER1'}});
 await p.reconcileBatch();
 const modal=(globalThis as any).wx.showModal;
 expect(modal).not.toHaveBeenCalled();
 expect(p.data.notice).toContain('先查询订单');
 expect(p.data.batchPending).toBe(true);
 expect(p.batchKey).toBe(key);
 await p.load();
 modal.mockImplementationOnce((o:any)=>o.success({confirm:false}));
 await p.reconcileBatch();
 expect(p.data.batchPending).toBe(true);
 expect(p.data.rows).toBe(rows);
 expect(p.batchKey).toBe(key);
 await p.reconcileBatch();
 expect(modal).toHaveBeenCalledTimes(2);
 expect(p.data).toMatchObject({rows:'',batchPending:false,batchLocked:false,confirmed:false});
 expect(m.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);
});

it.each([
 {results:[]},
 {results:[{orderId:'one',status:'accepted'},{orderId:'one',status:'rejected'}]},
 {results:[{orderId:'one',status:'accepted'},{orderId:'two',status:'unknown'}]}
])('does not close a batch on incomplete or ambiguous row receipts %#',async receipt=>{
 const p=await page();await p.onShow();
 p.data.rows=rows+'\n'+rows.replace('ORDER1','ORDER2').replace('SF12345','SF23456');p.data.confirmed=true;
 m.request.mockResolvedValueOnce(receipt);
 await p.submit();
 expect(p.data).toMatchObject({batchPending:true,batchLocked:true,completedRows:0,results:[]});
 expect(p.data.notice).toContain('回执不完整');
 expect(p.batchKey).toBeTruthy();
 expect(p.frozenRows).toBe(p.data.rows);
});

function deferred<T>() {
 let resolve!:(value:T)=>void,reject!:(reason:unknown)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}
const denied={version:1,managementAvailable:false,capabilities:[]};
it.each(['denied','unavailable'])('ends a 26-row import generation when a slow authority check returns %s',async failure=>{
 const p=await page();await p.onShow();
 p.data.rows=Array.from({length:26},(_,i)=>rows.replace('ORDER1',`ORDER${i}`)).join('\n');
 p.data.confirmed=true;
 const permission=deferred<typeof denied>();
 m.authority.mockReturnValueOnce(permission.promise);
 const poll=p.recheck(),epoch=p.epoch;
 const first=deferred<unknown>();
 m.request.mockReturnValueOnce(first.promise);
 const send=p.submit();
 const batchKey=p.batchKey;
 expect(batchKey).toBeTruthy();
 const writes=()=>m.request.mock.calls.map(([req])=>req).filter(req=>req.method==='POST');
 expect(writes()[0].idempotencyKey).toBe(batchKey+'-0');
 expect(p.data.busy).toBe(true);
 if(failure==='denied')permission.resolve(denied);
 else permission.reject(new Error('offline'));
 await poll;
 expect(p.epoch).toBeGreaterThan(epoch);
 expect(p.data).toMatchObject({busy:false,loading:false,coreReady:false,batchPending:true,batchLocked:false,
   rows:'',notice:'',results:[],completedRows:0,confirmed:false});
 expect(p.batchKey).toBe('');
 expect(p.frozenRows).toBe('');
 expect(p.timer).toBeNull();
 // Re-authorizing while the old write is unresolved must not revive that write.
 await p.load();
 expect(p.data.coreReady).toBe(true);
 await p.reconcileBatch();
 p.onRows({detail:{value:'next draft'}});
 first.resolve({results:Array.from({length:25},(_,i)=>({orderId:'old-'+i,status:'accepted'}))});
 await send;
 expect(writes()).toHaveLength(1);
 expect(p.data).toMatchObject({coreReady:true,busy:false,rows:'next draft',results:[],completedRows:0,batchPending:false});
});

it.each(['revoked','authority error','download error'])('does not let a stale export overwrite or abort the next download after %s',async failure=>{
 const p=await page();await p.onShow();
 const oldFile=deferred<string>(),newFile=deferred<string>();
 const firstAbort=vi.fn(),secondAbort=vi.fn();
 const first={promise:oldFile.promise,abort:firstAbort},second={promise:newFile.promise,abort:secondAbort};
 m.download.mockReturnValueOnce(first).mockReturnValueOnce(second);
 const permission=deferred<typeof denied>();
 if(failure!=='download error')m.authority.mockReturnValueOnce(permission.promise);
 const old=p.exportExcel();
 await Promise.resolve();
 expect(p.download).toBe(first);
 if(failure!=='download error'){
  oldFile.resolve('/tmp/older.xlsx');
  await Promise.resolve();
  expect(m.authority).toHaveBeenCalledTimes(2);
 }
 p.onHide();
 expect(firstAbort).toHaveBeenCalledTimes(1);
 await p.onShow();
 p.onRows({detail:{value:'new draft'}});
 const current=p.exportExcel();
 await Promise.resolve();
 expect(p.download).toBe(second);
 if(failure==='download error')oldFile.reject(new Error('old export interrupted'));
 else if(failure==='authority error')permission.reject(new Error('old authority interrupted'));
 else permission.resolve(denied);
 await old;
 expect(p.download).toBe(second);
 expect(secondAbort).not.toHaveBeenCalled();
 expect(p.data).toMatchObject({coreReady:true,busy:true,rows:'new draft',error:'',notice:''});
 const open=(globalThis as any).wx.openDocument;
 expect(open).not.toHaveBeenCalled();
 newFile.resolve('/tmp/newer.xlsx');
 await current;
 expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({filePath:'/tmp/newer.xlsx'}));
 expect(p.data).toMatchObject({coreReady:true,busy:false,rows:'new draft'});
});

it.each([true,false])('clears sensitive data and releases reconciliation on identity change even if confirm=%s',async confirm=>{
 const p=await page();await p.onShow();
 p.data.rows=rows;p.data.confirmed=true;p.data.orderNumber='ORDER1';
 m.request.mockRejectedValueOnce({status:504});
 await p.submit();
 await p.load();
 let close!:(r:{confirm:boolean})=>void;
 (globalThis as any).wx.showModal.mockImplementationOnce((o:any)=>{close=o.success;});
 const end=p.reconcileBatch();
 expect(p.data.busy).toBe(true);
 token='new-session';
 await p.recheck(); // polling skips a busy page
 close({confirm});
 await end;
 expect(p.data).toMatchObject({coreReady:false,busy:false,loading:false,batchLocked:false,batchPending:true,
   orderNumber:'',loadedFilter:'',rows:'',results:[],items:[],confirmed:false,notice:''});
 expect(p.frozenRows).toBe('');
 expect(p.batchKey).toBe('');
 expect(p.timer).toBeNull();
 await p.load();
 expect(p.data).toMatchObject({coreReady:true,busy:false,rows:'',error:''});
 expect(m.request.mock.calls.filter(([x])=>x.method==='POST')).toHaveLength(1);
});

it('never reuses the previous operator query or draft after a session change before a fresh load',async()=>{
 const p=await page();await p.onShow();
 p.onNumber({detail:{value:'ORDER1'}});
 p.onRows({detail:{value:rows}});
 token='new-session';
 await p.load();
 expect(p.data).toMatchObject({coreReady:true,loading:false,busy:false,rows:'',orderNumber:''});
 expect(m.request.mock.calls.at(-1)![0].path).not.toContain('ORDER1');
 m.authority.mockResolvedValueOnce(denied);
 await p.load();
 expect(p.data).toMatchObject({coreReady:false,loading:false,busy:false});
 expect(p.data.error).toContain('履约权限');
});

it.each([[1,26],[25,26],[2,51],[1,2]])('rejects duplicate order rows %i and %i before any chunk and leaves the private draft editable',async(first,last)=>{
 const p=await page();await p.onShow();
 const lines=Array.from({length:last},(_,i)=>rows.replace('ORDER1',`ORDER${i+1}`));
 lines[first-1]=rows.replace('ORDER1','  C_7-m*  ');
 lines[last-1]=rows.replace('ORDER1','C_7-m* ').replace('SF12345','SF99992');
 const original=lines.join('\r\n');
 p.onRows({detail:{value:original}});
 p.onConfirm({detail:{value:['confirmed']}});
 m.request.mockClear();
 await p.submit();
 expect(m.request).not.toHaveBeenCalled();
 expect(p.data.notice).toBe(`第 ${first} 行与第 ${last} 行订单号重复。`);
 expect(p.data).toMatchObject({rows:original,batchLocked:false,batchPending:false,busy:false,results:[]});
 expect(p.batchKey).toBe('');
 expect(p.frozenRows).toBe('');
 expect(p.canEditBatch()).toBe(true);
});

it('rejects an invalid order column in the last chunk without sending earlier rows',async()=>{
 const p=await page();await p.onShow();
 const original=Array.from({length:26},(_,i)=>rows.replace('ORDER1',i===25?'bad order':`ORDER${i}`)).join('\n');
 p.data.rows=original;p.data.confirmed=true;
 m.request.mockClear();
 await p.submit();
 expect(m.request).not.toHaveBeenCalled();
 expect(p.data.notice).toBe('第 26 行订单号格式有误。');
 expect(p.data.rows).toBe(original);
 expect(p.batchKey).toBe('');
});

it('honors case-sensitive order keys and does not deduplicate by the shared courier or tracking column',async()=>{
 const p=await page();await p.onShow();
 const original=rows+'\n'+rows.replace('ORDER1','order1');
 p.data.rows=original;p.data.confirmed=true;
 m.request.mockClear().mockResolvedValueOnce({results:[{orderId:'one',status:'accepted'},{orderId:'two',status:'accepted'}]});
 await p.submit();
 expect(m.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({method:'POST',data:{rows:original}}));
 expect(p.data.completedRows).toBe(2);
});
