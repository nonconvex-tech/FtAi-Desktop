import { describe, it, expect, vi, beforeEach } from "vitest";
import { menuIpc } from "@shared/ipc/menu";
import { invokeHandlerData } from "./helpers/ipc-main";

// 模拟 electron 模块
const { mockHandlers, getLatestMenuTemplate } = vi.hoisted(() => {
  const handlers = new Map<string, Function>();
  let latestTemplate: any[] = [];

  return {
    mockHandlers: handlers,
    getLatestMenuTemplate: () => latestTemplate,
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
    Menu: {
      buildFromTemplate: vi.fn((template: any[]) => {
        (globalThis as any).__test_latest_template = template;
        return {
          items: template,
        };
      }),
      setApplicationMenu: vi.fn((menu: any) => {
        (globalThis as any).__test_current_app_menu = menu;
      }),
    },
  };
});

import { MenuManager } from "../apps/electron/main/menu-manager";
import { registerMenuIpc } from "../apps/electron/main/ipc/menu.ipc";
import { APP_DISPLAY_NAME } from "@shared/app-name";

describe("原生应用菜单与多语言快捷键测试", () => {
  let mockWin: any;
  let menuManager: MenuManager;

  beforeEach(() => {
    mockHandlers.clear();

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

    menuManager = new MenuManager({
      getMainWindow: () => mockWin,
      isDev: true,
    });
  });

  it("macOS 平台下应成功构建标准 App, File, Edit, View, Window, Help 菜单", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      menuManager.setupMenu();

      const template = (globalThis as any).__test_latest_template;
      expect(template).toBeDefined();
      expect(template.length).toBe(6);

      const labels = template.map((t: any) => t.label);
      expect(labels).toContain(APP_DISPLAY_NAME);
      expect(labels).toContain("文件");
      expect(labels).toContain("编辑");
      expect(labels).toContain("视图");
      expect(labels).toContain("窗口");
      expect(labels).toContain("帮助");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("菜单项点击能正确触发窗口唤起并分发对应事件至渲染层", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      menuManager.setupMenu();

      const template = (globalThis as any).__test_latest_template;
      const appMenu = template.find((m: any) => m.label === APP_DISPLAY_NAME);
      const fileMenu = template.find((m: any) => m.label === "文件");
      const viewMenu = template.find((m: any) => m.label === "视图");
      const helpMenu = template.find((m: any) => m.label === "帮助");

      // 点击设置
      const settingsItem = appMenu.submenu.find((i: any) => i.id === "open_settings");
      expect(settingsItem).toBeDefined();
      settingsItem.click();
      expect(mockWin.webContents.send).toHaveBeenCalledWith("open-settings");

      // 点击新建对话
      const newChatItem = fileMenu.submenu.find((i: any) => i.id === "new_chat");
      expect(newChatItem).toBeDefined();
      newChatItem.click();
      expect(mockWin.webContents.send).toHaveBeenCalledWith("new-chat");

      // 点击打开文件夹
      const openFolderItem = fileMenu.submenu.find((i: any) => i.id === "open_folder");
      expect(openFolderItem).toBeDefined();
      openFolderItem.click();
      expect(mockWin.webContents.send).toHaveBeenCalledWith("open-folder");

      // 点击缩放
      const zoomInItem = viewMenu.submenu.find((i: any) => i.id === "zoom_in");
      zoomInItem.click();
      expect(mockWin.webContents.send).toHaveBeenCalledWith("zoom-in");

      // 未下发功能命令时帮助菜单为空
      expect(helpMenu.submenu).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("功能命令按位置插入 macOS 应用菜单与帮助菜单，点击回传命令 key", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      menuManager.sync({}, [
        { key: "feature:feedback:send", label: "发送问题反馈", placement: "help" },
        { key: "feature:demo:about", label: "演示", placement: "app" },
      ]);

      const template = (globalThis as any).__test_latest_template;
      const appMenu = template.find((m: any) => m.label === APP_DISPLAY_NAME);
      const helpMenu = template.find((m: any) => m.label === "帮助");
      const appIds = appMenu.submenu.map((i: any) => i.id ?? i.role ?? i.type);
      expect(appIds.slice(0, 4)).toEqual(["about", "feature:demo:about", "separator", "open_settings"]);
      expect(helpMenu.submenu.map((i: any) => i.label)).toEqual(["发送问题反馈"]);

      helpMenu.submenu[0].click();
      expect(mockWin.webContents.send).toHaveBeenCalledWith("menu-run-command", "feature:feedback:send");

      // 整份替换：不再下发的命令随之移除
      menuManager.sync({}, []);
      const rebuilt = (globalThis as any).__test_latest_template;
      expect(rebuilt.find((m: any) => m.label === "帮助").submenu).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("Windows/Linux 把两种位置的命令都放进帮助菜单，应用菜单位置的在前，非法命令被丢弃", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      menuManager.sync({}, [
        { key: "feature:feedback:send", label: "Send Feedback", placement: "help" },
        { key: "feature:update:check", label: "Check for Updates", placement: "app" },
        { key: "", label: "Broken", placement: "help" },
        { key: "feature:x:y", label: "Bad placement", placement: "toolbar" } as any,
      ]);

      const template = (globalThis as any).__test_latest_template;
      const helpMenu = template.find((m: any) => m.role === "help");
      const items = helpMenu.submenu.map((i: any) => i.id ?? i.role ?? i.type);
      expect(items).toEqual(["feature:update:check", "feature:feedback:send", "separator", "about"]);

      // 没有命令时只剩「关于」，不留分隔线
      menuManager.sync({}, []);
      const empty = (globalThis as any).__test_latest_template.find((m: any) => m.role === "help");
      expect(empty.submenu.map((i: any) => i.role ?? i.type)).toEqual(["about"]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("sync 应动态更新多语言文案并重构菜单", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });

      const newLabels = {
        open_settings: "Preferences...",
        new_chat: "New Conversation",
      };

      const result = menuManager.sync(newLabels, []);
      expect(result).toBe(true);

      const template = (globalThis as any).__test_latest_template;
      const appMenu = template.find((m: any) => m.label === APP_DISPLAY_NAME);
      const fileMenu = template.find((m: any) => m.label === "文件");

      const settingsItem = appMenu.submenu.find((i: any) => i.id === "open_settings");
      expect(settingsItem.label).toBe("Preferences...");

      const newChatItem = fileMenu.submenu.find((i: any) => i.id === "new_chat");
      expect(newChatItem.label).toBe("New Conversation");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("setSettingsAccelerator 应能动态更新设置菜单快捷键", () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });

      const result = menuManager.setSettingsAccelerator("Ctrl+Alt+S");
      expect(result).toBe(true);

      const template = (globalThis as any).__test_latest_template;
      const appMenu = template.find((m: any) => m.label === APP_DISPLAY_NAME);
      const settingsItem = appMenu.submenu.find((i: any) => i.id === "open_settings");
      expect(settingsItem.accelerator).toBe("Ctrl+Alt+S");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("IPC 路由按契约更新菜单文案与设置快捷键", async () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      registerMenuIpc(menuManager);

      expect(await invokeHandlerData(mockHandlers, menuIpc.sync, { labels: { new_chat: "新对话" }, commands: [] })).toBe(true);
      expect(await invokeHandlerData(mockHandlers, menuIpc.setSettingsAccelerator, { accelerator: "Cmd+," })).toBe(true);

      const template = (globalThis as any).__test_latest_template;
      const fileMenu = template.find((m: any) => m.label === "文件");
      expect(fileMenu.submenu.find((i: any) => i.id === "new_chat").label).toBe("新对话");
      const appMenu = template.find((m: any) => m.label === APP_DISPLAY_NAME);
      expect(appMenu.submenu.find((i: any) => i.id === "open_settings").accelerator).toBe("Cmd+,");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });
});
