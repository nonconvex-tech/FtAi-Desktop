import { describe, expect, it, vi } from "vitest";
import { App } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import {
  createMcpAppBridge,
  createMcpAppToolCallHandler,
} from "@/lib/mcp-app-host";
import type { McpAppResource } from "@/types/host/mcp";

/**
 * 最小的双向内存 Transport。
 * 真实链路是 View iframe ↔ Sandbox Proxy ↔ Host 的 postMessage，跨边界必然异步；
 * 这里用 queueMicrotask 保留异步语义，避免测试意外依赖同步投递。
 */
class LinkedTransport {
  peer: LinkedTransport | null = null;
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;

  async start(): Promise<void> {}

  async send(message: unknown): Promise<void> {
    queueMicrotask(() => this.peer?.onmessage?.(message));
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

function createLinkedPair(): [LinkedTransport, LinkedTransport] {
  const host = new LinkedTransport();
  const view = new LinkedTransport();
  host.peer = view;
  view.peer = host;
  return [host, view];
}

function fixtureResource(): McpAppResource {
  return {
    uri: "ui://fft-home/index.html",
    html: "<!doctype html><html><body></body></html>",
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
    prefersBorder: false,
  };
}

function fixtureHostContext(): McpUiHostContext {
  return {
    toolInfo: { id: "call-1", tool: { name: "open_fft_home", inputSchema: { type: "object" } } },
    theme: "light",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: { width: 640, maxHeight: 6_000 },
    locale: "zh-CN",
    platform: "desktop",
  };
}

describe("MCP App 主动 Tool Call", () => {
  it("App 通过 AppBridge 调用工具时，Host 必须受理而不是回 Method not found", async () => {
    const [hostTransport, viewTransport] = createLinkedPair();
    const callAppTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ok: true },
    });
    const bridge = createMcpAppBridge({
      resource: fixtureResource(),
      hostContext: fixtureHostContext(),
      onSizeChange: () => {},
      onRequestTeardown: () => {},
      toolCall: { isReady: () => true, callAppTool },
    });
    const app = new App({ name: "FFT Home Fixture", version: "1.0.0" }, {}, { autoResize: false });

    await bridge.connect(hostTransport as never);
    await app.connect(viewTransport as never);

    // 复现报告场景：FFT Home 首页初始化后立刻拉取 app-only 工具。
    const result = await app.callServerTool({
      name: "get_home_state",
      arguments: { scope: "home" },
    });

    expect(callAppTool).toHaveBeenCalledWith("get_home_state", { scope: "home" });
    expect(result.structuredContent).toEqual({ ok: true });
  });

  it("Host 在 initialize 中声明 serverTools，App 才知道自己可以调用工具", async () => {
    const [hostTransport, viewTransport] = createLinkedPair();
    const bridge = createMcpAppBridge({
      resource: fixtureResource(),
      hostContext: fixtureHostContext(),
      onSizeChange: () => {},
      onRequestTeardown: () => {},
      toolCall: { isReady: () => true, callAppTool: vi.fn() },
    });
    const app = new App({ name: "FFT Home Fixture", version: "1.0.0" }, {}, { autoResize: false });

    await bridge.connect(hostTransport as never);
    await app.connect(viewTransport as never);

    expect(app.getHostCapabilities()?.serverTools).toBeDefined();
  });
});

describe("MCP App Tool Call 转发器", () => {
  it("只把工具名和参数交给宿主，服务器由宿主绑定", async () => {
    const callAppTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } });
    const handler = createMcpAppToolCallHandler({ isReady: () => true, callAppTool });

    await handler({ name: "get_home_state", arguments: { scope: "home" } });
    await handler({ name: "no_args" });

    expect(callAppTool.mock.calls).toEqual([["get_home_state", { scope: "home" }], ["no_args", {}]]);
  });

  it("丢弃 App 传入的 _meta，不让 App 影响发往 Server 的元数据", async () => {
    const callAppTool = vi.fn().mockResolvedValue({ content: [] });
    const handler = createMcpAppToolCallHandler({ isReady: () => true, callAppTool });

    await handler({
      name: "get_home_state",
      arguments: {},
      _meta: { threadId: "伪造的会话", progressToken: "x" },
    } as never);

    expect(callAppTool.mock.calls).toEqual([["get_home_state", {}]]);
  });

  it("握手完成前或 teardown 之后拒绝转发", async () => {
    const callAppTool = vi.fn();
    const handler = createMcpAppToolCallHandler({ isReady: () => false, callAppTool });

    // 断言具体错误码，否则空壳抛出的 "not implemented" 会让这条假绿。
    await expect(handler({ name: "get_home_state" })).rejects.toThrow(/not_initialized/);
    expect(callAppTool).not.toHaveBeenCalled();
  });
});
