import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";
import type {
  ExternalBrowserStatus,
  ExternalNativeHostStatus,
  ExternalGroupCloseResult,
  ExternalCloseResult,
  ExternalGroupParams,
  ExternalGroupTab,
  ExternalInstallResult,
  ExternalNavigationResult,
  ExternalOpenParams,
  ExternalPreviewFrame,
  ExternalPreviewParams,
  ExternalReadParams,
  ExternalReadResult,
  ExternalRestartResult,
  ExternalTabParams,
  WebStoreProbeResult,
} from "../browser/external/protocol";

/**
 * 外部 Chrome 扩展：连接状态、连接程序（宿主）就绪，以及以对话分组为边界的标签页操作。
 *
 * 只有以对话分组为边界的方法，没有列出用户全部标签页、切换标签页的通道。
 * 失败一律以 ExternalBrowserErrorCode 回给渲染进程（参数随 params 带回），由界面与工具翻译；`openDownload` 的
 * `download_unavailable` 例外，它不是 Chrome 协议的错误。
 * 跟随管理端开关（能力键 `@ftai/browser-extension`）：`setEnabled` 一直注册，其余通道只在开着时注册、关上时撤销；
 * 确保宿主就绪只在主进程拿到安装器（macOS）时注册。
 * 宿主默认安装，没有安装、卸载通道。
 */
