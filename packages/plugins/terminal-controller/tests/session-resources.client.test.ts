// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { TerminalPorts } from "../src/client/feature/ports.ts";
import { createTerminalSessions } from "../src/client/feature/session-resources.ts";
const fakes = vi.hoisted(() => ({
  terminals: [] as any[],
  webglFailed: false,
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    static strings = {};
    unicode = { activeVersion: "" };
    options: any;
    cols = 80;
    rows = 24;
    element?: HTMLElement;
    buffer = { normal: { length: 300 }, active: { type: "normal" } };
    modes = { mouseTrackingMode: "none" };
    addons: any[] = [];
    callback?: () => void;
    dispose = vi.fn(() => {
      for (const addon of this.addons) addon.dispose?.();
    });
    refresh = vi.fn();
    reset = vi.fn();
    focus = vi.fn();
    writeln = vi.fn();
    clear = vi.fn();
    clearSelection = vi.fn();
    paste = vi.fn();
    registerLinkProvider = vi.fn(() => ({ dispose() {} }));
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    open = vi.fn((node: HTMLElement) => {
      this.element = document.createElement("div");
      node.append(this.element);
    });
    write = vi.fn((_data: string, callback: () => void) => {
      this.callback = callback;
    });
    constructor(options: any) {
      this.options = options;
      fakes.terminals.push(this);
    }
    loadAddon(addon: any) {
      if (addon.webgl && fakes.webglFailed) throw new Error("GPU");
      this.addons.push(addon);
    }
    attachCustomKeyEventHandler() {}
    attachCustomWheelEventHandler() {}
    onTitleChange() {}
    onData() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    proposeDimensions() {
      return { cols: 90, rows: 30 };
    }
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    onDidChangeResults() {}
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    webgl = true;
    dispose = vi.fn();
    onContextLoss() {}
  },
}));
const owners: ReturnType<typeof createTerminalSessions>[] = [];
afterEach(() => {
  owners.splice(0).forEach((owner) => owner.disposeTerminalSessions());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fakes.terminals.length = 0;
  fakes.webglFailed = false;
});
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
function fixture(pending = false) {
  const listeners = new Set<() => void>();
  let state: any = { writable: false },
    resolve!: (value: any) => void;
  const view = {
    state: {
      getSnapshot: () => state,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    mount: vi.fn(() => release),
    acknowledge: vi.fn(),
    resize: vi.fn(),
  };
  const release = vi.fn(),
    remote = new Promise<any>((r) => {
      resolve = r;
    }),
    ports: TerminalPorts = {
      t: (key) => key,
      logger: { warn: vi.fn(), error: vi.fn() },
      keyCombo: () => null,
      isAppShortcut: () => false,
      openExternal: vi.fn(async () => {}),
      openTerminalView: vi.fn(async () => (pending ? remote : view)),
      closeTerminal: vi.fn(async () => {}),
      retainTerminals: vi.fn(async () => {}),
    };
  const sessions = createTerminalSessions(ports);
  owners.push(sessions);
  const handle = sessions.createTerminalSession({
    sessionId: "s",
    contentId: "c",
  });
  return {
    sessions,
    handle,
    ports,
    view,
    release,
    listeners,
    resolve,
    terminal: fakes.terminals.at(-1),
    emit(next: any) {
      state = next;
      listeners.forEach((listener) => listener());
    },
  };
}
it("摘挂和移动只 reparent 同一 xterm，旧容器卸载不误删新宿主", async () => {
  const h = fixture(),
    a = document.createElement("div"),
    b = document.createElement("div");
  h.sessions.attachTerminalSession(h.handle, a);
  const host = a.firstChild;
  h.sessions.attachTerminalSession(h.handle, b);
  h.sessions.detachTerminalSession(h.handle, a);
  expect(b.firstChild).toBe(host);
  expect(h.terminal.open).toHaveBeenCalledOnce();
  h.sessions.detachTerminalSession(h.handle, b);
  expect(b.childNodes).toHaveLength(0);
  h.sessions.attachTerminalSession(h.handle, a);
  await flush();
  expect(h.view.mount).toHaveBeenCalledOnce();
  expect(h.release).not.toHaveBeenCalled();
  expect(h.ports.closeTerminal).not.toHaveBeenCalled();
});
it("初始化迟到、重复关闭和旧输出回调都不能重新挂载或确认", async () => {
  const delayed = fixture(true);
  delayed.sessions.disposeTerminalSession(delayed.handle);
  delayed.sessions.disposeTerminalSession(delayed.handle);
  delayed.resolve(delayed.view);
  await flush();
  expect(delayed.view.mount).not.toHaveBeenCalled();
  expect(delayed.terminal.dispose).toHaveBeenCalledOnce();
  const h = fixture();
  await flush();
  h.emit({
    writable: true,
    render: { revision: 1, frame: { type: "output", data: "same" } },
  });
  h.emit({
    writable: true,
    render: { revision: 1, frame: { type: "output", data: "same" } },
  });
  expect(h.terminal.write).toHaveBeenCalledOnce();
  h.sessions.disposeTerminalSession(h.handle);
  h.terminal.callback();
  expect(h.view.acknowledge).not.toHaveBeenCalled();
  expect(h.release).toHaveBeenCalledOnce();
  expect(h.listeners.size).toBe(0);
});
it("插件资源集隔离，撤销后不分配；最后一标签关闭便回收观察器和焦点监听", async () => {
  const observe = vi.spyOn(MutationObserver.prototype, "disconnect"),
    remove = vi.spyOn(window, "removeEventListener");
  const a = fixture(),
    b = fixture();
  const node = document.createElement("div");
  a.sessions.attachTerminalSession(a.handle, node);
  await flush();
  a.sessions.disposeTerminalSessions();
  a.sessions.disposeTerminalSessions();
  expect(observe).toHaveBeenCalled();
  expect(remove.mock.calls.some(([event]) => event === "focus")).toBe(true);
  expect(a.terminal.dispose).toHaveBeenCalledOnce();
  expect(b.terminal.dispose).not.toHaveBeenCalled();
  expect(() =>
    a.sessions.createTerminalSession({ sessionId: "s", contentId: "new" }),
  ).toThrow("terminal_disposed");
  b.sessions.disposeTerminalSession(b.handle);
  expect(b.terminal.dispose).toHaveBeenCalledOnce();
});
it("WebGL 创建失败仍保留 DOM 终端，不重试 GPU", () => {
  fakes.webglFailed = true;
  const h = fixture(),
    node = document.createElement("div");
  h.sessions.attachTerminalSession(h.handle, node);
  h.sessions.detachTerminalSession(h.handle, node);
  h.sessions.attachTerminalSession(h.handle, node);
  expect(h.terminal.open).toHaveBeenCalledOnce();
  expect(h.ports.logger.warn).toHaveBeenCalledOnce();
  expect(node.childNodes).toHaveLength(1);
});

it("链接按修饰键打开，剪贴板迟到和销毁后的防抖 resize 不再输入或改变尺寸", async () => {
  vi.useFakeTimers();
  const h = fixture(),
    write = vi.fn(async () => {}),
    read = vi.fn(async () => "clipboard");
  vi.stubGlobal("navigator", {
    platform: "",
    clipboard: { readText: read, writeText: write },
  });
  const event = { ctrlKey: false, metaKey: false } as MouseEvent;
  h.terminal.options.linkHandler.activate(event, "https://example.test/proof");
  expect(h.ports.openExternal).not.toHaveBeenCalled();
  const open = h.ports.openExternal;
  h.terminal.options.linkHandler.activate(
    { ...event, ctrlKey: true, metaKey: true },
    "https://example.test/proof",
  );
  // 资源工厂捕获的是同一条公开端口；此处验证无需修饰键时根本不打开。
  expect(open).toHaveBeenCalledWith("https://example.test/proof");
  const node = document.createElement("div");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 800,
    height: 400,
  } as DOMRect);
  h.sessions.attachTerminalSession(h.handle, node);
  h.sessions.pasteClipboardIntoTerminal(h.handle);
  h.sessions.disposeTerminalSession(h.handle);
  const calls = h.terminal.resize.mock.calls.length;
  await flush();
  await vi.advanceTimersByTimeAsync(200);
  expect(h.terminal.paste).not.toHaveBeenCalled();
  expect(h.terminal.resize).toHaveBeenCalledTimes(calls);
  vi.unstubAllGlobals();
});

it("会话已归档导致打开终端被拒时按正常退出结束，不再记 error 日志", async () => {
  const h = fixture(true),
    exited = vi.fn();
  h.sessions.onTerminalExit(h.handle, exited);
  (h.ports.openTerminalView as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
    new Error("session_archived"),
  );
  const second = h.sessions.createTerminalSession({
    sessionId: "archived",
    contentId: "c-archived",
  });
  const secondExited = vi.fn();
  h.sessions.onTerminalExit(second, secondExited);
  await flush();
  expect(secondExited).toHaveBeenCalledOnce();
  expect(h.ports.logger.error).not.toHaveBeenCalled();
  expect(exited).not.toHaveBeenCalled();
});
