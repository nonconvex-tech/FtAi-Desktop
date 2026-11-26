import { deepLinkIpc } from "@shared/ipc/deep-link";
import type { ProtocolManager } from "../protocol";
import { handle } from "./handle";

/**
 * 注册 Deep Link 拉取路由。
 *
 * 冷启动场景下系统会先带着 `ftai://` 链接拉起应用，此时渲染进程还没加载完成，
 * 主进程推送的事件无人接收。ProtocolManager 会把这类链接积压下来，
 * 由前端启动时通过本通道主动拉取一次，补上冷启动这半条链路。
 */
export function registerDeepLinkIpc(protocolManager: ProtocolManager): void {
  handle(deepLinkIpc.takePending, (_payload, event) => protocolManager.takePendingDeepLinks(event.sender.id));
}
