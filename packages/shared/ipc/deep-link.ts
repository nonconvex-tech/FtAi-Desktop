import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

/**
 * `ftai://` 业务链接。渲染进程就绪前（冷启动、窗口重建）收到的链接由主进程积压，
 * 前端启动时拉取一次；此后新链接直接经 received 事件推送。
 */
export const deepLinkIpc = {
  /** 取走积压的链接，并把发起拉取的渲染进程标记为已就绪。 */
  takePending: defineInvoke<void, string[]>("deep-link:take-pending"),
  /** 载荷是完整的 `ftai://` 链接。 */
  received: defineEvent<string>("deep-link:received"),
} as const satisfies IpcContractGroup;
