import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";
import type { BrowserNavigationHistoryStore } from "../apps/electron/main/browser/browser-navigation-history";

const { fromId, sessionOn } = vi.hoisted(() => ({
  fromId: vi.fn(),
  sessionOn: vi.fn(),
}));

vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: sessionOn,
      getUserAgent: () => "Mozilla/5.0 Electron/43.4.0 FtAi Desktop/0.10.0",
      setUserAgent: vi.fn(),
    })),
  },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  webContents: { fromId },
}));

import { BrowserGuestManager } from "../apps/electron/main/browser/browser-guest-manager";

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

/** 内存版 Store：只验证 GuestManager 与 Store 之间的调用契约，不落盘。 */
function createMemoryStore(): BrowserNavigationHistoryStore & { data: Record<string, any> } {
  return {
    data: {},
    load() {
      return this.data;
    },
    save(tabs) {
      this.data = { ...tabs };
    },
  };
}

function createManager(store = createMemoryStore()) {
  const foundation = {
    isBrowserEnabled: () => true,
    getStorageManager: () => ({
      prepareDefault: () => ({
        descriptor: {
          browserStorageId: STORAGE_ID,
          sessionPartition: `persist:ftai-browser-${STORAGE_ID}`,
        },
      }),
    }),
  } as unknown as BrowserFoundationManager;
  const manager = new BrowserGuestManager(foundation, undefined, store);
  return { manager, store };
}

/** 让某个 webContentsId 通过 attach 校验，成为 resolveManagedGuest 认可的 Guest。 */
function attachGuest(manager: BrowserGuestManager, guestId: number, guestOverrides: Record<string, unknown> = {}) {
  const listeners = new Map<string, (...args: any[]) => void>();
  const host = {
    on: vi.fn((name: string, handler: (...args: any[]) => void) => listeners.set(name, handler)),
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
  };
  manager.attachToHost(host as never);
  const guest = {
    id: guestId,
    isDestroyed: vi.fn(() => false),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    navigationHistory: {
      getAllEntries: vi.fn(() => []),
      getActiveIndex: vi.fn(() => 0),
      restore: vi.fn(() => Promise.resolve()),
    },
    ...guestOverrides,
  };
  listeners.get("did-attach-webview")?.({}, guest);
  fromId.mockImplementation((id: number) => (id === guestId ? guest : undefined));
  return guest;
}

describe("BrowserGuestManager 导航栈持久化", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hasNavigationHistory 只在存过记录的 tabId 上返回 true", () => {
    const { manager, store } = createManager();
    store.data = { "browser:a": { index: 0, entries: [{ url: "https://x", title: "" }], updatedAtMs: 1 } };
    expect(manager.hasNavigationHistory("browser:a")).toBe(true);
    expect(manager.hasNavigationHistory("browser:b")).toBe(false);
    // 非字符串/空字符串一律拒绝，不能让畸形 IPC payload 走到 Object.prototype.hasOwnProperty
    expect(manager.hasNavigationHistory(undefined)).toBe(false);
    expect(manager.hasNavigationHistory("")).toBe(false);
    expect(manager.hasNavigationHistory(123)).toBe(false);
  });

  it("捕获目标 Guest 的完整导航栈并落盘，键是调用方传入的 tabId 而非 webContentsId", () => {
    const { manager, store } = createManager();
    const entries = [
      { url: "https://example.com/a", title: "A" },
      { url: "https://example.com/b", title: "B", pageState: "cGFnZXN0YXRl" },
    ];
    attachGuest(manager, 7, {
      navigationHistory: {
        getAllEntries: vi.fn(() => entries),
        getActiveIndex: vi.fn(() => 1),
        restore: vi.fn(),
      },
    });

    expect(manager.captureNavigationHistory("browser:tab-1", 7)).toBe(true);
    expect(store.data["browser:tab-1"]).toMatchObject({ index: 1, entries });
    expect(manager.hasNavigationHistory("browser:tab-1")).toBe(true);
  });

  it("Guest 从未真正导航过（entries 为空）时不落盘，没有值得保存的东西", () => {
    const { manager, store } = createManager();
    attachGuest(manager, 8); // 默认 getAllEntries() 返回 []
    expect(manager.captureNavigationHistory("browser:blank", 8)).toBe(false);
    expect(store.data).toEqual({});
  });

  it("拒绝对未经 attach 校验的 webContentsId 操作——不能拿主窗口或其它 Guest 的导航栈", () => {
    const { manager } = createManager();
    // 从未 attach，7 号 id 不在 attachedGuestIds 里；即使 webContents.fromId 能查到也不认
    fromId.mockReturnValue({ navigationHistory: { getAllEntries: () => [{ url: "https://evil", title: "" }] } });
    expect(manager.captureNavigationHistory("browser:tab", 7)).toBe(false);
  });

  it("clearNavigationHistory 移除对应记录，不影响其它标签；不存在的 tabId 是幂等空操作", () => {
    const { manager, store } = createManager();
    store.data = {
      "browser:keep": { index: 0, entries: [{ url: "https://x", title: "" }], updatedAtMs: 1 },
      "browser:drop": { index: 0, entries: [{ url: "https://y", title: "" }], updatedAtMs: 1 },
    };
    manager.clearNavigationHistory("browser:drop");
    expect(store.data).toEqual({
      "browser:keep": { index: 0, entries: [{ url: "https://x", title: "" }], updatedAtMs: 1 },
    });
    // 不存在的 tabId：不应该把 undefined 当成一条新记录写回去
    manager.clearNavigationHistory("browser:never-existed");
    expect(Object.keys(store.data)).toEqual(["browser:keep"]);
  });
});
