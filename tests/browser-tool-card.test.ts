// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatItem } from '@/types';
import type { AppLocale } from '@/i18n';
import { Tool } from '@/components/react/chat/Blocks';
import { renderFixture } from './helpers/react-render';
const CJK = /[一-鿿]/;
const textOf = (el: Element) => el.textContent ?? '';
const all = (el: Element) => [el, ...el.querySelectorAll('*')];
async function mountCard(item: ChatItem, locale: AppLocale = 'zh-CN') {
  const f = await renderFixture();
  await f.app.foundation.preferences.setLocale(locale);
  await f.render(createElement(Tool, { item }));
  const toggle = () => f.el.querySelector<HTMLButtonElement>('.transcript-row-button[aria-expanded]') ?? undefined;
  const details = () => f.el.querySelector<HTMLElement>('.transcript-item-details') ?? undefined;
  return { root: f.el, app: { unmount: f.dispose }, toggle, details,
    expand: () => act(async () => { expect(toggle()).toBeDefined(); toggle()!.click(); }),
    boxes: (selector: string) => [...(details() ?? f.el).querySelectorAll<HTMLElement>(selector)],
    detailText: () => details()?.textContent ?? '', text: () => f.el.textContent ?? '',
  };
}
const STYLE_TEXTS = [
  ...readdirSync("packages/client/app/src/client/styles").filter((name) => name.endsWith(".css")).map((name) => readFileSync(join("packages/client/app/src/client/styles", name), "utf8")),

].join("\n");
const VAR_DEFS = new Map([...STYLE_TEXTS.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/gi)].map((match) => [match[1], match[2].trim()]));
const resolveValue = (value: string): string => {
  const variable = /^var\((--[a-z0-9-]+)\)/i.exec(value.trim());
  return variable ? resolveValue(VAR_DEFS.get(variable[1]) ?? "") : value.trim();
};
const is320 = (value: string) => /^(320px|20rem)$/.test(resolveValue(value));
function classTokens(target: HTMLElement): string[] {
  const value = target.className;
  const text = typeof value === "string" ? value : Array.isArray(value) ? value.join(" ") : value && typeof value === "object" ? Object.keys(value).filter((key) => value[key]).join(" ") : "";
  return text.split(/\s+/).filter(Boolean);
}
function maxHeightIs320(target: HTMLElement): boolean {
  const style = target.getAttribute("style");
  const inline = typeof style === "string" ? /max-height:\s*([^;]+)/.exec(style)?.[1] : style?.maxHeight ?? style?.["max-height"];
  if (inline && is320(String(inline))) return true;
  for (const token of classTokens(target)) {
    const variable = /^max-h-\((--[^)]+)\)$/.exec(token)?.[1];
    if (variable && is320(VAR_DEFS.get(variable) ?? "")) return true;
    if (token === "max-h-80" || token === "max-h-[320px]" || token === "max-h-[20rem]") return true;
    const rule = new RegExp(`\\.${token.replace(/[.[\]/:]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(STYLE_TEXTS)?.[1];
    const declared = rule && /max-height:\s*([^;]+)/.exec(rule)?.[1];
    if (declared && is320(declared)) return true;
  }
  return false;
}
function scrollsInside(target: HTMLElement): boolean {
  const style = target.getAttribute("style");
  const inline = typeof style === "string" ? style : JSON.stringify(style ?? {});
  if (/overflow(-y)?["']?\s*:\s*["']?(auto|scroll)/.test(inline)) return true;
  return classTokens(target).some((token) => /^overflow(-y)?-(auto|scroll)$/.test(token)
    || /overflow(-y)?:\s*(auto|scroll)/.test(new RegExp(`\\.${token.replace(/[.[\]/:]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(STYLE_TEXTS)?.[1] ?? ""));
}


// —— 数据 ——

type ToolItem = Extract<ChatItem, { type: "dynamicToolCall" }>;
function dynamicCall(overrides: Partial<ToolItem> & { tool: string }): ChatItem {
  return {
    type: "dynamicToolCall", id: `call-${Math.random().toString(36).slice(2)}`, namespace: "ftai_browser", arguments: {},
    status: "completed", contentItems: null, success: true, durationMs: 12, ...overrides,
  } as ChatItem;
}
const READ_ARGS = { tabId: "browser:a1b2c3", display_title: "读取季度报告页面" };
const BOUNDED = (body: string) => `<external_browser-read:0123456789abcdef>${body}</external_browser-read:0123456789abcdef>`;

describe("展开后只显示结果", () => {
  it("读正文的卡：详情区只有结果文字，没有原工具名，也没有参数", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: BOUNDED("第三季度营收同比增长 12.4%") }] }));
    await card.expand();

    expect(card.detailText()).toContain("第三季度营收同比增长 12.4%");
    expect(card.detailText()).not.toContain("browser_read");
    expect(card.detailText()).not.toContain("browser:a1b2c3");
    expect(card.detailText()).not.toContain("display_title");
    expect(card.detailText()).not.toContain("参数");
    await card.app.unmount();
  });

  it("文字结果放在结果框里：等宽、最高 320 像素、超出在框内滚动", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: BOUNDED("正文".repeat(500)) }] }));
    await card.expand();

    const [box] = card.boxes("pre.transcript-tool-result");
    expect(box, "应有一个带 data-tool-result 的结果框").toBeDefined();
    expect(maxHeightIs320(box!), `结果框应限高 320 像素（class: ${JSON.stringify(box!.className)}，style: ${JSON.stringify(box!.getAttribute("style"))}）`).toBe(true);
    expect(scrollsInside(box!), "超出部分在框内滚动").toBe(true);
    expect(box!.tagName === "PRE" || classTokens(box!).some((token) => /mono|pre/.test(token)), "等宽字体").toBe(true);
    await card.app.unmount();
  });

  it("一次调用返回多段文字：各自一个结果框、各自限高", async () => {
    const card = await mountCard(dynamicCall({
      tool: "browser_tabs", arguments: { display_title: "查看标签页" },
      contentItems: [{ type: "inputText", text: BOUNDED("{\"tabs\":[]}") }, { type: "inputText", text: "{\"chromeUnavailable\":{\"code\":\"browser_chrome_disconnected\"}}" }],
    }));
    await card.expand();

    const boxes = card.boxes("pre.transcript-tool-result");
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(maxHeightIs320(box)).toBe(true);
    await card.app.unmount();
  });

  it("超过 2 万字：只显示前 2 万字，并注明已截断（中文说明）", async () => {
    const long = "字".repeat(25_000);
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: long }] }));
    await card.expand();

    const [box] = card.boxes("pre.transcript-tool-result");
    expect(box).toBeDefined();
    const shown = textOf(box!);
    expect(shown.length).toBeLessThanOrEqual(20_000);
    expect(shown).toBe("字".repeat(20_000));
    const [note] = card.boxes("pre.transcript-tool-result + [data-tool-result-truncated]");
    expect(note, "应有截断说明").toBeDefined();
    expect(textOf(note!)).toMatch(CJK);
    await card.app.unmount();
  });

  it("英文界面的截断说明没有中文", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: "a".repeat(20_001) }] }), "en-US");
    await card.expand();
    const [note] = card.boxes("pre.transcript-tool-result + [data-tool-result-truncated]");
    expect(note).toBeDefined();
    expect(textOf(note!).trim().length).toBeGreaterThan(0);
    expect(textOf(note!)).not.toMatch(CJK);
    await card.app.unmount();
  });

  it("正好 2 万字：不截断、没有截断说明", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: "b".repeat(20_000) }] }));
    await card.expand();
    const [box] = card.boxes("pre.transcript-tool-result");
    expect(box, "应有结果框").toBeDefined();
    expect(textOf(box!)).toBe("b".repeat(20_000));
    expect(card.boxes("pre.transcript-tool-result + [data-tool-result-truncated]")).toEqual([]);
    await card.app.unmount();
  });

  it("网页正文按纯文本：<script> 与 Markdown 语法原样显示，不走 Markdown 渲染、不用 v-html", async () => {
    const raw = "<script>alert(1)</script>\n# 标题\n**加粗** [链接](https://evil.example)";
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, contentItems: [{ type: "inputText", text: raw }] }));
    await card.expand();

    const [box] = card.boxes("pre.transcript-tool-result");
    expect(box, "应有结果框").toBeDefined();
    expect(textOf(box!)).toBe(raw);
    const inDetails = all(card.details()!);
    expect(inDetails.some((child) => child.classList.contains("markdown-view"))).toBe(false);
    expect(inDetails.some((child) => child.tagName === "SCRIPT")).toBe(false);
    await card.app.unmount();
  });
});

