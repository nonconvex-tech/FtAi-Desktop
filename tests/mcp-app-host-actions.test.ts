import { describe, expect, it, vi } from "vitest";
import { App } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import { createMcpAppBridge, type McpAppHostActions } from "@/lib/mcp-app-host";
import type { McpAppResource } from "@/types/host/mcp";

/** 与 mcp-app-tool-call.test.ts 相同的内存 Transport：保留跨 iframe 的异步投递语义。 */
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

function fixtureResource(): McpAppResource {
  return {
    uri: "ui://fft-home/index.html",
    html: "<!doctype html><html><body></body></html>",
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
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

async function connectApp(actions?: McpAppHostActions): Promise<App> {
  const host = new LinkedTransport();
  const view = new LinkedTransport();
  host.peer = view;
  view.peer = host;
  const bridge = createMcpAppBridge({
    resource: fixtureResource(),
    hostContext: fixtureHostContext(),
    onSizeChange: () => {},
    onRequestTeardown: () => {},
    actions,
  });
  const app = new App({ name: "Fixture", version: "1.0.0" }, {}, { autoResize: false });
  await bridge.connect(host as never);
  await app.connect(view as never);
  return app;
}

describe("MCP App 宿主动作（ui/message、ui/open-link、ui/download-file）", () => {
  it("未接线时不声明能力，App 调用收到 Method not found", async () => {
    const app = await connectApp();
    const capabilities = app.getHostCapabilities();
    expect(capabilities?.message).toBeUndefined();
    expect(capabilities?.openLinks).toBeUndefined();
    expect(capabilities?.downloadFile).toBeUndefined();
    await expect(app.sendMessage({ role: "user", content: [{ type: "text", text: "hi" }] }))
      .rejects.toThrow(/Method not found/);
  });

  it("ui/message 把文本块作为用户消息送进会话；会话拒收时回 isError", async () => {
    const sendMessage = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const app = await connectApp({ sendMessage });
    expect(app.getHostCapabilities()?.message).toEqual({ text: {} });

    const ok = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "查看 AAPL" }, { type: "text", text: "最近一季财报" }],
    });
    expect(ok.isError).toBeUndefined();
    expect(sendMessage).toHaveBeenCalledWith("查看 AAPL\n\n最近一季财报");

    const busy = await app.sendMessage({ role: "user", content: [{ type: "text", text: "again" }] });
    expect(busy.isError).toBe(true);

    const empty = await app.sendMessage({ role: "user", content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
    expect(empty.isError).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("ui/open-link 只把 http(s) 交给系统浏览器，其他协议不落到宿主实现", async () => {
    const openLink = vi.fn().mockResolvedValue(undefined);
    const app = await connectApp({ openLink });
    expect(app.getHostCapabilities()?.openLinks).toEqual({});

    expect((await app.openLink({ url: "https://example.com/doc" })).isError).toBeUndefined();
    expect(openLink).toHaveBeenCalledWith("https://example.com/doc");

    expect((await app.openLink({ url: "javascript:alert(1)" })).isError).toBe(true);
    expect((await app.openLink({ url: "file:///etc/hosts" })).isError).toBe(true);
    expect(openLink).toHaveBeenCalledTimes(1);

    openLink.mockRejectedValueOnce(new Error("shell failed"));
    expect((await app.openLink({ url: "https://example.com/x" })).isError).toBe(true);
  });

  it("ui/download-file 交给宿主逐项保存；用户取消或空列表回 isError", async () => {
    const downloadFile = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const app = await connectApp({ downloadFile });
    expect(app.getHostCapabilities()?.downloadFile).toEqual({});

    const contents = [{ type: "resource" as const, resource: { uri: "ui://x/a.csv", text: "a,b" } }];
    expect((await app.downloadFile({ contents })).isError).toBeUndefined();
    expect(downloadFile).toHaveBeenCalledWith(contents);

    expect((await app.downloadFile({ contents })).isError).toBe(true);
    expect((await app.downloadFile({ contents: [] })).isError).toBe(true);
    expect(downloadFile).toHaveBeenCalledTimes(2);
  });
});
