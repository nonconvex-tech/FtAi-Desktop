import { callResult, subscribe, type UnlistenFn } from "@/lib/ipc";
import type { InvokeResponse } from "@shared/ipc/contract";
import type { IpcResult } from "@shared/ipc/result";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import type {
  ExternalBrowserStatus, ExternalReadParams, ExternalReadResult,
  ExternalGroupParams, ExternalGroupTab, ExternalOpenParams, ExternalTabParams,
  ExternalNavigationResult, ExternalCloseResult, ExternalGroupCloseResult,
  ExternalPreviewParams, ExternalPreviewFrame,
} from "@shared/browser/external/protocol";

type Response<C> = Promise<IpcResult<InvokeResponse<C>>>;

export interface BrowserExternalService {
  readTab(params: ExternalReadParams): Promise<IpcResult<ExternalReadResult>>;
  status(): Promise<IpcResult<ExternalBrowserStatus>>;
  /** 设置页「重试」，确保本档位宿主就绪；安装失败也以宿主状态正常交回。 */
  ensureHost(): Response<typeof browserExternalIpc.ensureHost>;
  openExtensionsPage(): Response<typeof browserExternalIpc.openExtensionsPage>;
  openExtensionSettings(): Response<typeof browserExternalIpc.openExtensionSettings>;
  /**
   * 管理端开关（能力键 `@ftai/browser-extension`）的当前值告诉主进程；同时记下这个值，关着时对话收尾类的调用
   * （releaseChromeGroup、endChromeTurn、resumeChromeControl）不再发出。没调用过时按关着。
   */
  setEnabled(params: { enabled: boolean }): Response<typeof browserExternalIpc.setEnabled>;
  /** 最后一次经 setEnabled 告诉主进程的值；没告诉过时为 false。 */
  enabled(): boolean;
  /** 用 Chrome 打开正式档扩展的 Chrome 应用商店页（地址由主进程拼出，不带参数）。 */
  openWebStore(): Response<typeof browserExternalIpc.openWebStore>;
  /** 用 Chrome 下载配套版本的扩展 zip（离线直装兜底，地址由主进程拼出，不带参数）。 */
  openDownload(): Response<typeof browserExternalIpc.openDownload>;
  /** 「安装到 Chrome」：主进程写外部安装清单（不带参数）；移除过、没装 Chrome 以结果交回，写文件失败报 `external_install_failed`。 */
  installToChrome(): Response<typeof browserExternalIpc.installToChrome>;
  /** 写好清单后重启 Chrome；没能让它退出（含超时、macOS 没放行、查不了进程）交回 `quit_timeout`，打不开 Chrome 报 `chrome_open_failed`。 */
  restartChrome(): Response<typeof browserExternalIpc.restartChrome>;
  /** 探测能否访问 Chrome 应用商店（不带参数，最多 5 秒）；访问不了也以结果交回，只在正式档、开关开着时有处理器。 */
  checkWebStore(): Response<typeof browserExternalIpc.checkWebStore>;
  subscribe(listener: (status: ExternalBrowserStatus) => void): Promise<() => void>;
  // 以对话分组为边界的方法；没有列出用户全部标签页、切换标签页
  groupList(params: ExternalGroupParams): Promise<IpcResult<{ tabs: ExternalGroupTab[] }>>;
  openTab(params: ExternalOpenParams): Promise<IpcResult<ExternalNavigationResult>>;
  closeTab(params: ExternalTabParams): Promise<IpcResult<ExternalCloseResult>>;
  closeGroup(params: { conversationId: string }): Promise<IpcResult<ExternalGroupCloseResult>>;
  // 动作（取结构、点击、导航……）与一轮结束（卸调试器）
  act(params: Record<string, unknown>): Promise<IpcResult<unknown>>;
  /** 带上对话当前标题，扩展用它把分组改成「✅ FtAi - 标题」。 */
  turnEnd(params: { conversationId: string; title: string }): Promise<IpcResult<null>>;
  /** 让扩展清掉这个对话本轮的取消标记（用户亲手发了消息、FtAi 已解除「已取消」）。 */
  resumeControl(params: { conversationId: string }): Promise<IpcResult<null>>;
  /**
   * 画中画：给本对话的 Chrome 标签补截一张预览图（JPEG 的 dataUrl 与像素宽高，与模型的视口截图同参数：质量 80、最长边 1568 设备像素）。
   * 本轮没在这个标签上发过调试命令、或这一轮已经结束时报 `preview_unavailable`；标签不在报 `tab_not_found` / `tab_not_in_group`。
   */
  preview(params: ExternalPreviewParams): Promise<IpcResult<ExternalPreviewFrame>>;
  /** 画中画：用户点 Chrome 卡片，把 Chrome 调到前台（不带参数）；调起失败报 `chrome_open_failed`。 */
  focusChrome(): Response<typeof browserExternalIpc.focusChrome>;
  /** 用户在 Chrome 调试横幅上点了「取消」（主进程收到 canceled_by_user 的 debugger.detached 后推送）。 */
  onControlCancelled(handler: (payload: { conversationId: string }) => void): UnlistenFn;
}
/**
 * 最后一次成功告诉主进程的管理端开关值。服务层不读 store，所以在这里顺手记下：关着时主进程已撤掉外部浏览器的 IPC，
 * 对话收尾类的调用不必再发（发了也只是失败），也不会在快照到达之前抢先发出。
 */
