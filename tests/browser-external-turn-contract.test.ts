// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { browserToolResult } from "./helpers/browser-tool-harness";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as protocol from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";

/**
 * 契约（同时加载两侧）。
 *
 * - 协议常量两侧一致且为 8：扩展真实握手发 8，FtAi 接受；协议 7 的旧扩展连上来报版本不符、升级方向是扩展；
 * - turn.end 的 title：FtAi 一侧（endChromeTurn → 渲染进程服务 → IPC → 服务端）真正发到线上的参数，交给扩展一侧的真实方法，
 *   分组变成「✅ FtAi - 标题」；
 * - debugger.detached 的 conversationId：扩展一侧（用户点取消）真正发出的通知，交给 FtAi 一侧的解析，conversationId 保留；
 * - 错误码对照表：内置、Chrome 两侧的内部码清单都从源码里取（不手抄），与对照表逐一对齐，新增两个码，user_busy 已删除；
 * - 新的 IPC 事件 browser_external_control_cancelled 在契约里登记、preload 放行；新的内置拖拽命令同样登记。
 */

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>() }));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] } }));

import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { endChromeTurn } from "@/services/chrome-turn-release";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { IPC_CHANNEL_WHITELIST } from "@shared/ipc";
import { isAllowedEventChannel } from "@shared/ipc/contract";
import { browserExternalService } from "@/services/browser-external.service";
import { browserRuntimeFixture } from './helpers/react-browser-runtime';
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()));
async function cancelFixture() {
  const f = await browserRuntimeFixture(cleanup);
  (f.services.chrome as unknown as {resumeControl: typeof browserExternalService.resumeControl}).resumeControl = browserExternalService.resumeControl;
  return { markCancelled: f.cancelled, clearCancelled: f.runtime.clearCancelled };
}

const info = { instanceId: "instance-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const numeric = (externalId: string) => Number(externalId.split(":")[2]);

function extensionSide() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const notes: { method: string; params: any }[] = [];
  sessions.attachNotifier((method, params) => notes.push({ method, params }));
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  return { f, sessions, notes, call };
}

describe("协议 8", () => {
  it("两侧共用的协议常量是 8", () => {
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  });

  describe("双端真实握手", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

    it("扩展发出的握手带协议 8，FtAi 接受并回协议 8", async () => {
      const accepted = vi.fn();
      const bridge = createExtensionBridge({ extensionId: channels.dev.extensionId,
        methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: accepted }) });
      await new BrowserExtensionConnection(bridge.chrome, channels.dev.nativeHostName, "Chrome/140").start();
      expect(bridge.attempts[0].sent[0]).toMatchObject({ method: "handshake", params: { protocolVersion: 8 } });
      expect(bridge.attempts[0].responses[0]).toMatchObject({ result: { protocolVersion: 8, appVersion: "test" } });
      expect(accepted).toHaveBeenCalledOnce();
    });
  });

  it("协议 7 的旧扩展握手——报 protocol_version_mismatch（app 8、扩展 7），升级方向是扩展", () => {
    const mismatch = vi.fn();
    const app = createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn(), onMismatch: mismatch });
    expect(() => app.handshake({ protocolVersion: 7, extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "i", browser: { name: "Chrome", version: "140" } }))
      .toThrow(expect.objectContaining({ code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: 7 } }));
    expect(mismatch).toHaveBeenCalledExactlyOnceWith(7);
    expect(protocol.protocolUpgradeTarget(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION, 7)).toBe("extension");
  });

  it("调试命令白名单不变（拖拽只用 Input.dispatchMouseEvent，不加拦截拖放的命令）", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    expect(list).toContain("Input.dispatchMouseEvent");
    expect(list).not.toContain("Input.setInterceptDrags");
    expect(list).not.toContain("Input.dispatchDragEvent");
  });
});

