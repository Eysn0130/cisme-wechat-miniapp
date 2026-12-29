import {existsSync,readFileSync} from 'node:fs';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';

it('keeps the policy submit button outside the scroll body, with recovery taking priority',()=>{
 const base='apps/miniprogram/pages/management-sharing/index.';
 const xml=readFileSync(base+'wxml','utf8');
 const body=xml.indexOf('<scroll-view class="officer-sheet-scroll"');
 const end=xml.indexOf('</scroll-view>',body);
 const save=xml.indexOf('data-action="policy"');
 expect(body).toBeGreaterThan(0);
 expect(end).toBeGreaterThan(body);
 expect(save).toBeGreaterThan(end);
 expect(xml.match(/data-action="policy"/g)).toHaveLength(1);
 expect(xml.slice(body,end)).toContain('bindtap="recover"');
 expect(xml.slice(end,save)).toContain("sheet==='policy'&&!pending");
 expect(xml.slice(save,xml.indexOf('</button>',save))).toContain('bindtap="operate" disabled="{{busy||pending||loading||!scope.configure||!rate||!days||!reason}}"');
 expect(xml.slice(0,body)).toContain('src="/assets/icons/close-plum.svg"');
 expect(readFileSync(base+'wxss','utf8')).toMatch(/\.officer-review-footer\{flex:none;/);
});

it('centres the agreement in the shared commission sheet grid without crowding the close target',()=>{
 const root='apps/miniprogram/';
 const xml=readFileSync(root+'pages/sharing-officer/index.wxml','utf8');
 const css=readFileSync(root+'pages/sharing-officer/index.wxss','utf8');
 const shared=readFileSync(root+'styles/sharing-officer.wxss','utf8');
 expect(xml).toMatch(/class="officer-sheet-head officer-agreement-head">\s*<text class="officer-agreement-title">\{\{doc\.title\}\}<\/text>\s*<button class="officer-agreement-close" bindtap="closeAgreement" aria-label="关闭协议"/);
 expect(shared).toMatch(/\.officer-sheet-head\{[^}]*grid-template-columns:44px minmax\(0,1fr\) 44px;[^}]*text-align:center/);
 expect(shared).toContain('.officer-sheet-head>text{grid-column:2;overflow-wrap:anywhere}');
 const header=css.match(/\.officer-agreement-head\{([^}]*)\}/)?.[1];
 expect(header).toContain('padding:24rpx 26rpx 20rpx;');
 expect(header).not.toMatch(/display:|justify-content:|text-align:/);
 expect(css).toMatch(/\.officer-agreement-close\{[^}]*width:var\(--cisme-hit-target\);height:var\(--cisme-hit-target\)/);
});

const api=vi.hoisted(()=>({read:vi.fn(),command:vi.fn(),authority:vi.fn(),request:vi.fn()}));
vi.mock('../../apps/miniprogram/services/api',()=>({requireMemberAccess:()=>true,request:api.request}));
vi.mock('../../apps/miniprogram/services/authority',()=>({authorityProjection:api.authority}));
vi.mock('../../apps/miniprogram/services/layout',()=>({currentChromeStyle:()=>''}));
vi.mock('../../apps/miniprogram/services/page-requests',()=>({cancelPageReads:vi.fn()}));
vi.mock('../../apps/miniprogram/services/sharing-officer',async importOriginal=>({
 ...await importOriginal<typeof import('../../apps/miniprogram/services/sharing-officer')>(),
 officerRead:api.read,officerCommand:api.command,officerPending:()=>null
}));

const profit={state:'waiting',channel:'profit_sharing',grossCents:3000,taxCents:300,netCents:2700};
const order={id:'one',orderNumber:'CM-EXAMPLE',orderStatus:'paid',cashMerchandiseCents:10000,profitSharing:profit,
 productName:'头皮紧致修护精华液',skuLabel:'头皮紧致修护精华液 · 100mL',quantity:2,
 productCode:'aigerong-scalp-repair-essence-100',productImage:'/assets/commerce/product1-glass-v4b.jpg'};
