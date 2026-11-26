import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

export interface NativeNotificationOptions {
  title: string;
  body?: string;
  /** macOS 原生副标题 */
  subtitle?: string;
  silent?: boolean;
  icon?: string;
  urgency?: "normal" | "critical" | "low";
  /** 通知所属会话；点击后经 clicked 事件回传，用于定位到该会话。与 tag 只给一个 */
  sessionId?: string;
  /** 插件通知的标识；点击后经 clicked 事件回传，渲染进程按它找回插件的点击回调。与 sessionId 只给一个 */
  tag?: string;
}

export type NotificationClickedPayload = { sessionId: string } | { tag: string };

/** 系统原生通知。 */
export const notificationIpc = {
  isSupported: defineInvoke<void, boolean>("notification:is-supported"),
  /** 返回是否真正弹出（不支持、无标题或系统抛错时为 false）。 */
  show: defineInvoke<NativeNotificationOptions, boolean>("notification:show"),
  /** 只有带 tag 或 sessionId 的通知被点击时才会推送；两个都给时回传 tag。 */
  clicked: defineEvent<NotificationClickedPayload>("notification:clicked"),
} as const satisfies IpcContractGroup;
