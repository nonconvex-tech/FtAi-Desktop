//! 会话日志给 TS 插件的类型（`services!` 里 `sessions` 服务的参数与结论，0.12 的 `ctx.sessions` 与 `Session` 上的成员）。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// `sessions.prepare` 校验过的会话头字段。血缘（`parentSession`、`origin`、`delegationDepth`、`agentPreset`）由宿主拥有，不经插件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreparedSession {
    pub id: String,
    pub created_at: u64,
    pub cwd: String,
}

/// 存着的一个会话（`sessionPersistence.list`、`stat` 的一项，0.12 的 `SessionPersistenceSnapshot`）：不读日志正文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    /// 完整的会话头（v4 的首行）。
    pub header: Value,
    /// 变更令牌：日志只追加，令牌相同就是日志没变。不透明，只比相等。
    pub revision: String,
    /// 日志文件的字节数。
    pub size_bytes: u64,
}

/// `sessionPersistence.read` 读出的一段（0.12 `SessionHandle` 的 `read`，加上打开时就有的会话头与继承数）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StoredRead {
    /// 读之前取的会话快照：令牌不比读到的内容新。
    pub session: StoredSession,
    /// 分叉继承来的事件数，没有继承时为 0。
    pub inherited_event_count: u64,
    /// 下一个事件的 seq，即日志此刻的长度。
    pub next_seq: u64,
    /// 要的那一段事件（v4 的行，`sourceEventSeqs` 已展开）。
    pub events: Vec<Value>,
}

/// 会话日志里的几个位置（0.12 `Session` 的同名只读字段）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionLifecycle {
    /// 分叉继承来的事件数，没有继承时为 0。
    pub inherited_event_count: u64,
    /// 这次进内存时带来的事件数（读进来的是整份日志，分叉的是种子）；之后的事件都是这个宿主进程写的。
    pub first_live_seq: u64,
    /// 这次进内存之后产生的第一个事件：新分叉的从它自己的继承标记算，读进来的同 `firstLiveSeq`。
    pub first_lifecycle_seq: u64,
}

/// 派生消息时交给插件的一次投影（0.12 的 `SessionMessageProjection.project`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MessageProjectionCall {
    pub session_id: String,
    /// 要解释的事件（v4 的行）。
    #[ts(type = "Record<string, unknown>")]
    pub event: Value,
    /// 这个事件之前的模型可见节点（事件的 seq），按顺序。
    pub nodes: Vec<u64>,
    /// 这个事件之前的日志（v4 的行），日志原文，不含投影的改写。
    pub events: Vec<Value>,
    /// `events` 第一个事件的 seq。
    pub base_seq: u64,
    /// 之前的投影改写过的消息：节点的 seq 与改写后的消息。
    pub messages: Vec<(u64, Value)>,
}
