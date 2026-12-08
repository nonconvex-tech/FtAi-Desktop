//! 电脑操控小程序的协议。
//!
//! 传输：本用户临时目录下的 Unix socket，按行分隔的 JSON-RPC 2.0（一行一个请求或回复）。
//! 小程序与所有调用方（以后的 Rust 宿主插件、开发用的 `cu-cli`）都引用这个 crate，
//! 方法名、参数、结果、错误码与「给模型看的文字」只在这里定义一次。

mod refusal;
mod render;
mod rpc;
mod types;

pub use refusal::{BLOCKED_APPS, SELF_APPS, classify_blocked, covers, is_self_app};
pub use render::{
    SCREEN_RECORDING_HINT, render_action, render_find, render_permissions_request, render_state,
    render_state_scaled, truncate_value,
};
pub use rpc::{
    Caller, ErrorCode, ErrorData, JSONRPC_VERSION, Method, Request, Response, RpcError, rpc_code,
};
pub use types::*;

/// 协议版本。不兼容的改动才加一，`hello` 回报给调用方核对。
pub const PROTOCOL_VERSION: u32 = 1;

/// 正式版 socket 的文件名，放在 `confstr(_CS_DARWIN_USER_TEMP_DIR)` 目录下。
pub const SOCKET_FILE_NAME: &str = "ftai-cu.sock";

/// 开发版（`dev-peer` 构建）socket 的文件名，与正式版分开，两者可以同时在跑。
pub const DEV_SOCKET_FILE_NAME: &str = "ftai-cu-dev.sock";

/// 元素的值最多保留多少个字符（按 Unicode 标量计）。无依据，走查按实测调。
pub const MAX_VALUE_CHARS: usize = 200;

/// `app.state` 不给 `max_elements` 时摘要列出的元素数。无依据，走查按实测调。
pub const DEFAULT_MAX_ELEMENTS: usize = 100;

/// `app.find` 不给 `limit` 时最多返回的元素数。
pub const DEFAULT_FIND_LIMIT: usize = 20;

/// `app.hover` 不给 `dwell_ms` 时光标停留多久（毫秒）。无依据，系统提示条可能要更久，走查时调。
pub const DEFAULT_HOVER_DWELL_MS: u64 = 800;

/// `app.hover` 的 `dwell_ms` 上限（毫秒），超过报 -32602。无依据，走查时调。
pub const MAX_HOVER_DWELL_MS: u64 = 1500;

/// 截图长边默认上限（像素），与内置浏览器的截图一致。
pub const DEFAULT_MAX_EDGE: u32 = 1568;

/// 一行请求最多多少字节（不含结尾的换行）。超过的回 -32600（`id` 为 null）并断开这个连接，
/// 防止对端发一行永不结束的数据把小程序的内存撑满。1 MiB，无依据。
pub const MAX_LINE_BYTES: usize = 1 << 20;

/// 把 socket 路径确定性地映射成 Windows Named Pipe 名称（`\\.\pipe\ftai-cu-<hash>`）。
///
/// 小程序服务端、宿主插件与 `cu-cli` 共用同一份规则：
/// - 已经以 `\\.\pipe\` 开头的路径原样返回；
/// - 其余路径按规范化小写 UTF-8 做 FNV-1a 64 位哈希，既支持默认路径（正式/开发版自动分开），
///   也支持测试经 `--socket <临时文件路径>` 指定独立实例，同时保留磁盘路径供锁文件与截图目录派生。
pub fn windows_pipe_name(socket_path: &std::path::Path) -> String {
    let raw = socket_path.to_string_lossy();
    if raw.starts_with(r"\\.\pipe\") || raw.starts_with("//./pipe/") {
        return raw.replace('/', "\\");
    }
    let normalized = raw.replace('/', "\\").to_lowercase();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normalized.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!(r"\\.\pipe\ftai-cu-{hash:016x}")
}
