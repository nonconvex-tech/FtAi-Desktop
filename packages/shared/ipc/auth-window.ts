import { defineInvoke, type IpcContractGroup } from "./contract";

/** 授权页、回调前缀与窗口标题。授权页与回调前缀来自宿主插件，标题由调用的插件按当前语言给出（替代授权页自己的标题）。 */
export interface AuthWindowRequest {
  authorizeUrl: string;
  callbackPrefix: string;
  title: string;
}

/**
 * 统一登录的授权窗口，供需要交互式 SSO 回调的插件共用：主进程开一个沙箱窗口加载授权页，截获跳往回调前缀的导航并
 * 返回其查询串，不让回调页真正加载（否则 code 会被上游前端先行消费）。用 code 换凭据由宿主完成，主进程不经手任何凭据。
 *
 * 两项授权背后是同一个 SSO，窗口共用同一份 cookie：先完成的一项留下登录会话，后一项不必再扫码。同一时间只有一个窗口，
 * 新一轮取代上一轮。
 *
 * 失败的错误码：`auth_window_cancelled`（用户关窗或被新一轮取代）、`auth_window_timeout`、`auth_window_failed`。
 */
export const authWindowIpc = {
  /** 打开授权窗口，等到回调后返回回调地址的查询串（含开头的 `?`）。 */
  authorize: defineInvoke<AuthWindowRequest, string>("auth_window_authorize"),
  /** 关闭进行中的授权窗口；没有时什么也不做。 */
  cancel: defineInvoke<void, void>("auth_window_cancel"),
} as const satisfies IpcContractGroup;
