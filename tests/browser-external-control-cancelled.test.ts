// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";
import { applyLocale, getLocalePreference, type LocalePreference } from "./helpers/service-messages";
import channels from "../apps/browser-extension/channels.json";
import {
  CHROME_TAB, CHROME_TAB_2, callTool, completeTurn, invoked, resultJson, seedSession, stubPreload, type BridgeRoute,
} from "./helpers/browser-bridge-fixture";
import { browserToolPrompts } from "./helpers/browser-tool-harness";

/**
 * 「已取消」从扩展到工具入口的全流程，接在宿主推来的调用上。
 *
 * - 主进程：扩展发来 reason 为 canceled_by_user、带 conversationId 的 debugger.detached → 真实的 ExternalBrowserServer 校验分发 →
 *   真实的 registerBrowserExternalIpc 向所有窗口推 browser_external_control_cancelled { conversationId }；别的原因不推；
 * - 渲染进程：installBrowserToolBridge 装上时订阅这个事件，记进「已取消」store；之后这个对话除列标签页以外的所有 Chrome 工具
 *   都在 FtAi 侧直接报 browser_debugger_cancelled，不调扩展；一轮结束（宿主推轮末）、目标模式自动续的下一轮都不解除；
 *   多个对话可以同时被记上；
 * - 一条从 socket 到模型拿到的结果的完整链路。
 *
 * 替身只在边界：Electron 的 ipcMain / BrowserWindow（窗口的 webContents.send 直接转给渲染进程一侧的订阅者）、
 * 扩展那头的 socket、浏览器调用通道（browser-bridge-fixture）、预加载桥。给模型的提示只有英文一份（宿主插件的 BROWSER_PROMPTS）。
 * 清除（用户亲手发消息）在 chat-store-turns 里走真实的发送入口。
 */

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  /** 主进程推给窗口的事件：[通道, 载荷]。 */
  pushed: [] as Array<[string, unknown]>,
  /** 渲染进程一侧的预加载桥（stubPreload 的 emit）；只有主进程的用例里没有。 */
  toRenderer: undefined as undefined | ((channel: string, payload: unknown) => void),
}));

vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, fn: any) => fixture.handlers.set(name, fn) },
  BrowserWindow: {
    getAllWindows: () => [{
      webContents: {
        isDestroyed: () => false,
        // 主进程推给窗口的事件：记下来，并像 preload 一样交给渲染进程一侧的订阅者
        send: (channel: string, payload: unknown) => {
          fixture.pushed.push([channel, payload]);
          fixture.toRenderer?.(channel, payload);
        },
      },
    }],
  },
}));
vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);

import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION, parseDebuggerNotification } from "@shared/browser/external/protocol";

const CANCELLED_CHANNEL = "browser_external_control_cancelled";
const EXTENSION_CHANNELS = ["browser_external_open", "browser_external_read", "browser_external_close", "browser_external_act", "browser_external_group_list"];

class MemorySocket extends EventEmitter {
  destroyed = false; writableEnded = false; writableLength = 0;
  messages: any[] = [];
  write(line: string) { this.messages.push(JSON.parse(line)); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
  end(callback?: () => void) { this.writableEnded = true; callback?.(); }
  receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
}

/** 主进程一侧：真实服务端 + 真实 IPC 注册，扩展那头用内存 socket 握手连上。 */
async function connectExtension() {
  const server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
  registerBrowserExternalIpc(server);
  const socket = new MemorySocket();
  (server as any).accept(socket);
  socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "instance-a", browser: { name: "Chrome", version: "140" } } });
  await vi.waitFor(() => expect(server.getStatus().state).toBe("connected"));
  /** 扩展发通知（无 ID 的 JSON-RPC）。 */
  const notify = (method: string, params: unknown) => socket.receive({ jsonrpc: "2.0", method, params });
  return { server, socket, notify };
}

/** 渲染进程一侧：真实执行接线（订阅点）、两个对话、预加载桥。 */
function renderer(routes: Record<string, BridgeRoute> = {}) {
  seedSession("s1");
  seedSession("s2");
  sessionFixture.currentSessionId = "s1";
  const { invoke, emit } = stubPreload(routes);
  fixture.toRenderer = emit;
  connectBrowserFixture();
  return { invoke, emit };
}

const pushedCancels = () => fixture.pushed.filter(([channel]) => channel === CANCELLED_CHANNEL).map(([, payload]) => payload);

