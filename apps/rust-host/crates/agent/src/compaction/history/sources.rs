//! 搜索与回读共用这一条来源路径。只取正式消息的可见文字，不解析摘要、工具卡片、推理或附件。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use ftai_session::{Event, SurfaceOp};

use super::super::{delivery, retention};
use super::{Error, token};
use crate::engine::Engine;
use crate::registry::{HistoryFilter, ToolExecutor};
use crate::{context, projection};

#[derive(Default)]
pub(super) struct Access {
    pub(super) filters: HashMap<String, HistoryFilter>,
    executors: Vec<(String, Arc<dyn ToolExecutor>)>,
}

impl Access {
    pub(super) async fn load(
        engine: &Engine,
        id: &str,
        events: &[Event],
        calling: &str,
        tools: bool,
    ) -> Result<Self, Error> {
        let mut access = Self::default();
        let header = crate::meter::latest_header(events).ok_or(Error::Unavailable)?;
        let enabled: HashSet<_> = header["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| t["name"].as_str())
            .collect();
        let used: HashSet<_> = events
            .iter()
            .filter(|e| tools && e.kind == "tool/call")
            .filter_map(|e| e.data["name"].as_str())
            .collect();
        // 本步实际可见且当前仍在注册表，来源工具还必须明确支持回查。按工具加载一次权限，绝不执行历史调用。
        for tool in engine.registry.view(id) {
            let name = tool.schema.name;
            if !enabled.contains(name.as_str()) {
                continue;
            }
            if name != calling {
                if !used.contains(name.as_str()) || tool.needs_approval {
                    continue;
                }
                let Some(filter) = tool.executor.history_filter(id) else {
                    continue;
                };
                access.filters.insert(name.clone(), filter.await);
            }
            access.executors.push((name, tool.executor));
        }
        if !access.executors.iter().any(|(name, _)| name == calling) {
            return Err(Error::Unavailable);
        }
        Ok(access)
    }

    pub(super) fn still_allowed(&self, engine: &Engine, id: &str) -> bool {
        let tools = engine.registry.view(id);
        self.executors.iter().all(|(name, executor)| {
            tools
                .iter()
                .any(|tool| tool.schema.name == *name && Arc::ptr_eq(&tool.executor, executor))
        })
    }
}

fn policy_changed(e: &Event) -> bool {
    matches!(
        e.kind.as_str(),
        "permission/preset" | "sandbox/mode" | "approval/policy" | "working-directory/change"
    )
}

pub(super) fn invalidates(e: &Event) -> bool {
    policy_changed(e)
        || projection::candidate(e)
        || matches!(e.surface_op, Some(SurfaceOp::Replace { .. }))
        || matches!(
            e.kind.as_str(),
            "request/header"
                | "image/offload"
                | "subagent/descriptor"
                | crate::catalog::DATA_SOURCES_RECORD
        )
}

pub(super) struct Entry {
    seq: u64,
    pub(super) time: u64,
    pub(super) role: &'static str,
    pub(super) tool: Option<String>,
    pub(super) text: String,
}

impl Entry {
    pub(super) fn reference(&self, session: &str) -> String {
        token(&[
            "history",
            session,
            &self.seq.to_string(),
            &self.time.to_string(),
            self.role,
            self.tool.as_deref().unwrap_or(""),
            &self.text,
        ])
    }
}

fn pruned(events: &[Event], event: &Event, removed: &[usize]) -> bool {
    let [i] = removed else { return false };
    let Some(record) = event
        .seq
        .checked_sub(1)
        .and_then(|seq| events.get(seq as usize))
    else {
        return false;
    };
    let original = &events[*i];
    event.kind == "tool/result"
        && original.kind == "tool/result"
        && event.source_event_seqs == [original.seq]
        && event.data["message"]["toolCallId"] == original.data["message"]["toolCallId"]
        && record.kind == "compaction/prune"
        && record.data["shadowedSeqs"] == serde_json::json!([original.seq])
}

/// 顺着表层的实际替换关系保存来源。后一次压缩可以覆盖前一次的检查点，序号不再按表层顺序递增。
/// 未知替换或被插件改写的检查点都断开整条来源链，不从底层事件绕过限制。
fn recoverable(events: &[Event], projected: &HashSet<u64>) -> HashSet<usize> {
    let mut surface = Vec::new();
    let mut sources = HashMap::new();
    let mut last_projection = None;
    let mut needs_version = HashSet::new();
    for (i, e) in events.iter().enumerate() {
        if projection::candidate(e) {
            last_projection = Some(i)
        }
        match &e.surface_op {
            Some(SurfaceOp::Append) => surface.push(i),
            Some(SurfaceOp::Replace { start_seq, end_seq }) => {
                let Some(from) = surface
                    .iter()
                    .position(|&idx| events[idx].seq == *start_seq)
                else {
                    continue;
                };
                let Some(len) = surface[from..]
                    .iter()
                    .position(|&idx| events[idx].seq == *end_seq)
                else {
                    continue;
                };
                let removed: Vec<_> = surface.splice(from..=from + len, [i]).collect();
                if projected.contains(&e.seq) {
                    continue;
                }
                let seqs = removed.iter().map(|&idx| events[idx].seq);
                if retention::prior_quotes(events, e, seqs).is_some() || pruned(events, e, &removed)
                {
                    needs_version.extend(
                        removed
                            .iter()
                            .copied()
                            .filter(|&index| Some(index) < last_projection),
                    );
                    sources.insert(i, removed);
                }
            }
            None => {}
        }
    }
    needs_version.extend(
        surface
            .iter()
            .copied()
            .filter(|&index| Some(index) < last_projection),
    );
    let versions = delivery::historical_versions(events);
    let marks = context::offload_marks(events);
    let mut allowed = HashSet::new();
    while let Some(i) = surface.pop() {
        let e = &events[i];
        // 工具结果总要有交付凭据。旧日志的消息在表层期间若可能被改写，也必须能证明当时的版本。
        if (e.kind == "tool/result" && e.surface_op == Some(SurfaceOp::Append))
            || needs_version.contains(&i)
        {
            let Some(Some(version)) = versions.get(&e.seq) else {
                continue;
            };
            let Some(message) = context::derived_message(e, &marks) else {
                continue;
            };
            if delivery::digest(&message) != *version {
                continue;
            }
        }
        if let Some(children) = sources.remove(&i) {
            surface.extend(children);
        } else if e.surface_op == Some(SurfaceOp::Append) {
            allowed.insert(i);
        }
    }
    allowed
}

fn tool_name<'a>(
    events: &'a [Event],
    event: &Event,
    since: usize,
    filters: &HashMap<String, HistoryFilter>,
) -> Option<&'a str> {
    let [seq] = event.source_event_seqs.as_slice() else {
        return None;
    };
    let call = events.get(usize::try_from(*seq).ok()?)?;
    let msg = &event.data["message"];
    let name = call.data["name"].as_str()?;
    if call.kind != "tool/call"
        || call.seq != *seq
        || *seq >= event.seq
        || *seq < since as u64
        || msg["isError"] != false
        || event.data.get("error").is_some()
        || msg["role"] != "tool"
        || msg["source"]["kind"] != "tool"
        || msg["toolCallId"].as_str().is_none_or(str::is_empty)
        || msg["toolCallId"] != call.data["callId"]
        || msg["source"]["callId"] != call.data["callId"]
        || call.data["turn"] != event.data["turn"]
        || call.data["step"] != event.data["step"]
        || matches!(
            name,
            super::SEARCH | super::READ | crate::deferred::TOOL_SEARCH
        )
        || !filters.get(name)?(call.data["arguments"].as_str()?)
    {
        return None;
    }
    Some(name)
}

