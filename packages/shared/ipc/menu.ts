import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

/** 原生应用菜单里由渲染进程提供文案的菜单项（键即菜单项 id）。 */
export type AppMenuLabelKey =
  | "open_settings"
  | "new_chat"
  | "open_folder"
  | "log_out"
  | "close_tab_or_window"
  | "edit_delete"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | "check_for_updates"
  | "export_diagnostics";

/** 未给出或为空白的文案保留主进程当前值。 */
export type AppMenuLabels = Partial<Record<AppMenuLabelKey, string>>;

/** 功能菜单命令放在哪个菜单：macOS 的应用菜单（「关于」之后）或帮助菜单；Windows/Linux 都放进帮助菜单。 */
export type AppMenuCommandPlacement = "app" | "help";

/** 功能模块提供的菜单命令。key 由渲染进程按功能 id 生成，主进程只负责摆放和点击时原样回传。 */
export interface AppMenuCommand {
  key: string;
  label: string;
  placement: AppMenuCommandPlacement;
}

/**
 * 原生应用菜单：渲染进程同步多语言文案、快捷键与功能菜单命令，主进程把菜单点击转发回渲染进程。
 * 内置菜单项的事件不带载荷，动作由渲染进程的 useAppMenuActions 执行；功能命令统一走 runCommand。
 */
export const menuIpc = {
  /** 整份同步内置菜单项文案与功能菜单命令；返回 false 表示原生菜单尚未建立。 */
  sync: defineInvoke<{ labels: AppMenuLabels; commands: AppMenuCommand[] }, boolean>("ftai_app_menu_sync"),
  /** 「设置…」菜单项的原生加速键；null 表示不绑定。 */
  setSettingsAccelerator: defineInvoke<{ accelerator: string | null }, boolean>("ftai_settings_menu_set_accelerator"),

  /** Windows、Linux 上应用自己画的菜单栏里的这两项，同原生菜单的：由主进程决定怎么办。 */
  checkForUpdates: defineInvoke("ftai_app_menu_check_for_updates"),
  exportDiagnostics: defineInvoke("ftai_app_menu_export_diagnostics"),

  openSettings: defineEvent("open-settings"),
  /** 功能菜单命令被点击，载荷是命令 key。 */
  runCommand: defineEvent<string>("menu-run-command"),
  /** 菜单栏图标（托盘）菜单的「新建对话」也发这条，两处入口共用同一个渲染进程动作。 */
  newChat: defineEvent("new-chat"),
  openFolder: defineEvent("open-folder"),
  /** ⌘W / Ctrl+W：先关面板标签、没有标签才关窗口，决策在渲染进程做。 */
  closeTabOrWindow: defineEvent("close-tab-or-window"),
  logOut: defineEvent("log-out"),
  editDelete: defineEvent("edit-delete"),
  zoomIn: defineEvent("zoom-in"),
  zoomOut: defineEvent("zoom-out"),
  zoomReset: defineEvent("zoom-reset"),
} as const satisfies IpcContractGroup;
