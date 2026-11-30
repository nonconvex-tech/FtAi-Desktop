import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { windowIpc } from "@shared/ipc/window";
import { invokeHandlerData } from "./helpers/ipc-main";

// 模拟 electron 模块 (使用 vi.hoisted 确保变量在 hoist 之后可用)
const { mockHandlers, mockNativeTheme, mockBrowserWindowCalls } = vi.hoisted(() => {
  return {
    mockHandlers: new Map<string, Function>(),
    mockNativeTheme: {
      themeSource: "system",
    },
    mockBrowserWindowCalls: [] as any[],
  };
});

vi.mock("electron", () => {
  return {
    ipcMain: {
      handle: vi.fn((channel: string, handler: Function) => {
        mockHandlers.set(channel, handler);
      }),
    },
    nativeTheme: mockNativeTheme,
    BrowserWindow: vi.fn().mockImplementation(function (this: any, options: any) {
      mockBrowserWindowCalls.push(options);
      this.isDestroyed = vi.fn(() => false);
      this.isMinimized = vi.fn(() => false);
      this.isVisible = vi.fn(() => true);
      this.isFullScreen = vi.fn(() => false);
      this.setFullScreen = vi.fn();
      this.restore = vi.fn();
      this.focus = vi.fn();
      this.show = vi.fn();
      this.hide = vi.fn();
      this.loadFile = vi.fn().mockResolvedValue(undefined);
      this.loadURL = vi.fn().mockResolvedValue(undefined);
      this.webContents = {
        send: vi.fn(),
        isDestroyed: vi.fn(() => false),
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        openDevTools: vi.fn(),
      };
      this.on = vi.fn();
      this.once = vi.fn();
      return this;
    }),
    shell: {
      openExternal: vi.fn(),
    },
  };
});

// 动态引入待测试模块
import { registerWindowIpc } from "../apps/electron/main/ipc/window.ipc";
import { WindowManager } from "../apps/electron/main/window-manager";

