//! 一个旧会话的消息，与旧界面打开这个会话时显示的一致（同 0.12 导入器的 `session-history.ts`，即旧界面 `session-messages.ts` 的
//! `loadHistoryForSession`、`restoreTurnChangeSummaries`、`migrateWorktreeFailureMessage` 与 `chat.service.desktop.ts` 的
//! `loadHistory` 的编排，换成从旧数据直接读）。
//!
//! 旧界面的规则：界面缓存可用就直接显示缓存；否则读 thread（rollout 回放），还原成消息再与缓存合并、补上每轮改动；thread 读不出时
//! 退回缓存；两样都没有是空会话。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::interruption::reconcile_stale_messages;
use super::js::{coalesce, date_parse, number_of, str_of, trim, truthy};
use super::message_merge::merge_with_cache;
use super::path_uri::{PathConvention, resolve_native};
use super::rollout::{
    RolloutEvent, RolloutItem, RolloutItemBody, parse_rollout, rollout_session_cwd,
};
use super::session_list::read_deleted_sources;
use super::thread_history::{Turn, build_turns_from_rollout_items};
use super::turn_changes::{
    build_turn_change_summary, file_changes_from_unified_diff, merge_file_change_history,
    normalize_turn_change_summary,
};
use super::turn_messages::{TurnMessageOptions, messages_from_turns};
use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

/// 每轮改动记录（相对 `FTAI_HOME`）。
pub const LOCAL_CHANGES_PATH: &str = "desktop/local-changes.json";

/// 一个 thread 的 rollout，即 `thread/read` 读到的内容。
#[derive(Debug, Clone)]
pub struct LegacyThread {
    pub items: Vec<RolloutItem>,
    /// `thread.cwd`：rollout 开头的会话元数据里的工作目录。
    pub cwd: String,
}

#[derive(Debug, Clone)]
pub struct HistorySources {
    /// 界面缓存（`desktop/session-messages/<id>.json`）；没有或读不出时为 None。
    pub cache: Option<Vec<Value>>,
    /// 会话绑定的 thread；没有 rollout、或 rollout 读不出 thread 时为 None。
    pub thread: Option<LegacyThread>,
    /// `desktop/local-changes.json` 的全部记录。
    pub local_changes: Arc<Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SessionHistory {
    /// `cache`、`thread` 或 `empty`。
    pub source: &'static str,
    pub messages: Vec<Value>,
    /// 会话的工作目录：读了 thread 时旧界面改用 thread 的。
    pub cwd: Option<Value>,
    /// 上一版 worktree 创建失败留下的原请求迁成了这条用户消息；旧界面随后清空会话的草稿。
    pub worktree_request_message_id: Option<String>,
}

impl SessionHistory {
    /// 同 0.12 写出的形状（核对样本用）。
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("source".into(), json!(self.source));
        object.insert("messages".into(), Value::Array(self.messages.clone()));
        if let Some(cwd) = &self.cwd {
            object.insert("cwd".into(), cwd.clone());
        }
        if let Some(id) = &self.worktree_request_message_id {
            object.insert("worktreeRequestMessageId".into(), json!(id));
        }
        Value::Object(object)
    }
}

fn messages_of(value: &Value, key: &str) -> Vec<Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// 旧界面直接显示缓存的条件：没有卡在生成中的回复、不需要从 rollout 补行情卡片快照，且会话没绑 thread 或已有工作目录
/// （老数据缓存了消息却没有 cwd 时读一次 thread 补上）。
pub fn cache_usable(session: &Value, cache: &[Value]) -> bool {
    let assistant = |message: &&Value| str_of(message, "role") == Some("assistant");
    let stale_stream = cache
        .iter()
        .filter(assistant)
        .any(|message| matches!(str_of(message, "status"), Some("streaming" | "sending")));
    let needs_snapshots = cache.iter().filter(assistant).any(|message| {
        message
            .get("stockCardSnapshotVersion")
            .and_then(Value::as_f64)
            == Some(1.0)
            && str_of(message, "content").is_some_and(|content| content.contains("```stock-card"))
            && messages_of(message, "stockCardSnapshots").is_empty()
    });
    !stale_stream
        && !needs_snapshots
        && (!truthy(session.get("threadId")) || truthy(session.get("cwd")))
}

