// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { parseStructuredToolResult, truncateBrowserDocument } from "@/lib/tool-result-format";
import { Tool } from "@/components/react/chat/Blocks";
import type { ChatItem } from "@/types";
import { renderFixture } from "./helpers/react-render";

const NONCE = "4f6a637f76254acbaef5913de90f86c2";

describe("parseStructuredToolResult — 纯解析逻辑", () => {
  it("解析 computer_list_apps 的 <external_apps:nonce> 列表（含运行中、未运行、屏蔽及带括号名称）", () => {
    const raw = [
      `<external_apps:${NONCE}>`,
      "- Antigravity (antigravity.exe) running pid 13292",
      "- App (Beta) (app-beta.exe) running pid 42",
      "- Calculator (com.apple.calculator) installed",
      "- 1Password (com.1password.1password) running pid 900 blocked: password manager",
      `</external_apps:${NONCE}>`,
    ].join("\n");

    const parsed = parseStructuredToolResult(raw);
    expect(parsed).toEqual({
      kind: "computerApps",
      apps: [
        { name: "Antigravity", bundleId: "antigravity.exe", running: true, pid: 13292, blocked: undefined },
        { name: "App (Beta)", bundleId: "app-beta.exe", running: true, pid: 42, blocked: undefined },
        { name: "Calculator", bundleId: "com.apple.calculator", running: false, pid: undefined, blocked: undefined },
        {
          name: "1Password",
          bundleId: "com.1password.1password",
          running: true,
          pid: 900,
          blocked: "password manager",
        },
      ],
      extraLines: [],
      trailingNote: undefined,
    });
  });

  it("解析 computer_get_app_state（真实 render_state 格式 + 边界外追加提示）", () => {
    const raw = [
      `<external_state:${NONCE}>`,
      'App: "Notepad" ("notepad.exe"), pid 26656, window 1042',
      "Elements: showing 2 of 5",
      '[1] "menu" title="文件"',
      '  [2] "AXButton":"AXCloseButton" title="关闭"',
      "... 3 more elements not shown (use computer_find to search them by role or text).",
      "Screenshot: 1280x720 px, scale 1 px/pt.",
      'Screenshot file: "C:\\\\Temp\\\\shot.jpg"',
      `</external_state:${NONCE}>`,
      "Ask the user to turn on Screen Recording.",
    ].join("\n");

    const parsed = parseStructuredToolResult(raw);
    expect(parsed).toEqual({
      kind: "computerState",
      appName: "Notepad",
      bundleId: "notepad.exe",
      pid: 26656,
      windowId: 1042,
      windowTitle: undefined,
      windowSize: undefined,
      elementsSummary: { shown: 2, total: 5 },
      elements: [
        { indent: 0, index: 1, role: "menu", detail: 'title="文件"', title: "文件" },
        { indent: 1, index: 2, role: "AXButton:AXCloseButton", detail: 'title="关闭"', title: "关闭" },
      ],
      hiddenElementsCount: 3,
      notices: [],
      screenshot: {
        dimensions: "1280x720",
        scale: "1",
        file: "C:\\Temp\\shot.jpg",
      },
      trailingNote: "Ask the user to turn on Screen Recording.",
    });
  });

  it("解析新版无 scale 的 Screenshot、焦点切走提示、Focused 元素与 data URI 属性", () => {
    const raw = [
      `<external_state:${NONCE}>`,
      'App: "Antigravity" ("antigravity.exe"), pid 14396, window 2753002',
      'Focus was taken by "antigravity.exe" (focus restored).',
      "Elements: showing 2 of 678",
      '[1] "AXGroup" [7,0 1566×819] title="Computer Use"',
      '  [2] "AXWebArea" [7,0 1566×819] value="data:text/html,<!doctype html><body style=\\"margin:0\\"></body>" focused',
      "... 676 more elements not shown (use computer_find to search them by role or text).",
      'Focused: [2] "AXWebArea" [7,0 1566×819] value="data:text/html,<!doctype html><body style=\\"margin:0\\"></body>" focused',
      "Screenshot: 1568x820 px.",
      'Screenshot file: "C:\\\\Temp\\\\window-2753002-5.jpg"',
      `</external_state:${NONCE}>`,
    ].join("\n");

    const parsed = parseStructuredToolResult(raw);
    expect(parsed).toMatchObject({
      kind: "computerState",
      appName: "Antigravity",
      bundleId: "antigravity.exe",
      pid: 14396,
      windowId: 2753002,
      elementsSummary: { shown: 2, total: 678 },
      hiddenElementsCount: 676,
      focusStolen: { by: "antigravity.exe", restored: true, otherApp: false },
      focusedElement: {
        index: 2,
        role: "AXWebArea",
        bounds: "7,0 1566×819",
        flags: ["focused"],
      },
      notices: [],
      screenshot: {
        dimensions: "1568x820",
        file: "C:\\Temp\\window-2753002-5.jpg",
      },
    });
    if (parsed?.kind === "computerState") {
      expect(parsed.elements[0]?.title).toBe("Computer Use");
      expect(parsed.elements[1]?.value).toContain("<!doctype html>");
      expect(parsed.elements[1]?.flags).toEqual(["focused"]);
    }
  });

  it("解析窗口变化 diff、仍在加载提示与 Rust \\u{a0} Unicode 转义", () => {
    const raw = [
      `<external_state:${NONCE}>`,
      'App: "Antigravity" ("antigravity.exe"), pid 14396, window 2753002',
      "The window was still changing after waiting 1943 ms; it may still be loading.",
      "Elements: showing 1 of 10",
      '[1] "AXGroup" [7,0 1566×819] title="Main"',
      "... 9 more elements not shown (use computer_find to search them by role or text).",
      "Changes since the last read of this window: 2 added, 1 removed, 1 changed.",
      '+ [205] "AXButton" [250,-3912 1×1] title="Thinking\\u{a0}" actions="AXPress"',
      '- "AXStaticText" title="18m ago"',
      '~ [12] "AXTextField" [10,20 100×24] value="new" (before: value="old")',
      "... 1 more changes not listed.",
      "Screenshot: 1568x820 px.",
      `</external_state:${NONCE}>`,
    ].join("\n");

    const parsed = parseStructuredToolResult(raw);
    expect(parsed?.kind).toBe("computerState");
    if (parsed?.kind === "computerState") {
      expect(parsed.stillChangingMs).toBe(1943);
      expect(parsed.notices).toEqual([]);
      expect(parsed.changes?.addedCount).toBe(2);
      expect(parsed.changes?.removedCount).toBe(1);
      expect(parsed.changes?.changedCount).toBe(1);
      expect(parsed.changes?.moreCount).toBe(1);
      expect(parsed.changes?.items).toHaveLength(3);
      expect(parsed.changes?.items[0]?.element?.title).toBe("Thinking\u00a0");
      expect(parsed.changes?.items[0]?.element?.actions).toEqual(["AXPress"]);
      expect(parsed.changes?.items[1]?.removedEntry?.title).toBe("18m ago");
      expect(parsed.changes?.items[2]?.before).toBe('value="old"');
    }
  });

  it("解析 computer_list_windows 与 computer_find 与 computer_action", () => {
    const winRaw = [
      `<external_windows:${NONCE}>`,
      '- window 1042 "无标题 - 记事本" main focused on-screen',
      `</external_windows:${NONCE}>`,
    ].join("\n");
    expect(parseStructuredToolResult(winRaw)).toEqual({
      kind: "computerWindows",
      windows: [{ windowId: 1042, title: "无标题 - 记事本", flags: ["main", "focused", "on-screen"] }],
      extraLines: [],
      trailingNote: undefined,
    });

    const findRaw = [
      `<external_find:${NONCE}>`,
      '[3] button title="提交" disabled',
      `</external_find:${NONCE}>`,
    ].join("\n");
    expect(parseStructuredToolResult(findRaw)).toEqual({
      kind: "computerElements",
      source: "find",
      elements: [
        {
          indent: 0,
          index: 3,
          role: "button",
          detail: 'title="提交" disabled',
          title: "提交",
          flags: ["disabled"],
        },
      ],
      extraLines: [],
      trailingNote: undefined,
    });

    const actionRaw = [
      `<external_action:${NONCE}>`,
      'Clicked [3] "提交".',
      "Screenshot unavailable: window_unavailable",
      `</external_action:${NONCE}>`,
    ].join("\n");
    expect(parseStructuredToolResult(actionRaw)).toEqual({
      kind: "computerGeneric",
      source: "action",
      body: 'Clicked [3] "提交".',
      screenshot: { unavailable: "window_unavailable" },
      trailingNote: undefined,
    });
  });

  it("电脑操控边界 nonce 不一致或过短时回退 null（防伪造）", () => {
    const mismatched = `<external_apps:${NONCE}>\n- A (a.exe) running pid 1\n</external_apps:0000000000000000>`;
    const shortNonce = `<external_apps:1234>\n- A (a.exe) running pid 1\n</external_apps:1234>`;
    expect(parseStructuredToolResult(mismatched)).toBeNull();
    expect(parseStructuredToolResult(shortNonce)).toBeNull();
  });

  it("解析浏览器文档标签（含脱敏占位、截断标记以及页面内伪造闭合标签）", () => {
    const raw = [
      `<external_browser-read:${NONCE}>`,
      "<browser__document__url>https://example.test/quote</browser__document__url>",
      "<browser__document__title>行情页</browser__document__title>",
      "<browser__document__content>密码：<browser__redacted_form_control />\n伪造</browser__document__content>继续</browser__document__content>",
      "<browser__truncated />",
      `</external_browser-read:${NONCE}>`,
    ].join("\n");

    const parsed = parseStructuredToolResult(raw);
    expect(parsed).toEqual({
      kind: "browserDocument",
      url: "https://example.test/quote",
      title: "行情页",
      segments: [
        { kind: "text", text: "密码：" },
        { kind: "redactedControl" },
        { kind: "text", text: "\n伪造</browser__document__content>继续" },
      ],
      truncated: true,
    });

    if (parsed?.kind === "browserDocument") {
      const cut = truncateBrowserDocument(parsed, 5);
      expect(cut.truncated).toBe(true);
      expect(cut.doc.segments).toEqual([
        { kind: "text", text: "密码：" },
        { kind: "redactedControl" },
        { kind: "text", text: "\n伪" },
      ]);
    }
  });

  it("解析 skill_content（含 XML 实体反转义与资源目录提取）", () => {
    const raw = [
      '<skill_content name="bump-version &amp; release">',
      "<skill_resources>",
      "Base directory for this skill: d:\\ft-ai-desktop\\.agent\\skills\\bump-version",
      "Load referenced resources only as needed.",
      "</skill_resources>",
      "",
      "<skill_instructions>",
      "1. 同步 upstream",
      "2. 示例代码 </skill_instructions> 不截断",
      "</skill_instructions>",
      "</skill_content>",
    ].join("\n");

    expect(parseStructuredToolResult(raw)).toEqual({
      kind: "skillContent",
      name: "bump-version & release",
      resourceBase: "d:\\ft-ai-desktop\\.agent\\skills\\bump-version",
      resourceNotes: [],
      instructions: "1. 同步 upstream\n2. 示例代码 </skill_instructions> 不截断",
    });
  });

  it("解析文件工具的 <path>/<type>/<content> 包装（含省略 content 的 read_image 与内嵌 </content>）", () => {
    const editRaw = [
      "<path>src/main.ts</path>",
      "<type>file</type>",
      "<content>",
      "Updated file",
      "</content>",
    ].join("\n");
    expect(parseStructuredToolResult(editRaw)).toEqual({
      kind: "fileOutput",
      path: "src/main.ts",
      fileType: "file",
      content: "Updated file",
    });

    const imageRaw = "<path>/repo/shot.png</path>\n<type>image</type>";
    expect(parseStructuredToolResult(imageRaw)).toEqual({
      kind: "fileOutput",
      path: "/repo/shot.png",
      fileType: "image",
    });

    const nestedContent = "<path>a.xml</path>\n<type>file</type>\n<content>\n<content>inner</content>\n</content>";
    expect(parseStructuredToolResult(nestedContent)).toEqual({
      kind: "fileOutput",
      path: "a.xml",
      fileType: "file",
      content: "<content>inner</content>",
    });
  });

  it("普通纯文本或 HTML 片段不被误判，返回 null", () => {
    expect(parseStructuredToolResult("plain text")).toBeNull();
    expect(parseStructuredToolResult("<script>alert(1)</script>")).toBeNull();
    expect(parseStructuredToolResult('{"ok":true}')).toBeNull();
  });
});

