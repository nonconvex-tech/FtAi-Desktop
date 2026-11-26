import {
  Menu,
  MenuItemConstructorOptions,
  nativeImage,
  Tray,
  type BrowserWindow,
} from "electron";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { menuIpc } from "@shared/ipc/menu";
import { trayIpc, type TrayMenuLabels, type TraySession } from "@shared/ipc/tray";
import { emit } from "./ipc/handle";
import { resolveTrayIconPath } from "./icon-utils";

export { resolveTrayIconPath };

export interface TrayManagerOptions {
  getMainWindow: () => BrowserWindow | null;
  onQuit: () => void;
}

const TOOLTIP = APP_DISPLAY_NAME;
const RECENT_SESSION_COUNT = 3;
const MAX_SESSION_TITLE_CHARS = 40;
const MAX_INLINE_PROJECT_CHARS = 20;

function truncateString(str: string, maxLength: number): string {
  if (!str) return "";
  const chars = Array.from(str);
  if (chars.length <= maxLength) return str;
  return `${chars.slice(0, maxLength - 1).join("")}…`;
}

/**
 * 系统托盘管理器：
 * 负责托盘图标创建、双击/点击唤起主窗口、多语言及会话列表动态构建。
 */
export class TrayManager {
  private tray: Tray | null = null;
  private options: TrayManagerOptions;
  private currentLabels: TrayMenuLabels = {
    recent: "最近",
    more: "更多",
    newChat: "新建对话",
    openApp: "打开 FtAi",
    quit: "退出 FtAi",
  };
  private currentSessions: TraySession[] = [];

  constructor(options: TrayManagerOptions) {
    this.options = options;
  }

  /**
   * 初始化并创建系统托盘实例。
   */
  createTray(): Tray | null {
    if (this.tray) return this.tray;

    const iconPath = resolveTrayIconPath();
    let trayIcon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();

    // macOS 菜单栏图标设置为 Template Image 自动适配系统深浅模式，并约束标准尺寸
    if (process.platform === "darwin" && !trayIcon.isEmpty()) {
      trayIcon.setTemplateImage(true);

      // macOS 菜单栏图标标准逻辑尺寸为 16x16 ~ 18x18 pt。
      // 若因未匹配 @2x 或使用了高分辨率位图导致尺寸过大，主动等比缩放到 18x18 pt，
      // 避免托盘图标在 macOS 菜单栏中撑满高度或异常拉宽。
      if (typeof trayIcon.getSize === "function") {
        const size = trayIcon.getSize();
        if (size.width > 18 || size.height > 18) {
          const maxDim = Math.max(size.width, size.height);
          const scale = 18 / maxDim;
          if (typeof trayIcon.resize === "function") {
            trayIcon = trayIcon.resize({
              width: Math.max(1, Math.round(size.width * scale)),
              height: Math.max(1, Math.round(size.height * scale)),
              quality: "best",
            });
            trayIcon.setTemplateImage(true);
          }
        }
      }
    }

    try {
      this.tray = new Tray(trayIcon);
      this.tray.setToolTip(TOOLTIP);

      // 绑定鼠标交互：点击与双击统一唤起并置顶主窗口，不执行切换隐藏操作，保障交互行为稳定可预期
      this.tray.on("click", () => {
        this.showMainWindow();
      });

      this.tray.on("double-click", () => {
        this.showMainWindow();
      });

      this.tray.on("right-click", () => {
        if (this.tray) {
          this.tray.popUpContextMenu();
        }
      });

      // 初始化托盘菜单
      this.rebuildMenu();
      return this.tray;
    } catch {
      return null;
    }
  }

  getTray(): Tray | null {
    return this.tray;
  }

  /**
   * 唤起并置顶主窗口。
   */
  showMainWindow(): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) return;

    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }

  private mainWebContents() {
    const win = this.options.getMainWindow();
    return win && !win.isDestroyed() ? win.webContents : null;
  }

  /**
   * 接收前端多语言文案与会话列表，动态重建托盘菜单。
   */
  syncMenu(labels: TrayMenuLabels, sessions: TraySession[]): boolean {
    if (labels) {
      this.currentLabels = { ...this.currentLabels, ...labels };
    }
    if (Array.isArray(sessions)) {
      this.currentSessions = sessions;
    }

    if (!this.tray) {
      this.createTray();
    }

    if (!this.tray) return false;
    this.rebuildMenu();
    return true;
  }

  /**
   * 构建多层级托盘上下文菜单。
   */
  private rebuildMenu(): void {
    if (!this.tray) return;

    const labels = this.currentLabels;
    const sessions = this.currentSessions;
    const template: MenuItemConstructorOptions[] = [];

    const createSessionMenuItem = (session: TraySession): MenuItemConstructorOptions => {
      const title = truncateString(session.title, MAX_SESSION_TITLE_CHARS);
      const project = session.project ? truncateString(session.project, MAX_INLINE_PROJECT_CHARS) : "";

      return {
        label: title,
        sublabel: project || undefined,
        click: () => {
          this.showMainWindow();
          emit(this.mainWebContents(), trayIpc.openSession, session.id);
        },
      };
    };

    // 1. 最近会话置顶列表 (前 3 条)
    if (sessions.length > 0) {
      template.push({
        label: labels.recent,
        enabled: false,
      });

      const topSessions = sessions.slice(0, RECENT_SESSION_COUNT);
      for (const session of topSessions) {
        template.push(createSessionMenuItem(session));
      }

      // 超过 3 条时收进「更多」子菜单
      if (sessions.length > RECENT_SESSION_COUNT) {
        const moreSessions = sessions.slice(RECENT_SESSION_COUNT);
        template.push({
          label: labels.more,
          submenu: moreSessions.map(createSessionMenuItem),
        });
      }

      template.push({ type: "separator" });
    }

    // 2. 核心操作项
    template.push({
      label: labels.newChat,
      click: () => {
        this.showMainWindow();
        // 与应用菜单「新聊天」同一事件，渲染进程只维护一份新建对话动作
        emit(this.mainWebContents(), menuIpc.newChat);
      },
    });

    template.push({
      label: labels.openApp,
      click: () => {
        this.showMainWindow();
      },
    });

    template.push({ type: "separator" });

    // 3. 退出应用
    template.push({
      label: labels.quit,
      click: () => {
        this.options.onQuit();
      },
    });

    const menu = Menu.buildFromTemplate(template);
    this.tray.setContextMenu(menu);
  }

  /**
   * 销毁托盘。
   */
  destroy(): void {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
