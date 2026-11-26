import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";

const {
  permissionRequest,
  permissionCheck,
  displayMedia,
  sessionOn,
  onHeadersReceived,
  setUserAgent,
  openExternal,
  clipboardWriteText,
  menuPopup,
  buildFromTemplate,
  fromWebContents,
} = vi.hoisted(() => ({
  permissionRequest: vi.fn(),
  permissionCheck: vi.fn(),
  displayMedia: vi.fn(),
  sessionOn: vi.fn(),
  onHeadersReceived: vi.fn(),
  setUserAgent: vi.fn(),
  openExternal: vi.fn(),
  clipboardWriteText: vi.fn(),
  menuPopup: vi.fn(),
  buildFromTemplate: vi.fn((_template: unknown[]) => ({ popup: menuPopup })),
  fromWebContents: vi.fn((_host: unknown) => ({ id: 99 })),
}));

vi.mock("electron", () => ({
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: permissionRequest,
      setPermissionCheckHandler: permissionCheck,
      setDisplayMediaRequestHandler: displayMedia,
      on: sessionOn,
      webRequest: { onHeadersReceived },
      getUserAgent: () => "Mozilla/5.0 Electron/43.4.0 FtAi Desktop/0.10.0",
      setUserAgent,
    })),
  },
  shell: { openExternal },
  clipboard: { writeText: clipboardWriteText },
  Menu: { buildFromTemplate },
  BrowserWindow: { fromWebContents },
}));

import { BrowserGuestManager, inlinePdfAttachmentHeaders } from "../apps/electron/main/browser/browser-guest-manager";
import { parseBrowserGuestEvent } from "@shared/browser/browser-guest-events";

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

function createManager(): BrowserGuestManager {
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
  return new BrowserGuestManager(foundation);
}

function createHost() {
  const listeners = new Map<string, (...args: any[]) => void>();
  return {
    listeners,
    host: {
      on: vi.fn((name: string, listener: (...args: any[]) => void) => {
        listeners.set(name, listener);
      }),
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    },
  };
}

