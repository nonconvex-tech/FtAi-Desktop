import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";
import type { LocalServicesSnapshot } from "../browser/browser-local-services";

/**
 * 新标签页上「本机正在提供网页的服务」。
 *
 * 订阅按 webContents + 渲染端给的 token 记账：同一 token 重复订阅按覆盖处理；
 * 渲染进程销毁或整页重新加载时，它的订阅由主进程整体退掉。
 */
export const browserLocalServicesIpc = {
  /** 返回当前快照；之后的变化经 changed 事件推给订阅它的窗口。 */
  subscribe: defineInvoke<{ token: string }, LocalServicesSnapshot>("ftai_browser_local_services_subscribe"),
  unsubscribe: defineInvoke<{ token: string }>("ftai_browser_local_services_unsubscribe"),
  changed: defineEvent<LocalServicesSnapshot>("ftai_browser_local_services_changed"),
} as const satisfies IpcContractGroup;