let previousLocale: LocalePreference = "system";
let servers: ExternalBrowserServer[] = [];
beforeEach(() => {
  resetBrowserFixture();
  fixture.handlers.clear();
  fixture.pushed.length = 0;
  fixture.toRenderer = undefined;
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  previousLocale = getLocalePreference();
  applyLocale("zh-CN");
  servers = [];
});
afterEach(async () => {
  for (const server of servers) await server.stop();
  applyLocale(previousLocale);
  resetBrowserFixture();
  vi.unstubAllGlobals();
});

describe("协议：debugger.detached 带 conversationId", () => {
  it("FtAi 解析扩展的通知时保留 conversationId", () => {
    const parsed = parseDebuggerNotification("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" }, "instance-a");
    expect(parsed).toMatchObject({ kind: "detached", tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" });
  });
});

describe("主进程：收到用户取消就向窗口推 browser_external_control_cancelled", () => {
  it("reason 为 canceled_by_user：推 { conversationId }", async () => {
    vi.stubGlobal("window", { electronAPI: { invoke: vi.fn(), on: vi.fn() } });
    const ext = await connectExtension();
    servers.push(ext.server);

    ext.notify("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" });

    await vi.waitFor(() => expect(pushedCancels()).toEqual([{ conversationId: "s1" }]));
  });

  it("Chrome 点一次取消会卸掉所有标签的调试器：两个对话各推一次", async () => {
    vi.stubGlobal("window", { electronAPI: { invoke: vi.fn(), on: vi.fn() } });
    const ext = await connectExtension();
    servers.push(ext.server);

    ext.notify("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" });
    ext.notify("debugger.detached", { tabId: CHROME_TAB_2, reason: "canceled_by_user", conversationId: "s2" });

    await vi.waitFor(() => expect(pushedCancels()).toEqual([{ conversationId: "s1" }, { conversationId: "s2" }]));
  });

  it.each([
    ["标签页被关（target_closed）", { tabId: CHROME_TAB, reason: "target_closed", conversationId: "s1" }],
    ["被开发者工具顶掉（replaced_with_devtools）", { tabId: CHROME_TAB, reason: "replaced_with_devtools", conversationId: "s1" }],
    ["坏数据：没有 conversationId", { tabId: CHROME_TAB, reason: "canceled_by_user" }],
    ["坏数据：标签页属于别的实例", { tabId: "external:other:42", reason: "canceled_by_user", conversationId: "s1" }],
  ])("%s：不推「已取消」", async (_label, params) => {
    vi.stubGlobal("window", { electronAPI: { invoke: vi.fn(), on: vi.fn() } });
    const ext = await connectExtension();
    servers.push(ext.server);

    ext.notify("debugger.detached", params);
    // 对照：随后一条正常的用户取消照样推出来，证明上一条确实已经处理过、只是没推
    ext.notify("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s9" });

    await vi.waitFor(() => expect(pushedCancels()).toEqual([{ conversationId: "s9" }]));
  });
});

