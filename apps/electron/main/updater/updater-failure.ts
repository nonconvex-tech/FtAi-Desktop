/**
 * 更新库的失败按原因分类。库给的错误码与说明有三种来源：Chromium 网络栈（`net::ERR_*`，在说明里）、Node（`E*`，在 `code` 里）、
 * 库自己的（`ERR_UPDATER_*`、`HTTP_ERROR_<状态码>`）。
 */
import { classifiedError, readAppError, redact, type ErrorCategory } from "@shared/errors";
import type { LifelineUpdate, LifelineUpdateFailure } from "@shared/ipc/lifeline";
import { IpcError } from "@shared/ipc/result";
import { failureText, networkFailure } from "../network-failure";

const STORAGE = /\b(ENOSPC|EACCES|EPERM|EROFS|EBUSY|EIO|EDQUOT)\b/;
/** 签名或校验和不对：安装包不可信，必须拒绝。macOS 的签名检查由系统做，只给一句说明。 */
const UNTRUSTED_PACKAGE = /\b(ERR_UPDATER_INVALID_SIGNATURE|ERR_CHECKSUM_MISMATCH|ERR_UPDATER_NO_CHECKSUM)\b|code signature|code object is not signed/i;
/** 更新源给的清单或文件不对。 */
const FEED = /\bERR_UPDATER_[A-Z_]+\b/;

export function updaterFailure(error: unknown): IpcError {
  if (error instanceof IpcError) return error;
  const text = failureText(error);
  const options = { message: error instanceof Error ? error.message : String(error), cause: error };

  // 先看安全校验：它的说明里可能带着别的错误码，不能被当成别的原因放过
  if (UNTRUSTED_PACKAGE.test(text)) return classifiedError("updater/untrusted-package", "security_violation", ["check_update", "send_feedback"], options);
  const network = networkFailure(text);
  if (network) return classifiedError(`updater/${network === "tls_untrusted" ? "tls-untrusted" : network}`, network, ["retry"], options);
  const status = /\bHTTP_ERROR_(\d{3})\b/.exec(text)?.[1];
  if (status) return classifiedError("updater/server", "server", ["retry"], { ...options, diagnostic: { httpStatus: Number(status) } });
  if (STORAGE.test(text)) return classifiedError("updater/storage", "storage", ["retry", "restart_app"], options);
  if (FEED.test(text)) return classifiedError("updater/invalid-feed", "server", ["retry", "send_feedback"], options);
  return classifiedError("updater/unknown", "unknown", ["retry", "export_diagnostics"], options);
}

const DISK_FULL = /\b(ENOSPC|EDQUOT)\b/;

/** 生命线页怎样说明一次更新失败：按 {@link updaterFailure} 的分类，另把磁盘满从写不进去里分出来，这时用户知道该做什么。 */
export function lifelineFailure(failure: IpcError): Extract<LifelineUpdate, { state: "failed" }> {
  const text = failureText(failure.cause ?? failure);
  return { state: "failed", reason: reasonOf(readAppError(failure.code, failure.details)?.category, text), detail: redact(text) };
}

function reasonOf(category: ErrorCategory | undefined, text: string): LifelineUpdateFailure {
  switch (category) {
    case "offline":
    case "timeout":
      return "offline";
    case "tls_untrusted":
      return "tls";
    case "server":
      return "server";
    case "storage":
      return DISK_FULL.test(text) ? "diskFull" : "storage";
    case "security_violation":
      return "untrusted";
    default:
      return "unknown";
  }
}
