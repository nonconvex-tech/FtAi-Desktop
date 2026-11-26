import { vi } from "vitest";
import type { ChromeApi, NativePort } from "../../apps/browser-extension/src/chrome-api";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import type { RpcMethods } from "@shared/browser/external/protocol";

// 只替换 Chrome 的传输/时钟边界，扩展状态机与 App RPC 分发仍使用真实实现。
export function createExtensionBridge(options: {
  extensionId: string;
  methods: () => RpcMethods;
  rewriteHandshake?: (message: any) => void;
}) {
  const session: Record<string, any> = {};
  const alarms = new Map<string, { name: string; periodInMinutes: number }>();
  const attempts: { app: ExternalBrowserRpc; sent: any[]; responses: any[]; port: NativePort }[] = [];
  const chrome: ChromeApi = {
    runtime: Object.assign({ id: options.extensionId }, {
      getManifest: () => ({ version: "0.1.0" }), onStartup: { addListener: vi.fn() },
      connectNative: vi.fn(() => {
        const listeners: ((message: unknown) => void)[] = [];
        const disconnects: (() => void)[] = [];
        const sent: any[] = []; const responses: any[] = [];
        const app = new ExternalBrowserRpc(message => {
          responses.push(structuredClone(message)); listeners.forEach(listener => listener(message));
        }, "app", options.methods());
        const port: NativePort = {
          postMessage: message => {
            const wire = structuredClone(message) as any;
            if (wire.method === "handshake") options.rewriteHandshake?.(wire);
            sent.push(wire); void app.receive(wire);
          },
          disconnect: vi.fn(() => { app.close(); disconnects.forEach(listener => listener()); }),
          onMessage: { addListener: listener => listeners.push(listener) },
          onDisconnect: { addListener: listener => disconnects.push(listener) },
        };
        attempts.push({ app, sent, responses, port }); return port;
      }),
    }),
    alarms: {
      get: vi.fn(async name => alarms.get(name)),
      create: vi.fn(async (name, info) => { alarms.set(name, { name, ...info }); }),
      clear: vi.fn(async name => alarms.delete(name)), onAlarm: { addListener: vi.fn() },
    },
    storage: { session: {
      get: vi.fn(async () => structuredClone(session)),
      set: vi.fn(async values => { Object.assign(session, structuredClone(values)); }),
    }, local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    // 连接测试不关心标签页，只补齐类型要求的接口
    tabs: {
      query: vi.fn(async () => []), get: vi.fn(), update: vi.fn(), create: vi.fn(), remove: vi.fn(), group: vi.fn(), ungroup: vi.fn(),
      goBack: vi.fn(), goForward: vi.fn(), onUpdated: { addListener: vi.fn() },
    },
    tabGroups: { get: vi.fn(), update: vi.fn() },
    // chrome.windows.get 是必选接口
    windows: { update: vi.fn(), get: vi.fn(async (id: number) => ({ id, type: "normal", incognito: false, state: "normal" })), getLastFocused: vi.fn(async () => ({ id: 1 })), getAll: vi.fn(async () => []), create: vi.fn() },
    scripting: { executeScript: vi.fn(async () => []) },
    permissions: { contains: vi.fn(async () => true) },
  };
  return { chrome, session, alarms, attempts };
}