class MemorySocket extends EventEmitter {
  destroyed = false; writableEnded = false; writableLength = 0;
  messages: any[] = [];
  onMessage: (message: any) => void = () => {};
  write(line: string) { const message = JSON.parse(line); this.messages.push(message); this.onMessage(message); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
  end(callback?: () => void) { this.writableEnded = true; callback?.(); }
  receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
}

describe("turn.end 的 title：FtAi 发出的与扩展认的一致", () => {
  let server: ExternalBrowserServer;
  beforeEach(() => {
    handlers.clear();
    server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
    registerBrowserExternalIpc(server);
    vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload), on: vi.fn() } });
  });
  afterEach(async () => { await server.stop(); vi.unstubAllGlobals(); });

  it("endChromeTurn(对话, 标题) 走真实服务、IPC、服务端，线上的 turn.end 带 title；扩展拿这份参数把分组改成 ✅ FtAi - 标题", async () => {
    // 收尾调用跟随最后一次 setEnabled 告诉主进程的值（关着时不发），这里先开着
    handlers.set(browserExternalIpc.setEnabled.channel, async () => ({ ok: true, data: null }));
    await browserExternalService.setEnabled({ enabled: true });
    const ext = extensionSide();
    const opened = await ext.call("tabs.open", { ...conv, url: "https://a.example/" });
    expect(numeric(opened.tabId)).toBeGreaterThan(0);

    const socket = new MemorySocket();
    const wireTurnEnds: any[] = [];
    socket.onMessage = (message) => {
      if (message.method !== "turn.end") return;
      wireTurnEnds.push(message.params);
      // 线上收到的参数原样交给扩展的真实方法
      void ext.call("turn.end", message.params).then(
        (result) => socket.receive({ jsonrpc: "2.0", id: message.id, result: result ?? {} }),
        () => socket.receive({ jsonrpc: "2.0", id: message.id, result: {} }),
      );
    };
    (server as any).accept(socket);
    socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION,
      extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: info.instanceId, browser: { name: "Chrome", version: "140" } } });
    await vi.waitFor(() => expect(server.getStatus().state).toBe("connected"));

    (endChromeTurn as (conversationId: string, title: string) => void)(conv.conversationId, "季度复盘（终稿）");

    await vi.waitFor(() => expect(wireTurnEnds).toEqual([{ conversationId: conv.conversationId, title: "季度复盘（终稿）" }]));
    await vi.waitFor(() => expect([...ext.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘（终稿）"));
  });

  it("FtAi 解析 turn.end 参数时保留 title", () => {
    expect((protocol.parseTurnEndParams as (value: unknown) => unknown)({ conversationId: "s1", title: "标题" }))
      .toEqual({ conversationId: "s1", title: "标题" });
  });
});

describe("debugger.detached 的 conversationId：扩展发出的与 FtAi 认的一致", () => {
  it("用户点取消：扩展发出的通知带 conversationId，FtAi 的解析保留它", async () => {
    const ext = extensionSide();
    const tab = numeric((await ext.call("tabs.open", { ...conv, url: "https://a.example/" })).tabId);
    await ext.call("debugger.send", { ...conv, tabId: `external:${info.instanceId}:${tab}`, method: "Page.getLayoutMetrics" });

    ext.f.userCancelsDebugger(tab);

    const detached = ext.notes.filter((note) => note.method === "debugger.detached").map((note) => note.params);
    expect(detached).toEqual([{ tabId: `external:${info.instanceId}:${tab}`, reason: "canceled_by_user", conversationId: conv.conversationId }]);
    expect(protocol.parseDebuggerNotification("debugger.detached", detached[0], info.instanceId))
      .toEqual({ kind: "detached", tabId: `external:${info.instanceId}:${tab}`, reason: "canceled_by_user", conversationId: conv.conversationId });
  });
});

// —— 错误码对照表：两侧的内部码都从源码里取 ——