const paid={...order,profitSharing:{...profit,state:'paid',paidAt:'2026-12-26T20:00:00Z'}};
const detailPath='/v1/management/sharing-officer/orders/one?limit=20';
const list={memberId:'admin',scope:{finance:true},items:[order],policy:{bankPayoutRetired:true}};
const tap=(id:string)=>({currentTarget:{dataset:{id}}});
const action=(action:string)=>({currentTarget:{dataset:{action}}});
let page:any,token:string;

beforeEach(async()=>{
 vi.resetModules();
 vi.resetAllMocks();
 token='finance';
 vi.stubGlobal('getApp',()=>({globalData:{sessionToken:token,apiBaseUrl:'https://example.invalid'}}));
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
 vi.useFakeTimers();
 api.read.mockClear();
});
afterEach(()=>{page.onUnload();vi.useRealTimers();vi.unstubAllGlobals();});

it('uses the ordered product artwork, specification, quantity and merchandise cash in the list and detail',async()=>{
 const product={image:'/pages/management-sharing/assets/order-product-2.jpg',variant:'100mL',quantity:2,cash:'100.00'};
 expect(page.data.items[0]).toMatchObject(product);
 expect(existsSync('apps/miniprogram'+product.image)).toBe(true);
 api.read.mockResolvedValueOnce({order:{...order,refundedMerchandiseCents:1250,disputed:true},items:[]});
 await page.order(tap(order.id));
 expect(page.data.selected).toMatchObject({...product,cash:'87.50',label:'售后处理中',extra:'售后处理中',payment:'待分账',refund:'12.50'});
 const markup=readFileSync('apps/miniprogram/pages/management-sharing/index.wxml','utf8');
 const template=readFileSync('apps/miniprogram/templates/officer-product.wxml','utf8');
 for(const source of ['item','selected'])expect(markup).toContain(`is="officer-order-product" data="{{order:${source}}}"`);
 for(const field of ['order.image','order.variant','order.quantity','order.cash','商品实付','order.stage','order.balances'])expect(template).toContain(field);
 const facts=readFileSync('apps/miniprogram/templates/officer-profit.wxml','utf8');
 expect(facts).toContain('selected.receipt');expect(facts).toContain('selected.waitEnd');
 expect(facts).not.toMatch(/预计到账日|倒计时/);
 expect(markup).not.toMatch(/月结|商家转账|银行卡|收款资料|readPayee|confirmTransfer|prepare_month|begin_payment|record_payment/);
});

it('shows a historical unpaid amount alongside the original fulfillment state',async()=>{
 const legacy={...order,profitSharing:null,legacyWechatPending:true,legacyUnpaidGrossCents:1700,fulfillmentState:'shipped'};
 api.read.mockResolvedValueOnce({...list,items:[legacy]}).mockResolvedValueOnce({order:legacy,items:[]});
 await page.load();
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({
  payment:'原单不支持分账',label:'待收货',legacyGross:'¥17.00',profit:null
 });
 expect(page.syncTimer).toBeUndefined();
});

it('rechecks the member filter instead of combining two beneficiaries in the same order sheet',async()=>{
 const first={...order,officerCode:'CM-OLD'};
 page.target={memberId:'officer',orderId:'one',tab:'orders'};
 page.openedTarget=true;
 api.read.mockResolvedValueOnce({...list,items:[first]})
  .mockResolvedValueOnce({order:first,items:[{id:'old'}]})
  .mockResolvedValueOnce({order:{...paid,officerCode:'CM-NEW'},items:[{id:'new'}]})
  .mockResolvedValueOnce({...list,items:[]});
 await page.load();
 await page.order(tap(order.id));
 expect(page.data.history).toMatchObject([{id:'old'}]);
 await vi.advanceTimersByTimeAsync(5000);
 expect(api.read).toHaveBeenLastCalledWith(page,expect.stringContaining('&memberId=officer&orderId=one'));
 expect(page.data).toMatchObject({history:[],items:[],selected:null,sheet:'',loading:false,historyLoading:false});
 expect(api.command).not.toHaveBeenCalled();
});