pub(super) fn entries<'a>(
    events: &'a [Event],
    projected: &HashSet<u64>,
    access: &'a Access,
) -> impl Iterator<Item = Entry> + 'a {
    // 普通分叉只含分叉前已复制的事件。子 Agent 的分叉还复制了父会话前缀，这部分不能通过回查展开。
    let start = events
        .iter()
        .rposition(|e| e.kind == "subagent/descriptor")
        .map_or(0, |i| i + 1);
    let tools_since = events
        .iter()
        .rposition(policy_changed)
        .map_or(start, |i| start.max(i + 1));
    let allowed = recoverable(events, projected);
    events
        .iter()
        .enumerate()
        .skip(start)
        .rev()
        .filter_map(move |(i, e)| {
            if !allowed.contains(&i) || e.seq != i as u64 {
                return None;
            }
            let message = context::harness_message(e)?;
            let (role, tool) = match e.kind.as_str() {
                "user/message" if retention::human(e) => ("user", None),
                "assistant/message"
                    if message["role"] == "assistant"
                        && message["source"]["kind"] == "model"
                        && e.data["interrupted"] != true =>
                {
                    ("assistant", None)
                }
                "tool/result" => {
                    let name = tool_name(events, e, tools_since, &access.filters)?;
                    ("tool", Some(name.to_owned()))
                }
                _ => return None,
            };
            let text = context::flatten_text(message);
            (!text.is_empty()).then_some(Entry {
                seq: e.seq,
                time: e.time,
                role,
                tool,
                text,
            })
        })
}
