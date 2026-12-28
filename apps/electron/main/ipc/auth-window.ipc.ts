/**
 * 公司统一登录的授权窗口（契约见 packages/shared/ipc/auth-window.ts）。
 *
 * 授权页是宿主给的公网 SSO 页，在独立的沙箱窗口里加载；页面最终会跳往约定的回调前缀，
 * 这里截获这次导航、阻止它加载（否则 code 会被上游前端先行消费），把查询串交回界面，
 * 再由宿主插件拿 code 去换凭据。主进程只管窗口，不经手凭据与登录令牌。
 *
 * 窗口用默认会话，两项授权共用 SSO 的登录 cookie，后一项不必再扫码。
 */
import { BrowserWindow } from "electron";
import { classifiedError, type ErrorCategory } from "@shared/errors";
import { authWindowIpc } from "@shared/ipc/auth-window";
import { handle } from "./handle";

/** 比服务端授权 state 的 10 分钟有效期略短，留出换凭据的时间。 */
const AUTHORIZE_TIMEOUT_MS = 9 * 60 * 1000;

type AuthWindowFailure = "auth_window_cancelled" | "auth_window_timeout" | "auth_window_failed";

const FAILURE_CATEGORY: Record<AuthWindowFailure, ErrorCategory> = {
  auth_window_cancelled: "user_cancelled",
  auth_window_timeout: "timeout",
  // 授权页打不开：网络、证书、对方服务都有可能，这里分不出来
  auth_window_failed: "unknown",
};

interface PendingAuthorization {
  window: BrowserWindow;
  /** 以错误码结束等待（取消、超时、开窗失败）。 */
  fail: (code: AuthWindowFailure) => void;
}

let pending: PendingAuthorization | null = null;

function cancelPending(): void {
  const current = pending;
  pending = null;
  if (!current) return;
  current.fail("auth_window_cancelled");
  if (!current.window.isDestroyed()) current.window.destroy();
}

function authorize({ authorizeUrl, callbackPrefix, title }: { authorizeUrl: string; callbackPrefix: string; title: string }): Promise<string> {
  // 新一轮取代上一轮：旧窗口关闭，旧的等待以取消结束
  cancelPending();
  // 先不显示：SSO 已有登录会话时授权页直接跳往回调，窗口在画出第一帧前就关掉，用户看不到一闪而过的空窗口；
  // 要扫码时页面画出来才显示。
  const window = new BrowserWindow({
    title,
    width: 520,
    height: 720,
    useContentSize: true,
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
  });
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pending?.window === window) pending = null;
      finish();
    };
    const fail = (code: AuthWindowFailure) => settle(() => reject(classifiedError(code, FAILURE_CATEGORY[code], ["retry"])));
    const timer = setTimeout(() => {
      fail("auth_window_timeout");
      if (!window.isDestroyed()) window.destroy();
    }, AUTHORIZE_TIMEOUT_MS);
    pending = { window, fail };

    const intercept = (event: Electron.Event, targetUrl: string) => {
      if (!targetUrl.startsWith(callbackPrefix)) return;
      event.preventDefault();
      let query = "";
      try {
        query = new URL(targetUrl).search;
      } catch {
        // 解析失败按空查询串交回，由宿主判为未完成授权
      }
      settle(() => resolve(query));
      setImmediate(() => { if (!window.isDestroyed()) window.destroy(); });
    };
    window.webContents.on("will-navigate", intercept);
    window.webContents.on("will-redirect", intercept);
    // 标题固定为调用的插件给的说明，不随授权页的 <title> 变成各家登录页的名字
    window.on("page-title-updated", (event) => event.preventDefault());
    window.once("ready-to-show", () => { if (!settled) window.show(); });
    window.on("closed", () => fail("auth_window_cancelled"));

    window.loadURL(authorizeUrl).catch(() => {
      // 截获回调时 loadURL 也以中止告终，那时已经 resolve，这里不再改结局
      fail("auth_window_failed");
      if (!window.isDestroyed()) window.destroy();
    });
  });
}

export function registerAuthWindowIpc(): void {
  handle(authWindowIpc.authorize, authorize);
  handle(authWindowIpc.cancel, () => { cancelPending(); });
}
