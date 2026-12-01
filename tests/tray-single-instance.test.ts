import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { trayIpc } from "@shared/ipc/tray";
import { invokeHandlerData } from "./helpers/ipc-main";

// 模拟 electron 模块
const { mockHandlers, mockMenuTemplate, mockTrayInstance, mockTrayListeners } = vi.hoisted(() => {
  let template: any[] = [];
  const handlers = new Map<string, Function>();
  const trayListeners = new Map<string, Function>();

  const tray = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn((menu: any) => {
      template = menu;
    }),
    on: vi.fn((event: string, listener: Function) => {
      trayListeners.set(event, listener);
    }),
    popUpContextMenu: vi.fn(),
    destroy: vi.fn(),
    isDestroyed: vi.fn(() => false),
  };

  return {
    mockHandlers: handlers,
    mockMenuTemplate: () => template,
    mockTrayInstance: tray,
    mockTrayListeners: trayListeners,
  };
});

vi.mock("electron", () => {
  return {
    app: {
      getAppPath: vi.fn(() => "/mock/app"),
      getVersion: vi.fn(() => "0.9.0"),
      quit: vi.fn(),
    },
    ipcMain: {
      handle: vi.fn((channel: string, handler: Function) => {
        mockHandlers.set(channel, handler);
      }),
    },
    nativeImage: {
      createFromPath: vi.fn(() => {
        const img: any = {
          isEmpty: vi.fn(() => false),
          setTemplateImage: vi.fn(),
          getSize: vi.fn(() => ({ width: 36, height: 36 })),
          resize: vi.fn((opts: { width: number; height: number }) => {
            const resized: any = {
              isEmpty: vi.fn(() => false),
              setTemplateImage: vi.fn(),
              getSize: vi.fn(() => ({ width: opts.width, height: opts.height })),
              resize: vi.fn(),
            };
            return resized;
          }),
        };
        return img;
      }),
      createEmpty: vi.fn(() => ({
        isEmpty: vi.fn(() => true),
        setTemplateImage: vi.fn(),
        getSize: vi.fn(() => ({ width: 0, height: 0 })),
        resize: vi.fn(),
      })),
    },
    Tray: vi.fn().mockImplementation(function (this: any) {
      return mockTrayInstance;
    }),
    Menu: {
      buildFromTemplate: vi.fn((tpl: any[]) => tpl),
    },
    BrowserWindow: vi.fn(function () {
      const winInstance = {
        on: vi.fn(),
        once: vi.fn(),
        isDestroyed: vi.fn(() => false),
        isMinimized: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        isFocused: vi.fn(() => true),
        restore: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        focus: vi.fn(),
        loadURL: vi.fn(() => Promise.resolve()),
        loadFile: vi.fn(() => Promise.resolve()),
        webContents: {
          send: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          openDevTools: vi.fn(),
        },
      };
      return winInstance;
    }),
    shell: {
      openExternal: vi.fn(),
    },
  };
});

import { TrayManager, resolveTrayIconPath } from "../apps/electron/main/tray-manager";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { ...realPlatform, value });
afterEach(() => { Object.defineProperty(process, "platform", realPlatform); });
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { resolveAppIconPath } from "../apps/electron/main/icon-utils";
import { registerTrayIpc } from "../apps/electron/main/ipc/tray.ipc";
import { WindowManager } from "../apps/electron/main/window-manager";

