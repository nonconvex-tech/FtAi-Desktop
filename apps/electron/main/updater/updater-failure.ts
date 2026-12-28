/**
 * 更新库的失败按原因分类。库给的错误码与说明有三种来源：Chromium 网络栈（`net::ERR_*`，在说明里）、Node（`E*`，在 `code` 里）、
 * 库自己的（`ERR_UPDATER_*`、`HTTP_ERROR_<状态码>`）。
 */
import { classifiedError } from "@shared/errors";
import { IpcError } from "@shared/ipc/result";

const OFFLINE =
  /\b(ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_(?:REFUSED|RESET|CLOSED|ABORTED|FAILED)|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH)\b/;
const TIMEOUT = /\b(ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT|ESOCKETTIMEDOUT)\b/;
const TLS =
  /\b(ERR_CERT_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_[A-Z_]+|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_[A-Z_]+)\b/;
const STORAGE = /\b(ENOSPC|EACCES|EPERM|EROFS|EBUSY|EIO|EDQUOT)\b/;
/** 签名或校验和不对：安装包不可信，必须拒绝。macOS 的签名检查由系统做，只给一句说明。 */
const UNTRUSTED_PACKAGE = /\b(ERR_UPDATER_INVALID_SIGNATURE|ERR_CHECKSUM_MISMATCH|ERR_UPDATER_NO_CHECKSUM)\b|code signature|code object is not signed/i;
/** 更新源给的清单或文件不对。 */
const FEED = /\bERR_UPDATER_[A-Z_]+\b/;

export function updaterFailure(error: unknown): IpcError {
  if (error instanceof IpcError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const text = typeof code === "string" ? `${code} ${message}` : message;
  const options = { message, cause: error };

  // 先看安全校验：它的说明里可能带着别的错误码，不能被当成别的原因放过
  if (UNTRUSTED_PACKAGE.test(text)) return classifiedError("updater/untrusted-package", "security_violation", ["check_update", "send_feedback"], options);
  if (TLS.test(text)) return classifiedError("updater/tls-untrusted", "tls_untrusted", ["retry"], options);
  if (TIMEOUT.test(text)) return classifiedError("updater/timeout", "timeout", ["retry"], options);
  if (OFFLINE.test(text)) return classifiedError("updater/offline", "offline", ["retry"], options);
  const status = /\bHTTP_ERROR_(\d{3})\b/.exec(text)?.[1];
  if (status) return classifiedError("updater/server", "server", ["retry"], { ...options, diagnostic: { httpStatus: Number(status) } });
  if (STORAGE.test(text)) return classifiedError("updater/storage", "storage", ["retry", "restart_app"], options);
  if (FEED.test(text)) return classifiedError("updater/invalid-feed", "server", ["retry", "send_feedback"], options);
  return classifiedError("updater/unknown", "unknown", ["retry", "export_diagnostics"], options);
}
