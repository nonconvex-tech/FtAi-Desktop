//! 宿主协议的边界类型与错误码，同 0.12 的 `types.ts`（界面一半照旧读这些字段）。界面一半的类型由它们生成
//! （tests/typescript.rs）。

use ftai_remote::RemoteError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use ts_rs::TS;

/// 一个经执行环境核对过的 shell。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TerminalShell {
    pub path: String,
    pub args: Vec<String>,
    pub name: String,
}

/// 会话当前的目录与终端上限；保留着的终端各自用自己起进程时的目录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalEnvironment {
    /// 日志里记的当前目录，不做文件系统核对。
    pub cwd: String,
    pub max_input_bytes: usize,
    pub max_cols: u16,
    pub max_rows: u16,
    pub scrollback: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum TerminalState {
    Running,
    Exited,
    Failed,
}

/// 宿主持有的终端状态；进程退出后不会另起一个 shell 顶替。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WebTerminalInfo {
    pub id: String,
    pub title: String,
    pub shell: TerminalShell,
    /// 起进程时的工作目录；shell 里 cd 不改它。
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub state: TerminalState,
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub controller_id: Option<String>,
}

/// 同一个 id 的创建是幂等的；关掉的 id 不能再建。
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCreateRequest {
    /// shell 列表里给出的路径；不给时用执行环境的默认 shell。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub shell_path: Option<String>,
    pub id: String,
    pub cols: f64,
    pub rows: f64,
}

/// 每次接上先给完整的屏幕，再按序给输出与状态变化。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TerminalFrame {
    Snapshot {
        sequence: u64,
        screen: String,
        info: WebTerminalInfo,
    },
    Output {
        sequence: u64,
        data: String,
    },
    State {
        info: WebTerminalInfo,
    },
}

/// 一个窗口持有终端的确认（不拿屏幕也不拿输入）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TerminalRetentionFrame {
    Retained,
}

/// 终端 id 不存在或已开始回收。
pub fn unavailable(message: &str) -> RemoteError {
    RemoteError::new("terminal/unavailable", message).with_details(json!({}))
}

/// 输入或改尺寸被拒，接上的输出流不受影响。
pub fn control_unavailable(reason: &str, message: &str) -> RemoteError {
    RemoteError::new("terminal/control-unavailable", message)
        .with_details(json!({ "reason": reason }))
}

/// 请求本身不合规（id、尺寸、标题、输入长度）。
pub fn bad_request(message: impl Into<String>) -> RemoteError {
    RemoteError::new("gateway/bad-request", message).with_details(json!({}))
}

/// 终端已在这个会话里关掉，不能再建或再接。
pub fn closed_in_session() -> RemoteError {
    unavailable("Terminal was closed in this Session")
}
