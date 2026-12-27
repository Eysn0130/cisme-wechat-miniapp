import {afterEach,beforeEach,expect,it,vi} from 'vitest';

const api=vi.hoisted(()=>({read:vi.fn(),command:vi.fn(),authority:vi.fn(),request:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,request:api.request,registerPrivateExport:vi.fn()}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:api.authority}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/sharing-officer',async importOriginal=>({
 ...await importOriginal<typeof import('../../apps/miniprogram/services/sharing-officer')>(),
 officerRead:api.read,officerCommand:api.command,officerPending:()=>null
}));

const transfer={state:'awaiting_confirmation',channel:'merchant_transfer',grossCents:3000,taxCents:300,
 netCents:2700,transferDeadline:'2026-12-26T20:00:00Z'};
const order={id:'one',orderNumber:'CM-EXAMPLE',orderStatus:'paid',cashMerchandiseCents:10000,profitSharing:transfer};
const line={id:'old',memberId:'payee',state:'unknown',operator:false,version:2,netCents:800};
const list={memberId:'admin',scope:{finance:true},items:[order],policy:{bankPayoutRetired:true}};
const tap=(id:string)=>({currentTarget:{dataset:{id}}});
const action=(action:string)=>({currentTarget:{dataset:{action}}});
let page:any;

beforeEach(async()=>{
 vi.resetModules();
 vi.resetAllMocks();
 vi.stubGlobal('getApp',()=>({globalData:{sessionToken:'finance',apiBaseUrl:'https://example.invalid'}}));
 vi.stubGlobal('wx',{stopPullDownRefresh:vi.fn(),showModal:vi.fn(),showToast:vi.fn(),getStorageSync:()=>''});
 vi.stubGlobal('Page',(definition:any)=>{
  page={...definition,data:structuredClone(definition.data),setData(values:object){Object.assign(this.data,values);}};
 });
 api.authority.mockResolvedValue({capabilities:['commission.settlement.approve']});
 api.read.mockResolvedValue(list);
 await import('../../apps/miniprogram/pages/management-sharing/index');
 page.onLoad();
 page.onShow();
 await vi.waitFor(()=>expect(page.data.loading).toBe(false),{interval:1});
});
afterEach(()=>{page.onUnload();vi.unstubAllGlobals();});

it('keeps the payment channel, its state and fulfillment exceptions separate on each row',async()=>{
 api.read.mockResolvedValueOnce({...list,items:[
  order,
  {...order,id:'two',disputed:true,profitSharing:{...transfer,channel:'profit_sharing',state:'processing'}},
  {...order,id:'three',profitSharing:null,legacyWechatPending:true,legacyUnpaidGrossCents:1700,fulfillmentState:'shipped'}
 ]});
 await page.load();
 expect(page.data.items).toMatchObject([
  {channel:'历史转账',payment:'待确认收款',orderNote:'',deadline:'2026-12-27 04:00',profit:{net:'27.00'}},
  {channel:'新单分账',payment:'微信分账中',orderNote:'售后处理中',deadline:''},
  {channel:'',payment:'历史待核对',orderNote:'待收货',legacyGross:'¥17.00',profit:null}
 ]);
});

it('rejects mismatched detail and allows retry without trusting a cached retry flag',async()=>{
 const failed={...order,profitSharing:{...transfer,state:'review',channel:'profit_sharing',canRetry:true}};
 api.read.mockResolvedValueOnce({...list,items:[failed]})
  .mockResolvedValueOnce({order:{...failed,id:'other'},items:[],attributionReview:{reason:'wrong'}})
  .mockResolvedValueOnce({order,items:[]});
 await page.load();
 await page.order(tap(order.id));
 expect(page.data).toMatchObject({historyError:'订单详情暂不可用',orderDetail:null,history:[],historyLoading:false});
 await page.operate(action('retry_profit'));
 expect(wx.showModal).not.toHaveBeenCalled();
 page.moreHistory();
 await vi.waitFor(()=>expect(page.data.historyLoading).toBe(false),{interval:1});
 expect(page.data).toMatchObject({historyError:'',selected:{payment:'待确认收款',channel:'历史转账'}});
 expect(api.command).not.toHaveBeenCalled();
});

it('ignores a late response after closing and reopening even the same order',async()=>{
 let resolve!:(data:unknown)=>void;
 const slow=new Promise(done=>{resolve=done;});
 api.read.mockReturnValueOnce(slow).mockResolvedValueOnce({order,items:[]});
 const old=page.order(tap(order.id));
 page.close();
 await page.order(tap(order.id));
 resolve({order:{...order,profitSharing:{...transfer,state:'expired'}},items:[{id:'old-entry'}]});
 await old;
 expect(page.data).toMatchObject({selected:{payment:'待确认收款'},history:[],historyLoading:false});
});

it('drops line and account data if a source-order read loses permission',async()=>{
 page.setData({sheet:'line',selected:line,payee:{account:'example'},sourceOrders:[order]});
 api.read.mockRejectedValueOnce({code:'CAPABILITY_REQUIRED',title:'权限已变更'});
 await page.lineOrders(true);
 expect(page.data).toMatchObject({error:'权限已变更',items:[],selected:null,payee:null,sheet:'',sourceOrders:[],scope:null});
});

