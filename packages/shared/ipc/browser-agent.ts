import { defineInvoke, type IpcContractGroup } from "./contract";
import type { BrowserAgentTarget } from "../browser/agent/browser-agent-ipc-params";

/**
 * Agent 命令的载荷：目标标识由宿主补齐，其余字段是模型给的工具参数原样透传。
 *
 * 主进程按 browser-agent-ipc-params 严格白名单校验，不合格的以 `browser_agent_invalid_*`
 * 错误码回给模型；这里不把字段收窄成校验后的形状，否则渲染进程得先替主进程校验一遍，
 * 模型也就拿不到这些错误码。
 */
export type BrowserAgentCommand = BrowserAgentTarget & Record<string, unknown>;

/**
 * 网页弹窗（alert / confirm / prompt）。类型与文字都来自网页，渲染进程交给模型前要包进不可信边界。
 * 「离开此网站？」（beforeunload）不在其中：它维持现状，仍由宿主弹原生框给用户。
 * 内置只把弹窗告诉模型、不代点：没有处理弹窗的通道，原生框由用户在 FtAi 窗口里点掉。
 */
export interface BrowserAgentDialogInfo {
  type: string;
  message: string;
}

/** 写动作的结果：动作执行中页面弹出了网页弹窗时带上它，否则为 null。 */
export type BrowserAgentActionResult = { dialog: BrowserAgentDialogInfo } | null;

/** 导航后的页面信息，让模型不必再花一次 snapshot 才知道自己去了哪。 */
export interface BrowserAgentNavigationResult {
  url: string;
  title: string;
  /** 主文档的 HTTP 状态码；file: 与缓存命中等场景拿不到时省略。 */
  httpStatus?: number;
  /** 导航后页面弹出了网页弹窗（比如新页面加载时 alert）。 */
  dialog?: BrowserAgentDialogInfo;
}

export interface BrowserAgentScreenshot {
  dataUrl: string;
  /** 视口、整页还是区域。只有视口截图会成为这个标签的坐标参照。 */
  kind: "viewport" | "fullPage" | "region";
  /** 图片像素宽高。 */
  width: number;
  height: number;
  /** 截图像素 / CSS 像素，模型据此换算图上距离与页面尺度。 */
  scale: number;
  /** 整页截图被宿主窗口尺寸限制、没截全时为 true（内置撑大 webview 不能超出窗口）。 */
  truncated?: boolean;
  /** 整页截图时页面的整页 CSS 尺寸。 */
  pageWidth?: number;
  pageHeight?: number;
}

/**
 * Agent 对内置浏览器的控制（进程内 CDP）。命名沿用既有 `ftai_browser_*` 前缀。
 * 失败一律以 `browser_agent_*` 错误码回给渲染进程，details / message 随错误一并交给模型。
 */
export const browserAgentIpc = {
  snapshot: defineInvoke<BrowserAgentCommand, { text: string; generation: number }>("ftai_browser_agent_snapshot"),
  read: defineInvoke<BrowserAgentCommand, { text: string }>("ftai_browser_agent_read"),
  screenshot: defineInvoke<BrowserAgentCommand, BrowserAgentScreenshot>("ftai_browser_agent_screenshot"),
  click: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_click"),
  hover: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_hover"),
  fill: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_fill"),
  type: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_type"),
  select: defineInvoke<BrowserAgentCommand, { selected: string; dialog?: BrowserAgentDialogInfo }>("ftai_browser_agent_select"),
  upload: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_upload"),
  press: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_press"),
  scroll: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_scroll"),
  /** 拖拽。载荷带 fromX、fromY、toX、toY（参照截图上的像素），只认坐标。 */
  drag: defineInvoke<BrowserAgentCommand, BrowserAgentActionResult>("ftai_browser_agent_drag"),
  /** open / back / forward / reload 共用：导航后作废 ref 的逻辑只该有一处。 */
  navigate: defineInvoke<BrowserAgentCommand, BrowserAgentNavigationResult>("ftai_browser_agent_navigate"),
  wait: defineInvoke<BrowserAgentCommand, null>("ftai_browser_agent_wait"),
  /**
   * 查前进 / 后退会去到哪一条历史记录（不导航），供按目标站点审批。
   * 载荷带 direction；没有可去的记录报 browser_agent_no_history。与 Chrome 的 history_peek 对应。
   */
  historyPeek: defineInvoke<BrowserAgentCommand, { url: string; title: string }>("ftai_browser_agent_history_peek"),
  /**
   * 断开调试连接。不对应任何工具，模型调不到：由轮次结束的收尾逻辑调用。
   *
   * 挂着调试连接时 Chromium 不做无响应检测（实测），轮次结束不断开的话，
   * 用户在 Agent 用过的卡死标签上怎么操作都等不到错误页。参考 Codex 的做法，一轮结束即断开。
   */
  detach: defineInvoke<BrowserAgentTarget, null>("ftai_browser_agent_detach"),
} as const satisfies IpcContractGroup;