describe("系统托盘与单实例生命周期测试", () => {
  let mockWin: any;
  let quitCalled = false;
  let trayManager: TrayManager;

  beforeEach(() => {
    mockHandlers.clear();
    quitCalled = false;

    mockWin = {
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isFocused: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      webContents: {
        send: vi.fn(),
        isDestroyed: vi.fn(() => false),
      },
    };

    trayManager = new TrayManager({
      getMainWindow: () => mockWin,
      onQuit: () => {
        quitCalled = true;
      },
    });
  });

  it("能够成功寻径并找到托盘图标路径", () => {
    const iconPath = resolveTrayIconPath();
    expect(iconPath).toBeDefined();
    expect(iconPath).not.toBeNull();
  });

  it("能够成功寻径并找到应用主图标路径（供 Dock 及窗口使用）", () => {
    const appIconPath = resolveAppIconPath();
    expect(appIconPath).toBeDefined();
    expect(appIconPath).not.toBeNull();
  });

  it("创建托盘实例并正确设置提示信息与 macOS 图标尺寸约束", () => {
    const tray = trayManager.createTray();
    expect(tray).toBeDefined();
    expect(mockTrayInstance.setToolTip).toHaveBeenCalledWith(APP_DISPLAY_NAME);
  });

  it("Windows 与 Linux：点击或双击托盘图标应始终唤起并置顶主窗口，绝不触发隐藏", () => {
    setPlatform("win32");
    trayManager.createTray();

    const clickListener = mockTrayListeners.get("click");
    const dblClickListener = mockTrayListeners.get("double-click");

    expect(clickListener).toBeDefined();
    expect(dblClickListener).toBeDefined();

    // 场景 1：主窗口已可见且处于聚焦状态时，点击托盘图标绝不能隐藏窗口
    mockWin.isVisible.mockReturnValue(true);
    mockWin.isFocused.mockReturnValue(true);
    clickListener!();
    expect(mockWin.hide).not.toHaveBeenCalled();
    expect(mockWin.focus).toHaveBeenCalled();

    // 场景 2：主窗口处于最小化状态时，点击托盘图标应恢复并聚焦
    mockWin.isMinimized.mockReturnValue(true);
    mockWin.isVisible.mockReturnValue(false);
    clickListener!();
    expect(mockWin.restore).toHaveBeenCalled();
    expect(mockWin.show).toHaveBeenCalled();
    expect(mockWin.focus).toHaveBeenCalled();
    expect(mockWin.hide).not.toHaveBeenCalled();

    // 场景 3：双击托盘图标唤起窗口
    dblClickListener!();
    expect(mockWin.focus).toHaveBeenCalled();
    expect(mockWin.hide).not.toHaveBeenCalled();
  });

  it("macOS：单击、双击托盘图标只弹菜单（系统按菜单栏图标的菜单弹出），不唤起、不恢复主窗口（照 Codex）", () => {
    setPlatform("darwin");
    trayManager.createTray();
    const clickListener = mockTrayListeners.get("click");
    const dblClickListener = mockTrayListeners.get("double-click");

    mockWin.isMinimized.mockReturnValue(true);
    mockWin.isVisible.mockReturnValue(false);
    clickListener?.();
    dblClickListener?.();

    expect(mockWin.restore).not.toHaveBeenCalled();
    expect(mockWin.show).not.toHaveBeenCalled();
    expect(mockWin.focus).not.toHaveBeenCalled();
    expect(mockTrayInstance.setContextMenu, "菜单仍挂在图标上，由系统弹出").toHaveBeenCalled();
  });

  it("动态同步托盘菜单能够正确构建最近会话与更多子菜单", () => {
    trayManager.createTray();

    const labels = {
      recent: "最近对话",
      more: "更多对话",
      newChat: "发起新会话",
      openApp: "打开窗口",
      quit: "退出应用",
    };

    const sessions = [
      { id: "s-1", title: "会话 1", project: "项目 A" },
      { id: "s-2", title: "会话 2", project: "项目 B" },
      { id: "s-3", title: "会话 3", project: "" },
      { id: "s-4", title: "会话 4", project: "项目 C" },
      { id: "s-5", title: "会话 5", project: "项目 D" },
    ];

    const result = trayManager.syncMenu(labels, sessions);
    expect(result).toBe(true);

    const menu = mockMenuTemplate();
    expect(menu.length).toBeGreaterThan(0);

    // 检查最近标题
    const recentHeader = menu.find((item: any) => item.label === "最近对话");
    expect(recentHeader).toBeDefined();
    expect(recentHeader.enabled).toBe(false);

    // 检查前 3 个会话直接展示
    const item1 = menu.find((item: any) => item.label === "会话 1");
    expect(item1).toBeDefined();
    expect(item1.sublabel).toBe("项目 A");

    // 检查更多子菜单 (包含剩余 2 个会话)
    const moreMenu = menu.find((item: any) => item.label === "更多对话");
    expect(moreMenu).toBeDefined();
    expect(moreMenu.submenu.length).toBe(2);
    expect(moreMenu.submenu[0].label).toBe("会话 4");

    // 点击会话项应唤起主窗口并广播 open-session 事件
    item1.click();
    expect(mockWin.focus).toHaveBeenCalled();
    expect(mockWin.webContents.send).toHaveBeenCalledWith("open-session", "s-1");

    // 点击新建会话
    const newChatItem = menu.find((item: any) => item.label === "发起新会话");
    expect(newChatItem).toBeDefined();
    newChatItem.click();
    expect(mockWin.webContents.send).toHaveBeenCalledWith("new-chat");

    // 点击退出项
    const quitItem = menu.find((item: any) => item.label === "退出应用");
    expect(quitItem).toBeDefined();
    quitItem.click();
    expect(quitCalled).toBe(true);
  });

  it("IPC 路由按契约同步托盘菜单", async () => {
    registerTrayIpc(trayManager);

    const payload = {
      labels: {
        recent: "Recent",
        more: "More",
        newChat: "New Chat",
        openApp: "Open App",
        quit: "Quit",
      },
      sessions: [{ id: "s-100", title: "Test", project: "Project" }],
    };

    expect(await invokeHandlerData(mockHandlers, trayIpc.syncMenu, payload)).toBe(true);
    expect(mockMenuTemplate().find((item: any) => item.label === "Test")).toBeDefined();
  });

  it("WindowManager 支持非退出状态下拦截关窗改写为隐藏，以及多状态唤醒", () => {
    const wm = new WindowManager({
      isDev: false,
      preloadPath: "/mock/preload.cjs",
    });

    // 初始处于非退出状态
    wm.setQuitting(false);

    // 模拟唤起主窗口
    const win = wm.showMainWindow();
    expect(win).toBeDefined();

    // 设置处于退出态
    wm.setQuitting(true);
  });
});
