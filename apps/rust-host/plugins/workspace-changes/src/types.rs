//! 每轮改动的记录（写进会话日志）与两侧内容的读取结果，同 0.12 的 `types.ts`（界面与宿主共用这些字段）。
//!
//! 摘要连同读取两侧内容所需的位置写进日志，用 `plugin:` 记录（ignorable，模型看不到，旧版本的读取方可以跳过）。界面的
//! 类型由这里生成（tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 记录的事件类型。
pub const WORKSPACE_CHANGES_RECORD: &str = "plugin:ftai/workspace-changes";

/// 一侧内容在哪里：轮次开始或结束时的快照树、文件工具改动前后的整文件副本，或者这一侧没有文件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorkspaceContentSource {
    Absent,
    /// 超过 `maxFileBytes` 的副本没有保存。
    Oversized,
    /// 内容没有保存下来（导入的旧版记录还原不出这一侧）：读取时按读不出处理，界面显示对比不可用。
    Unavailable,
    /// 会话存储里按内容 SHA-1 命名的副本。
    Capture {
        id: String,
        binary: bool,
    },
    /// 快照树里的路径（相对仓库根、斜杠分隔）；大小与内容在读取时从 git 取。
    Snapshot {
        tree: String,
        path: String,
    },
}

/// 文件在这一轮里的变化。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

/// 一轮里改动的一个文件（记录的 `files` 的一项）。字段与顺序同 0.12 的 `changedFile`：`binary`、`oversized` 只在为真时写。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangedFile {
    /// 在工作目录内为相对路径，否则为绝对路径。
    pub path: String,
    /// 排序键与标签：工作目录内的相对路径、仓库内工作目录之上的 `../` 路径、家目录下的 `~` 路径，其余为绝对路径。
    /// 始终用斜杠分隔。
    pub display: String,
    pub status: WorkspaceChangeStatus,
    /// 改名前的路径，规则同 `path`。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub old_path: Option<String>,
    /// 新增行数；二进制或超限的文件为 0。
    pub added: u64,
    /// 删除行数；二进制或超限的文件为 0。
    pub deleted: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub binary: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub oversized: bool,
    /// 轮次开始时的内容。
    pub before: WorkspaceContentSource,
    /// 轮次结束时的内容。
    pub after: WorkspaceContentSource,
}

/// 记录里读取用到的一个文件的字段（其余由界面按自己的需要读）。
#[derive(Debug, Clone, Deserialize)]
pub struct RecordedFile {
    #[serde(default)]
    pub binary: Option<bool>,
    pub before: WorkspaceContentSource,
    pub after: WorkspaceContentSource,
}

/// 两侧内容所在的存储：快照与副本属于记录它的会话（分叉出的会话复制了这条记录，仍从原会话的存储读）；
/// `objects` 是仓库自己的对象库，快照引用的已提交内容从那里读，没有快照时不写。
#[derive(Debug, Clone, Deserialize)]
pub struct RecordStore {
    pub session: String,
    #[serde(default)]
    pub objects: Option<String>,
}

/// 记录里读取用到的字段。
#[derive(Debug, Clone, Deserialize)]
pub struct RecordedChanges {
    pub files: Vec<serde_json::Value>,
    pub store: RecordStore,
}

/// 读取一个文件两侧内容的参数。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContentsParams {
    /// 查看的会话。
    pub session_id: String,
    /// 记录在这个会话日志里的序号。
    pub seq: u64,
    /// 文件在记录的 `files` 里的下标。
    pub index: i64,
}

/// 一侧的内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorkspaceFileSide {
    Absent,
    Text { text: String },
    Binary,
    Oversized,
}

/// 一个文件轮次开始与结束时的内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct WorkspaceFileContents {
    pub before: WorkspaceFileSide,
    pub after: WorkspaceFileSide,
}
