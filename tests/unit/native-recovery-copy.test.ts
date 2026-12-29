import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = "apps/miniprogram";
const source = (file: string) => readFileSync(join(root, file), "utf8");

// Reading can recover in the background. Preserve explicit decisions about
// unresolved writes, resubmission, permissions and other named operations.
function refersToMissingControl(text: string) {
  const copy = text.replace(/(?:\s|&nbsp;|&#160;|&#x[aA]0;)+/g, "");
  return /(?:点(?:击|按|选|此|一下)?|轻触|单击|按下|选择|使用|手动)(?:这里|此处|下方|右侧|下方的|按钮)?[「『“‘"'【]?重试/.test(copy)
    || /(?:重试|重新加载)[」』”’"'】]?(?:按钮|入口)|[「『“‘【]重试[^」』”’】]{0,12}[」』”’】]|重试新对话/.test(copy)
    || /confirmText:["']重试["']|(?:action=|aria-label=)["'](?:重试|重新加载)["']|>(?:重试|重试加载|重新加载|重试上传|重试预览|重试图片)<\//.test(copy);
}

describe("native recovery copy", () => {
  it("never tells the user to tap a removed retry action in any page, template, component or service", () => {
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter(file => /\.(?:ts|wxml)$/.test(file));
    expect(files).toContain("pages/support/index.ts");
    expect(files).toContain("pages/community-compose/index.wxml");
    expect(files).toContain("templates/community-feed.wxml");
    const stale = files.filter(file => refersToMissingControl(source(file)));
    expect(stale).toEqual([]);
  });

  it("detects obsolete callouts without suppressing disclosures for a write or a consent decision", () => {
    for (const sample of [
      "可点重试继续", "点击重试", "请点击「重试新对话」", "点此重试", "点按 重试图片",
      "选择下方的“重试”按钮", "轻触重试", "确认后按下重试", '<button>重试</button>',
      '<button aria-label="重新加载">更新</button>', "confirmText: '重试'"
    ]) expect(refersToMissingControl(sample),sample).toBe(true);
    for (const sample of [
      "核对原消息", "请先确认授权", "修改内容后重试", "自动重试", "再次点击会先查询，再重试原提议。",
      'content:"重新加载会放弃未保存的修改",confirmText:"重新加载"', "请先核对上次操作结果", '<button bindtap="retryImage">重新上传</button>'
    ]) expect(refersToMissingControl(sample),sample).toBe(false);
  });

  it("keeps named recovery actions paired with the current message and draft controls", () => {
    const chat = source("pages/support/index.wxml"), support = source("pages/support/index.ts");
    const compose = source("pages/community-compose/index.wxml"), draft = source("pages/community-compose/index.ts");
    expect(chat).toContain('bindtap="retrySend">核对原消息');
    expect(chat).toContain("newTopicAttempt ? '确认开启'");
    expect(support).toContain("「确认开启」");
    expect(support).toContain("内容已保留，请核对原消息");
    expect(compose).toContain("requestedNew ? '继续创作'");
    expect(compose).toContain("'重新上传'");
    expect(draft).toContain("「继续创作」将核对原草稿");
    expect(draft).toContain("离开不会撤销已发送的新建操作");
    expect(draft).toContain("重新上传前需完成微信隐私授权");
  });
});
