import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { LocalServicesSnapshot } from "@shared/browser/browser-local-services";
import { browserLocalServicesIpc } from "@shared/ipc/browser-local-services";
import { invokeHandler, invokeHandlerData } from "./helpers/ipc-main";
import type {
  LocalServiceMonitor,
  SnapshotListener,
} from "../apps/electron/main/browser/browser-local-service-monitor";

const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload?: unknown) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

const { registerBrowserLocalServicesIpc } = await import(
  "../apps/electron/main/ipc/browser-local-services.ipc"
);

class FakeSender extends EventEmitter {
  destroyed = false;
  send = vi.fn();
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
}

function createMonitor() {
  const listeners = new Set<SnapshotListener>();
  const snapshot: LocalServicesSnapshot = { services: [], status: "ok", scannedAtMs: 1 };
  const monitor = {
    subscribe: vi.fn((listener: SnapshotListener) => {
      listeners.add(listener);
      return { snapshot, unsubscribe: () => listeners.delete(listener) };
    }),
  };
  return { monitor: monitor as unknown as LocalServiceMonitor, listeners, snapshot };
}

const subscribe = (sender: FakeSender, token: string) =>
  invokeHandlerData(handlers, browserLocalServicesIpc.subscribe, { token }, { sender });

describe("registerBrowserLocalServicesIpc", () => {
  it("订阅返回当前快照，推送发给该 webContents；退订后不再推送", async () => {
    const { monitor, listeners, snapshot } = createMonitor();
    registerBrowserLocalServicesIpc(monitor);
    const sender = new FakeSender(1);

    expect(await subscribe(sender, "a")).toBe(snapshot);
    expect(listeners.size).toBe(1);
    for (const listener of listeners) listener(snapshot);
    expect(sender.send).toHaveBeenCalledWith(browserLocalServicesIpc.changed.channel, snapshot);

    await invokeHandlerData(handlers, browserLocalServicesIpc.unsubscribe, { token: "a" }, { sender });
    expect(listeners.size).toBe(0);
  });

  it("同一 token 重复订阅不累计；webContents 销毁或整页导航时整体退订", async () => {
    const { monitor, listeners } = createMonitor();
    registerBrowserLocalServicesIpc(monitor);
    const sender = new FakeSender(2);

    await subscribe(sender, "a");
    await subscribe(sender, "a");
    await subscribe(sender, "b");
    expect(listeners.size).toBe(2);

    sender.emit("did-navigate");
    expect(listeners.size).toBe(0);

    await subscribe(sender, "c");
    expect(listeners.size).toBe(1);
    sender.destroyed = true;
    sender.emit("destroyed");
    expect(listeners.size).toBe(0);
  });

  it("没有 token 的订阅被拒绝", async () => {
    const { monitor, listeners } = createMonitor();
    registerBrowserLocalServicesIpc(monitor);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await invokeHandler(handlers, browserLocalServicesIpc.subscribe, {} as never, { sender: new FakeSender(3) });
    expect(result.ok).toBe(false);
    expect(listeners.size).toBe(0);
    errorLog.mockRestore();
  });
});
