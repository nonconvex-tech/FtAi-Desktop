import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { endChromeTurn } from "@/services/chrome-turn-release";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import channels from "../apps/browser-extension/channels.json";
import { createFakePage } from "./helpers/fake-chrome-page";

/**
 * 渲染层 → 主进程 → 扩展：动作（act）与一轮结束（turnEnd）走完整条链路，
 * 真实的渲染层服务、IPC、服务端、动作层，只替换 socket 和页面。
 */
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>() }));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] } }));

const conv = { conversationId: "session-1", title: "季度复盘" };
const tabId = "external:instance-a:42";

class MemorySocket extends EventEmitter {
  destroyed = false; writableEnded = false; writableLength = 0;
  messages: any[] = [];
  onMessage: (message: any) => void = () => {};
  write(line: string) { const message = JSON.parse(line); this.messages.push(message); this.onMessage(message); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
  end(callback?: () => void) { this.writableEnded = true; callback?.(); }
  receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
}
let server: ExternalBrowserServer;
let socket: MemorySocket;
let page: ReturnType<typeof createFakePage>;

/** 扩展一侧的替身：收到 debugger.send 就让假页面回答，收到 turn.end 就回空对象。 */
async function connect() {
  page = createFakePage({ tabId });
  socket = new MemorySocket();
  socket.onMessage = message => {
    if (message.method === "debugger.send") {
      void page.channel.debuggerSend(message.params).then(
        result => socket.receive({ jsonrpc: "2.0", id: message.id, result: result ?? {} }),
        error => socket.receive({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "x", data: { code: "command_failed", message: String(error) } } }),
      );
    } else if (message.method === "turn.end") socket.receive({ jsonrpc: "2.0", id: message.id, result: {} });
  };
  (server as any).accept(socket);
  socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "instance-a", browser: { name: "Chrome", version: "140" } } });
  await vi.waitFor(() => expect(server.getStatus().state).toBe("connected"));
  // 页面事件经服务端通知进来：把假页面的事件接到 socket 上
  page.channel.subscribeDebugger((event: any) => {
    if (event.kind === "event") socket.receive({ jsonrpc: "2.0", method: "debugger.event", params: { tabId: event.tabId, method: event.method, params: event.params } });
  });
}

beforeEach(() => {
  handlers.clear();
  server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
  registerBrowserExternalIpc(server);
  vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload) } });
});
afterEach(async () => { await server.stop(); vi.unstubAllGlobals(); });

describe("IPC 通道与渲染层服务", () => {
  it("主进程注册了动作和一轮结束两个通道", () => {
    expect(handlers.has(browserExternalIpc.act.channel)).toBe(true);
    expect(handlers.has(browserExternalIpc.turnEnd.channel)).toBe(true);
  });

  it("act：渲染层发起 snapshot，经 IPC、服务端、扩展、假页面，拿到编号清单", async () => {
    await connect();
    const result = await browserExternalService.act({ ...conv, tabId, kind: "snapshot" });
    expect(result).toEqual({ ok: true, data: { text: '@e1 [button] "提交"\n@e2 [textbox] "邮箱"', generation: expect.any(Number) } });
    const sent = socket.messages.filter(message => message.method === "debugger.send").map(message => message.params);
    expect(sent.length).toBeGreaterThan(0);
    for (const params of sent) expect(params).toMatchObject({ ...conv, tabId });
  });

  it("act：点击生效，编号状态在多次调用之间保持（同一个控制器实例）", async () => {
    await connect();
    await browserExternalService.act({ ...conv, tabId, kind: "snapshot" });
    const result = await browserExternalService.act({ ...conv, tabId, kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(result.ok).toBe(true);
    expect(page.mouse("mousePressed")).toHaveLength(1);
  });

  it("act：没连上 Chrome 时返回 browser_disconnected 信封，不抛出", async () => {
    const result = await browserExternalService.act({ ...conv, tabId, kind: "snapshot" });
    expect(result).toMatchObject({ ok: false, error: { code: "browser_disconnected" } });
  });

  it("act：坏参数（缺标签页、缺动作）：invalid_params 信封", async () => {
    await connect();
    expect(await browserExternalService.act({ ...conv, kind: "snapshot" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await browserExternalService.act({ ...conv, tabId })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await browserExternalService.act({ ...conv, tabId: "42", kind: "snapshot" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(page.sent).toEqual([]);
  });

  // turn.end 带对话 ID 与标题
  it("turnEnd：扩展收到 turn.end（带对话 ID 与标题）；动作层的编号表同时作废", async () => {
    await connect();
    await browserExternalService.act({ ...conv, tabId, kind: "snapshot" });
    expect(await (browserExternalService.turnEnd as (params: unknown) => Promise<unknown>)({ conversationId: conv.conversationId, title: conv.title })).toEqual({ ok: true, data: null });
    expect(socket.messages.filter(message => message.method === "turn.end").map(message => message.params)).toEqual([{ conversationId: conv.conversationId, title: conv.title }]);
    const click = await browserExternalService.act({ ...conv, tabId, kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(click.ok).toBe(false);
  });

  it("turnEnd：对话 ID 不合法时 invalid_params", async () => {
    await connect();
    expect(await browserExternalService.turnEnd({ conversationId: "" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
  });

  // 没有读对话框状态的动作：看接着的点击被挡住、结果带上这个对话框
  it("页面事件（对话框弹出）经扩展通知到达动作层：接着的点击被挡住，结果带上这个对话框", async () => {
    await connect();
    await browserExternalService.act({ ...conv, tabId, kind: "snapshot" });
    socket.receive({ jsonrpc: "2.0", method: "debugger.event", params: { tabId, method: "Page.javascriptDialogOpening", params: { type: "confirm", message: "删除？" } } });
    await vi.waitFor(async () => {
      expect(await browserExternalService.act({ ...conv, tabId, kind: "click", ref: "e1", button: "left", clickCount: 1 }))
        .toMatchObject({ ok: true, data: { dialog: { type: "confirm", message: "删除？" } } });
    });
    expect(page.mouse("mousePressed")).toEqual([]);
  });
});

describe("endChromeTurn：一轮结束或停止时通知扩展卸调试器", () => {
  // 收尾调用跟随最后一次 setEnabled 告诉主进程的值（关着时不发），这里先开着
  beforeEach(async () => {
    handlers.set(browserExternalIpc.setEnabled.channel, async () => ({ ok: true, data: null }));
    await browserExternalService.setEnabled({ enabled: true });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  // endChromeTurn 同时带上对话标题
  it("调用 turnEnd 一次，带对话 ID 与标题", async () => {
    const turnEnd = vi.spyOn(browserExternalService, "turnEnd").mockResolvedValue({ ok: true, data: null });
    (endChromeTurn as (conversationId: string, title: string) => void)("session-1", "季度复盘");
    await vi.waitFor(() => expect(turnEnd).toHaveBeenCalledExactlyOnceWith({ conversationId: "session-1", title: "季度复盘" }));
  });

  it.each([
    ["返回失败", () => Promise.resolve({ ok: false, error: { code: "browser_disconnected" } })],
    ["直接抛错", () => Promise.reject(new Error("ipc down"))],
    ["同步抛错", () => { throw new Error("boom"); }],
  ] as const)("Chrome 没连着（%s）：不抛出、不重试", async (_label, outcome) => {
    vi.useFakeTimers();
    try {
      const turnEnd = vi.spyOn(browserExternalService, "turnEnd").mockImplementation(outcome as never);
      expect(() => endChromeTurn("session-1")).not.toThrow();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(turnEnd).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
