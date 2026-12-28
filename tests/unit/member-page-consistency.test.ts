import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { presentSupportMessages } from '../../apps/miniprogram/services/support-thread-state';
import { recordView } from '../../apps/miniprogram/pages/management-members/service';

const m = vi.hoisted(() => ({request: vi.fn(), revision: 1}));
vi.mock('../../apps/miniprogram/services/api', () => ({request: m.request}));
vi.mock('../../apps/miniprogram/services/commerce-command-store', () => ({commerceContextRevision: () => m.revision}));
vi.mock('../../apps/miniprogram/services/layout', () => ({currentChromeStyle: () => ''}));

const view = (route: string) => readFileSync('apps/miniprogram/pages/' + route + '/index.wxml', 'utf8');
const pageScrollTo = vi.fn();
let page: any;
let account: { sessionToken: string; privacyRightsToken?: string };
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  m.revision = 1;
  account = {sessionToken:'owner'};
  pageScrollTo.mockReset();
  m.request.mockReset().mockResolvedValue({items:[{id:'private',kind:'access',status:'completed'}],nextCursor:null});
  vi.stubGlobal('wx',{pageScrollTo});
  vi.stubGlobal('getApp', () => ({globalData:account}));
  vi.stubGlobal('Page', (definition:any) => {
    page = {...definition, data:structuredClone(definition.data), setData(update:object, done?:()=>void){
      Object.assign(this.data,update);
      done?.();
    }};
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('member and staff views respect the underlying workflow', () => {
  it('keeps a received privacy request distinct from a delivered order', () => {
    expect(recordView({kind:'privacy',state:'received'}).stateLabel).toBe('待受理');
    expect(recordView({kind:'privacy',state:'partially_completed'}).stateLabel).toBe('部分完成');
    expect(recordView({kind:'privacy',state:'unknown'}).stateLabel).toBe('待核对');
    expect(recordView({kind:'order',state:'received',title:'洗发乳'}).stateLabel).toBe('已收货');
  });

  it.each(['admin','user'])('retains the transcript for %s but drops obsolete handoff instructions', ownSenderType => {
    const body = '暂时无法获取 AI 回复。可以稍后再问，或点「申请人工」。';
    const caseBody = '售后申请已收到 · 编号 00000000-0000-4000-8000-000000000020。客服将按本案处理。';
    const messages = [
      {id:'a',sequence:1,senderType:'system',body},
      {id:'b',sequence:2,senderType:'user',body},
      {id:'c',sequence:3,senderType:'system',body:'目前没有足够资料确认这件事。可以点「申请人工」继续核对。'},
      {id:'d',sequence:4,senderType:'system',body:caseBody}
    ];
    expect(presentSupportMessages(messages,{ownSenderType,conversationStatus:'ai_active'})[0]?.displayBody).toBe(body);
    for(const conversationStatus of ['waiting_human','human_active','resolved'] as const) {
      const items = presentSupportMessages(messages,{ownSenderType,conversationStatus});
      expect(items).toMatchObject(messages);
      expect(items.map(row=>row.displayBody)).toEqual([
        '这条消息未获自动回复。',body,'自动回复未能确认这件事。',
        ownSenderType==='admin'?caseBody:'售后申请已收到，客服会继续处理。'
      ]);
    }
  });

  it('only carries an avatar from an adjacent authorised member list for the same identity and session', async () => {
    const {listAvatar} = await import('../../apps/miniprogram/pages/management-member/index');
    const member = {id:'a', displayName:'小满', accountStatus:'active', membershipState:'none', commercialEligible:false,
      effectiveAt:null, expiresAt:null, version:1, referralCode:null};
    const list = {route:'pages/management-members/commercial/index', lastToken:'owner', lastRevision:1, data:{
      navigating:true, membersLoaded:true, items:[{...member, avatarSrc:'wxfile://local', displayIdentity:'member'}]
    }};
    const current = {route:'pages/management-member/index'};
    vi.stubGlobal('getCurrentPages',()=>[list,current]);
    expect(listAvatar(member,'owner',1)).toEqual({avatarSrc:'wxfile://local',avatarKind:'member'});
    const none = {avatarSrc:'',avatarKind:''};
    expect(listAvatar({...member,id:'b'},'owner',1)).toEqual(none);
    expect(listAvatar({...member,displayName:'小夏'},'owner',1)).toEqual(none);
    expect(listAvatar({...member,commercialEligible:true},'owner',1)).toEqual(none);
    expect(listAvatar(member,'other',1)).toEqual(none);
    expect(listAvatar(member,'owner',2)).toEqual(none);
    list.data.navigating=false;
    expect(listAvatar(member,'owner',1)).toEqual(none);
    vi.stubGlobal('getCurrentPages',()=>[current]);
    expect(listAvatar(member,'owner',1)).toEqual(none);
  });

  it('keeps attributed amounts separate from personal orders and preserves the original navigation', async () => {
    await import('../../apps/miniprogram/pages/management-member/index');
    const navigateTo = vi.fn();
    vi.stubGlobal('wx',{navigateTo});
    const order = {id:'00000000-0000-4000-8000-000000000010',orderNumber:'CM202612270001',status:'paid',
      productName:'头发紧致修护精华液',transactionSourceKind:'verified_commerce',createdAt:'2026-12-26T16:30:00.000Z',
      totalCents:29800,basisPoints:2000,commissionNetCents:5960};
    page.setData({id:'member',section:'orders',orderMode:'attributed-orders'});
    m.request.mockResolvedValueOnce({items:[order,{...order,id:'pending',status:'pending_payment'},
      {...order,id:'fixture',transactionSourceKind:'synthetic_nonproduction'}],matchingTotal:3,nextCursor:null});
    await page.showSection();
    expect(page.data.visibleRows).toMatchObject([
      {dateText:'2026-12-27',statusLabel:'已支付',totalLabel:'¥298.00',rateLabel:'20.00%',commissionLabel:'¥59.60'},
      {statusLabel:'待支付',commissionLabel:''},{commissionLabel:'',transactionSourceKind:'synthetic_nonproduction'}
    ]);
    page.openRow({currentTarget:{dataset:{id:order.id}}});
    expect(navigateTo).toHaveBeenCalledWith({url:'/pages/management-order-detail/index?id='+order.id});
    m.request.mockResolvedValueOnce({items:[{...order,basisPoints:null,commissionNetCents:null}],matchingTotal:1,nextCursor:null});
    page.setData({orderMode:'own-orders'});
    await page.showSection();
    expect(page.data.visibleRows).toMatchObject([{rateLabel:'',commissionLabel:'',totalLabel:'¥298.00'}]);
    const markup = view('management-member');
    expect(markup).toContain("orderMode==='attributed-orders' && (item.rateLabel || item.commissionLabel)");
    expect(markup).not.toContain('item.productImage');
  });

  it('uses the confirmed referral date and verified payment count without inferring a profile or badge', async () => {
    await import('../../apps/miniprogram/pages/management-member/index');
    const navigateTo = vi.fn();
    vi.stubGlobal('wx',{navigateTo});
    const member = {id:'00000000-0000-4000-8000-000000000011',displayName:'小满在海边记录日常护理和生活',
      confirmedAt:'2026-12-27T16:30:00.000Z',verifiedOrderCount:0};
    m.request.mockResolvedValueOnce({items:[member],matchingTotal:1,nextCursor:null});
    page.setData({id:'member',section:'referrals'});
    await page.showSection();
    expect(page.data.visibleRows).toMatchObject([{...member,dateText:'2026-12-28'}]);
    expect(page.data.visibleRows[0]).not.toHaveProperty('avatarSrc');
    expect(page.data.visibleRows[0].avatarKind).toBe('');
    expect(view('management-member')).toContain('<member-avatar size="{{36}}" kind="{{item.avatarKind}}" decorative="{{true}}"/>');
    page.openRow({currentTarget:{dataset:{id:member.id}}});
    expect(navigateTo).toHaveBeenCalledWith({url:'/pages/management-member/index?id='+member.id});
  });

  it('keeps a single empty-address action and separates a rate read failure from an empty queue', () => {
    const settings = view('settings'), members = view('management-members/commercial');
    expect(settings).toContain('addressesEnabled && addresses.length');
    expect(settings).toContain('addressesReady && !addresses.length && !addressEditorOpen');
    expect(members).toContain('canApprove && !pendingTotal && pendingMoreError');
    expect(members).toContain('canApprove && pendingTotal');
    expect(members).toContain("canReadCommission?'昵称或推荐码':'昵称'");
    expect(view('referral')).toContain('bindconfirm="preview"');
  });
});

describe('privacy progress on returning from terms', () => {
  async function leave() {
    await import('../../apps/miniprogram/pages/privacy-rights/index');
    page.onShow();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.data.records).toHaveLength(1);
    page.onPageScroll({scrollTop:79});
    page.onHide();
    expect(page.data.records).toEqual([]);
    page.onPageScroll({scrollTop:0});
  }
  it('restores the offset only after the list is revalidated and rendered, once', async () => {
    await leave();
    page.onShow();
    expect(pageScrollTo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(pageScrollTo).toHaveBeenCalledWith({scrollTop:79,duration:0});
    await page.load();
    expect(pageScrollTo).toHaveBeenCalledTimes(1);
  });
  it.each(['owner','revision','closed','denied','network','empty','hidden'])('skips restoration after %s changes', async scenario => {
    await leave();
    if(scenario==='owner')account.sessionToken='other';
    if(scenario==='revision')m.revision++;
    if(scenario==='closed')account={sessionToken:'',privacyRightsToken:'closed'};
    if(scenario==='denied'||scenario==='network')m.request.mockRejectedValueOnce({status:scenario==='denied'?403:503});
    else m.request.mockResolvedValue({items:scenario==='empty'?[]:[{id:'updated',kind:'other',status:'completed'}],nextCursor:null});
    page.onShow();
    if(scenario==='hidden')page.onHide();
    await vi.advanceTimersByTimeAsync(0);
    expect(pageScrollTo).not.toHaveBeenCalled();
    if(scenario==='denied'||scenario==='network')expect(page.data.error).not.toBe('');
    if(scenario!=='network')expect(page.data.records.map((row:{id:string})=>row.id)).not.toContain('private');
  });
});