it('keeps historical disputes, gross reserves and signed corrections visible without a new payment route',async()=>{
 const original={...order,profitSharing:null,legacyWechatPending:true,legacyUnpaidGrossCents:1100,
  fulfillmentState:'received',disputed:true,settledCents:1000,paymentHeldCents:500,refundedMerchandiseCents:1333};
 api.read.mockResolvedValueOnce({order:original,items:[
  {id:'a',kind:'refund_reversal',amountCents:-400},
  {id:'b',kind:'payment_record',orderGrossCents:1000,state:'paid'},
  {id:'c',kind:'accrual',amountCents:3000}
 ]});
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({
  stage:'已收货',extra:'售后处理中',cash:'86.67',legacyGross:'¥11.00',profit:null,
  balances:[{label:'已结清税前佣金',value:'10.00'},{label:'预占税前佣金',value:'5.00'}]
 });
 expect(page.data.history).toMatchObject([{label:'佣金冲回',amount:'-4.00',displayAmount:'−¥4.00'},{orderGross:'10.00'},{amount:'30.00',displayAmount:'¥30.00'}]);
 for(const name of ['request_profit','request_all_profit','retry_profit'])await page.operate(action(name));
 expect(api.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
});

it.each(['waiting','processing'])('keeps a fully offset %s order distinct from a cash receipt',async state=>{
 const offset={...order,profitSharing:{...profit,state,offsetCents:2700,netCents:0},fulfillmentState:'received'};
 api.read.mockResolvedValueOnce({order:offset,items:[]});
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({
  payment:state==='waiting'?'待抵扣':'抵扣中',profit:{paidAt:'',net:'0.00',amountLabel:'抵扣后收益'}
 });
});

it('mirrors a member request in management without a payout action or a paid status',async()=>{
 const requested={...order,profitSharing:{...profit,requested:true},fulfillmentState:'received'};
 api.read.mockResolvedValueOnce({...list,items:[requested]}).mockResolvedValueOnce({order:requested,items:[]});
 await page.load();
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({payment:'已申请',profit:{waiting:true,paidAt:''}});
 await page.operate(action('request_profit'));
 expect(api.command).not.toHaveBeenCalled();
 const xml=readFileSync('apps/miniprogram/pages/management-sharing/index.wxml','utf8');
 expect(xml).toContain('原单不支持微信分账');
 expect(xml).not.toMatch(/提至微信零钱|request_profit/);
});

it('checks only the open waiting order, at most five times with increasing delays',async()=>{
 api.read.mockResolvedValue({order,items:[]});
 await page.order(tap(order.id));
 for(const [i,delay] of [5000,10000,20000,30000,60000].entries()){
  await vi.advanceTimersByTimeAsync(delay-1);
  expect(api.read).toHaveBeenCalledTimes(i+1);
  await vi.advanceTimersByTimeAsync(1);
  expect(api.read).toHaveBeenCalledTimes(i+2);
 }
 await vi.advanceTimersByTimeAsync(300000);
 expect(api.read.mock.calls.map(([,path])=>path)).toEqual(Array(6).fill(detailPath));
 expect(page.syncTimer).toBeUndefined();
 expect(api.command).not.toHaveBeenCalled();
});

it('updates an in-flight payment silently and stops after a confirmed receipt',async()=>{
 let resolve!:(data:unknown)=>void;
 const pending=new Promise(done=>{resolve=done;});
 const entry={id:'movement',kind:'accrual',amountCents:3000};
 api.read.mockResolvedValueOnce({order:{...order,profitSharing:{...profit,state:'processing'}},items:[entry]})
  .mockReturnValueOnce(pending);
 await page.order(tap(order.id));
 await vi.advanceTimersByTimeAsync(90000);
 expect(page.data).toMatchObject({historyLoading:false,loading:false,selected:{payment:'微信分账中'},history:[{amount:'30.00'}]});
 expect(api.read).toHaveBeenCalledTimes(2);
 resolve({order:paid,items:[entry]});
 await vi.advanceTimersByTimeAsync(120000);
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({
  payment:'零钱已到账',profit:{paidAt:'2026-12-27 04:00',amountLabel:'实收',net:'27.00'}
 });
 expect(page.data.history).toHaveLength(1);
 expect(api.read).toHaveBeenCalledTimes(2);
 expect(api.command).not.toHaveBeenCalled();
});

it.each(['close','onHide','onUnload'])('cancels the scheduled read on %s',async lifecycle=>{
 api.read.mockResolvedValue({order,items:[]});
 await page.order(tap(order.id));
 expect(page.syncTimer).toBeDefined();
 page[lifecycle]();
 await vi.advanceTimersByTimeAsync(180000);
 expect(page.syncTimer).toBeUndefined();
 expect(api.read).toHaveBeenCalledOnce();
 expect(page.data).toMatchObject({sheet:'',selected:null,history:[]});
});

it('drops the previous operator’s selection and ignores pending silent results on account change',async()=>{
 let resolve!:(data:unknown)=>void;
 const pending=new Promise(done=>{resolve=done;});
 api.read.mockResolvedValueOnce({order,items:[]}).mockReturnValueOnce(pending);
 await page.order(tap(order.id));
 await vi.advanceTimersByTimeAsync(5000);
 token='another-operator';
 resolve({order:paid,items:[{id:'private'}]});
 await vi.advanceTimersByTimeAsync(180000);
 expect(page.data).toMatchObject({selected:null,history:[],items:[],scope:null,memberId:'',sheet:'',busy:false});
 expect(page.data.error).toContain('登录');
 expect(api.read).toHaveBeenCalledTimes(2);
 expect(api.command).not.toHaveBeenCalled();
});

it('keeps expanded history and its cursor when a silent check brings a new payment',async()=>{
 api.read.mockResolvedValueOnce({order,items:[{id:'recent'}],hasMore:true,nextCursor:'page-2'})
  .mockResolvedValueOnce({order,items:[{id:'older'}],hasMore:true,nextCursor:'page-3'})
  .mockResolvedValueOnce({order:paid,items:[{id:'new'},{id:'recent'}],hasMore:true,nextCursor:'page-2'})
  .mockResolvedValueOnce({order:paid,items:[{id:'earliest'}]});
 await page.order(tap(order.id));
 await page.readHistory(true);
 expect(api.read).toHaveBeenLastCalledWith(page,detailPath+'&cursor=page-2');
 await vi.advanceTimersByTimeAsync(180000);
 expect(page.data.history.map((row:any)=>row.id)).toEqual(['new','recent','older']);
 expect(page.data).toMatchObject({historyCursor:'page-3',historyMore:true,selected:{payment:'零钱已到账'}});
 await page.readHistory(true);
 expect(api.read).toHaveBeenLastCalledWith(page,detailPath+'&cursor=page-3');
 expect(page.data.history.map((row:any)=>row.id)).toEqual(['new','recent','older','earliest']);
 expect(api.read).toHaveBeenCalledTimes(4);
 expect(api.command).not.toHaveBeenCalled();
});

it('does not replace an attribution decision or a recovery form on a timer',async()=>{
 for(const result of [{order,attributionReview:{reason:'人工核对'}},{order:{...order,outstandingRecoveryCents:100}}]){
  page.close();
  api.read.mockResolvedValueOnce({...result,items:[]});
  await page.order(tap(order.id));
  page.setData({reason:'核对记录'});
  await vi.advanceTimersByTimeAsync(180000);
  expect(page.data.reason).toBe('核对记录');
 }
 expect(api.read).toHaveBeenCalledTimes(2);
 expect(api.command).not.toHaveBeenCalled();
});

it('rejects mismatched detail and allows retry without trusting a cached retry flag',async()=>{
 const failed={...order,profitSharing:{...profit,state:'review',canRetry:true}};
 api.read.mockResolvedValueOnce({...list,items:[failed]})
  .mockResolvedValueOnce({order:{...failed,id:'other'},items:[],attributionReview:{reason:'wrong'}})
  .mockResolvedValueOnce({order,items:[]});
 await page.load();
 await page.order(tap(order.id));
 expect(page.data).toMatchObject({historyError:'订单详情暂不可用',orderDetail:null,history:[],historyLoading:false});
 await page.operate(action('retry_profit'));
 expect(wx.showModal).not.toHaveBeenCalled();
 page.moreHistory();
 await vi.advanceTimersByTimeAsync(0);
 expect(page.data).toMatchObject({historyError:'',selected:{payment:'待分账'}});
 expect(api.command).not.toHaveBeenCalled();
});

it('never adopts the receipt or ledger of another order during a background check',async()=>{
 api.read.mockResolvedValueOnce({order,items:[{id:'original'}]})
  .mockResolvedValueOnce({order:{...paid,id:'different'},items:[{id:'other'}],attributionReview:{reason:'unrelated'}});
 await page.order(tap(order.id));
 await vi.advanceTimersByTimeAsync(180000);
 expect(page.data).toMatchObject({historyError:'订单详情暂不可用',history:[{id:'original'}],
  selected:{id:order.id,payment:'待分账'},items:[{id:order.id,payment:'待分账'}],orderDetail:null});
 expect(api.read).toHaveBeenCalledTimes(2);
 expect(api.command).not.toHaveBeenCalled();
});

it('ignores a late response after closing and reopening even the same order',async()=>{
 let resolve!:(data:unknown)=>void;
 const slow=new Promise(done=>{resolve=done;});
 api.read.mockReturnValueOnce(slow).mockResolvedValueOnce({order,items:[]});
 const old=page.order(tap(order.id));
 page.close();
 await page.order(tap(order.id));
 resolve({order:{...order,profitSharing:{...profit,state:'expired'}},items:[{id:'old-entry'}]});
 await old;
 expect(page.data).toMatchObject({selected:{payment:'待分账'},history:[],historyLoading:false});
});

it.each([{code:'CAPABILITY_REQUIRED'},{status:401},{status:403},{status:404}])('clears detail and list after a silent permission failure %j',async error=>{
 api.read.mockResolvedValueOnce({order,items:[{id:'private'}]}).mockRejectedValueOnce({...error,title:'权限已变更'});
 await page.order(tap(order.id));
 await vi.advanceTimersByTimeAsync(180000);
 expect(page.data).toMatchObject({error:'权限已变更',items:[],selected:null,history:[],sheet:'',scope:null});
 expect(api.read).toHaveBeenCalledTimes(2);
 expect(page.syncTimer).toBeUndefined();
});

it.each([{state:'processing',channel:'unsupported'},{state:'review',channel:'unsupported'},
 {state:'awaiting_confirmation',channel:'profit_sharing'},{state:'processing',netCents:2701},{state:'review',netCents:2701},
 {state:'paid',paidAt:null}])('quarantines invalid payment data without a retry, transfer or false receipt %j',async attrs=>{
 const invalid={...order,profitSharing:{...profit,...attrs,canRetry:true}};
 api.read.mockResolvedValueOnce({order:invalid,items:[]});
 await page.order(tap(order.id));
 expect(page.data.selected.profit).toMatchObject({review:true,paidAt:'',label:'分账待核对'});
 await vi.advanceTimersByTimeAsync(180000);
 for(const name of ['retry_profit','record_payment','record_recovery','confirm_transfer'])await page.operate(action(name));
 expect(api.read).toHaveBeenCalledOnce();
 expect(api.request).not.toHaveBeenCalled();
 expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.command).not.toHaveBeenCalled();
});

