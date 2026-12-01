import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

export interface TrayMenuLabels {
  recent: string;
  more: string;
  newChat: string;
  openApp: string;
  quit: string;
  /** 「运行中」一组的标题。 */
  running: string;
}

/** 菜单栏菜单里的一条会话；项目名由渲染进程解析好，主进程只负责画。 */
export interface TraySession {
  id: string;
  title: string;
  project: string;
}

/** 插件一块的子菜单里的普通项：点了回传 `sectionItem`，主进程不唤起窗口。 */
export interface TrayMenuActionItem {
  kind: "action";
  id: string;
  label: string;
  enabled: boolean;
}

/**
 * 插件一块的子菜单里的会话项：文字由渲染进程按会话标题生成（「打开对话：<标题>」）。
 * 点了与「最近」「运行中」的会话一样：主进程唤起主窗口，推 `openSession`。
 */
export interface TrayMenuSessionItem {
  kind: "session";
  sessionId: string;
  label: string;
}

/** 插件一块的子菜单里的一项（纯数据）。 */
export type TrayMenuItem = TrayMenuActionItem | TrayMenuSessionItem;

/**
 * 插件贡献的一块：菜单最上面带子菜单的一行（纯数据，由渲染进程从功能的 `trayMenu` 快照拷出）。
 * `id` 是 `feature:<功能 id>`，点击回传时原样带回，渲染进程据此找到那个插件。
 */
export interface TrayMenuSection {
  id: string;
  label: string;
  /** 应用图标的 data URL；主进程合成一张画在这一行左侧，没有时不画图标。 */
  icons: string[];
  items: TrayMenuItem[];
  /** `items` 为空时子菜单里灰色、点不了的一项。 */
  emptyLabel: string;
  /** 这一块正在进行：主进程在菜单栏图标旁画进行中的圆点（macOS）。只在为 true 时带。 */
  active?: boolean;
}

/** 整份托盘菜单：从上到下是插件的块、「运行中」一组、最近会话与固定项。 */
export interface TrayMenuPayload {
  labels: TrayMenuLabels;
  /** 最近会话。 */
  sessions: TraySession[];
  /** 正在跑一轮或队列在跑的会话（不含侧聊），最近开始的在前；为空时不画「运行中」一组。 */
  running: TraySession[];
  sections: TrayMenuSection[];
}

/** 用户点了插件一块里的一项。 */
export interface TraySectionItemEvent {
  sectionId: string;
  itemId: string;
}

/** 菜单栏图标（托盘）菜单。其中「新建对话」复用 menuIpc.newChat 事件。 */
export const trayIpc = {
  /** 整份重建托盘菜单；返回 false 表示托盘创建失败。 */
  syncMenu: defineInvoke<TrayMenuPayload, boolean>("ftai_tray_menu_sync"),
  /** 用户点了「最近会话」或「运行中」中的一条，载荷是会话 id。 */
  openSession: defineEvent<string>("open-session"),
  /** 用户点了插件一块里的普通项；主进程不唤起窗口。会话项走 `openSession`。 */
  sectionItem: defineEvent<TraySectionItemEvent>("tray-section-item"),
} as const satisfies IpcContractGroup;