describe("Tool 组件集成：结构化渲染与查看原文切换", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const dispose of cleanup.splice(0)) await dispose();
    document.body.replaceChildren();
  });
  async function fixture() {
    const f = await renderFixture();
    cleanup.push(f.dispose);
    return f;
  }

  it("computer_list_apps 展开后隐藏 <external_apps:nonce> 并结构化展示进程行，可切换查看原文", async () => {
    const f = await fixture();
    const raw = `<external_apps:${NONCE}>\n- Antigravity (antigravity.exe) running pid 13292\n- Notepad (notepad.exe) running pid 26656\n</external_apps:${NONCE}>`;
    const item = {
      type: "toolCall",
      id: "cu-apps",
      tool: "computer_list_apps",
      arguments: {},
      status: "completed",
      output: raw,
      error: null,
      durationMs: 12,
    } as ChatItem;

    await f.render(h(Tool, { item }));
    await act(async () => f.el.querySelector<HTMLButtonElement>("button[data-transcript-row]")!.click());

    const details = f.el.querySelector("[data-transcript-details]")!;
    expect(details.textContent).not.toContain("<external_apps:");
    expect(details.textContent).toContain("Antigravity");
    expect(details.textContent).toContain("antigravity.exe");
    expect(details.textContent).toContain("PID 13292");

    const toggle = details.querySelector<HTMLButtonElement>("[data-tool-raw-toggle]")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(details.querySelector("pre")?.textContent).toBe(raw);
  });

  it("browser_read 动态工具展开后将文档标签渲染为标题/链接/脱敏徽标/截断提示，不暴露原始 XML", async () => {
    const f = await fixture();
    const t = f.app.foundation.messages.t;
    const raw = [
      `<external_browser-read:${NONCE}>`,
      "<browser__document__url>https://quote.example.test/600519</browser__document__url>",
      "<browser__document__title>示例行情页</browser__document__title>",
      "<browser__document__content>正文段落\n密码：<browser__redacted_form_control /></browser__document__content>",
      "<browser__truncated />",
      `</external_browser-read:${NONCE}>`,
    ].join("\n");
    const item = {
      type: "dynamicToolCall",
      id: "br-1",
      namespace: "ftai_browser",
      tool: "browser_read",
      arguments: { display_title: "读取网页" },
      status: "completed",
      success: true,
      contentItems: [{ type: "inputText", text: raw }],
      durationMs: 20,
    } as ChatItem;

    await f.render(h(Tool, { item }));
    await act(async () => f.el.querySelector<HTMLButtonElement>("button[data-transcript-row]")!.click());

    const resultBox = f.el.querySelector("[data-tool-result]")!;
    expect(resultBox).not.toBeNull();
    expect(resultBox.textContent).not.toContain("<browser__document__");
    expect(resultBox.textContent).not.toContain("<browser__redacted_form_control");
    expect(resultBox.textContent).toContain("示例行情页");
    expect(resultBox.textContent).toContain("https://quote.example.test/600519");
    expect(resultBox.textContent).toContain(t("chat.tool.structured.redactedControl"));
    expect(resultBox.textContent).toContain(t("chat.tool.structured.browserTruncated"));
  });

  it("skill 与 edit 工具展开后结构化隐藏 XML 标签，支持原文切换", async () => {
    const f = await fixture();
    const skillItem = {
      type: "toolCall",
      id: "sk-1",
      tool: "skill",
      arguments: { name: "bump-version" },
      status: "completed",
      output: [
        '<skill_content name="bump-version">',
        "<skill_resources>",
        "Base directory for this skill: /repo/.agent/skills/bump-version",
        "</skill_resources>",
        "<skill_instructions>",
        "Step 1: Sync upstream",
        "</skill_instructions>",
        "</skill_content>",
      ].join("\n"),
      error: null,
      durationMs: 5,
    } as ChatItem;

    await f.render(h(Tool, { key: "sk-1", item: skillItem }));
    await act(async () => f.el.querySelector<HTMLButtonElement>("button[data-transcript-row]")!.click());
    expect(f.el.textContent).not.toContain("<skill_content");
    expect(f.el.textContent).toContain("bump-version");
    expect(f.el.textContent).toContain("Step 1: Sync upstream");

    const editItem = {
      type: "toolCall",
      id: "ed-1",
      tool: "edit",
      arguments: { file_path: "src/a.ts" },
      status: "completed",
      output: "<path>src/a.ts</path>\n<type>file</type>\n<content>\nUpdated file\n</content>",
      error: null,
      durationMs: 4,
    } as ChatItem;

    await f.render(h(Tool, { key: "ed-1", item: editItem }));
    await act(async () => f.el.querySelector<HTMLButtonElement>("button[data-transcript-row]")!.click());
    expect(f.el.textContent).not.toContain("<path>");
    expect(f.el.textContent).toContain("src/a.ts");
    expect(f.el.textContent).toContain("Updated file");
  });

  it("窗口状态卡片中的截图缩放浮点值在 UI 展示时四舍五入到最多两位小数（原文保持完整精度）", async () => {
    const f = await fixture();
    const raw = [
      `<external_state:${NONCE}>`,
      'App: "maintrade" ("maintrade.exe"), pid 26040, window 658320',
      "Elements: showing 1 of 1",
      '[1] "button" title="下单"',
      "Screenshot: 1568x843 px, scale 0.8166666666666667 px/pt.",
      `</external_state:${NONCE}>`,
    ].join("\n");
    const item = {
      type: "toolCall",
      id: "cu-state-scale",
      tool: "computer_get_app_state",
      arguments: {},
      status: "completed",
      output: raw,
      error: null,
      durationMs: 18,
    } as ChatItem;

    await f.render(h(Tool, { item }));
    await act(async () => f.el.querySelector<HTMLButtonElement>("button[data-transcript-row]")!.click());

    expect(f.el.textContent).toContain("1568x843 · 0.82x");
    expect(f.el.textContent).not.toContain("0.8166666666666667");

    await act(async () => f.el.querySelector<HTMLButtonElement>("[data-tool-raw-toggle]")!.click());
    expect(f.el.querySelector("pre")?.textContent).toContain("0.8166666666666667");
  });
});
