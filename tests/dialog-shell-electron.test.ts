import { describe, it, expect, vi, beforeEach } from "vitest";
import { dialogIpc } from "@shared/ipc/dialog";
import { shellIpc } from "@shared/ipc/shell";
import { invokeHandler, invokeHandlerData } from "./helpers/ipc-main";

// 模拟 electron 模块
const {
  mockHandlers,
  mockShowOpenDialog,
  mockShowSaveDialog,
  mockShowMessageBox,
  mockShowItemInFolder,
  mockOpenPath,
  mockOpenExternal,
} = vi.hoisted(() => {
  const handlers = new Map<string, Function>();
  return {
    mockHandlers: handlers,
    mockShowOpenDialog: vi.fn(),
    mockShowSaveDialog: vi.fn(),
    mockShowMessageBox: vi.fn(),
    mockShowItemInFolder: vi.fn(),
    mockOpenPath: vi.fn(),
    mockOpenExternal: vi.fn(),
  };
});

vi.mock("electron", () => {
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
    dialog: {
      showOpenDialog: mockShowOpenDialog,
      showSaveDialog: mockShowSaveDialog,
      showMessageBox: mockShowMessageBox,
    },
    shell: {
      showItemInFolder: mockShowItemInFolder,
      openPath: mockOpenPath,
      openExternal: mockOpenExternal,
    },
    nativeTheme: {
      themeSource: "system",
    },
    BrowserWindow: class MockBrowserWindow {
      isDestroyed = vi.fn(() => false);
      isMinimized = vi.fn(() => false);
      isVisible = vi.fn(() => true);
      restore = vi.fn();
      show = vi.fn();
      focus = vi.fn();
      loadURL = vi.fn(() => Promise.resolve());
      loadFile = vi.fn(() => Promise.resolve());
      webContents = {
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        openDevTools: vi.fn(),
      };
      on = vi.fn();
      once = vi.fn();
    },
  };
});

import { registerDialogIpc } from "../apps/electron/main/ipc/dialog.ipc";
import { registerShellIpc } from "../apps/electron/main/ipc/shell.ipc";
import { WindowManager } from "../apps/electron/main/window-manager";

describe("原生对话框与外部调用 (Dialog & Shell Opener IPC) 测试", () => {
  let mockWin: any;

  beforeEach(() => {
    mockHandlers.clear();
    vi.clearAllMocks();

    mockWin = {
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: {
        send: vi.fn(),
      },
    };
  });

  describe("Dialog IPC 路由注册与调用", () => {
    beforeEach(() => {
      registerDialogIpc(() => mockWin);
    });

    it("show-open-dialog 挂载主窗口并返回选择的文件/目录路径", async () => {
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/example/project-a"] });
      const options = { title: "选择项目目录", properties: ["openDirectory" as const] };

      expect(await invokeHandlerData(mockHandlers, dialogIpc.showOpenDialog, options)).toEqual({
        canceled: false,
        filePaths: ["/Users/example/project-a"],
      });
      expect(mockShowOpenDialog).toHaveBeenCalledWith(mockWin, options);
    });

    it("窗口销毁或不存在时 show-open-dialog 仍能无窗口调用", async () => {
      mockHandlers.clear();
      registerDialogIpc(() => null);
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });

      expect((await invokeHandlerData(mockHandlers, dialogIpc.showOpenDialog, undefined)).canceled).toBe(true);
      expect(mockShowOpenDialog).toHaveBeenCalledWith({});
    });

    it("show-save-dialog 挂载主窗口并返回文件目标路径", async () => {
      mockShowSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/Users/example/report.md" });
      const options = { title: "保存报告", defaultPath: "report.md", filters: [{ name: "Markdown", extensions: ["md"] }] };

      expect(await invokeHandlerData(mockHandlers, dialogIpc.showSaveDialog, options)).toEqual({
        canceled: false,
        filePath: "/Users/example/report.md",
      });
      expect(mockShowSaveDialog).toHaveBeenCalledWith(mockWin, options);
    });

    it("show-message-box 挂载主窗口并返回点击项", async () => {
      mockShowMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      const options = { type: "info" as const, title: "提示", message: "操作成功" };

      expect(await invokeHandlerData(mockHandlers, dialogIpc.showMessageBox, options)).toEqual({ response: 0, checkboxChecked: false });
      expect(mockShowMessageBox).toHaveBeenCalledWith(mockWin, options);
    });
  });

  describe("Shell IPC 路由注册与调用", () => {
    beforeEach(() => {
      registerShellIpc();
    });

    it("show-item-in-folder 定位文件，空路径直接返回 false", async () => {
      expect(await invokeHandlerData(mockHandlers, shellIpc.showItemInFolder, { path: "/path/to/file.txt" })).toBe(true);
      expect(mockShowItemInFolder).toHaveBeenCalledWith("/path/to/file.txt");
      expect(await invokeHandlerData(mockHandlers, shellIpc.showItemInFolder, { path: "  " })).toBe(false);
    });

    it("open-path 使用系统默认程序打开路径，非法路径返回失败描述", async () => {
      mockOpenPath.mockResolvedValueOnce("");
      expect(await invokeHandlerData(mockHandlers, shellIpc.openPath, { path: "/path/to/doc.pdf" })).toBe("");
      expect(mockOpenPath).toHaveBeenCalledWith("/path/to/doc.pdf");
      expect(await invokeHandlerData(mockHandlers, shellIpc.openPath, { path: "" })).toBe("Invalid path");
    });

    it("open-external 调用系统默认浏览器，空 URL 按错误码拒绝", async () => {
      mockOpenExternal.mockResolvedValueOnce(undefined);
      await invokeHandlerData(mockHandlers, shellIpc.openExternal, { url: "https://example.com" });
      expect(mockOpenExternal).toHaveBeenCalledWith("https://example.com", undefined);

      expect(await invokeHandler(mockHandlers, shellIpc.openExternal, { url: "" })).toMatchObject({
        ok: false,
        error: { code: "invalid_url" },
      });
    });
  });

  describe("WindowManager 外部链接拦截与安全防护", () => {
    it("WindowManager 创建窗口时正确挂载 setWindowOpenHandler 拦截 http/https/mailto", () => {
      const windowManager = new WindowManager({
        isDev: true,
        preloadPath: "/mock/preload.js",
      });

      const win = windowManager.createMainWindow();
      expect(win.webContents.setWindowOpenHandler).toHaveBeenCalled();

      // 取得传入 setWindowOpenHandler 的拦截回调
      const openHandler = (win.webContents.setWindowOpenHandler as any).mock.calls[0][0];

      const resHttp = openHandler({ url: "https://grok.com" });
      expect(resHttp).toEqual({ action: "deny" });
      expect(mockOpenExternal).toHaveBeenCalledWith("https://grok.com");

      const resMail = openHandler({ url: "mailto:support@ftai.com" });
      expect(resMail).toEqual({ action: "deny" });
      expect(mockOpenExternal).toHaveBeenCalledWith("mailto:support@ftai.com");

      const resCustom = openHandler({ url: "custom-scheme://action" });
      expect(resCustom).toEqual({ action: "deny" });
    });
  });
});