let lastEnabled = false;

export const browserExternalService: BrowserExternalService = {
  act: (params) => callResult(browserExternalIpc.act, { ...params }),
  turnEnd: (params) => callResult(browserExternalIpc.turnEnd, { ...params }),
  resumeControl: (params) => callResult(browserExternalIpc.resumeControl, { ...params }),
  // 只带对话 ID 与标签编号，其余字段不下发
  preview: (params) => callResult(browserExternalIpc.preview, { conversationId: params.conversationId, tabId: params.tabId }),
  focusChrome: () => callResult(browserExternalIpc.focusChrome),
  groupList: (params) => callResult(browserExternalIpc.groupList, { ...params }),
  openTab: (params) => callResult(browserExternalIpc.openTab, { ...params }),
  closeTab: (params) => callResult(browserExternalIpc.closeTab, { ...params }),
  closeGroup: (params) => callResult(browserExternalIpc.closeGroup, { ...params }),
  readTab: (params) => callResult(browserExternalIpc.readTab, { ...params }),
  status: () => callResult(browserExternalIpc.status),
  ensureHost: () => callResult(browserExternalIpc.ensureHost),
  openExtensionsPage: () => callResult(browserExternalIpc.openExtensionsPage),
  openExtensionSettings: () => callResult(browserExternalIpc.openExtensionSettings),
  setEnabled: async (params) => {
    const result = await callResult(browserExternalIpc.setEnabled, { enabled: params.enabled });
    // 主进程确认之后才记下：没告诉成功就不当作已经生效
    if (result.ok) lastEnabled = params.enabled;
    return result;
  },
  enabled: () => lastEnabled,
  openWebStore: () => callResult(browserExternalIpc.openWebStore),
  openDownload: () => callResult(browserExternalIpc.openDownload),
  installToChrome: () => callResult(browserExternalIpc.installToChrome),
  restartChrome: () => callResult(browserExternalIpc.restartChrome),
  checkWebStore: () => callResult(browserExternalIpc.checkWebStore),
  subscribe: async (listener) => subscribe(browserExternalIpc.statusChanged, listener),
  // 事件来自主进程，同样按不可信数据处理：没有对话 ID 或不是字符串的丢弃，不记任何对话
  onControlCancelled: (handler) => subscribe(browserExternalIpc.controlCancelled, (payload) => {
    const conversationId = (payload as { conversationId?: unknown } | null | undefined)?.conversationId;
    if (typeof conversationId === "string" && conversationId) handler({ conversationId });
  }),
};

/**
 * 对话收尾类通知的统一发法：开关关着（最后一次成功告诉主进程的值）不发，主进程那时没有这条通道；
 * 发出去就不管——Chrome 没连着、IPC 失败、同步抛错都吞掉，不重试，也不记下来等连上再补做
 * （补做可能在用户早已忘了这件事的时候突然关掉一批页面）。
 */
export function fireExternalNotice(call: () => Promise<unknown>): void {
  if (!browserExternalService.enabled()) return;
  void Promise.resolve().then(call).catch(() => {});
}
