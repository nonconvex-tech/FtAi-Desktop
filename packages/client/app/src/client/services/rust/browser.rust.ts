/**
 * Agent 浏览器工具的执行通道与站点权限：Rust 宿主的核心插件 browser（宿主协议 `ftaiBrowser.*`，apps/rust-host/plugins/browser），
 * 方法与 0.12 的 remote 一一对应，参数改按名字传。帧、结果与权限的形状见 `@/types/host/browser`（由插件的 Rust 类型生成）。
 * 失败抛 `RustHostError`。
 */
import type {
  BrowserPermissionAsk,
  BrowserPermissionGrant,
  BrowserPermissionResult,
  BrowserServeFrame,
  BrowserSitePermission,
  BrowserToolOutcome,
} from "@/types/host/browser";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiBrowser = {
  /**
   * 常驻接收浏览器调用：断开（宿主重启、插件停用后再启用）后自动重开，宿主每开一条流先推一帧 `ready`。
   * 宿主把调用交给最近打开的那条流，流断开时它上面还没交回的调用按浏览器不可用结束。返回停止接收。
   */
  serve: (onFrame: (frame: BrowserServeFrame) => void): (() => void) => rustWatch("ftaiBrowser.serve", null, onFrame),
  /** 交回一次调用的结果；调用已结束时宿主忽略。 */
  complete: (callId: string, outcome: BrowserToolOutcome): Promise<void> => rustRequest("ftaiBrowser.complete", { callId, outcome }),
  /** 执行中要一项权限；调用已结束时宿主按取消答复。 */
  requestPermission: (callId: string, ask: BrowserPermissionAsk): Promise<BrowserPermissionResult> =>
    rustRequest("ftaiBrowser.requestPermission", { callId, ask }),
  /** 卡上选的授权范围，在应答这张卡的审批之前交给宿主。 */
  chooseGrant: (callId: string, grant: BrowserPermissionGrant): Promise<void> => rustRequest("ftaiBrowser.chooseGrant", { callId, grant }),
  /** 「总是允许」的站点。 */
  listSitePermissions: (): Promise<BrowserSitePermission[]> => rustRequest("ftaiBrowser.listSitePermissions"),
  /** 撤销一个站点的总是允许（访问与上传一起）。 */
  revokeSitePermission: (origin: string): Promise<void> => rustRequest("ftaiBrowser.revokeSitePermission", { origin }),
};
