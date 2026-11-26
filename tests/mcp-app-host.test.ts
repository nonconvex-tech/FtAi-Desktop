import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCP_APP_INITIALIZATION_TIMEOUT_MS,
  MCP_APP_LIFECYCLE_TIMEOUT_MS,
  MCP_APP_MAX_ACTIVE,
  acquireMcpAppSlot,
  buildMcpAppHostContext,
  currentMcpAppHostOrigin,
  mcpAppActiveCount,
  mcpAppControlsDisplayMode,
  mcpAppDownloadFileName,
  mcpAppMessageText,
  mcpAppOpenableUrl,
  releaseMcpAppSlot,
  toMcpAppJsonPayload,
  toMcpUiToolResult,
  withMcpAppTimeoutMs,
} from "@/lib/mcp-app-host";

const acquired: string[] = [];

afterEach(() => {
  for (const id of acquired.splice(0)) releaseMcpAppSlot(id);
  vi.unstubAllGlobals();
});

describe("MCP App Host", () => {
  it("同时活动的 Surface 不超过上限", () => {
    for (let index = 0; index < MCP_APP_MAX_ACTIVE; index += 1) {
      const id = `app-${index}`;
      acquired.push(id);
      expect(acquireMcpAppSlot(id)).toBe(true);
    }
    expect(mcpAppActiveCount()).toBe(MCP_APP_MAX_ACTIVE);
    expect(acquireMcpAppSlot("overflow")).toBe(false);
  });

  it("把协议结果完整映射为 AppBridge Tool Result", () => {
    expect(toMcpUiToolResult({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ok: true },
      _meta: { trace: "one" },
      isError: false,
    })).toEqual({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ok: true },
      _meta: { trace: "one" },
      isError: false,
    });
  });

  it("在 postMessage 前把响应式 Proxy 转成可结构化克隆的 JSON 快照", () => {
    const input = new Proxy({
      query: "东方明珠",
      nested: new Proxy({ zoom: 12 }, {}),
    }, {});
    const snapshot = toMcpAppJsonPayload(input);

    expect(snapshot).toEqual({ query: "东方明珠", nested: { zoom: 12 } });
    expect(() => structuredClone(snapshot)).not.toThrow();
  });

  it("Tool Result 中的响应式内容同样可以跨 iframe 发送", () => {
    const result = new Proxy({
      content: [new Proxy({ type: "text" as const, text: "ok" }, {})],
      structuredContent: new Proxy({ ok: true }, {}),
    }, {});
    const payload = toMcpUiToolResult(result);

    expect(() => structuredClone(payload)).not.toThrow();
  });

  it("把生产 file Renderer 映射为 postMessage opaque origin", () => {
    vi.stubGlobal("window", { location: { protocol: "file:", origin: "file://" } });
    expect(currentMcpAppHostOrigin()).toBe("null");
  });

  it("侧边栏使用固定容器宽高，内嵌 Surface 保持弹性高度", () => {
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    const base = {
      toolCallId: "call-1",
      toolName: "show-map",
      theme: "light" as const,
      locale: "zh-CN",
      width: 520,
    };

    // inline 高度上限为 1440px；需要更大画布时由 App 请求 fullscreen。
    expect(buildMcpAppHostContext(base).containerDimensions).toEqual({
      width: 520,
      maxHeight: 1440,
    });
    expect(buildMcpAppHostContext({ ...base, height: 760 }).containerDimensions).toEqual({
      width: 520,
      height: 760,
    });
  });

  it("为依赖 CDN 或 WebGL 的 App 保留独立初始化窗口", () => {
    expect(MCP_APP_INITIALIZATION_TIMEOUT_MS).toBeGreaterThan(MCP_APP_LIFECYCLE_TIMEOUT_MS);
  });

  it("按调用方指定的生命周期上限超时", async () => {
    vi.useFakeTimers();
    const pending = withMcpAppTimeoutMs(new Promise<never>(() => {}), "fixture", 25);
    const assertion = expect(pending).rejects.toThrow("fixture timed out");
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
    vi.useRealTimers();
  });
});

describe("MCP App 显示模式控制权", () => {
  it("App 声明 fullscreen 时由 App 自行切换，宿主不再叠加全屏按钮", () => {
    expect(mcpAppControlsDisplayMode({ availableDisplayModes: ["inline", "fullscreen"] })).toBe(true);
  });

  it("未声明 fullscreen 或未握手时仍由宿主提供全屏按钮", () => {
    expect(mcpAppControlsDisplayMode({ availableDisplayModes: ["inline"] })).toBe(false);
    expect(mcpAppControlsDisplayMode({})).toBe(false);
    expect(mcpAppControlsDisplayMode(undefined)).toBe(false);
  });
});

describe("MCP App 宿主动作参数处理", () => {
  it("ui/message 只折叠文本块，没有文本时返回 null", () => {
    expect(mcpAppMessageText([
      { type: "text", text: "  查看 AAPL " },
      { type: "image", data: "aGk=", mimeType: "image/png" },
      { type: "text", text: "最近一季财报" },
    ])).toBe("查看 AAPL\n\n最近一季财报");
    expect(mcpAppMessageText([{ type: "text", text: "   " }])).toBeNull();
    expect(mcpAppMessageText([])).toBeNull();
  });

  it("ui/open-link 只放行 http(s)，其他协议与非法 URL 一律拒绝", () => {
    expect(mcpAppOpenableUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(mcpAppOpenableUrl("http://localhost:8080")).toBe("http://localhost:8080/");
    expect(mcpAppOpenableUrl("javascript:alert(1)")).toBeNull();
    expect(mcpAppOpenableUrl("file:///etc/passwd")).toBeNull();
    expect(mcpAppOpenableUrl("mailto:a@b.c")).toBeNull();
    expect(mcpAppOpenableUrl("not a url")).toBeNull();
  });

  it("下载文件名只取 basename，去掉路径穿越与控制字符", () => {
    expect(mcpAppDownloadFileName({
      type: "resource",
      resource: { uri: "ui://fft-home/exports/report%20Q3.csv", text: "a,b" },
    })).toBe("report Q3.csv");
    expect(mcpAppDownloadFileName({
      type: "resource_link",
      uri: "https://example.com/files/data.xlsx",
      name: "../../evil\u0000.xlsx",
    })).toBe("evil.xlsx");
    expect(mcpAppDownloadFileName({
      type: "resource_link",
      uri: "https://example.com/",
      name: "..",
    })).toBe("download");
  });
});
