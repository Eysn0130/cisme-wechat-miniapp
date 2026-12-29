import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (page: string, ext="wxml") =>
  readFileSync(`apps/miniprogram/pages/management-${page}/index.${ext}`, "utf8");

describe("native management layout and operation guards", () => {
  it.each(["fulfillment","points","product","catalog","orders","rewards"])("keeps %s balanced and scalable", page => {
    const source = read(page);
    expect(source.startsWith('<page-meta root-font-size="16px"')).toBe(true);
    expect(read(page,"wxss")).toContain("var(--cisme-");
    const stack: string[] = [];
    for (const [tag,end,name] of source.matchAll(/<(\/?)([a-z][\w-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
      if (end) expect(stack.pop(),tag).toBe(name);
      else if (!tag.endsWith("/>")) stack.push(name!);
    }
    expect(stack).toEqual([]);
  });
  it("keeps dispatch inputs, batch size, handover and retry boundaries visible", () => {
    const source=read("fulfillment");
    expect(source.match(/wx:if="{{coreReady}}" class="section-card"/g)).toHaveLength(2);
    expect(source).toContain('class="state order-empty"');
    expect(source).toContain("每批最多 500 单");
    expect(source).toContain("1–500 行");
    expect(source).toContain("运单号用文本格式");
    expect(source).toContain('bindtap="chooseXlsx" disabled="{{busy || batchLocked}}"');
    expect(source).toContain('bindtap="submit" disabled="{{busy || !confirmed}}"');
    expect(source).toContain("确认登记原批次");
    expect(source).toContain('bindtap="reconcileBatch" disabled="{{busy}}"');
    expect(source).toContain('bindtap="newBatch" disabled="{{busy || batchPending}}"');
  });
  it("keeps points filters scrollable and both per-SKU settings locked during pending writes", () => {
    const source=read("points");
    expect(JSON.parse(read('points','json')).usingComponents['section-tabs']).toBe('/components/section-tabs/index');
    expect(source).toContain('<section-tabs items="{{states}}" value="{{state}}" label="兑换订单状态" fill="{{true}}" disabled="{{loading || busy || commandPending}}" bindchange="selectState"/>');
    const tabs=readFileSync("apps/miniprogram/components/section-tabs/index.wxml","utf8");
    expect(tabs).toContain('class="section-tabs" scroll-x enhanced show-scrollbar="{{false}}" scroll-into-view="{{scrollTarget}}"');
    expect(tabs).toContain('aria-role="tablist" aria-label="{{label}}"');
    expect(tabs).toContain('aria-role="tab" aria-selected="{{item.selected}}"');
    expect(tabs).toContain('disabled="{{disabled||item.disabled}}"');
    expect(tabs).toContain('section-tabs__marker--active');
    expect(source).toContain('wx:if="{{canProduct&&!targetMemberId}}"');
    for (const mode of ["shopping", "redeem"]) {
      expect(source).toContain(`bindtap="openOffer" data-id="{{item.skuId}}" data-mode="${mode}" disabled="{{busy || commandPending}}"`);
    }
    expect(source).toContain("确认退货并退回积分");
    expect(source).toContain('bindtap="retryCommand" disabled="{{busy || loading || !authority}}"');
  });
  it("bounds both multiline product fields and preserves save and qualification permissions", () => {
    const source=read("product"), style=read("product","wxss");
    for (const [name,max] of [["subtitle",240],["description",4000]] as const) {
      const field=source.match(new RegExp(`<textarea class="product-${name}"[^>]+>`))?.[0];
      expect(field).toContain(`bindinput="${name}Change" disabled="{{!canProduct || saving}}" maxlength="${max}"`);
      expect(field).not.toContain("auto-height");
      expect(style).toMatch(new RegExp(`\\.product-${name}\\{height:calc\\([^}]*rem`));
    }
    const blocked = "saving || conflict || !canSaveDraft || latestUnavailable || refreshing";
    expect(source).toContain(`disabled="{{!canProduct || createCodeTaken || ${blocked}}}"`);
    const commands = source.match(/<button [^>]*bindtap="(?:qualify|publication|inventory)"[^>]*>/g) ?? [];
    expect(commands).toHaveLength(6);
    for (const command of commands) expect(command).toContain(`disabled="{{${blocked}}}"`);
    for (const input of source.match(/<(?:input|textarea) [^>]*>/g) ?? []) expect(input).toMatch(/disabled="{{(?:!canProduct \|\| )?saving}}"/);
    expect(source).toContain('wx:if="{{product && canQualify}}"');
    expect(source).toContain('wx:if="{{product && canInventory}}"');
  });
  it("retains role-aware catalog and order actions and keeps stock distinct from unconfirmed inventory", () => {
    expect(read("catalog")).toContain('wx:if="{{canCreate}}"');
    const orders=read("orders");
    expect(orders).toContain('wx:if="{{canRewards}}" class="text-button order-batch');
    expect(orders).toContain('bindtap="openFulfillment" disabled="{{navigating || !coreReady}}"');
    const rewards=read("rewards");
    expect(rewards).toContain('wx:if="{{manager.permissions.configure}}"');
    expect(rewards).toContain('wx:if="{{manager.permissions.stock}}"');
    expect(rewards).toContain('wx:if="{{item.stockConfirmed}}">{{item.availableQuantity}}');
    for(const value of ["每人 1 套","领券后 30 天内","大陆包邮","72 小时内发货","满 198 减 20 元"]) expect(rewards).toContain(value);
  });
});
