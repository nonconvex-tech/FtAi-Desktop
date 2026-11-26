import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";
import { parseBrowserDialogLabels } from "@shared/browser/browser-guest-events";

const { showMessageBoxSync, fromWebContents } = vi.hoisted(() => ({
  showMessageBoxSync: vi.fn(),
  fromWebContents: vi.fn((_host: unknown) => ({ id: 99 })),
}));

vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      getUserAgent: () => "Mozilla/5.0 Electron/43.4.0 FtAi Desktop/0.10.0",
      setUserAgent: vi.fn(),
    })),
  },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  BrowserWindow: { fromWebContents },
  dialog: { showMessageBoxSync },
}));

import { BrowserGuestManager } from "../apps/electron/main/browser/browser-guest-manager";

const LABELS = {
  leaveTitle: "确认离开此页面？",
  leaveMessage: "系统可能不会保存你所做的更改。",
  leaveConfirm: "离开",
  leaveCancel: "留在此页",
};

describe("parseBrowserDialogLabels", () => {
  it("四项齐全时原样返回", () => {
    expect(parseBrowserDialogLabels(LABELS)).toEqual(LABELS);
  });

  it("缺项、空串、非字符串一律整组拒绝", () => {
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: undefined })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: "" })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: "   " })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: 123 })).toBeNull();
    expect(parseBrowserDialogLabels(null)).toBeNull();
    expect(parseBrowserDialogLabels("离开")).toBeNull();
  });

  it("超长文案拒绝——对话框文案来自 Renderer，不能让它撑爆原生弹窗", () => {
    expect(parseBrowserDialogLabels({ ...LABELS, leaveMessage: "长".repeat(201) })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveMessage: "长".repeat(200) })).not.toBeNull();
  });
});

/** 挂一个 Guest 到宿主上，取出主进程注册在 Guest 上的 will-prevent-unload 处理器。 */
function attachGuest(manager: BrowserGuestManager) {
  const hostListeners = new Map<string, (...args: any[]) => void>();
  const host = {
    on: vi.fn((name: string, listener: (...args: any[]) => void) => {
      hostListeners.set(name, listener);
    }),
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
  };
  manager.attachToHost(host as never);
  const guestListeners = new Map<string, (...args: any[]) => void>();
  const guest = {
    id: 42,
    setWindowOpenHandler: vi.fn(),
    on: vi.fn((name: string, handler: (...args: any[]) => void) => {
      guestListeners.set(name, handler);
    }),
    once: vi.fn(),
  };
  hostListeners.get("did-attach-webview")?.({}, guest);
  const willPreventUnload = guestListeners.get("will-prevent-unload");
  if (!willPreventUnload) throw new Error("主进程没有接管 will-prevent-unload");
  return willPreventUnload;
}

function createManager(): BrowserGuestManager {
  const foundation = {
    isBrowserEnabled: () => true,
    getStorageManager: () => ({
      prepareDefault: () => ({
        descriptor: {
          browserStorageId: "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60",
          sessionPartition: "persist:ftai-browser-test",
        },
      }),
    }),
  } as unknown as BrowserFoundationManager;
  return new BrowserGuestManager(foundation);
}

// Electron 对 beforeunload 的语义是反的：preventDefault 表示「忽略 beforeunload、放行卸载」；
// 不接管时默认静默取消导航且不给任何 UI，用户会被困在页面上。
describe("beforeunload 由主进程接管", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("文案未就绪时直接放行，不弹框——困住用户比少一次确认更糟", () => {
    const willPreventUnload = attachGuest(createManager());
    const preventDefault = vi.fn();
    willPreventUnload({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(showMessageBoxSync).not.toHaveBeenCalled();
  });

  it("用同步对话框询问，用户选择离开时放行导航", () => {
    const manager = createManager();
    expect(manager.setDialogLabels(LABELS)).toBe(true);
    const willPreventUnload = attachGuest(manager);
    showMessageBoxSync.mockReturnValueOnce(0);
    const preventDefault = vi.fn();
    willPreventUnload({ preventDefault });
    expect(showMessageBoxSync).toHaveBeenCalledWith(
      { id: 99 },
      expect.objectContaining({
        buttons: [LABELS.leaveConfirm, LABELS.leaveCancel],
        defaultId: 0,
        cancelId: 1,
        title: LABELS.leaveTitle,
        detail: LABELS.leaveMessage,
      }),
    );
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("用户选择留下时不放行，页面继续留在原地", () => {
    const manager = createManager();
    manager.setDialogLabels(LABELS);
    const willPreventUnload = attachGuest(manager);
    showMessageBoxSync.mockReturnValueOnce(1);
    const preventDefault = vi.fn();
    willPreventUnload({ preventDefault });
    expect(showMessageBoxSync).toHaveBeenCalledOnce();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