describe("出错、没有结果", () => {
  it("出错：红框里是结果原文，带错误码，不另做翻译", async () => {
    const failure = JSON.stringify({ status: "error", code: "browser_debugger_cancelled", hint: "用户取消了 FtAi 对 Chrome 的控制" });
    const card = await mountCard(dynamicCall({ tool: "browser_click", arguments: { tabId: "external:i:1", ref: "e1", display_title: "点击提交" }, success: false, status: "failed", contentItems: [{ type: "inputText", text: failure }] }));
    await card.expand();

    const [box] = card.boxes("pre.transcript-tool-result");
    expect(box, "出错时应有红框（data-tool-result-error）").toBeDefined();
    expect(textOf(box!)).toContain("browser_debugger_cancelled");
    expect(textOf(box!)).toBe(failure);
    await card.app.unmount();
  });

  it("工具还在执行：卡片不能展开", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_read", arguments: READ_ARGS, status: "inProgress", contentItems: null, success: null }));
    expect(card.toggle()).toBeUndefined();
    await card.app.unmount();
  });

  it("旧数据里本来就没存结果：带标题也不能展开", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_click", arguments: { tabId: "browser:a1", ref: "e1", display_title: "点击提交" }, contentItems: null }));
    expect(card.toggle()).toBeUndefined();
    await card.app.unmount();
  });

  it("结果是空数组：同样不能展开", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_click", arguments: { tabId: "browser:a1", ref: "e1", display_title: "点击提交" }, contentItems: [] }));
    expect(card.toggle()).toBeUndefined();
    await card.app.unmount();
  });
});

