import { browserExternalIpc } from "@shared/ipc/browser-external";

/**
 * `registerBrowserExternalIpc` 应当注册的通道清单，直接由契约推导，供两份测试共用。
 *
 * 以前两份测试各手抄一份清单，新加通道时只改了其中一份，另一份漏改也不报错——合成一处后，
 * 契约里多一条、主进程少注册一条都会被抓住。
 *
 * - 只有 `kind === "invoke"` 的契约会注册成 ipcMain 处理器；`kind === "event"` 的通道走主进程推送，不在清单里。
 * - `ensureHost` 只在传入宿主管理器（NativeHostManager）时才注册：扩展功能关闭、或不是 macOS 时没有安装器。
 * - `setEnabled` 由功能对象（ExternalBrowserFeature）一建好就注册、一直在，不归 `registerBrowserExternalIpc`，不在这份清单里；
 *   `openDownload` 和其余通道一样开着时才注册。
 */
export function expectedBrowserExternalInvokeChannels(options: { hostManager: boolean }): string[] {
  return Object.values(browserExternalIpc)
    .filter((contract) => contract.kind === "invoke")
    .map((contract) => contract.channel)
    .filter((channel) => channel !== browserExternalIpc.setEnabled.channel)
    .filter((channel) => options.hostManager || channel !== browserExternalIpc.ensureHost.channel)
    .sort();
}