describe("BrowserGuestManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("为默认 Storage 建立持久 partition，并安装默认拒绝的 Session 策略", () => {
    const manager = createManager();
    expect(manager.getConfig()).toEqual({
      partition: `persist:ftai-browser-${STORAGE_ID}`,
    });
    expect(permissionRequest).toHaveBeenCalledOnce();
    expect(permissionCheck).toHaveBeenCalledOnce();
    expect(displayMedia).toHaveBeenCalledOnce();
    expect(sessionOn).toHaveBeenCalledWith("will-download", expect.any(Function));
    expect(sessionOn).toHaveBeenCalledWith("file-system-access-restricted", expect.any(Function));
    expect(setUserAgent).toHaveBeenCalledWith("Mozilla/5.0");

    const fileSystemAccessHandler = sessionOn.mock.calls.find(
      ([eventName]) => eventName === "file-system-access-restricted",
    )?.[1] as ((event: unknown, details: { origin: string }, callback: (action: string) => void) => void);
    const fileSystemAccessDecision = vi.fn();
    fileSystemAccessHandler({}, { origin: "https://example.com" }, fileSystemAccessDecision);
    expect(fileSystemAccessDecision).toHaveBeenCalledWith("deny");

    manager.getConfig();
    expect(permissionRequest).toHaveBeenCalledOnce();
  });

  it("顶层导航里以附件下发的 PDF 改为内嵌预览，其余响应原样放行", () => {
    createManager().getConfig();
    expect(onHeadersReceived).toHaveBeenCalledOnce();
    const listener = onHeadersReceived.mock.calls[0]?.[0] as (
      details: { resourceType: string; responseHeaders?: Record<string, string[]> },
      callback: (response: unknown) => void,
    ) => void;
    const szse = {
      "Content-Type": ["application/pdf"],
      "Content-Disposition": ["attachment;filename=a.PDF"],
      "Content-Length": ["153289"],
    };
    const callback = vi.fn();
    listener({ resourceType: "mainFrame", responseHeaders: szse }, callback);
    expect(callback).toHaveBeenCalledWith({
      responseHeaders: { ...szse, "Content-Disposition": ["inline;filename=a.PDF"] },
    });

    const pass = (resourceType: string, responseHeaders?: Record<string, string[]>) =>
      inlinePdfAttachmentHeaders({ resourceType, responseHeaders } as never);
    expect(pass("mainFrame", { "content-type": ["Application/PDF; charset=binary"], "content-disposition": ["Attachment; filename=\"x.pdf\""] }))
      .toMatchObject({ "content-disposition": ["inline; filename=\"x.pdf\""] });
    // 子框架、非 PDF、已是内嵌或没有 Content-Disposition 的都不改
    expect(pass("subFrame", szse)).toBeNull();
    expect(pass("mainFrame", { ...szse, "Content-Type": ["application/octet-stream"] })).toBeNull();
    expect(pass("mainFrame", { ...szse, "Content-Disposition": ["inline"] })).toBeNull();
    expect(pass("mainFrame", { "Content-Type": ["application/pdf"] })).toBeNull();
    expect(pass("mainFrame")).toBeNull();
  });

  it("attach 前删除 preload 并强制 Guest 安全配置", () => {
    const manager = createManager();
    const { host, listeners } = createHost();
    manager.attachToHost(host as never);
    const willAttach = listeners.get("will-attach-webview");
    expect(willAttach).toBeDefined();

    const preventDefault = vi.fn();
    const webPreferences: Record<string, unknown> = {
      partition: `persist:ftai-browser-${STORAGE_ID}`,
      preload: "/tmp/evil.js",
      preloadURL: "file:///tmp/evil.js",
      nodeIntegration: true,
    };
    const params: Record<string, unknown> = {
      src: "https://example.com/",
      preload: "/tmp/evil.js",
    };
    willAttach?.({ preventDefault }, webPreferences, params);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(params).not.toHaveProperty("preload");
    expect(webPreferences).toMatchObject({
      partition: `persist:ftai-browser-${STORAGE_ID}`,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    });
    expect(webPreferences.preloadURL).toBeUndefined();
  });

  it("attach 时强制关闭 Guest 背景透明，Renderer 传什么都不算数", () => {
    // Guest 默认透明：网页没画背景的地方会透出宿主的主题底色，
    // 暗色主题下就成了深色底配网页默认的黑字
    const manager = createManager();
    const { host, listeners } = createHost();
    manager.attachToHost(host as never);
    const willAttach = listeners.get("will-attach-webview");

    for (const requested of [undefined, true]) {
      const preventDefault = vi.fn();
      const webPreferences: Record<string, unknown> = {
        partition: `persist:ftai-browser-${STORAGE_ID}`,
        transparent: requested,
      };
      willAttach?.({ preventDefault }, webPreferences, { src: "https://example.com/" });

      expect(preventDefault).not.toHaveBeenCalled();
      expect(webPreferences.transparent).toBe(false);
    }
  });

  it("拒绝未知 partition 与 file 导航，并将 Guest 弹窗收敛为侧栏开页事件", () => {
    const manager = createManager();
    const { host, listeners } = createHost();
    manager.attachToHost(host as never);
    const willAttach = listeners.get("will-attach-webview");
    const blockedAttach = vi.fn();
    willAttach?.(
      { preventDefault: blockedAttach },
      { partition: "persist:untrusted" },
      { src: "https://example.com/" },
    );
    expect(blockedAttach).toHaveBeenCalledOnce();

    const guestListeners = new Map<string, (...args: any[]) => void>();
    let windowOpenHandler: ((details: {
      url: string;
      disposition: "foreground-tab" | "background-tab";
    }) => { action: string }) | undefined;
    const guest = {
      id: 42,
      setWindowOpenHandler: vi.fn((handler) => { windowOpenHandler = handler; }),
      on: vi.fn((name: string, handler: (...args: any[]) => void) => {
        guestListeners.set(name, handler);
      }),
      once: vi.fn((name: string, handler: (...args: any[]) => void) => {
        guestListeners.set(name, handler);
      }),
    };
    listeners.get("did-attach-webview")?.({}, guest);

    const blockedNavigation = vi.fn();
    guestListeners.get("will-navigate")?.(
      { preventDefault: blockedNavigation },
      "file:///tmp/private.txt",
    );
    expect(blockedNavigation).toHaveBeenCalledOnce();
    expect(windowOpenHandler?.({
      url: "https://example.com/new",
      disposition: "foreground-tab",
    })).toEqual({ action: "deny" });
    expect(host.send).toHaveBeenCalledWith("ftai_browser_guest_event", {
      type: "open-url",
      guestWebContentsId: 42,
      url: "https://example.com/new",
      activate: true,
    });
    expect(openExternal).not.toHaveBeenCalled();

    windowOpenHandler?.({
      url: "https://example.com/background",
      disposition: "background-tab",
    });
    expect(host.send).toHaveBeenLastCalledWith("ftai_browser_guest_event", {
      type: "open-url",
      guestWebContentsId: 42,
      url: "https://example.com/background",
      activate: false,
    });
  });

  it("使用系统原生菜单处理网页右键操作，并继续转发网页快捷键", () => {
    const manager = createManager();
    expect(manager.setContextMenuLabels({ reload: "缺失字段" })).toBe(false);
    expect(manager.setContextMenuLabels({
      back: "后退",
      forward: "前进",
      reload: "重新加载",
      openLink: "打开链接",
      openLinkNew: "在新标签页中打开链接",
      openLinkBackground: "在后台标签页中打开链接",
      openLinkExternal: "在默认浏览器中打开链接",
      copyLink: "复制链接",
      cut: "剪切",
      copy: "复制",
      paste: "粘贴",
      selectAll: "全选",
      copyPageUrl: "复制网页地址",
      openExternal: "在默认浏览器中打开",
    })).toBe(true);
    const { host, listeners } = createHost();
    manager.attachToHost(host as never);
    const guestListeners = new Map<string, (...args: any[]) => void>();
    const guest = {
      id: 43,
      getURL: () => "https://example.com/",
      loadURL: vi.fn(() => Promise.resolve()),
      canGoBack: vi.fn(() => false),
      canGoForward: vi.fn(() => true),
      goBack: vi.fn(),
      goForward: vi.fn(),
      reload: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((name: string, handler: (...args: any[]) => void) => {
        guestListeners.set(name, handler);
      }),
      once: vi.fn(),
    };
    listeners.get("did-attach-webview")?.({}, guest);

    guestListeners.get("context-menu")?.({}, {
      x: 120,
      y: 80,
      frame: { routingId: 7 },
      pageURL: "https://example.com/",
      linkURL: "https://example.com/docs",
      selectionText: "selected",
      isEditable: false,
      editFlags: {
        canCut: false,
        canCopy: true,
        canPaste: false,
        canSelectAll: true,
      },
    });
    expect(buildFromTemplate).toHaveBeenCalledOnce();
    expect(menuPopup).toHaveBeenCalledWith({
      window: { id: 99 },
      frame: { routingId: 7 },
    });
    expect(menuPopup.mock.calls[0]?.[0]).not.toHaveProperty("x");
    expect(menuPopup.mock.calls[0]?.[0]).not.toHaveProperty("y");

    const template = buildFromTemplate.mock.calls[0]?.[0] as Array<{
      label?: string;
      role?: string;
      enabled?: boolean;
      click?: () => void;
    }>;
    expect(template).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "打开链接" }),
      expect.objectContaining({ label: "在新标签页中打开链接" }),
      expect.objectContaining({ role: "copy", label: "复制", enabled: true }),
      expect.objectContaining({ label: "后退", enabled: false }),
      expect.objectContaining({ label: "前进", enabled: true }),
    ]));
    template.find((item) => item.label === "在新标签页中打开链接")?.click?.();
    expect(host.send).toHaveBeenCalledWith("ftai_browser_guest_event", {
      type: "open-url",
      guestWebContentsId: 43,
      url: "https://example.com/docs",
      activate: true,
    });
    template.find((item) => item.label === "复制链接")?.click?.();
    expect(clipboardWriteText).toHaveBeenCalledWith("https://example.com/docs");

    const preventDefault = vi.fn();
    guestListeners.get("before-input-event")?.(
      { preventDefault },
      { key: "f", meta: true, control: false, alt: false, shift: false },
    );
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(host.send).toHaveBeenLastCalledWith("ftai_browser_guest_event", {
      type: "shortcut",
      guestWebContentsId: 43,
      action: "find",
    });

    const preventNewTab = vi.fn();
    guestListeners.get("before-input-event")?.(
      { preventDefault: preventNewTab },
      {
        key: "t",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
        shift: false,
        isAutoRepeat: false,
      },
    );
    expect(preventNewTab).toHaveBeenCalledOnce();
    expect(host.send).toHaveBeenLastCalledWith("ftai_browser_guest_event", {
      type: "shortcut",
      guestWebContentsId: 43,
      action: "new-tab",
    });
  });
  it("网页无响应时记一条 warn，并通知宿主；事件形状能被渲染进程的解析器接受", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = createManager();
    const { host, listeners } = createHost();
    manager.attachToHost(host as never);
    const guestListeners = new Map<string, (...args: any[]) => void>();
    const guest = {
      id: 44,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((name: string, handler: (...args: any[]) => void) => {
        guestListeners.set(name, handler);
      }),
      once: vi.fn(),
    };
    listeners.get("did-attach-webview")?.({}, guest);

    guestListeners.get("unresponsive")?.({});

    const payload = host.send.mock.calls.find(([, event]) => event?.type === "page-unresponsive")?.[1];
    expect(host.send).toHaveBeenCalledWith("ftai_browser_guest_event", {
      type: "page-unresponsive",
      guestWebContentsId: 44,
    });
    // 契约：主进程发出的事件必须能被宿主的解析器原样接受，两侧各自改名时在这里断开
    expect(parseBrowserGuestEvent(payload)).toEqual(payload);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
