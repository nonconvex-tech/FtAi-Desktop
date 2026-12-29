import { menuIpc, type AppMenuCommand } from "@shared/ipc/menu";
import { trayIpc, type TrayMenuPayload, type TraySectionItemEvent, type TraySession } from "@shared/ipc/tray";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { call, subscribe, type UnlistenFn } from "@/lib/ipc";
import { translate } from "@/i18n";
import { toNativeAccelerator } from "@/lib/keybinding-utils";
import { isDesktopRuntime } from "@/lib/platform";
import { logger } from "@/lib/logger";

export type { AppMenuCommand } from "@shared/ipc/menu";
export type { TrayMenuSection, TraySectionItemEvent, TraySession } from "@shared/ipc/tray";

/** 托盘菜单里除最近会话以外的部分：正在跑一轮的会话与插件的块。 */
export type TrayMenuExtras = Pick<TrayMenuPayload, "running" | "sections">;

/** 桌面端才有原生菜单；调用返回 false 表示主进程没找到目标菜单，抛错也只记告警。 */
async function syncNative(send: () => Promise<boolean>, missingMsg: string, failMsg: string): Promise<void> {
  if (!isDesktopRuntime()) return;
  try {
    if (!(await send())) logger.warn(missingMsg);
  } catch (error) {
    logger.warn(failMsg, error);
  }
}

/**
 * 原生应用菜单与菜单栏图标（托盘）菜单。
 *
 * 文案、快捷键与功能菜单命令由渲染进程按当前语言整份下发；菜单点击由主进程转成事件推回来，
 * 动作本身由组合层执行。托盘菜单的「新建对话」复用应用菜单的 newChat 事件，因此两者放在同一处。
 * 同步失败只记告警：菜单文案过期不影响主流程，下一次语言、命令或会话变化还会重建。
 */
export const appMenuService = {
  /** 内置菜单项文案按当前语言翻译；功能命令由调用方给出（已翻译、已按可用性过滤）。 */
  sync(commands: AppMenuCommand[]): Promise<void> {
    return syncNative(
      () =>
        call(menuIpc.sync, {
          commands,
          labels: {
            open_settings: translate("appMenu.settings"),
            new_chat: translate("appMenu.newChat"),
            open_folder: translate("appMenu.openFolder"),
            log_out: translate("appMenu.logOut"),
            close_tab_or_window: translate("appMenu.closeTab"),
            edit_delete: translate("appMenu.delete"),
            zoom_in: translate("appMenu.zoomIn"),
            zoom_out: translate("appMenu.zoomOut"),
            zoom_reset: translate("appMenu.actualSize"),
            check_for_updates: translate("appMenu.checkForUpdates"),
            export_diagnostics: translate("appMenu.exportDiagnostics"),
          },
        }),
      "未找到原生应用菜单，无法同步文案",
      "同步原生应用菜单文案失败",
    );
  },

  /** 菜单栏图标的菜单由桌面端持有：文案、会话列表与插件的块都在这里整份重建。 */
  syncTray(sessions: TraySession[], extras: TrayMenuExtras): Promise<void> {
    return syncNative(
      () =>
        call(trayIpc.syncMenu, {
          labels: {
            recent: translate("tray.recent"),
            more: translate("tray.more"),
            newChat: translate("tray.newChat"),
            openApp: translate("tray.openApp", { app: APP_DISPLAY_NAME }),
            quit: translate("tray.quit", { app: APP_DISPLAY_NAME }),
            running: translate("tray.running"),
          },
          sessions,
          running: extras.running,
          sections: extras.sections,
        }),
      "未找到菜单栏图标菜单，无法同步内容",
      "同步菜单栏图标菜单失败",
    );
  },

  /** 让 macOS 原生「设置…」菜单展示并响应当前用户绑定；null 表示不绑定。 */
  syncSettingsAccelerator(combo: string | null): Promise<void> {
    return syncNative(
      () => call(menuIpc.setSettingsAccelerator, { accelerator: combo ? toNativeAccelerator(combo) : null }),
      "未找到原生设置菜单，无法同步快捷键",
      "同步设置菜单快捷键失败",
    );
  },

  onOpenSettings(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.openSettings, handler);
  },
  /** 功能菜单命令被点击，载荷是命令 key。 */
  onRunCommand(handler: (key: string) => void): UnlistenFn {
    return subscribe(menuIpc.runCommand, handler);
  },
  /** 应用菜单与托盘菜单的「新建对话」都走这里。 */
  onNewChat(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.newChat, handler);
  },
  onOpenFolder(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.openFolder, handler);
  },
  /** ⌘W / Ctrl+W：先关面板标签、没有标签才关窗口，决策在渲染进程做。 */
  onCloseTabOrWindow(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.closeTabOrWindow, handler);
  },
  onLogOut(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.logOut, handler);
  },
  onEditDelete(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.editDelete, handler);
  },
  onZoomIn(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.zoomIn, handler);
  },
  onZoomOut(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.zoomOut, handler);
  },
  onZoomReset(handler: () => void): UnlistenFn {
    return subscribe(menuIpc.zoomReset, handler);
  },
  /** 托盘「最近会话」或「运行中」中被点击的一条，载荷是会话 id。 */
  onTraySessionOpen(handler: (sessionId: string) => void): UnlistenFn {
    return subscribe(trayIpc.openSession, handler);
  },
  /** 托盘里插件一块中被点击的一项，载荷带块 id（`feature:<功能 id>`）与项 id。 */
  onTraySectionItem(handler: (event: TraySectionItemEvent) => void): UnlistenFn {
    return subscribe(trayIpc.sectionItem, handler);
  },
};