/// thread/read 读的是没加载的会话：仍是进行中的轮次一律记为中断（`set_thread_status_and_interrupt_stale_turns`）。
fn interrupt_stale_turns(mut turns: Vec<Turn>) -> Vec<Turn> {
    for turn in &mut turns {
        if turn.status == "inProgress" {
            turn.status = "interrupted";
        }
    }
    turns
}

/// 打开这一轮的那行 rollout 的时间：隐式轮次的 id 是它在留下来的项里的序号，显式轮次是它的开始事件。
fn turn_opened_at(items: &[RolloutItem], turn: &Turn) -> Option<f64> {
    let implicit = turn
        .id
        .strip_prefix("rollout-")
        .filter(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()));
    let opener = match implicit {
        Some(digits) => digits.parse::<usize>().ok().and_then(|index| items.get(index)),
        None => items.iter().find(|item| {
            matches!(&item.body, RolloutItemBody::Event(event)
                if matches!(event.as_ref(), RolloutEvent::TaskStarted(started) if started.turn_id == turn.id))
        }),
    };
    opener.and_then(|item| date_parse(&item.timestamp))
}

/// Windows 上 thread 的工作目录去掉 `\\?\` 前缀（`normalize_for_native_workdir` 用的 dunce）：只在去掉后仍指向同一位置时去，即盘符或
/// UNC 路径、没有 `.` 与 `..`、没有保留名与非法字符、不超过 260 个字符。
fn native_workdir(path: &str, native: PathConvention) -> String {
    if native != PathConvention::Windows || !path.starts_with("\\\\?\\") {
        return path.to_owned();
    }
    let rest = &path[4..];
    let unc = rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC\\");
    let simplified = if unc {
        format!("\\\\{}", &rest[4..])
    } else {
        rest.to_owned()
    };
    let drive = rest.len() >= 3
        && rest.as_bytes()[0].is_ascii_alphabetic()
        && rest.as_bytes()[1] == b':'
        && rest.as_bytes()[2] == b'\\';
    if !unc && !drive {
        return path.to_owned();
    }
    let tail = if unc { &rest[4..] } else { &rest[3..] };
    let reserved = |part: &str| {
        let stem = part.split('.').next().unwrap_or("").to_ascii_lowercase();
        matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
            || ((stem.starts_with("com") || stem.starts_with("lpt"))
                && stem.len() == 4
                && stem.as_bytes()[3].is_ascii_digit())
    };
    let safe = simplified.chars().map(char::len_utf16).sum::<usize>() < 260
        && tail
            .split('\\')
            .filter(|part| !part.is_empty())
            .all(|part| {
                part != "."
                    && part != ".."
                    && !part
                        .chars()
                        .any(|c| "<>:\"/|?*".contains(c) || (c as u32) < 0x20)
                    && !part.ends_with(['.', ' '])
                    && !reserved(part)
            });
    if safe { simplified } else { path.to_owned() }
}

/// 旧版比较工作目录前先解析符号链接；导入器不碰旧数据之外的文件，只做字面上的规范化。
fn same_workspace(a: &str, b: &str) -> bool {
    !trim(a).is_empty() && !trim(b).is_empty() && resolve_native(a) == resolve_native(b)
}