it('keeps in-flight orders and merchant transfers read-only even with a conflicting retry flag',async()=>{
 for(const attrs of [{state:'processing',channel:'profit_sharing'},{state:'review',channel:'merchant_transfer'}]){
  const detail={...order,outstandingRecoveryCents:100,profitSharing:{...transfer,...attrs,canRetry:true}};
  api.read.mockResolvedValueOnce({order:detail,items:[]});
  await page.order(tap(order.id));
  await page.operate(action('retry_profit'));
  await page.operate(action('record_payment'));
  await page.operate(action('record_recovery'));
  page.close();
 }
 expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.command).not.toHaveBeenCalled();
});

it('never reopens bank actions while historical WeChat transfers are active',async()=>{
 api.read.mockResolvedValueOnce({...list,policy:{bankPayoutRetired:false,wechatProfitSharing:false,wechatOfficerTransfer:true}});
 await page.load();
 expect(page.data.bankActions).toBe(false);
 await page.operate(action('prepare_month'));
 expect(api.command).not.toHaveBeenCalled();
});

it('requires an independent reviewer, an unresolved bank result and evidence to release a locked wire',async()=>{
 page.setData({sheet:'line',reason:'银行未付款凭证'});
 for(const override of [{operator:true},{operator:undefined},{state:'paying'},{memberId:'admin'}]){
  page.setData({selected:{...line,...override}});
  await page.operate(action('confirm_failure'));
  await page.readPayee();
 }
 expect(api.request).not.toHaveBeenCalled();
 expect(wx.showModal).not.toHaveBeenCalled();
 page.setData({selected:line});
 vi.mocked(wx.showModal).mockResolvedValue({confirm:true,cancel:false});
 api.command.mockResolvedValue({});
 await Promise.all([page.operate(action('confirm_failure')),page.operate(action('confirm_failure'))]);
 expect(api.command).toHaveBeenCalledExactlyOnceWith('admin','confirm_failure',
  {lineId:line.id,expectedVersion:2,unpaidConfirmed:true,reason:'银行未付款凭证'},true);
});

it('reveals only the requested paid account fields and clears them when collapsed',async()=>{
 page.setData({sheet:'line',selected:{...line,state:'paid'}});
 api.request.mockResolvedValue({legalName:'合成收款人',channel:'历史',account:'sample',version:4,extra:'not displayed'});
 await page.readPayee();
 expect(page.data.payee).toEqual({legalName:'合成收款人',channel:'历史',account:'sample'});
 await page.readPayee();
 expect(page.data.payee).toBeNull();
 expect(api.request).toHaveBeenCalledOnce();
});

it('validates the civil date on bank evidence before confirmation',async()=>{
 page.setData({sheet:'line',selected:line,wireAmount:'8',reference:'SAMPLE',paymentNote:'核对银行凭证',paidAt:'2026-02-30 10:23'});
 await page.operate(action('record_payment'));
 expect(page.data.error).toContain('实际付款时间');
 expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.command).not.toHaveBeenCalled();
});

it('checks each recovery component in cents before displaying a financial confirmation',async()=>{
 page.setData({sheet:'order',selected:{...order,profitSharing:null,outstandingRecoveryCents:290,recoveryCashCents:270,recoveryTaxCents:20},
  recoveryAmount:'2.90',receivedAmount:'2.70',taxAdjustment:'0.19',reference:'SAMPLE',reason:'核对凭证'});
 await page.operate(action('record_recovery'));
 expect(page.data.error).toContain('实收与税务调整之和');
 page.setData({taxAdjustment:'0.21',receivedAmount:'2.69'});
 await page.operate(action('record_recovery'));
 expect(page.data.error).toContain('超过本单待核税额');
 expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.command).not.toHaveBeenCalled();
});

it.each([false,true])('locks the new rule to 30% when bank payouts are retired and only transfer mode is %s',async wechatOfficerTransfer=>{
 const policy={bankPayoutRetired:true,wechatProfitSharing:false,wechatOfficerTransfer,enabled:true,
  version:3,basisPoints:1200,releaseDays:8,attributionDays:null};
 api.authority.mockResolvedValue({capabilities:['commission.rate.manage']});
 api.read.mockResolvedValue({memberId:'admin',items:[],scope:{configure:true},policy});
 await page.load();
 page.openPolicy();
 expect(page.data).toMatchObject({sheet:'policy',bankActions:false,policy:{fixedRate:true,wechatProfitSharing:false},rate:'30'});
 page.edit({currentTarget:{dataset:{field:'rate'}},detail:{value:'20'}});
 expect(page.data.rate).toBe('30');
 page.setData({rate:'10',reason:'调整等待期',days:'9'});
 api.command.mockResolvedValue({});
 await page.operate(action('policy'));
 expect(api.command).toHaveBeenCalledExactlyOnceWith('admin','policy',
  expect.objectContaining({basisPoints:3000,releaseDays:9,expectedVersion:3}),true);
});
