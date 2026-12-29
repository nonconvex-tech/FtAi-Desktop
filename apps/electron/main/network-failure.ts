/** 主进程自己发的请求失败时按原因分类：看错误里带的 Chromium（`net::ERR_*`）与 Node（`E*`）的错误码。 */
import type { ErrorCategory } from "@shared/errors";

const OFFLINE =
  /\b(ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_(?:REFUSED|RESET|CLOSED|ABORTED|FAILED)|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH)\b/;
const TIMEOUT = /\b(ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT|ESOCKETTIMEDOUT)\b/;
const TLS =
  /\b(ERR_CERT_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_[A-Z_]+|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_[A-Z_]+)\b/;

/** 错误码与说明拼在一起给进来；不是网络原因时为 undefined。先看证书：它的说明里可能带着别的错误码。 */
export function networkFailure(text: string): Extract<ErrorCategory, "offline" | "timeout" | "tls_untrusted"> | undefined {
  if (TLS.test(text)) return "tls_untrusted";
  if (TIMEOUT.test(text)) return "timeout";
  return OFFLINE.test(text) ? "offline" : undefined;
}

/** 错误码（有的话）与说明。 */
export function failureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? `${code} ${message}` : message;
}