export const browserExternalIpc = {
  status: defineInvoke<void, ExternalBrowserStatus>("browser_external_status"),
  groupList: defineInvoke<ExternalGroupParams, { tabs: ExternalGroupTab[] }>("browser_external_group_list"),
  openTab: defineInvoke<ExternalOpenParams, ExternalNavigationResult>("browser_external_open"),
  readTab: defineInvoke<ExternalReadParams, ExternalReadResult>("browser_external_read"),
  closeTab: defineInvoke<ExternalTabParams, ExternalCloseResult>("browser_external_close"),
  /** 收尾只需要对话 ID，对话删除或归档时调用。 */
  closeGroup: defineInvoke<{ conversationId: string }, ExternalGroupCloseResult>("browser_external_group_close"),
  /**
   * Chrome 动作层（取结构、点击、导航……）。载荷是工具参数原样透传，由主进程的
   * ChromeAgentController 按 unknown 复核；结果形状随动作而定，失败以错误码与 details 回给工具层。
   */
  act: defineInvoke<Record<string, unknown>, unknown>("browser_external_act"),
  /**
   * 一轮结束或停止时卸掉本对话的调试器。
   * 同时带上对话当前标题，扩展用它把分组改成「✅ FtAi - 标题」。
   */
  turnEnd: defineInvoke<{ conversationId: string; title: string }, null>("browser_external_turn_end"),
  /**
   * 用户在这个对话里亲手发了消息、FtAi 解除了「已取消」时，让扩展也清掉这个对话本轮的取消标记，
   * 同一轮里接下来的 Chrome 操作才能真正执行。
   */
  resumeControl: defineInvoke<{ conversationId: string }, null>("browser_external_resume_control"),
  /**
   * 画中画：给本对话一个 Chrome 标签补截一张预览图（JPEG，与模型的视口截图同参数：质量 80、最长边 1568 设备像素）。不改这个标签的坐标参照；
   * 本轮没在这个标签上发过调试命令、或这一轮已经结束时报 `preview_unavailable`，标签不在报 `tab_not_found` / `tab_not_in_group`。
   */
  preview: defineInvoke<ExternalPreviewParams, ExternalPreviewFrame>("browser_external_preview"),
  /** 画中画：用户点 Chrome 卡片，把 Chrome 整个调到前台（不带参数）；调起失败报 `chrome_open_failed`。 */
  focusChrome: defineInvoke<void, { ok: true }>("browser_external_focus_chrome"),
  /**
   * 设置页「重试」——确保本档位宿主就绪（缺了装、坏了修、正常不动），交回最终的宿主状态。
   * 安装失败也正常交回（{ state: "failed", code }），不作为 IPC 失败；宿主状态同时随 statusChanged 推送。
   */
  ensureHost: defineInvoke<void, ExternalNativeHostStatus>("browser_external_ensure_host"),
  openExtensionsPage: defineInvoke<void, { ok: true }>("browser_external_open_extensions_page"),
  /** 直接打开本档位扩展的详情页（chrome://extensions/?id=…）。 */
  openExtensionSettings: defineInvoke<void, { ok: true }>("browser_external_open_extension_settings"),
  /**
   * 管理端开关（能力键 `@ftai/browser-extension`）：渲染进程拿到可用性的第一份快照后、以及每次变化时告诉主进程，
   * 主进程据此起停 socket 服务、本机组件准备与其余外部浏览器 IPC。这一条一直注册。
   */
  setEnabled: defineInvoke<{ enabled: boolean }, null>("browser_external_set_enabled"),
  /**
   * 用 Chrome 打开正式档扩展的 Chrome 应用商店页：地址由主进程按 channels.json 的正式档 ID 拼出，
   * 渲染进程**不带任何参数**（传不了网址），避免商店地址出现第二个来源。
   */
  openWebStore: defineInvoke<void, { ok: true }>("browser_external_open_web_store"),
  /**
   * 用 Chrome 打开配套版本的扩展 zip（无法访问 Chrome 应用商店时的离线直装兜底）：
   * 地址由主进程用构建时注入的下载目录与配套版本拼出，渲染进程**不带任何参数**。
   * 构建没有下载地址时报 `download_unavailable`。
   */
  openDownload: defineInvoke<void, { ok: true }>("browser_external_open_download"),
  /**
   * 「安装到 Chrome」（外部安装，macOS 正式档）：往 Chrome 的 External Extensions 目录写一份指向应用商店的清单。
   * 渲染进程**不带任何参数**：扩展 ID 与更新地址都由主进程决定。用户在 Chrome 里移除过、或没装 Chrome 时不写清单，
   * 以结果交回（不作为 IPC 失败）；写文件失败报 `external_install_failed`，它与 `download_unavailable` 一样不是 Chrome 协议的错误。
   */
  installToChrome: defineInvoke<void, { result: ExternalInstallResult }>("browser_external_install_to_chrome"),
  /**
   * 写好清单后重启 Chrome，让它读到清单：开着就退出再打开，没开就直接打开；
   * 没能让它退出时交回 `quit_timeout`（时限内没退出、osascript 失败如 macOS 没放行控制 Chrome、查不了 Chrome 进程），
   * 不强制结束，由用户手动重启。打不开 Chrome 报 `chrome_open_failed`。
   */
  restartChrome: defineInvoke<void, { result: ExternalRestartResult }>("browser_external_restart_chrome"),
  /**
   * 探测能否访问 Chrome 应用商店：主进程请求一次应用商店的更新服务，按回应判定能访问 / 访问不了 / 条目未发布。
   * 渲染进程**不带任何参数**：扩展 ID 与请求地址都由主进程决定。探测失败也以结果交回（`unreachable`），不作为 IPC 失败。
   * 只在正式档、管理端开关开着时注册，随开关撤销；最多等 5 秒。
   */
  checkWebStore: defineInvoke<void, { result: WebStoreProbeResult }>("browser_external_check_web_store"),
  /** 推给所有窗口；带上扩展是否已装、扩展目录与宿主状态，界面无需再查一次。 */
  statusChanged: defineEvent<ExternalBrowserStatus>("browser_external_status_changed"),
  /**
   * 用户在 Chrome 调试横幅上点了「取消」（扩展报 reason 为 canceled_by_user、带对话 ID 的 debugger.detached）。
   * 渲染进程据此给这个对话记上「已取消」，用户亲手发消息前在 FtAi 侧拒绝它的 Chrome 操作。
   */
  controlCancelled: defineEvent<{ conversationId: string }>("browser_external_control_cancelled"),
} as const satisfies IpcContractGroup;