describe("图片", () => {
  it("浏览器截图收在工具行里：收起时右侧展示小缩略图，展开详情后显示最高 320 的结果图", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_screenshot", contentItems: [{ type: "inputImage", imageUrl: "data:image/jpeg;base64,AAAA" }] }));
    expect(card.details()).toBeUndefined();
    expect(card.root.querySelector(".transcript-thumbs img")?.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
    await card.expand();
    expect(card.root.querySelector(".transcript-thumbs")).toBeNull();
    const [img] = card.boxes("img");
    expect(img?.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
    expect(img ? maxHeightIs320(img) : false).toBe(true);
    await card.app.unmount();
  });

  it("其他动态工具返回的图片：显示缩略图，限高 320", async () => {
    const card = await mountCard(dynamicCall({
      namespace: "ftai_app", tool: "chart_render", arguments: { display_title: "生成图表" },
      contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64,BBBB" }],
    }));
    await card.expand();

    const [thumb] = card.boxes("img");
    expect(thumb, "应有缩略图（data-tool-result-image）").toBeDefined();
    const img = thumb!.tagName === "IMG" ? thumb! : all(thumb!).find((child) => child.tagName === "IMG");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,BBBB");
    expect(maxHeightIs320(thumb!) || (img ? maxHeightIs320(img) : false)).toBe(true);
    await card.app.unmount();
  });
});

describe("旧数据与所有动态工具", () => {
  it("旧对话里 ftai_chrome 的历史调用：同样只显示结果", async () => {
    const card = await mountCard(dynamicCall({
      namespace: "ftai_chrome", tool: "chrome_read", arguments: { tabId: "external:i:1", consequence: "readonly" },
      contentItems: [{ type: "inputText", text: "旧的 Chrome 正文" }],
    }));
    await card.expand();

    expect(card.detailText()).toContain("旧的 Chrome 正文");
    expect(card.detailText()).not.toContain("consequence");
    expect(card.detailText()).not.toContain("external:i:1");
    await card.app.unmount();
  });

  it("没有 display_title 的浏览器调用：展开后的详情里同样没有工具名和参数", async () => {
    const card = await mountCard(dynamicCall({ tool: "browser_snapshot", arguments: { tabId: "browser:old" }, contentItems: [{ type: "inputText", text: "@e1 [button] \"提交\"" }] }));
    await card.expand();

    expect(card.detailText()).toContain("@e1 [button] \"提交\"");
    expect(card.detailText()).not.toContain("browser:old");
    expect(card.detailText()).not.toContain("browser_snapshot");
    await card.app.unmount();
  });

  it("自动化工具（ftai_app）的调用：同样只显示结果、不显示参数", async () => {
    const card = await mountCard(dynamicCall({
      namespace: "ftai_app", tool: "automation_update", arguments: { display_title: "更新巡检任务", automationId: "auto-1", prompt: "每天 9 点巡检" },
      contentItems: [{ type: "inputText", text: "{\"status\":\"ok\",\"automationIds\":[\"auto-1\"]}" }],
    }));
    await card.expand();

    expect(card.detailText()).toContain("automationIds");
    expect(card.detailText()).not.toContain("每天 9 点巡检");
    await card.app.unmount();
  });
});
