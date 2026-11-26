import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync } from "node:fs";
import { clipboardIpc } from "@shared/ipc/clipboard";
import { notificationIpc, type NativeNotificationOptions } from "@shared/ipc/notification";
import { invokeHandlerData } from "./helpers/ipc-main";

// 模拟 electron 模块
const {
  mockHandlers,
  mockClipboard,
  mockNativeImage,
  mockNotificationInstance,
  mockNotificationIsSupported,
} = vi.hoisted(() => {
  const handlers = new Map<string, Function>();

  // Electron 44 起主进程剪贴板是异步的 W3C 形态：read() 返回 ClipboardItem 列表
  const clipboardStore = {
    text: "",
    items: [] as { types: string[]; getType: (type: string) => Promise<Blob> }[],
  };

  const notificationInstance = {
    show: vi.fn(),
    on: vi.fn(),
  };

  return {
    mockHandlers: handlers,
    mockClipboard: {
      readText: vi.fn(async () => clipboardStore.text),
      writeText: vi.fn(async (t: string) => {
        clipboardStore.text = t;
      }),
      read: vi.fn(async () => clipboardStore.items),
      clear: vi.fn(() => {
        clipboardStore.text = "";
        clipboardStore.items = [];
      }),
      _store: clipboardStore,
    },
    mockNativeImage: {
      createFromDataURL: vi.fn((dataUrl: string) => ({
        isEmpty: vi.fn(() => !dataUrl),
        toDataURL: vi.fn(() => dataUrl),
        toPNG: vi.fn(() => Buffer.from("mock-png-data")),
      })),
    },
    mockNotificationInstance: notificationInstance,
    mockNotificationIsSupported: vi.fn(() => true),
  };
});

vi.mock("electron", () => {
  class MockNotification {
    static isSupported = mockNotificationIsSupported;
    title: string;
    options?: any;
    show = mockNotificationInstance.show;
    on = mockNotificationInstance.on;
    constructor(options: any) {
      this.title = options?.title;
      this.options = options;
    }
  }

  return {
    app: {
      name: "FtAi Desktop",
      getAppPath: vi.fn(() => "/mock/app"),
      getVersion: vi.fn(() => "0.9.0"),
    },
    ipcMain: {
      handle: vi.fn((channel: string, handler: Function) => {
        mockHandlers.set(channel, handler);
      }),
    },
    clipboard: mockClipboard,
    nativeImage: mockNativeImage,
    Notification: MockNotification,
  };
});

import { registerClipboardIpc } from "../apps/electron/main/ipc/clipboard.ipc";
import { registerNotificationIpc } from "../apps/electron/main/ipc/notification.ipc";

describe("原生剪贴板与系统能力桥接 (Clipboard & Notification IPC) 测试", () => {
  let mockWin: any;

  beforeEach(() => {
    mockHandlers.clear();
    vi.clearAllMocks();
    mockClipboard.clear();

    mockWin = {
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: {
        send: vi.fn(),
        isDestroyed: vi.fn(() => false),
      },
    };
  });

  describe("Clipboard IPC：截图落盘", () => {
    beforeEach(() => {
      registerClipboardIpc();
    });

    it("read-files 把剪贴板中的图片落盘为临时 PNG", async () => {
      mockClipboard._store.items = [{
        types: ["image/png"],
        getType: vi.fn(async () => new Blob([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" })),
      }];

      const files = await invokeHandlerData(mockHandlers, clipboardIpc.readFiles);
      expect(files).toHaveLength(1);
      expect(files[0]).toContain("ftai-clipboard-");
      expect(files[0].endsWith(".png")).toBe(true);
      expect(existsSync(files[0])).toBe(true);
    });

    it("read-files 只负责截图落盘：无图片时返回空数组，文件引用由渲染进程自行解析", async () => {
      // 回归场景：主进程解析 public.file-url / FileNameW 在真实 Finder / 资源管理器复制时不可靠
      // （macOS 退化成粘贴文件图标、Windows 无反应），已改由 paste 事件的 clipboardData.files
      // 在渲染进程还原路径；剪贴板里只有文件引用时这里只认 image/png，不回退到平台文件格式。
      const getType = vi.fn();
      mockClipboard._store.items = [{ types: ["text/uri-list"], getType }];
      expect(await invokeHandlerData(mockHandlers, clipboardIpc.readFiles)).toEqual([]);
      expect(getType).not.toHaveBeenCalled();
    });
  });

  describe("Notification IPC 路由与交互", () => {
    beforeEach(() => {
      registerNotificationIpc(() => mockWin);
    });

    const show = (options: NativeNotificationOptions) =>
      invokeHandlerData(mockHandlers, notificationIpc.show, options);
    const clickListenerFor = (event = "click") =>
      mockNotificationInstance.on.mock.calls.find((c: any[]) => c[0] === event)?.[1];

    it("notification:is-supported 正确返回系统支持状态", async () => {
      expect(await invokeHandlerData(mockHandlers, notificationIpc.isSupported)).toBe(true);
    });

    it("notification:show 正确弹出通知并绑定点击唤醒窗口回调", async () => {
      const result = await show({
        title: "任务完成",
        body: "自动化工作流已执行完毕",
        silent: true,
      });

      expect(result).toBe(true);
      expect(mockNotificationInstance.show).toHaveBeenCalled();

      // 测试点击事件触发窗口唤醒与聚焦
      const clickListener = clickListenerFor();
      expect(clickListener).toBeDefined();

      mockWin.isMinimized.mockReturnValueOnce(true);
      mockWin.isVisible.mockReturnValueOnce(false);
      clickListener();
      expect(mockWin.restore).toHaveBeenCalled();
      expect(mockWin.show).toHaveBeenCalled();
      expect(mockWin.focus).toHaveBeenCalled();
    });

    it("notification:show 带 sessionId 时，点击通知会向渲染进程回传该会话", async () => {
      await show({ title: "重构登录逻辑", body: "已完成", sessionId: "session-1" });

      clickListenerFor()();
      expect(mockWin.focus).toHaveBeenCalled();
      expect(mockWin.webContents.send).toHaveBeenCalledWith(notificationIpc.clicked.channel, {
        sessionId: "session-1",
      });
    });

    it("notification:show 带 tag 时，点击通知回传 tag；同时带 sessionId 时也只回传 tag", async () => {
      await show({ title: "团队知识处理未完成", tag: "tag-1", sessionId: "session-1" });

      clickListenerFor()();
      expect(mockWin.webContents.send).toHaveBeenCalledTimes(1);
      expect(mockWin.webContents.send).toHaveBeenCalledWith(notificationIpc.clicked.channel, { tag: "tag-1" });
    });

    it("notification:show 不带 sessionId 时，点击通知只唤起窗口不回传事件", async () => {
      await show({ title: "任务完成" });

      clickListenerFor()();
      expect(mockWin.focus).toHaveBeenCalled();
      expect(mockWin.webContents.send).not.toHaveBeenCalled();
    });

    it("notification:show 在无标题或不支持时不予发送", async () => {
      expect(await show({ title: "" })).toBe(false);

      mockNotificationIsSupported.mockReturnValueOnce(false);
      expect(await show({ title: "Test" })).toBe(false);
    });
  });
});