const source = (path: string) => readFileSync(path, "utf8");
const unique = (values: string[]) => [...new Set(values)];
const BUILTIN_CONTROLLER_CODES = unique([...source("apps/electron/main/browser/browser-agent-controller.ts").matchAll(/"browser_agent_([a-z_]+)"/g)].map((match) => match[1]));
const BUILTIN_PARAM_CODES = (() => {
  const block = /export type BrowserAgentParamsErrorCode =([^;]+);/.exec(source("packages/shared/browser/agent/browser-agent-ipc-params.ts"))?.[1] ?? "";
  return [...block.matchAll(/"(invalid-[a-z]+)"/g)].map((match) => match[1].replace(/-/g, "_"));
})();
const SETTINGS_ONLY = ["chrome_open_failed", "host_binary_missing", "host_install_failed"];
const CHROME_PROTOCOL_CODES = (() => {
  const block = /export type ExternalBrowserErrorCode =([^;]+);/.exec(source("packages/shared/browser/external/protocol.ts"))?.[1] ?? "";
  return [...block.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).filter((code) => !SETTINGS_ONLY.includes(code));
})();
const CHROME_ACTION_CODES = (() => {
  const text = source("apps/electron/main/browser/external/chrome-agent-controller.ts");
  const fromFailures = [...text.matchAll(/new ActionFailure\(([^)]*)\)/g)].flatMap((match) => [...match[1].matchAll(/"([a-z_]+)"/g)].map((literal) => literal[1]));
  const fromEnvelopes = [...text.matchAll(/err\(\{ code: "([a-z_]+)"/g)].map((match) => match[1]);
  return unique([...fromFailures, ...fromEnvelopes]);
})();

/** 错误码对照表（内置一侧）：坐标动作的两个码两侧同名，没有 user_busy。 */
const BUILTIN_TABLE: Record<string, string> = {
  unknown_tool: "browser_unknown_tool", tab_not_found: "browser_tab_not_found", tab_unavailable: "browser_tab_unavailable",
  guest_unavailable: "browser_page_crashed", tab_not_closable: "browser_tab_not_closable", file_not_found: "browser_file_not_found",
  no_snapshot: "browser_no_snapshot", ref_unknown: "browser_ref_unknown", ref_wrong_tab: "browser_ref_wrong_tab", node_stale: "browser_node_stale",
  element_occluded: "browser_element_occluded", not_select: "browser_not_select", option_not_found: "browser_option_not_found",
  wait_timeout: "browser_wait_timeout", navigation_failed: "browser_navigation_failed", no_history: "browser_no_history",
  command_failed: "browser_command_failed", command_timeout: "browser_command_timeout", debugger_failed: "browser_debugger_attach_failed",
  dialog_pending: "browser_dialog_pending", page_navigated: "browser_page_navigated",
  screenshot_required: "browser_screenshot_required", coordinate_out_of_range: "browser_coordinate_out_of_range",
};
const CHROME_TABLE: Record<string, string> = {
  unknown_tool: "browser_unknown_tool", invalid_params: "browser_invalid_params", tab_not_found: "browser_tab_not_found",
  tab_not_in_group: "browser_tab_not_in_group", tab_discarded: "browser_tab_discarded", no_snapshot: "browser_no_snapshot",
  ref_unknown: "browser_ref_unknown", ref_wrong_tab: "browser_ref_wrong_tab", node_stale: "browser_node_stale",
  element_occluded: "browser_element_occluded", not_select: "browser_not_select", option_not_found: "browser_option_not_found",
  wait_timeout: "browser_wait_timeout", navigation_failed: "browser_navigation_failed", no_history: "browser_no_history",
  command_failed: "browser_command_failed", command_timeout: "browser_command_timeout", debugger_attach_failed: "browser_debugger_attach_failed",
  dialog_pending: "browser_dialog_pending", page_navigated: "browser_page_navigated", page_not_readable: "browser_page_not_readable",
  site_access_denied: "browser_site_access_denied", read_timeout: "browser_read_timeout", page_too_large: "browser_page_too_large",
  debugger_cancelled: "browser_debugger_cancelled", command_not_allowed: "browser_command_not_allowed",
  browser_disconnected: "browser_chrome_disconnected", protocol_version_mismatch: "browser_chrome_version_mismatch",
  extension_channel_mismatch: "browser_chrome_channel_mismatch", unsupported_platform: "browser_chrome_unsupported_platform",
  action_unsupported: "browser_action_unsupported", file_not_found: "browser_file_not_found",
  screenshot_required: "browser_screenshot_required", coordinate_out_of_range: "browser_coordinate_out_of_range",
  // 点停止导致的中止，只有 Chrome 一侧有这个来源（主进程 endTurn、扩展因轮次结束拒绝）；内置一侧对照表里是「—」
  turn_stopped: "browser_turn_stopped",
};

const translated = (source: "builtin" | "chrome", code: string) => {
  const response = browserToolResult({ kind: "error", source, code }, { locale: "zh-CN", nonce: () => "0".repeat(32) });
  return JSON.parse(String((response.contentItems[0] as { text: string }).text)).code as string;
};

describe("错误码对照表（两侧内部码从源码取）", () => {
  it("内置控制器源码里有两个新码", () => {
    expect(BUILTIN_CONTROLLER_CODES).toEqual(expect.arrayContaining(["screenshot_required", "coordinate_out_of_range"]));
  });

  it("Chrome 动作层源码里有两个新码", () => {
    expect(CHROME_ACTION_CODES).toEqual(expect.arrayContaining(["screenshot_required", "coordinate_out_of_range"]));
  });

  // 内部码 turn_stopped 在 Chrome 一侧出现，FtAi 主进程与扩展两侧对齐；内置一侧没有这个来源
  it("内部码 turn_stopped：扩展协议码里有，主进程动作层与扩展调试器会话的源码里都用到；内置一侧没有（对照表里是「—」）", () => {
    expect(CHROME_PROTOCOL_CODES).toContain("turn_stopped");
    expect(source("apps/electron/main/browser/external/chrome-agent-controller.ts")).toMatch(/"turn_stopped"/);
    expect(source("apps/browser-extension/src/debugger.ts")).toMatch(/"turn_stopped"/);
    expect(BUILTIN_CONTROLLER_CODES).not.toContain("turn_stopped");
    expect(BUILTIN_TABLE).not.toHaveProperty("turn_stopped");
    expect(translated("chrome", "turn_stopped")).toBe("browser_turn_stopped");
  });

  it("内置一侧每个内部码都按对照表翻译（invalid_* 一律 browser_invalid_params）", () => {
    for (const code of [...BUILTIN_CONTROLLER_CODES, ...BUILTIN_PARAM_CODES]) {
      const expected = code.startsWith("invalid_") ? "browser_invalid_params" : BUILTIN_TABLE[code];
      expect(expected, `对照表里没有内置内部码 ${code}`).toBeDefined();
      expect(translated("builtin", code), code).toBe(expected);
    }
  });

  it("Chrome 一侧每个内部码都按对照表翻译", () => {
    for (const code of unique([...CHROME_PROTOCOL_CODES, ...CHROME_ACTION_CODES])) {
      expect(CHROME_TABLE[code], `对照表里没有 Chrome 内部码 ${code}`).toBeDefined();
      expect(translated("chrome", code), code).toBe(CHROME_TABLE[code]);
    }
  });

  it("user_busy 已删除：工具层源码里不再有这个码，提示词里也没有", () => {
    for (const path of ["packages/client/app/src/client/services/desktop/browser-tool-builtin.ts", "packages/client/app/src/client/services/desktop/browser-tool-result.ts", "apps/rust-host/plugins/browser/src/browser.json", "apps/rust-host/plugins/browser/src/result.rs"]) {
      expect(source(path), path).not.toMatch(/user_busy/);
    }
  });

  it("让路机制已删除：没有 checkUserPriority / USER_PRIORITY_WINDOW_MS / waitForUserPriority / markBrowserUserInteraction", () => {
    const files = [
      "packages/client/app/src/client/lib/browser/agent/browser-user-priority.ts", "packages/client/app/src/client/services/desktop/browser-tool-builtin.ts", "packages/client/app/src/client/stores/react/browser.ts",
      "packages/client/app/src/client/stores/react/panels.ts", "packages/client/app/src/client/stores/react/interactions.ts", "packages/client/app/src/client/components/react/panels/BrowserContent.tsx",
    ];
    for (const path of files) {
      expect(existsSync(path), path).toBe(true);
      expect(source(path), path).not.toMatch(/checkUserPriority|USER_PRIORITY_WINDOW_MS|waitForUserPriority|markBrowserUserInteraction|lastUserInteractionAtMs/);
    }
  });
});

describe("新的 IPC 契约", () => {
  it("browserExternal 域登记了 controlCancelled，通道名 browser_external_control_cancelled", () => {
    expect((browserExternalIpc as Record<string, any>).controlCancelled?.channel).toBe("browser_external_control_cancelled");
  });

  it("preload 放行这个事件通道", () => {
    expect(isAllowedEventChannel(IPC_CHANNEL_WHITELIST, "browser_external_control_cancelled")).toBe(true);
  });

  it("turnEnd 的通道不变，渲染进程照旧经它带上 title（载荷形状见上面的端到端用例）", () => {
    expect(browserExternalIpc.turnEnd.channel).toBe("browser_external_turn_end");
  });

  it("内置拖拽命令：browserAgent 域登记了 drag，通道名 ftai_browser_agent_drag，preload 放行", () => {
    expect((browserAgentIpc as Record<string, any>).drag?.channel).toBe("ftai_browser_agent_drag");
    expect(IPC_CHANNEL_WHITELIST.invoke.has("ftai_browser_agent_drag")).toBe(true);
  });
});

// —— 协议方法 debugger.resume，两侧同时加载 ——

describe("debugger.resume：用户在同一轮里亲手发了消息，FtAi 通知扩展清掉本轮的取消标记", () => {
  it("声明与实现两侧一致：协议方法表有 debugger.resume，扩展方法表实现了它；协议版本仍是 8", () => {
    expect(protocol.EXTERNAL_BROWSER_METHODS.extension).toContain("debugger.resume");
    expect(Object.keys(createExtensionMethods(createFakeDebuggerChrome().chrome, info))).toContain("debugger.resume");
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  });

  it("新的 IPC：browserExternal 域登记 resumeControl（通道 browser_external_resume_control），preload 放行；主进程服务端与渲染进程服务都有 resumeControl", () => {
    expect((browserExternalIpc as Record<string, any>).resumeControl?.channel).toBe("browser_external_resume_control");
    expect(IPC_CHANNEL_WHITELIST.invoke.has("browser_external_resume_control")).toBe(true);
    expect(typeof (ExternalBrowserServer.prototype as unknown as Record<string, unknown>).resumeControl).toBe("function");
    expect(typeof (browserExternalService as unknown as Record<string, unknown>).resumeControl).toBe("function");
  });

  describe("端到端：渲染进程解除「已取消」→ 服务 → IPC → 服务端 → 线上的 debugger.resume → 扩展的真实方法", () => {
    let server: ExternalBrowserServer;
    beforeEach(() => {
      handlers.clear();
      server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
      registerBrowserExternalIpc(server);
      vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload), on: vi.fn() } });
    });
    afterEach(async () => { await server.stop(); vi.unstubAllGlobals(); });

    /** 扩展一侧开好一页、挂上调试器，再让用户在横幅上点「取消」；服务端经内存 socket 连到扩展的真实方法。 */
    async function cancelledInExtension() {
      const ext = extensionSide();
      const tab = numeric((await ext.call("tabs.open", { ...conv, url: "https://a.example/" })).tabId);
      const send = () => ext.call("debugger.send", { ...conv, tabId: `external:${info.instanceId}:${tab}`, method: "Page.getLayoutMetrics" });
      await send();
      ext.f.userCancelsDebugger(tab);
      await expect(send(), "前提：扩展里本轮已被取消").rejects.toMatchObject({ code: "debugger_cancelled" });

      const socket = new MemorySocket();
      const wire: { method: string; params: any }[] = [];
      socket.onMessage = (message) => {
        if (!message.method || message.method === "handshake") return;
        wire.push({ method: message.method, params: message.params });
        // 线上收到的请求原样交给扩展的真实方法
        void ext.call(message.method, message.params).then(
          (result) => socket.receive({ jsonrpc: "2.0", id: message.id, result: result ?? {} }),
          (error: { code?: string }) => socket.receive({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error?.code ?? "failed", data: { code: error?.code ?? "command_failed" } } }),
        );
      };
      (server as any).accept(socket);
      socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION,
        extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: info.instanceId, browser: { name: "Chrome", version: "140" } } });
      await vi.waitFor(() => expect(server.getStatus().state).toBe("connected"));
      return { ext, send, wire };
    }

    it("对话被记成已取消后用户亲手发消息（clearCancelled 真的解除了）：线上发出 debugger.resume { conversationId }，扩展回 {}，同一轮里的下一条命令照常执行", async () => {
      const s = await cancelledInExtension();
      const cancel = await cancelFixture();
      cancel.markCancelled(conv.conversationId);

      cancel.clearCancelled(conv.conversationId);

      await vi.waitFor(() => expect(s.wire).toEqual([{ method: "debugger.resume", params: { conversationId: conv.conversationId } }]));
      await vi.waitFor(async () => expect(await s.send()).toBeDefined());
    });

    it("对话本来就没被记成已取消：clearCancelled 什么都没解除，不发 debugger.resume", async () => {
      const s = await cancelledInExtension();
      const cancel = await cancelFixture();

      cancel.clearCancelled(conv.conversationId);
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));

      expect(s.wire.filter((item) => item.method === "debugger.resume")).toEqual([]);
    });

    it("扩展一侧：debugger.resume 的返回是 {}；没有这个对话的状态时也照样回 {}、不报错", async () => {
      const ext = extensionSide();
      await expect(ext.call("debugger.resume", { conversationId: "never-seen" })).resolves.toEqual({});
    });
  });
});