describe("Window Chrome & 原生窗口能力测试", () => {
  let mockWin: any;

  beforeEach(() => {
    mockHandlers.clear();
    mockNativeTheme.themeSource = "system";

    mockWin = {
      isDestroyed: vi.fn(() => false),
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      isMaximized: vi.fn(() => false),
      close: vi.fn(),
      isFullScreen: vi.fn(() => false),
      isFocused: vi.fn(() => true),
      setSize: vi.fn(),
      setMinimumSize: vi.fn(),
      getSize: vi.fn(() => [1280, 800]),
    };

    registerWindowIpc(() => mockWin);
  });

  it("最小化与关闭操作应正确调用 BrowserWindow 实例方法", async () => {
    await invokeHandlerData(mockHandlers, windowIpc.minimize);
    expect(mockWin.minimize).toHaveBeenCalled();

    await invokeHandlerData(mockHandlers, windowIpc.close);
    expect(mockWin.close).toHaveBeenCalled();
  });

  it("show 从最小化或隐藏状态唤起主窗口并聚焦", async () => {
    Object.assign(mockWin, {
      isMinimized: vi.fn(() => true),
      restore: vi.fn(),
      isVisible: vi.fn(() => false),
      show: vi.fn(),
      focus: vi.fn(),
    });
    await invokeHandlerData(mockHandlers, windowIpc.show);
    expect(mockWin.restore).toHaveBeenCalled();
    expect(mockWin.show).toHaveBeenCalled();
    expect(mockWin.focus).toHaveBeenCalled();

    mockWin.isMinimized.mockReturnValue(false);
    mockWin.isVisible.mockReturnValue(true);
    vi.clearAllMocks();
    await invokeHandlerData(mockHandlers, windowIpc.show);
    expect(mockWin.restore).not.toHaveBeenCalled();
    expect(mockWin.show).not.toHaveBeenCalled();
    expect(mockWin.focus).toHaveBeenCalled();
  });

  it("toggle-maximize 在未最大化时应最大化，已最大化时应还原", async () => {
    mockWin.isMaximized.mockReturnValueOnce(false);
    await invokeHandlerData(mockHandlers, windowIpc.toggleMaximize);
    expect(mockWin.maximize).toHaveBeenCalled();

    mockWin.isMaximized.mockReturnValueOnce(true);
    await invokeHandlerData(mockHandlers, windowIpc.toggleMaximize);
    expect(mockWin.unmaximize).toHaveBeenCalled();
  });

  it("全屏与聚焦状态查询应读取主窗口实时状态", async () => {
    mockWin.isFullScreen.mockReturnValueOnce(true);
    expect(await invokeHandlerData(mockHandlers, windowIpc.isFullscreen)).toBe(true);

    mockWin.isFocused.mockReturnValueOnce(false);
    expect(await invokeHandlerData(mockHandlers, windowIpc.isFocused)).toBe(false);
  });

  it("主窗口已销毁时查询返回默认值，不访问窗口", async () => {
    mockWin.isDestroyed.mockReturnValue(true);
    expect(await invokeHandlerData(mockHandlers, windowIpc.isMaximized)).toBe(false);
    expect(await invokeHandlerData(mockHandlers, windowIpc.getSize)).toEqual({ width: 1280, height: 800 });
    expect(mockWin.getSize).not.toHaveBeenCalled();
  });

  it("窗口尺寸控制取整后触发 win.setSize / win.setMinimumSize", async () => {
    await invokeHandlerData(mockHandlers, windowIpc.setSize, { width: 400.4, height: 600 });
    expect(mockWin.setSize).toHaveBeenCalledWith(400, 600, true);

    await invokeHandlerData(mockHandlers, windowIpc.setMinimumSize, { width: 500, height: 500 });
    expect(mockWin.setMinimumSize).toHaveBeenCalledWith(500, 500);

    expect(await invokeHandlerData(mockHandlers, windowIpc.getSize)).toEqual({ width: 1280, height: 800 });
  });

  it("原生主题同步应联动 nativeTheme.themeSource，null 交还系统", async () => {
    await invokeHandlerData(mockHandlers, windowIpc.setTheme, { theme: "dark" });
    expect(mockNativeTheme.themeSource).toBe("dark");

    await invokeHandlerData(mockHandlers, windowIpc.setTheme, { theme: "light" });
    expect(mockNativeTheme.themeSource).toBe("light");

    await invokeHandlerData(mockHandlers, windowIpc.setTheme, { theme: null });
    expect(mockNativeTheme.themeSource).toBe("system");
  });

  it("macOS 平台下应返回符合规范的红绿灯基准几何（centerY: 22, trailingX: 70）", async () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(await invokeHandlerData(mockHandlers, windowIpc.getTrafficLightGeometry))
        .toEqual({ centerY: 22, trailingX: 70 });

      Object.defineProperty(process, "platform", { value: "win32" });
      expect(await invokeHandlerData(mockHandlers, windowIpc.getTrafficLightGeometry)).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("主窗口生命周期事件按契约推送给渲染进程", () => {
    const wm = new WindowManager({ isDev: true, preloadPath: "/path/to/preload.js" });
    const win = wm.createMainWindow() as any;
    const listener = (event: string) => win.on.mock.calls.find(([name]: [string]) => name === event)?.[1];

    listener("focus")();
    listener("blur")();
    listener("resize")();
    listener("maximize")();
    expect(win.webContents.send.mock.calls).toEqual([
      [windowIpc.focusChanged.channel, true],
      [windowIpc.focusChanged.channel, false],
      [windowIpc.resized.channel],
      [windowIpc.maximizedChanged.channel, true],
    ]);

    // 窗口已销毁时静默丢弃，不访问 webContents
    win.isDestroyed.mockReturnValue(true);
    listener("unmaximize")();
    expect(win.webContents.send).toHaveBeenCalledTimes(4);
  });

  describe("WindowManager 平台窗口材质与外观选项", () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
      mockBrowserWindowCalls.length = 0;
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    });

    it("macOS 平台下应配置 popover 毛玻璃材质、透明背景与 hiddenInset 标题栏", () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const wm = new WindowManager({
        isDev: true,
        preloadPath: "/path/to/preload.js",
      });

      wm.createMainWindow();
      expect(mockBrowserWindowCalls.length).toBe(1);
      const options = mockBrowserWindowCalls[0];

      expect(options.titleBarStyle).toBe("hiddenInset");
      expect(options.trafficLightPosition).toEqual({ x: 16, y: 16 });
      expect(options.vibrancy).toBe("popover");
      expect(options.visualEffectState).toBe("followWindow");
      expect(options.backgroundColor).toBe("#00000000");
    });

    it("Windows 平台下应配置 mica 材质与深色初始背景", () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      const wm = new WindowManager({
        isDev: true,
        preloadPath: "/path/to/preload.js",
      });

      wm.createMainWindow();
      expect(mockBrowserWindowCalls.length).toBe(1);
      const options = mockBrowserWindowCalls[0];

      expect(options.frame).toBe(false);
      expect(options.backgroundMaterial).toBe("mica");
      expect(options.backgroundColor).toBe("#18181b");
    });

    it("Linux 平台下应配置无边框与深色初始背景", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      const wm = new WindowManager({
        isDev: true,
        preloadPath: "/path/to/preload.js",
      });

      wm.createMainWindow();
      expect(mockBrowserWindowCalls.length).toBe(1);
      const options = mockBrowserWindowCalls[0];

      expect(options.frame).toBe(false);
      expect(options.backgroundColor).toBe("#18181b");
    });
  });

  describe("WindowManager 关窗隐藏与 macOS 全屏退出处理", () => {
    const originalPlatform = process.platform;

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    });

    const getListener = (win: any, event: string) =>
      win.on.mock.calls.find(([name]: [string]) => name === event)?.[1];

    it("macOS 原生全屏下触发 close 时应先退出全屏，待 leave-full-screen 后再隐藏", () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const wm = new WindowManager({ preloadPath: "/path/to/preload.js" });
      const win = wm.createMainWindow() as any;
      win.isFullScreen.mockReturnValue(true);

      const closeListener = getListener(win, "close");
      const leaveFullScreenListener = getListener(win, "leave-full-screen");
      const event = { preventDefault: vi.fn() };

      closeListener(event);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(win.setFullScreen).toHaveBeenCalledWith(false);
      expect(win.hide).not.toHaveBeenCalled();

      // 退出全屏动画期间再次触发 close（如连按 Cmd+W）不重复调用 setFullScreen
      const secondEvent = { preventDefault: vi.fn() };
      closeListener(secondEvent);
      expect(secondEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(win.setFullScreen).toHaveBeenCalledTimes(1);
      expect(win.hide).not.toHaveBeenCalled();

      // 系统退出全屏 Space 回到桌面后才执行隐藏
      leaveFullScreenListener();
      expect(win.hide).toHaveBeenCalledTimes(1);

      // 后续用户手动退出全屏不再误触发隐藏
      leaveFullScreenListener();
      expect(win.hide).toHaveBeenCalledTimes(1);
    });

    it("macOS 退出全屏期间重新唤起窗口或进入退出流程时，leave-full-screen 不应误隐藏", () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const wm = new WindowManager({ preloadPath: "/path/to/preload.js" });
      const win = wm.createMainWindow() as any;
      win.isFullScreen.mockReturnValue(true);

      const closeListener = getListener(win, "close");
      const leaveFullScreenListener = getListener(win, "leave-full-screen");

      // 场景 1：退出全屏动画期间用户点 Dock 唤起窗口
      closeListener({ preventDefault: vi.fn() });
      expect(win.setFullScreen).toHaveBeenCalledTimes(1);
      wm.showMainWindow();
      leaveFullScreenListener();
      expect(win.hide).not.toHaveBeenCalled();

      // 场景 2：退出全屏动画期间进入退出应用流程（如 Cmd+Q）
      closeListener({ preventDefault: vi.fn() });
      expect(win.setFullScreen).toHaveBeenCalledTimes(2);
      wm.setQuitting(true);
      leaveFullScreenListener();
      expect(win.hide).not.toHaveBeenCalled();

      // 已进入退出流程后 close 直接放行，不再拦截
      const quitEvent = { preventDefault: vi.fn() };
      closeListener(quitEvent);
      expect(quitEvent.preventDefault).not.toHaveBeenCalled();
    });

    it("macOS 非全屏及 Windows/Linux 平台触发 close 时直接隐藏窗口", () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const macWm = new WindowManager({ preloadPath: "/path/to/preload.js" });
      const macWin = macWm.createMainWindow() as any;
      macWin.isFullScreen.mockReturnValue(false);

      const macEvent = { preventDefault: vi.fn() };
      getListener(macWin, "close")(macEvent);
      expect(macEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(macWin.setFullScreen).not.toHaveBeenCalled();
      expect(macWin.hide).toHaveBeenCalledTimes(1);

      Object.defineProperty(process, "platform", { value: "win32" });
      const winWm = new WindowManager({ preloadPath: "/path/to/preload.js" });
      const winWin = winWm.createMainWindow() as any;
      winWin.isFullScreen.mockReturnValue(true);

      const winEvent = { preventDefault: vi.fn() };
      getListener(winWin, "close")(winEvent);
      expect(winEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(winWin.setFullScreen).not.toHaveBeenCalled();
      expect(winWin.hide).toHaveBeenCalledTimes(1);
    });
  });
});