it.each([
 ['waiting','补发待申请'],['processing','补发中'],['awaiting_confirmation','补发待收款'],
 ['review','补发待核对'],['expired','补发已超时'],['paid','补发已到账']
])('shows the %s supplement status without exposing owner actions, even to finance',async(state,label)=>{
 const transfer={...order,profitSharing:{...profit,channel:'merchant_transfer',state,transferDeadline:'2099-01-01T08:00:00Z',
  paidAt:state==='paid'?'2026-12-26T00:00:00Z':null,canRetry:true}};
 api.read.mockResolvedValue({order:transfer,items:[]});
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({
  payment:label,profit:{label,transfer:true,awaiting:state==='awaiting_confirmation',paidAt:state==='paid'?'2026-12-26 08:00':''}
 });
 for(const name of ['retry_profit','record_payment','record_recovery','confirm_transfer','confirm_supplement','request_supplement'])await page.operate(action(name));
 expect(api.request).not.toHaveBeenCalled();expect(api.command).not.toHaveBeenCalled();expect(wx.showModal).not.toHaveBeenCalled();
 if(state==='awaiting_confirmation'){
  api.read.mockResolvedValue({order:{...transfer,profitSharing:{...transfer.profitSharing,state:'paid',paidAt:'2026-12-26T00:00:00Z'}},items:[]});
  await vi.advanceTimersByTimeAsync(5000);
  expect(page.data.selected.payment).toBe('补发已到账');
  expect(api.read.mock.calls.map(([,url])=>url)).toEqual([detailPath,detailPath]);
 }
});