fn turn_id_of(message: &Value) -> Option<String> {
    message
        .get("turnId")
        .filter(|value| truthy(Some(value)))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// 补上每轮的改动摘要：先用缓存里同一轮的摘要、行情卡片快照与提示词摘要，再用 `local-changes.json` 里这一轮的记录重建（可用的聚合
/// diff 优先，否则合并已完成的逐文件记录）。只在读 thread 的路上做，所以都按 thread 认领（旧版按会话 id 认领的分支到不了）。
fn restore_turn_changes(
    thread_id: &str,
    cwd: Option<&str>,
    messages: &mut [Value],
    sources: &HistorySources,
) {
    let cache: &[Value] = sources.cache.as_deref().unwrap_or(&[]);
    let mut cached_changes: HashMap<String, Option<Value>> = HashMap::new();
    let mut cached_snapshots: HashMap<String, Option<Value>> = HashMap::new();
    let mut cached_digests: HashMap<String, Value> = HashMap::new();
    for message in cache {
        if let Some(turn) = turn_id_of(message) {
            let changes = message.get("turnChanges");
            if changes.and_then(|changes| str_of(changes, "threadId")) == Some(thread_id) {
                cached_changes.insert(turn.clone(), normalize_turn_change_summary(changes));
            }
            if message
                .get("stockCardSnapshotVersion")
                .and_then(Value::as_f64)
                == Some(1.0)
            {
                cached_snapshots.insert(turn, message.get("stockCardSnapshots").cloned());
            }
        }
        // 提示词摘要只在缓存里；用户消息按原文认领，原文一样摘要就仍然适用
        if str_of(message, "role") == Some("user")
            && truthy(message.get("promptDigest"))
            && let Some(content) = str_of(message, "content")
        {
            cached_digests.insert(content.to_owned(), message["promptDigest"].clone());
        }
    }
    for message in messages.iter_mut() {
        let turn = turn_id_of(message);
        let digest = (str_of(message, "role") == Some("user")
            && !truthy(message.get("promptDigest")))
        .then(|| {
            str_of(message, "content").and_then(|content| cached_digests.get(content).cloned())
        })
        .flatten();
        let Some(object) = message.as_object_mut() else {
            continue;
        };
        if let Some(turn) = &turn {
            if let Some(changes) = cached_changes.get(turn) {
                super::js::set(object, "turnChanges", changes.clone());
            }
            if let Some(snapshots) = cached_snapshots.get(turn) {
                object.insert("stockCardSnapshotVersion".into(), json!(1));
                if object.get("stockCardSnapshots").is_none_or(Value::is_null) {
                    super::js::set(object, "stockCardSnapshots", snapshots.clone());
                }
            }
        }
        if let Some(digest) = digest.filter(|digest| truthy(Some(digest))) {
            object.insert("promptDigest".into(), digest);
        }
    }

    let Some(cwd) = cwd.filter(|cwd| !cwd.is_empty()) else {
        return;
    };
    // 按创建时间倒序（与旧版的查询一致），同一轮里第一条带聚合 diff 的就是最新的
    let created = |record: &Value| {
        number_of(record, "createdAt")
            .filter(|value| *value != 0.0 && !value.is_nan())
            .unwrap_or(0.0)
    };
    let mut records: Vec<&Value> = sources
        .local_changes
        .iter()
        .filter(|record| {
            turn_id_of(record).is_some()
                && str_of(record, "threadId") == Some(thread_id)
                && same_workspace(str_of(record, "cwd").unwrap_or(""), cwd)
        })
        .collect();
    records.sort_by(|a, b| {
        created(b)
            .partial_cmp(&created(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    for message in messages.iter_mut() {
        let Some(turn) = turn_id_of(message) else {
            continue;
        };
        let turn_records: Vec<&Value> = records
            .iter()
            .copied()
            .filter(|record| str_of(record, "turnId") == Some(turn.as_str()))
            .collect();
        let aggregate = turn_records
            .iter()
            .copied()
            .find(|record| record.get("unifiedDiff").is_some());
        let diff_valid = aggregate
            .and_then(|record| record.get("diffValid"))
            .and_then(Value::as_bool);
        let aggregate_diff = aggregate.and_then(|record| str_of(record, "unifiedDiff"));
        let object = message.as_object_mut().expect("messages are objects");
        if diff_valid != Some(false)
            && let Some(diff) = aggregate_diff.filter(|diff| !trim(diff).is_empty())
        {
            let summary = build_turn_change_summary(
                thread_id,
                &turn,
                aggregate.and_then(|record| str_of(record, "cwd")),
                Some(diff),
                Some(true),
                &[],
            );
            super::js::set(object, "turnChanges", summary);
            continue;
        }
        let mut changes: Vec<Value> = Vec::new();
        if diff_valid == Some(false)
            && let Some(diff) = aggregate_diff.filter(|diff| !diff.is_empty())
        {
            changes = merge_file_change_history(&changes, &file_changes_from_unified_diff(diff));
        }
        // 失败与被拒的改动没有落盘，不算
        for record in turn_records.iter().rev() {
            if str_of(record, "status") == Some("completed") {
                let record_changes = record
                    .get("changes")
                    .and_then(Value::as_array)
                    .map_or(&[][..], Vec::as_slice);
                changes = merge_file_change_history(&changes, record_changes);
            }
        }
        if !changes.is_empty() {
            let record_cwd = turn_records.first().and_then(|record| record.get("cwd"));
            let summary_cwd = match record_cwd {
                Some(value) if !value.is_null() => value.as_str(),
                _ => Some(cwd),
            };
            let summary =
                build_turn_change_summary(thread_id, &turn, summary_cwd, None, None, &changes);
            super::js::set(object, "turnChanges", summary);
        }
    }
}

/// 读 thread 的那条路：回放、还原成消息、与缓存合并、补每轮改动。回放不出任何消息时为 None（旧界面随后退回缓存）。样本核对也用
/// 它：缓存可用的会话同样走一遍，结果应当与缓存一致。
pub fn history_from_thread(
    session: &Value,
    sources: &HistorySources,
    native: PathConvention,
) -> Option<SessionHistory> {
    let thread = sources.thread.as_ref()?;
    let thread_id = session
        .get("threadId")
        .filter(|value| truthy(Some(value)))
        .and_then(Value::as_str)?;
    let turns = interrupt_stale_turns(build_turns_from_rollout_items(&thread.items, native));
    let workdir = native_workdir(&thread.cwd, native);
    let cwd: Option<Value> = if workdir.is_empty() {
        session.get("cwd").cloned()
    } else {
        Some(json!(workdir))
    };
    let session_created = number_of(session, "createdAt").unwrap_or(f64::NAN);
    let fallback = |turn: &Turn| turn_opened_at(&thread.items, turn).unwrap_or(session_created);
    let session_id = str_of(session, "id").unwrap_or("");
    let backend = messages_from_turns(
        &turns,
        &TurnMessageOptions {
            session_id,
            cwd: cwd.as_ref().and_then(Value::as_str),
            fallback_started_at: &fallback,
        },
    );
    if backend.is_empty() {
        return None;
    }
    let mut messages = merge_with_cache(&backend, sources.cache.as_deref());
    restore_turn_changes(
        thread_id,
        cwd.as_ref().and_then(Value::as_str),
        &mut messages,
        sources,
    );
    reconcile_stale_messages(&mut messages);
    Some(SessionHistory {
        source: "thread",
        messages,
        cwd,
        worktree_request_message_id: None,
    })
}

/// 上一版 worktree 创建失败时原请求留在只读草稿里：迁成失败提示之前的一条用户消息（旧版用随机 id，这里由会话 id 派生）。
fn migrate_worktree_request(session: &Value, messages: &mut Vec<Value>) -> Option<String> {
    let failure = session
        .get("worktreeCreationFailure")
        .filter(|value| value.is_object())?;
    let request = failure.get("request").filter(|value| !value.is_null())?;
    if let Some(user_message_id) = request
        .get("userMessageId")
        .filter(|value| truthy(Some(value)))
        && messages
            .iter()
            .any(|message| message.get("id") == Some(user_message_id))
    {
        return None;
    }
    let id = format!("m-worktree-request-{}", str_of(session, "id").unwrap_or(""));
    let mut message = Map::new();
    message.insert("id".into(), json!(id));
    message.insert("clientUserMessageId".into(), json!(id));
    message.insert(
        "sessionId".into(),
        session.get("id").cloned().unwrap_or(Value::Null),
    );
    message.insert("role".into(), json!("user"));
    super::js::set(&mut message, "content", request.get("content").cloned());
    super::js::set(
        &mut message,
        "attachments",
        request.get("attachments").filter(|v| !v.is_null()).cloned(),
    );
    super::js::set(
        &mut message,
        "references",
        request.get("references").filter(|v| !v.is_null()).cloned(),
    );
    message.insert(
        "reviewComments".into(),
        coalesce(request.get("reviewComments"), Some(&json!([]))).unwrap_or(json!([])),
    );
    super::js::set(&mut message, "createdAt", session.get("createdAt").cloned());
    message.insert("status".into(), json!("done"));
    let note = failure.get("noteMessageId");
    match messages
        .iter()
        .position(|candidate| note.is_some() && candidate.get("id") == note)
    {
        Some(index) => messages.insert(index, Value::Object(message)),
        None => messages.push(Value::Object(message)),
    }
    Some(id)
}

/// 旧界面打开这个会话时显示的消息。
pub fn session_history(
    session: &Value,
    sources: &HistorySources,
    native: PathConvention,
) -> SessionHistory {
    let mut cache: Option<Vec<Value>> = sources.cache.clone().filter(|cache| !cache.is_empty());
    for message in cache.iter_mut().flatten() {
        if truthy(message.get("turnChanges")) {
            let normalized = normalize_turn_change_summary(message.get("turnChanges"));
            if let Some(object) = message.as_object_mut() {
                super::js::set(object, "turnChanges", normalized);
            }
        }
    }
    let session_cwd = session.get("cwd").cloned();
    let mut history = match &cache {
        Some(cache) if cache_usable(session, cache) => SessionHistory {
            source: "cache",
            messages: cache.clone(),
            cwd: session_cwd.clone(),
            worktree_request_message_id: None,
        },
        _ => {
            // 没选过提供方的会话旧界面不读 thread
            let from_thread = (truthy(session.get("threadId"))
                && truthy(session.get("selectedProviderName")))
            .then(|| {
                let sources = HistorySources {
                    cache: cache.clone(),
                    thread: sources.thread.clone(),
                    local_changes: sources.local_changes.clone(),
                };
                history_from_thread(session, &sources, native)
            })
            .flatten();
            from_thread.unwrap_or_else(|| SessionHistory {
                source: if cache.is_none() { "empty" } else { "cache" },
                messages: cache.clone().unwrap_or_default(),
                cwd: session_cwd.clone(),
                worktree_request_message_id: None,
            })
        }
    };
    if history.source == "cache" {
        reconcile_stale_messages(&mut history.messages);
    }
    history.worktree_request_message_id = migrate_worktree_request(session, &mut history.messages);
    history
}

/// 读旧数据：thread id 到 rollout 的索引、`local-changes.json` 与删掉的 ACN 来源一次读好，各会话共用。读不出的缓存与改动记录照旧界面
/// 的做法当作没有；文件存在却读不了（权限等）时报错，这个会话记为失败、下次重试。
pub struct LegacySessionReader {
    legacy: Arc<LegacyFiles>,
    rollouts: HashMap<String, String>,
    pub local_changes: Arc<Vec<Value>>,
    /// `local-changes.json` 大到读不出、当作没有记录。
    pub local_changes_too_large: bool,
    deleted_sources: HashSet<String>,
}

impl LegacySessionReader {
    pub async fn open(legacy: Arc<LegacyFiles>) -> Result<LegacySessionReader, ImportError> {
        let (records, too_large) = read_local_changes(&legacy).await?;
        let rollouts = index_rollouts(&legacy).await?;
        let deleted_sources = read_deleted_sources(&legacy).await?;
        Ok(LegacySessionReader {
            legacy,
            rollouts,
            local_changes: Arc::new(records),
            local_changes_too_large: too_large,
            deleted_sources,
        })
    }

    /// 会话绑定的 thread 的 rollout 路径（相对 FTAI_HOME）。
    pub fn rollout_path(&self, thread_id: &str) -> Option<&str> {
        self.rollouts
            .get(&thread_id.to_lowercase())
            .map(String::as_str)
    }

    pub async fn sources(&self, session: &Value) -> Result<HistorySources, ImportError> {
        let id = str_of(session, "id").unwrap_or("");
        let path = session
            .get("threadId")
            .filter(|value| truthy(Some(value)))
            .and_then(Value::as_str)
            .and_then(|thread| self.rollout_path(thread))
            .map(str::to_owned);
        // 删掉的 ACN 来源会话，旧版读界面缓存时当作没有
        let cache = if self.deleted_sources.contains(id) {
            None
        } else {
            read_message_cache(&self.legacy, id).await?
        };
        let thread = match path {
            Some(path) => read_thread(&self.legacy, &path).await?,
            None => None,
        };
        Ok(HistorySources {
            cache,
            thread,
            local_changes: self.local_changes.clone(),
        })
    }

    /// 子 agent 的 thread：没有界面缓存，旧界面打开子 agent 时只读 thread。
    pub async fn thread_sources(&self, thread_id: &str) -> Result<HistorySources, ImportError> {
        let thread = match self.rollout_path(thread_id).map(str::to_owned) {
            Some(path) => read_thread(&self.legacy, &path).await?,
            None => None,
        };
        Ok(HistorySources {
            cache: None,
            thread,
            local_changes: self.local_changes.clone(),
        })
    }
}

/// rollout 文件名里的 thread id：`rollout-<任意>-<UUID>.jsonl[.zst]`。
fn rollout_file_thread_id(name: &str) -> Option<String> {
    let stem = name
        .strip_suffix(".jsonl.zst")
        .or_else(|| name.strip_suffix(".jsonl"))?;
    let body = stem.strip_prefix("rollout-")?;
    if body.len() < 38 {
        return None;
    }
    let (prefix, uuid) = body.split_at(body.len() - 36);
    let valid = prefix.len() >= 2
        && prefix.ends_with('-')
        && uuid.split('-').map(str::len).eq([8, 4, 4, 4, 12])
        && uuid.bytes().all(|b| b == b'-' || b.is_ascii_hexdigit());
    valid.then(|| uuid.to_lowercase())
}

/// thread id（小写）到 rollout 路径：先找 `sessions/`，没有再找 `archived_sessions/`（thread/read 的查找顺序）。
async fn index_rollouts(legacy: &LegacyFiles) -> Result<HashMap<String, String>, ImportError> {
    let mut index: HashMap<String, String> = HashMap::new();
    for dir in ["sessions", "archived_sessions"] {
        let mut files = legacy.list_files(dir).await?;
        // 同 JS 的默认排序（按 UTF-16 码元）
        files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut found: indexmap::IndexMap<String, String> = indexmap::IndexMap::new();
        for file in files {
            let name = file.rsplit('/').next().unwrap_or(&file);
            // 同名的明文与压缩版算一个，读取时以明文为准
            if let Some(id) = rollout_file_thread_id(name)
                && !found.contains_key(&id)
            {
                let plain = file.strip_suffix(".zst").unwrap_or(&file).to_owned();
                found.insert(id, plain);
            }
        }
        for (id, file) in found {
            index.entry(id).or_insert(file);
        }
    }
    Ok(index)
}

/// 读出的 JSON 不合法时当作没有（旧界面读不出就跳过）。
async fn read_json_or_none(legacy: &LegacyFiles, path: &str) -> Result<Option<Value>, ImportError> {
    match legacy.read_json(path).await {
        Ok(value) => Ok(value),
        Err(error) if error.code == "legacy-malformed" => Ok(None),
        Err(error) => Err(error),
    }
}

const MESSAGE_ROLES: [&str; 3] = ["user", "assistant", "system"];

/// 界面缓存：不是消息数组的当作没有；会话 id 不能当文件名的同样（旧版拒绝读取）。
async fn read_message_cache(
    legacy: &LegacyFiles,
    session_id: &str,
) -> Result<Option<Vec<Value>>, ImportError> {
    if trim(session_id).is_empty()
        || session_id == "."
        || session_id == ".."
        || session_id.contains(['/', '\\', '\0'])
    {
        return Ok(None);
    }
    let value = read_json_or_none(
        legacy,
        &format!("desktop/session-messages/{session_id}.json"),
    )
    .await?;
    let Some(Value::Array(messages)) = value else {
        return Ok(None);
    };
    let valid = messages.iter().all(|message| {
        message.is_object()
            && message.get("id").is_some_and(Value::is_string)
            && str_of(message, "role").is_some_and(|role| MESSAGE_ROLES.contains(&role))
            && message.get("content").is_some_and(Value::is_string)
            && message.get("createdAt").is_some_and(Value::is_number)
    });
    Ok(valid.then_some(messages))
}

/// 每轮改动记录。大到读不出时（几百 MB，旧版每轮把两侧快照都写进这一个文件）照旧版当作没有：旧版的 `readRecords` 读不出就返回空
/// 列表，界面上本来就没有这些卡片。返回记录，以及是不是因为太大而当作没有（报告里列出）。
async fn read_local_changes(legacy: &LegacyFiles) -> Result<(Vec<Value>, bool), ImportError> {
    let value = match read_json_or_none(legacy, LOCAL_CHANGES_PATH).await {
        Ok(value) => value,
        Err(error) if error.code == "legacy-too-large" => return Ok((Vec::new(), true)),
        Err(error) => return Err(error),
    };
    let Some(Value::Array(records)) = value else {
        return Ok((Vec::new(), false));
    };
    let records = records
        .into_iter()
        .filter(|record| {
            record.is_object()
                && record.get("cwd").is_some_and(Value::is_string)
                && record.get("changes").is_some_and(Value::is_array)
        })
        .collect();
    Ok((records, false))
}

/// rollout 开头没有会话元数据时 thread/read 读不出这个会话（旧界面随后退回缓存）。
async fn read_thread(
    legacy: &LegacyFiles,
    path: &str,
) -> Result<Option<LegacyThread>, ImportError> {
    let Some(text) = legacy.read_rollout(path).await? else {
        return Ok(None);
    };
    let Some(cwd) = rollout_session_cwd(&text) else {
        return Ok(None);
    };
    Ok(Some(LegacyThread {
        items: parse_rollout(&text),
        cwd,
    }))
}
