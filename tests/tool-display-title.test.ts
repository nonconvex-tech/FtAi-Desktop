import { describe, expect, it } from "vitest";
import { applyLocale } from "@/i18n";
import type { ChatItem } from "@/types";
import { formatMcpToolName, parseMcpToolName, toolDisplayTitle, toolDisplayScript } from "@/lib/tool-display-title";
import { collapseBrowserToolBlocks } from "@/lib/chat-browser-activity";

function call(args: unknown, namespace = "ftai_browser"): ChatItem {
  return { type: "dynamicToolCall", id: "call", namespace, tool: "browser_open", arguments: args,
    status: "completed", contentItems: null, success: true, durationMs: null };
}

describe("工具调用展示标题", () => {
  it("不把业务 title 或无效展示字段当成摘要", () => {
    for (const value of [undefined, null, " \n ", 12, {}, []]) {
      expect(toolDisplayTitle(call({ title: "文档名", display_title: value }, "documents"))).toBeNull();
    }
  });

  it("清理标题空白，但保留原参数", () => {
    const args = { display_title: "  核验\n BOXX 行情  ", url: "https://example.com/?a=1&b=2" };
    expect(toolDisplayTitle(call(args))).toBe("核验 BOXX 行情");
    expect(args.display_title).toBe("  核验\n BOXX 行情  ");
  });

  it("命令以模型写的说明为标题；没有、空白或与命令原文相同时不算标题", () => {
    const command = (displayTitle: string | undefined): ChatItem => ({ type: "commandExecution", id: "cmd", command: "ls  -la",
      ...(displayTitle === undefined ? {} : { displayTitle }), cwd: "/w", status: "completed", aggregatedOutput: "", durationMs: null });
    expect(toolDisplayTitle(command("  列出\n 工作区文件 "))).toBe("列出 工作区文件");
    // 导入的旧会话把命令原文填进了说明
    for (const value of [undefined, " \n ", "ls -la"]) expect(toolDisplayTitle(command(value))).toBeNull();
  });

  it("工具给了中英两份标题时按当前语言取，切换语言后同一条目跟着变", () => {
    const item: ChatItem = { type: "toolCall", id: "c", tool: "peer__abc123__notes_search", arguments: {}, status: "completed",
      output: "", error: null, durationMs: null, displayTitle: { en: "Notes: search", zh: "笔记：搜索" } };
    applyLocale("en-US");
    expect(toolDisplayTitle(item)).toBe("Notes: search");
    applyLocale("zh-CN");
    expect(toolDisplayTitle(item)).toBe("笔记：搜索");
  });

  it("仅已知 REPL 兼容 title，脚本不压缩、不截断", () => {
    const code = "const x = 1;\n  await doWork(x);\n";
    const item: ChatItem = { type: "mcpToolCall", id: "js", server: "cua_repl", tool: "js",
      arguments: { title: "连接浏览器", code }, status: "completed", resourceUri: "ui://repl/app.html",
      result: { content: [] }, durationMs: null };
    expect(toolDisplayTitle(item)).toBe("连接浏览器");
    expect(toolDisplayScript(item)).toBe(code);
    expect(toolDisplayTitle({ ...item, server: "third_party" })).toBeNull();
  });

  it("有标题的浏览器调用独立展示，前后无标题调用保留原分组", () => {
    const titled = { type: "tool" as const, item: call({ display_title: "核验价格" }) };
    const untitled = { type: "tool" as const, item: call({}) };
    expect(collapseBrowserToolBlocks([untitled, titled, untitled]).map((block) => block.type))
      .toEqual(["browserActivity", "tool", "browserActivity"]);
    expect(collapseBrowserToolBlocks([untitled, untitled])).toHaveLength(1);
  });

  it("MCP 工具名拆成 server · tool；工具名含双下划线只按首个分隔符拆，非法或非 MCP 名原样保留", () => {
    expect(parseMcpToolName("mcp__github__create_issue")).toEqual({ server: "github", tool: "create_issue" });
    expect(parseMcpToolName("mcp__my-server__a__b")).toEqual({ server: "my-server", tool: "a__b" });
    expect(formatMcpToolName("mcp__github__create_issue")).toBe("github · create_issue");
    expect(formatMcpToolName("mcp__my-server__a__b")).toBe("my-server · a__b");

    for (const invalid of ["read", "mcp__only_server", "mcp____tool", "mcp__server__", "mcp__"]) {
      expect(parseMcpToolName(invalid)).toBeNull();
      expect(formatMcpToolName(invalid)).toBe(invalid);
    }
  });
});
