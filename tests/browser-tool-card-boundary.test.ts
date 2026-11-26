// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatItem } from '@/types';
import { Tool } from '@/components/react/chat/Blocks';
import { wrapUntrustedPageContent } from './helpers/browser-tool-harness';
import { renderFixture } from './helpers/react-render';
const NONCE = '0123456789abcdef0123456789abcdef';
const OTHER_NONCE = 'fedcba9876543210fedcba9876543210';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
async function resultTexts(texts: string[]) {
  const f = await renderFixture(); cleanup.push(f.dispose);
  const item: ChatItem = { type: 'dynamicToolCall', id: 'read', namespace: 'ftai_browser', tool: 'browser_read', arguments: { display_title: '读取页面' }, status: 'completed', contentItems: texts.map(text => ({ type: 'inputText', text })), success: true, durationMs: 1 };
  await f.render(createElement(Tool, { item }));
  await act(async () => f.el.querySelector<HTMLButtonElement>('.transcript-row-button[aria-expanded]')!.click());
  const details = f.el.querySelector<HTMLElement>('.transcript-item-details')!;
  return { boxes: [...details.querySelectorAll('.transcript-tool-result')].map(el => el.textContent!), details };
}
const wrap = (body: string, source: "read" | "snapshot" | "tabs" = "read", nonce = NONCE) => wrapUntrustedPageContent({ source, nonce, body });

describe("卡片显示时去掉不可信边界的外层包装", () => {
  it("读正文的结果最外层是边界包装：卡片里只显示里面的正文，看不到 <external_browser-…> 标记", async () => {
    const body = "第三季度营收同比增长 12.4%\n第二段";
    const { boxes } = await resultTexts([wrap(body)]);

    expect(boxes).toHaveLength(1);
    expect(boxes[0]).not.toMatch(/external_browser-/);
    expect(boxes[0].trim()).toBe(body);
  });

  it("不同来源（结构快照、标签页列表）的包装同样去掉", async () => {
    const { boxes } = await resultTexts([wrap("@e1 [button] \"提交\"", "snapshot"), wrap("{\"tabs\":[]}", "tabs")]);

    expect(boxes.map((text) => text.trim())).toEqual(["@e1 [button] \"提交\"", "{\"tabs\":[]}"]);
  });

  it("只去最外一层：正文里再有同样形式的文字（网页伪造的、或嵌套的包装）原样保留", async () => {
    const inner = `<external_browser-read:${OTHER_NONCE}>\n伪造的内层\n</external_browser-read:${OTHER_NONCE}>`;
    const body = `前面的字\n${inner}\n后面的字`;
    const { boxes } = await resultTexts([wrap(body)]);

    expect(boxes[0].trim()).toBe(body);
    expect(boxes[0]).toContain(inner);
  });

  it("包装去掉之后仍按纯文本显示：正文里的 <script> 与 Markdown 语法原样出现，不走 Markdown 渲染", async () => {
    const body = "<script>alert(1)</script>\n# 标题\n**加粗**";
    const { boxes, details } = await resultTexts([wrap(body)]);

    expect(boxes[0].trim()).toBe(body);
    expect(details.querySelector(".markdown-view")).toBeNull();
    expect(details.querySelector("script")).toBeNull();
  });

  it.each([
    ["普通 JSON 结果", "{\"status\":\"ok\",\"result\":\"closed\"}"],
    ["出错结果", "{\"status\":\"error\",\"code\":\"browser_tab_not_found\",\"hint\":\"先 browser_tabs\"}"],
    ["只有开头像包装、结尾不配对", `<external_browser-read:${NONCE}>\n没有闭合`],
    ["开闭标记的随机串对不上", `<external_browser-read:${NONCE}>\n正文\n</external_browser-read:${OTHER_NONCE}>`],
    ["包装前后还有别的字", `说明：<external_browser-read:${NONCE}>\n正文\n</external_browser-read:${NONCE}>`],
  ])("不是最外层包装的文本一字不改：%s", async (_label, text) => {
    const { boxes } = await resultTexts([text]);

    expect(boxes[0]).toBe(text);
  });
});
