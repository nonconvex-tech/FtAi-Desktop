import { callResult, subscribe, type UnlistenFn } from "@/lib/ipc";
import type { InvokeResponse } from "@shared/ipc/contract";
import type { IpcResult } from "@shared/ipc/result";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import type {
  ExternalBrowserStatus, ExternalReadParams, ExternalReadResult,
  ExternalGroupParams, ExternalGroupTab, ExternalOpenParams, ExternalTabParams,
  ExternalNavigationResult, ExternalCloseResult, ExternalGroupCloseResult,
} from "@shared/browser/external/protocol";

type Response<C> = Promise<IpcResult<InvokeResponse<C>>>;

export interface BrowserExternalService {
  readTab(params: ExternalReadParams): Promise<IpcResult<ExternalReadResult>>;
  status(): Promise<IpcResult<ExternalBrowserStatus>>;
  /** 设置页「重试」，确保本档位宿主就绪；安装失败也以宿主状态正常交回。 */
  ensureHost(): Response<typeof browserExternalIpc.ensureHost>;
  openExtensionsPage(): Response<typeof browserExternalIpc.openExtensionsPage>;
  openExtensionSettings(): Response<typeof browserExternalIpc.openExtensionSettings>;
  /** 用 Chrome 打开正式档扩展的商店页（地址由主进程按 channels.json 拼出，不带参数）。 */
  openWebStore(): Response<typeof browserExternalIpc.openWebStore>;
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
  /** 用户在 Chrome 调试横幅上点了「取消」（主进程收到 canceled_by_user 的 debugger.detached 后推送）。 */
  onControlCancelled(handler: (payload: { conversationId: string }) => void): UnlistenFn;
}
export const browserExternalService: BrowserExternalService = {
  act: (params) => callResult(browserExternalIpc.act, { ...params }),
  turnEnd: (params) => callResult(browserExternalIpc.turnEnd, { ...params }),
  resumeControl: (params) => callResult(browserExternalIpc.resumeControl, { ...params }),
  groupList: (params) => callResult(browserExternalIpc.groupList, { ...params }),
  openTab: (params) => callResult(browserExternalIpc.openTab, { ...params }),
  closeTab: (params) => callResult(browserExternalIpc.closeTab, { ...params }),
  closeGroup: (params) => callResult(browserExternalIpc.closeGroup, { ...params }),
  readTab: (params) => callResult(browserExternalIpc.readTab, { ...params }),
  status: () => callResult(browserExternalIpc.status),
  ensureHost: () => callResult(browserExternalIpc.ensureHost),
  openExtensionsPage: () => callResult(browserExternalIpc.openExtensionsPage),
  openExtensionSettings: () => callResult(browserExternalIpc.openExtensionSettings),
  openWebStore: () => callResult(browserExternalIpc.openWebStore),
  subscribe: async (listener) => subscribe(browserExternalIpc.statusChanged, listener),
  // 事件来自主进程，同样按不可信数据处理：没有对话 ID 或不是字符串的丢弃，不记任何对话
  onControlCancelled: (handler) => subscribe(browserExternalIpc.controlCancelled, (payload) => {
    const conversationId = (payload as { conversationId?: unknown } | null | undefined)?.conversationId;
    if (typeof conversationId === "string" && conversationId) handler({ conversationId });
  }),
};