it.each([
 [270,20,[{label:'待抵扣',value:'2.70'},{label:'待核税',value:'0.20'}]],
 [0,290,[{label:'待核税',value:'2.90'}]],
 [0,0,[{label:'待核对冲回',value:'2.90'}]]
] as const)('separates cash %i from tax %i on both paid order surfaces',async(cash,tax,balances)=>{
 api.read.mockResolvedValueOnce({order:{...paid,outstandingRecoveryCents:290,recoveryCashCents:cash,recoveryTaxCents:tax},items:[]});
 await page.order(tap(order.id));
 for(const row of [page.data.items[0],page.data.selected])expect(row).toMatchObject({payment:'零钱已到账',extra:'',balances});
});

it('checks each recovery component in cents before displaying a financial confirmation',async()=>{
 api.read.mockResolvedValueOnce({order:{...paid,outstandingRecoveryCents:290,recoveryCashCents:270,recoveryTaxCents:20},items:[]});
 await page.order(tap(order.id));
 expect(page.data.selected).toMatchObject({recovery:'2.90',cashDue:'2.70',taxDue:'0.20'});
 page.setData({recoveryAmount:'2.90',receivedAmount:'2.70',taxAdjustment:'0.19',reference:'SAMPLE',reason:'核对凭证'});
 await page.operate(action('record_recovery'));
 expect(page.data.error).toContain('实收与税务调整之和');
 page.setData({taxAdjustment:'0.21',receivedAmount:'2.69'});
 await page.operate(action('record_recovery'));
 expect(page.data.error).toContain('超过本单待核税额');
 expect(wx.showModal).not.toHaveBeenCalled();
 expect(api.command).not.toHaveBeenCalled();
});

