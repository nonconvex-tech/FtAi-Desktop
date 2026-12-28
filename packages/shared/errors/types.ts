// 由 Rust 宿主 ftai-ext 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-ext --test typescript

export type ErrorCategory = "user_cancelled" | "offline" | "timeout" | "tls_untrusted" | "server" | "auth_rejected" | "os_unavailable" | "storage" | "security_violation" | "incompatible" | "engine" | "unknown";

/**
 * 界面只能给出这些后续操作。没有「打开某个系统工具」一类的值：恢复不了的故障不交给用户去排查。
 */
export type UserAction = "retry" | "sign_in" | "wait_or_abort" | "continue_in_memory" | "check_update" | "export_diagnostics" | "send_feedback" | "restart_app";

/**
 * 可展开的诊断区里显示的，也随上报带走；`cause` 已去掉个人信息（[`redact`]）。
 */
export type Diagnostic = { operation: string, osStatus?: number, httpStatus?: number, cause?: string, 
/**
 * 用户反馈时对得上日志与上报的一条。
 */
traceId: string, };

/**
 * 分了类的失败。`code` 是稳定错误码，写成 `<域>/<原因>`，按真实根因区分。
 */
export type AppError = { category: ErrorCategory, code: string, userAction: Array<UserAction>, diagnostic: Diagnostic, };
