/**
 * 失败的分类：同一套类别决定要不要上报、能不能用旧数据顶上、界面给哪几个操作。类型由 Rust 宿主生成（types.ts），规则与它的
 * `crates/remote/src/failure.rs` 一致，两边共用 `policy-cases.json` 核对。
 *
 * 分类放在各自错误的 `details` 里（IPC 的 `IpcError` 与宿主协议的错误都有这个字段），错误码与线上格式不变。
 */
import { IpcError } from "../ipc/result";
import type { AppError, Diagnostic, ErrorCategory, UserAction } from "./types";

export type { AppError, Diagnostic, ErrorCategory, UserAction } from "./types";
export { redact, redactEvent } from "./redact";

/** `lifeline_or_sampled`：生命线（安装更新、启动、登录与凭据、退出重开）上的都报，其余抽样。 */
export type Reporting = "never" | "lifeline_or_sampled" | "always";

const REPORTING: Record<ErrorCategory, Reporting> = {
  // 用户自己取消、断网与登录失效都是正常结论
  user_cancelled: "never",
  offline: "never",
  auth_rejected: "never",
  timeout: "lifeline_or_sampled",
  server: "lifeline_or_sampled",
  tls_untrusted: "always",
  os_unavailable: "always",
  storage: "always",
  security_violation: "always",
  incompatible: "always",
  engine: "always",
  unknown: "always",
};

export function reportingOf(category: ErrorCategory): Reporting {
  return REPORTING[category];
}

/** 能不能用最近一次有效的数据顶上。登录被拒与安全校验失败不能，否则等于绕过了校验。 */
export function mayDegrade(category: ErrorCategory): boolean {
  return category !== "auth_rejected" && category !== "security_violation";
}

/** 分了类的预期失败。`cause` 是底层抛的错误，留着让上报处认出两处抛出的是同一件事。 */
export function classifiedError<C extends string>(
  code: C,
  category: ErrorCategory,
  userAction: readonly UserAction[],
  options: { message?: string; cause?: unknown; diagnostic?: Pick<Diagnostic, "osStatus" | "httpStatus" | "cause"> } = {},
): IpcError<C> {
  return new IpcError(code, {
    message: options.message,
    details: { category, userAction, diagnostic: options.diagnostic ?? {} },
    cause: options.cause,
  });
}

/** 从错误的 `details` 里取出分类；没分类的（普通业务失败）为 undefined。`diagnostic` 离开边界之前可能还不完整。 */
export function readAppError(
  code: string,
  details: unknown,
): (Omit<AppError, "diagnostic"> & { diagnostic: Partial<Diagnostic> }) | undefined {
  if (!details || typeof details !== "object") return undefined;
  const { category, userAction, diagnostic } = details as Record<string, unknown>;
  if (typeof category !== "string" || !Object.prototype.hasOwnProperty.call(REPORTING, category)) return undefined;
  return {
    category: category as ErrorCategory,
    code,
    userAction: Array.isArray(userAction) ? (userAction as UserAction[]) : [],
    diagnostic: diagnostic && typeof diagnostic === "object" ? (diagnostic as Partial<Diagnostic>) : {},
  };
}