it('records a verified recovery only once after the current finance operator confirms',async()=>{
 const original={...paid,outstandingRecoveryCents:290,recoveryCashCents:270,recoveryTaxCents:20};
 api.read.mockResolvedValueOnce({order:original,items:[]});
 await page.order(tap(order.id));
 page.setData({recoveryAmount:'2.90',receivedAmount:'2.70',taxAdjustment:'0.20',reference:'SAMPLE',reason:'核对凭证'});
 vi.mocked(wx.showModal).mockResolvedValueOnce({confirm:false,cancel:true}).mockResolvedValueOnce({confirm:true,cancel:false});
 api.command.mockResolvedValue({});
 await page.operate(action('record_recovery'));
 expect(api.command).not.toHaveBeenCalled();
 await Promise.all([page.operate(action('record_recovery')),page.operate(action('record_recovery'))]);
 expect(api.command).toHaveBeenCalledExactlyOnceWith('admin','record_recovery',{
  combine:false,orderId:order.id,amountCents:290,receivedCents:270,taxAdjustmentCents:20,
  reference:'SAMPLE',note:'核对凭证',receivedConfirmed:true
 },true);
});

it.each([false,true])('locks the new rule to 30% even while profit sharing is paused, enabled=%s',async wechatProfitSharing=>{
 const policy={bankPayoutRetired:true,wechatProfitSharing,enabled:true,
  version:3,basisPoints:1200,releaseDays:8,attributionDays:null};
 api.authority.mockResolvedValue({capabilities:['commission.rate.manage']});
 api.read.mockResolvedValue({memberId:'admin',items:[],scope:{configure:true},policy});
 await page.load();
 page.openPolicy();
 expect(page.data).toMatchObject({sheet:'policy',policy:{fixedRate:true,wechatProfitSharing},rate:'30'});
 page.edit({currentTarget:{dataset:{field:'rate'}},detail:{value:'20'}});
 expect(page.data.rate).toBe('30');
 page.setData({rate:'10',reason:'调整等待期',days:'9'});
 api.command.mockResolvedValue({});
 await page.operate(action('policy'));
 expect(api.command).toHaveBeenCalledExactlyOnceWith('admin','policy',
  expect.objectContaining({basisPoints:3000,releaseDays:9,expectedVersion:3}),true);
});

