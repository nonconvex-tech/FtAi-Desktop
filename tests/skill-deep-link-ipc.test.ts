import { describe, it, expect, vi, beforeEach } from "vitest";
import { deepLinkIpc } from "@shared/ipc/deep-link";
import { invokeHandlerData } from "./helpers/ipc-main";

/**
 * Deep Link 主进程侧的投递与冷启动积压。
 * 两端通道名由 packages/shared/ipc/deep-link.ts 契约统一声明，这里只验证主进程的投递时机。
 */

const { mockIpcHandlers } = vi.hoisted(() => ({
  mockIpcHandlers: new Map<string, (event: any, ...args: any[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    setAsDefaultProtocolClient: vi.fn(),
    getVersion: () => "0.10.1",
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
  net: { fetch: vi.fn() },
  session: {
    defaultSession: {
      webRequest: { onBeforeSendHeaders: vi.fn(), onCompleted: vi.fn() },
    },
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: any, ...args: any[]) => unknown) => {
      mockIpcHandlers.set(channel, handler);
    }),
  },
}));

import { ProtocolManager } from "../apps/electron/main/protocol";
import { registerDeepLinkIpc } from "../apps/electron/main/ipc/deep-link.ipc";

const SKILL_LINK = "ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md";
const RENDERER_WEB_CONTENTS_ID = 7;

/** 构造一个可观察 send 调用的主窗口替身。 */
function createWindow(webContentsId = RENDERER_WEB_CONTENTS_ID) {
  const send = vi.fn();
  return {
    send,
    win: {
      isMinimized: () => false,
      restore: vi.fn(),
      focus: vi.fn(),
      webContents: { id: webContentsId, send, isDestroyed: () => false },
    },
  };
}

describe("Deep Link 主进程投递与积压", () => {
  beforeEach(() => {
    mockIpcHandlers.clear();
  });

  it("渲染进程就绪后，主进程按约定事件名投递链接", () => {
    const { win, send } = createWindow();
    const manager = new ProtocolManager(() => win as any);

    // 前端启动时拉取一次，主进程据此认定监听器已注册
    manager.takePendingDeepLinks(RENDERER_WEB_CONTENTS_ID);
    manager.handleDeepLink(SKILL_LINK);

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(deepLinkIpc.received.channel, SKILL_LINK);
  });

  it("冷启动时窗口尚未创建，链接积压而不是丢弃", () => {
    const manager = new ProtocolManager(() => null);

    manager.handleDeepLink(SKILL_LINK);

    expect(manager.takePendingDeepLinks(RENDERER_WEB_CONTENTS_ID)).toEqual([SKILL_LINK]);
    // 取走后不应重复投递
    expect(manager.takePendingDeepLinks(RENDERER_WEB_CONTENTS_ID)).toEqual([]);
  });

  it("窗口已创建但渲染进程未拉取过时同样积压，避免 send 被静默丢弃", () => {
    const { win, send } = createWindow();
    const manager = new ProtocolManager(() => win as any);

    manager.handleDeepLink(SKILL_LINK);

    expect(send).not.toHaveBeenCalled();
    expect(manager.takePendingDeepLinks(RENDERER_WEB_CONTENTS_ID)).toEqual([SKILL_LINK]);
  });

  it("窗口重建后新渲染进程重新拉取，期间的链接不丢", () => {
    let current = createWindow(1);
    const manager = new ProtocolManager(() => current.win as any);
    manager.takePendingDeepLinks(1);

    // 窗口被销毁重建，webContents id 变化
    current = createWindow(2);
    manager.handleDeepLink(SKILL_LINK);

    expect(current.send).not.toHaveBeenCalled();
    expect(manager.takePendingDeepLinks(2)).toEqual([SKILL_LINK]);
  });

  it("非 ftai:// 链接既不投递也不积压", () => {
    const manager = new ProtocolManager(() => null);

    manager.handleDeepLink("https://example.com/SKILL.md");

    expect(manager.takePendingDeepLinks(RENDERER_WEB_CONTENTS_ID)).toEqual([]);
  });

  it("IPC 通道把积压链接交给发起拉取的渲染进程，并据此认定该渲染进程就绪", async () => {
    const { win, send } = createWindow();
    const manager = new ProtocolManager(() => win as any);
    manager.handleDeepLink(SKILL_LINK);

    registerDeepLinkIpc(manager);
    const pending = await invokeHandlerData(
      mockIpcHandlers,
      deepLinkIpc.takePending,
      undefined,
      { sender: { id: RENDERER_WEB_CONTENTS_ID } },
    );

    expect(pending).toEqual([SKILL_LINK]);
    manager.handleDeepLink(SKILL_LINK);
    expect(send).toHaveBeenCalledWith(deepLinkIpc.received.channel, SKILL_LINK);
  });
});
