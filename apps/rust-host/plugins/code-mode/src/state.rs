//! 会话级跨调用中间状态存储（按 `session_id` 隔离、内存有界）。
//!
//! 每次 `exec` 都在独立的受限 worker 进程中运行，跑完即销毁；
//! 借助本模块提供的 `store`/`load`（及 `state.get/set/delete/keys/clear`），模型可以在同一会话的多次 `exec`
//! 调用间保留大块中间数据（如百文件扫描结果、分页游标、中间索引），避免把原始数据塞回对话上下文。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{Value, json};

/// 单个宿主进程最多同时保留状态的会话数（超出时淘汰最久未访问的会话）。
pub const DEFAULT_MAX_SESSIONS: usize = 64;
/// 单个会话最多保留的 key 数量。
pub const DEFAULT_MAX_ENTRIES_PER_SESSION: usize = 128;
/// 单个会话状态总字节上限（4 MiB，按序列化 JSON 字节计）。
pub const DEFAULT_MAX_BYTES_PER_SESSION: usize = 4 * 1024 * 1024;
/// 单个 key 的最大字符数。
pub const MAX_STATE_KEY_CHARS: usize = 128;

/// worker 发来的状态操作指令。
#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum StateAction {
    Get { key: String },
    Set { key: String, value_json: String },
    Delete { key: String },
    Keys,
    Clear,
}

/// 状态操作失败原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateError {
    pub code: &'static str,
    pub message: String,
}

struct SessionBucket {
    entries: HashMap<String, String>,
    total_bytes: usize,
    last_touched: u64,
}

impl SessionBucket {
    fn new(touch: u64) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            last_touched: touch,
        }
    }
}

struct StoreInner {
    sessions: HashMap<String, SessionBucket>,
    clock: u64,
}

/// 进程内按 `session_id` 隔离的有界状态存储。
#[derive(Clone)]
pub struct SessionStateStore {
    inner: Arc<Mutex<StoreInner>>,
    max_sessions: usize,
    max_entries_per_session: usize,
    max_bytes_per_session: usize,
}

impl Default for SessionStateStore {
    fn default() -> Self {
        Self::new(
            DEFAULT_MAX_SESSIONS,
            DEFAULT_MAX_ENTRIES_PER_SESSION,
            DEFAULT_MAX_BYTES_PER_SESSION,
        )
    }
}

impl SessionStateStore {
    pub fn new(
        max_sessions: usize,
        max_entries_per_session: usize,
        max_bytes_per_session: usize,
    ) -> Self {
        Self {
            inner: Arc::new(Mutex::new(StoreInner {
                sessions: HashMap::new(),
                clock: 0,
            })),
            max_sessions: max_sessions.max(1),
            max_entries_per_session: max_entries_per_session.max(1),
            max_bytes_per_session: max_bytes_per_session.max(64),
        }
    }

    /// 绑定到指定会话的轻量句柄，交给单次 `run_script_with_state` 使用。
    pub fn for_session(&self, session_id: impl Into<String>) -> SessionStateHandle {
        SessionStateHandle {
            store: self.clone(),
            session_id: session_id.into(),
        }
    }

    pub fn apply(&self, session_id: &str, action: StateAction) -> Result<Value, StateError> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clock = guard.clock.wrapping_add(1);
        let touch = guard.clock;

        match action {
            StateAction::Get { key } => {
                validate_key(&key)?;
                if let Some(bucket) = guard.sessions.get_mut(session_id) {
                    bucket.last_touched = touch;
                    if let Some(raw) = bucket.entries.get(&key) {
                        let parsed: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
                        return Ok(json!({ "found": true, "value": parsed }));
                    }
                }
                Ok(json!({ "found": false }))
            }
            StateAction::Set { key, value_json } => {
                validate_key(&key)?;
                // 校验合法 JSON，避免写入坏文本导致后续 get 解析异常
                serde_json::from_str::<Value>(&value_json).map_err(|err| StateError {
                    code: "STATE_INVALID_VALUE",
                    message: format!("state value for `{key}` must be valid JSON: {err}"),
                })?;

                if !guard.sessions.contains_key(session_id)
                    && guard.sessions.len() >= self.max_sessions
                    && let Some(oldest_id) = guard
                        .sessions
                        .iter()
                        .min_by_key(|(_, b)| b.last_touched)
                        .map(|(id, _)| id.clone())
                {
                    guard.sessions.remove(&oldest_id);
                }

                let bucket = guard
                    .sessions
                    .entry(session_id.to_owned())
                    .or_insert_with(|| SessionBucket::new(touch));
                bucket.last_touched = touch;

                let existing_bytes = bucket
                    .entries
                    .get(&key)
                    .map_or(0, |old| key.len() + old.len());
                let is_new_key = !bucket.entries.contains_key(&key);
                if is_new_key && bucket.entries.len() >= self.max_entries_per_session {
                    return Err(StateError {
                        code: "STATE_LIMIT_EXCEEDED",
                        message: format!(
                            "session state entry limit ({}) exceeded; delete unused keys first",
                            self.max_entries_per_session
                        ),
                    });
                }

                let incoming_bytes = key.len() + value_json.len();
                let next_total = bucket
                    .total_bytes
                    .saturating_sub(existing_bytes)
                    .saturating_add(incoming_bytes);
                if next_total > self.max_bytes_per_session {
                    return Err(StateError {
                        code: "STATE_LIMIT_EXCEEDED",
                        message: format!(
                            "session state size limit ({} bytes) exceeded; store a smaller summary or clear unused keys",
                            self.max_bytes_per_session
                        ),
                    });
                }

                bucket.total_bytes = next_total;
                bucket.entries.insert(key, value_json);
                Ok(Value::Bool(true))
            }
            StateAction::Delete { key } => {
                validate_key(&key)?;
                let removed = if let Some(bucket) = guard.sessions.get_mut(session_id) {
                    bucket.last_touched = touch;
                    if let Some(old) = bucket.entries.remove(&key) {
                        bucket.total_bytes =
                            bucket.total_bytes.saturating_sub(key.len() + old.len());
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                Ok(Value::Bool(removed))
            }
            StateAction::Keys => {
                let mut keys: Vec<String> = match guard.sessions.get_mut(session_id) {
                    Some(bucket) => {
                        bucket.last_touched = touch;
                        bucket.entries.keys().cloned().collect()
                    }
                    None => Vec::new(),
                };
                keys.sort();
                Ok(json!(keys))
            }
            StateAction::Clear => {
                let cleared = guard
                    .sessions
                    .remove(session_id)
                    .map_or(0, |bucket| bucket.entries.len());
                Ok(json!(cleared))
            }
        }
    }
}

/// 绑定到单会话的状态操作句柄。
#[derive(Clone)]
pub struct SessionStateHandle {
    store: SessionStateStore,
    session_id: String,
}

impl SessionStateHandle {
    pub fn apply(&self, action: StateAction) -> Result<Value, StateError> {
        self.store.apply(&self.session_id, action)
    }
}

fn validate_key(key: &str) -> Result<(), StateError> {
    if key.trim().is_empty() {
        return Err(StateError {
            code: "STATE_INVALID_KEY",
            message: "state key must be a non-empty string".to_owned(),
        });
    }
    if key.chars().count() > MAX_STATE_KEY_CHARS {
        return Err(StateError {
            code: "STATE_INVALID_KEY",
            message: format!("state key exceeds maximum length ({MAX_STATE_KEY_CHARS} chars)"),
        });
    }
    Ok(())
}