it.each([
 [{fulfillmentState:'unshipped'},'待发货'],
 [{fulfillmentState:'shipped'},'待买家确认收货'],
 [{fulfillmentState:'received',receiptAt:'2026-12-25T12:00:00Z',eligibleAt:'2027-01-01T12:00:00Z',availableCents:0},'等待期内'],
 [{fulfillmentState:'received',receiptAt:'2026-12-17T12:00:00Z',eligibleAt:'2026-12-24T12:00:00Z',availableCents:0},'待解冻'],
 [{fulfillmentState:'received',receiptAt:'2026-12-17T12:00:00Z',eligibleAt:'2026-12-24T12:00:00Z',availableCents:3000},'补发待申请'],
 [{fulfillmentState:'received',disputed:true},'提取暂停']
] as const)('honors the original supplement stage %j in both management views',async(facts,label)=>{
 vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
 const original={...order,...facts,profitSharing:{...profit,channel:'merchant_transfer',requested:false},releaseDays:7};
 api.read.mockResolvedValueOnce({...list,items:[original]}).mockResolvedValueOnce({order:original,items:[]});
 await page.load();await page.order(tap(order.id));
 for(const item of [page.data.items[0],page.data.selected]){
  expect(item.payment).toBe(label);
  expect(item.profit.label).toBe(label);
  expect(item.extra).not.toBe('补发待申请');
 }
 const {recordView}=await import('../../apps/miniprogram/pages/management-members/service');
 const entry=recordView({...original,kind:'sharing_order'});
 expect([entry.stateLabel,...entry.details]).toContain(label);
 if(label!=='补发待申请')expect([entry.stateLabel,...entry.details]).not.toContain('补发待申请');
 expect(api.command).not.toHaveBeenCalled();
});

it('retains the verified sheet and resumes its bounded checks after transient connectivity loss',async()=>{
 api.read.mockResolvedValueOnce({order,items:[{id:'earlier'}]}).mockRejectedValueOnce({code:'NETWORK_TIMEOUT'})
  .mockResolvedValueOnce({order:paid,items:[{id:'latest'}]});
 await page.order(tap(order.id));await vi.advanceTimersByTimeAsync(5000);
 expect(page.data).toMatchObject({historyError:'',history:[{id:'earlier'}],selected:{payment:'待分账'}});
 await vi.advanceTimersByTimeAsync(10000);
 expect(page.data).toMatchObject({historyError:'',history:[{id:'latest'},{id:'earlier'}],selected:{payment:'零钱已到账'}});
 expect(page.syncTimer).toBeUndefined();expect(api.command).not.toHaveBeenCalled();
});

it('removes the entire applicant context on a revoked review, without resubmission',async()=>{
 api.read.mockRejectedValueOnce({status:403,title:'审核权限已变化'});
 page.setData({sheet:'officer',selected:{memberId:'synthetic',version:2},review:{accountActive:true},scope:{manage:true}});
 await page.readOfficerReview();
 expect(page.data).toMatchObject({scope:null,items:[],selected:null,sheet:'',review:null,error:'审核权限已变化'});
 expect(api.command).not.toHaveBeenCalled();
});