describe("渲染进程：记上「已取消」后，这个对话的 Chrome 操作在 FtAi 侧直接拒绝", () => {
  const TOOLS: [string, Record<string, unknown>][] = [
    ["browser_open", { url: "https://shop.example/", browser: "chrome" }],
    ["browser_navigate", { tabId: CHROME_TAB, url: "https://shop.example/next" }],
    ["browser_reload", { tabId: CHROME_TAB }],
    ["browser_snapshot", { tabId: CHROME_TAB }],
    ["browser_read", { tabId: CHROME_TAB }],
    ["browser_screenshot", { tabId: CHROME_TAB }],
    ["browser_click", { tabId: CHROME_TAB, ref: "e1" }],
    ["browser_hover", { tabId: CHROME_TAB, x: 1, y: 2 }],
    ["browser_fill", { tabId: CHROME_TAB, ref: "e1", text: "a" }],
    ["browser_type", { tabId: CHROME_TAB, text: "a" }],
    ["browser_select", { tabId: CHROME_TAB, ref: "e1", value: "北京" }],
    ["browser_press", { tabId: CHROME_TAB, key: "Enter" }],
    ["browser_scroll", { tabId: CHROME_TAB, deltaY: 100 }],
    ["browser_wait", { tabId: CHROME_TAB, until: "load" }],
    ["browser_drag", { tabId: CHROME_TAB, fromX: 1, fromY: 2, toX: 3, toY: 4 }],
    ["browser_dialog", { tabId: CHROME_TAB, action: "accept" }],
    ["browser_close", { tabId: CHROME_TAB }],
  ];

  it.each(TOOLS)("%s：报 browser_debugger_cancelled（新提示 + 停下来问用户），一个扩展请求都不发", async (tool, args) => {
    const { invoke, emit } = renderer();
    emit(CANCELLED_CHANNEL, { conversationId: "s1" });

    const response = await callTool({ sessionId: "s1", tool, args });

    const payload = resultJson(response);
    expect(response.success).toBe(false);
    expect(payload.code).toBe("browser_debugger_cancelled");
    expect(payload.hint).toBe(browserToolPrompts().errorHints.debugger_cancelled);
    expect(payload.nextStep).toBe(browserToolPrompts().stopOnFailure);
    expect(invoked(invoke, ...EXTENSION_CHANNELS), "不该调用扩展").toEqual([]);
  });

  it("列标签页仍然可以：Chrome 那一侧照常列出", async () => {
    const { invoke, emit } = renderer();
    emit(CANCELLED_CHANNEL, { conversationId: "s1" });

    const response = await callTool({ sessionId: "s1", tool: "browser_tabs" });

    expect(response.success).toBe(true);
    expect(JSON.stringify(response.contentItems)).toContain(CHROME_TAB);
    expect(invoked(invoke, "browser_external_group_list").length).toBeGreaterThan(0);
  });

  it("只拒绝被记上的对话：另一个对话的 Chrome 动作照常执行（对照）", async () => {
    const { invoke, emit } = renderer();
    emit(CANCELLED_CHANNEL, { conversationId: "s1" });

    const response = await callTool({ sessionId: "s2", tool: "browser_snapshot", args: { tabId: CHROME_TAB } });

    expect(resultJson(response).code).not.toBe("browser_debugger_cancelled");
    expect(invoked(invoke, "browser_external_act").map((params) => params.conversationId)).toEqual(["s2"]);
  });

  it("多个对话同时被记上：两个对话都被拒绝", async () => {
    const { invoke, emit } = renderer();
    emit(CANCELLED_CHANNEL, { conversationId: "s1" });
    emit(CANCELLED_CHANNEL, { conversationId: "s2" });

    for (const sessionId of ["s1", "s2"]) {
      const response = await callTool({ sessionId, tool: "browser_click", args: { tabId: CHROME_TAB, ref: "e1" } });
      expect(resultJson(response).code, sessionId).toBe("browser_debugger_cancelled");
    }
    expect(invoked(invoke, "browser_external_act")).toEqual([]);
  });

  it("一轮结束不解除；目标模式自动续的下一轮（新的轮次）仍然拒绝", async () => {
    const { invoke, emit } = renderer();
    emit(CANCELLED_CHANNEL, { conversationId: "s1" });
    completeTurn("s1", 1);

    const response = await callTool({ sessionId: "s1", turn: 2, tool: "browser_read", args: { tabId: CHROME_TAB } });

    expect(resultJson(response).code).toBe("browser_debugger_cancelled");
    expect(invoked(invoke, "browser_external_read")).toEqual([]);
  });

  it("坏数据：事件里没有 conversationId 或不是字符串，不记任何对话、不抛错", async () => {
    const { invoke, emit } = renderer();
    expect(() => emit(CANCELLED_CHANNEL, {})).not.toThrow();
    expect(() => emit(CANCELLED_CHANNEL, { conversationId: 42 })).not.toThrow();

    const response = await callTool({ sessionId: "s1", tool: "browser_snapshot", args: { tabId: CHROME_TAB } });

    expect(resultJson(response).code).not.toBe("browser_debugger_cancelled");
    expect(invoked(invoke, "browser_external_act").length).toBe(1);
  });
});

describe("完整链路：socket → 主进程 → IPC 事件 → 渲染进程 → 模型拿到的结果", () => {
  it("扩展报用户取消之后，对话 s1 的点击直接被拒绝、不调扩展；s2 照常", async () => {
    const { invoke } = renderer();
    const ext = await connectExtension();
    servers.push(ext.server);

    ext.notify("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" });
    await vi.waitFor(() => expect(pushedCancels()).toEqual([{ conversationId: "s1" }]));

    const refused = await callTool({ sessionId: "s1", tool: "browser_click", args: { tabId: CHROME_TAB, ref: "e1" } });
    expect(resultJson(refused).code).toBe("browser_debugger_cancelled");
    expect(invoked(invoke, "browser_external_act")).toEqual([]);

    const allowed = await callTool({ sessionId: "s2", tool: "browser_click", args: { tabId: CHROME_TAB, ref: "e1" } });
    expect(resultJson(allowed).code).not.toBe("browser_debugger_cancelled");
  });
});
