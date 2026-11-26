import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

export interface TrayMenuLabels {
  recent: string;
  more: string;
  newChat: string;
  openApp: string;
  quit: string;
}

/** 菜单栏菜单里的一条会话；项目名由渲染进程解析好，主进程只负责画。 */
export interface TraySession {
  id: string;
  title: string;
  project: string;
}

/** 菜单栏图标（托盘）菜单。其中「新建对话」复用 menuIpc.newChat 事件。 */
export const trayIpc = {
  /** 整份重建托盘菜单；返回 false 表示托盘创建失败。 */
  syncMenu: defineInvoke<{ labels: TrayMenuLabels; sessions: TraySession[] }, boolean>("ftai_tray_menu_sync"),
  /** 用户点了「最近会话」中的一条，载荷是会话 id。 */
  openSession: defineEvent<string>("open-session"),
} as const satisfies IpcContractGroup;
