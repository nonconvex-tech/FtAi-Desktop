/**
 * 统一登录的授权窗口（主进程），供需要交互式 SSO 回调的插件共用：同一窗口会话里先后完成的多项授权
 * 可以共享登录态，不必重复扫码。同一时间只有一个窗口，新一轮取代上一轮。
 *
 * 失败抛带 `auth_window_*` 错误码的 IpcError，由调用方按自己的文案翻译。
 */
import { authWindowIpc, type AuthWindowRequest } from "@shared/ipc/auth-window";
import { call } from "@/lib/ipc";

/** 在授权窗口里打开授权页，等到回调后返回回调地址的查询串。窗口标题由调用的插件按当前语言给出。 */
export function authorizeInWindow(page: AuthWindowRequest): Promise<string> {
  return call(authWindowIpc.authorize, page);
}

/** 关闭进行中的授权窗口。 */
export function cancelAuthWindow(): Promise<void> {
  return call(authWindowIpc.cancel);
}
