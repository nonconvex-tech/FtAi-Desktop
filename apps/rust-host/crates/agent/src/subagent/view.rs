//! 当前父会话可见的任务和后台命令。查询只读日志和运行状态，不占常驻名额、不接续任务。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use ftai_ext::{
    AgentStatusPoint, JobEvent, JobView, SessionDeleted, SessionFlushPoint, SubagentCatalogEntry,
};
use ftai_framework::Context;
use ftai_remote::RemoteError;
use ftai_session::{Event, Header};
use futures::Stream;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{CONTROL_RECORD, RUN_RECORD, descriptor, list_children, own_events, ownership};
use crate::engine::Engine;
use crate::jobs::{JOBS, JobRegistry};

/// 与每轮用量同口径，只算当前执行自己的回复和轮内自动压缩。旧日志可能只在最后一个用量块里记数。
fn tokens(events: &[Event]) -> Option<u64> {
    let mut in_turn = false;
    let mut total: Option<u64> = None;
    for event in events {
        let data = &event.data;
        let usage = match event.kind.as_str() {
            "turn/start" => {
                in_turn = true;
                continue;
            }
            "turn/end" => {
                in_turn = false;
                continue;
            }
            "compaction/summary" if in_turn => data.get("usage"),
            "assistant/message" => data.get("usage").filter(|v| !v.is_null()).or_else(|| {
                data["stream"]
                    .as_array()?
                    .iter()
                    .rev()
                    .find(|r| r["type"] == "chunk" && r["chunk"]["type"] == "usage")
                    .map(|r| &r["chunk"]["usage"])
            }),
            _ => continue,
        };
        let Some(usage) = usage else { continue };
        let count = usage["totalTokens"].as_u64().or_else(|| {
            Some(
                usage["inputTokens"]
                    .as_u64()?
                    .saturating_add(usage["outputTokens"].as_u64()?)
                    .saturating_add(usage["cacheReadTokens"].as_u64().unwrap_or(0))
                    .saturating_add(usage["cacheWriteTokens"].as_u64().unwrap_or(0)),
            )
        });
        if let Some(count) = count {
            total = Some(total.unwrap_or(0).saturating_add(count));
        }
    }
    total
}

/// 进程退出时 tool/call 可能已产生外部效果。打开写句柄前没有合成的 TOOL_OUTCOME_UNKNOWN，
/// 因此同样要按调用 id 检查缺失回执。观察不会为它补写 tool/result 或 turn/end。
fn tool_state(turn: &[Event]) -> (bool, bool) {
    let mut open = HashMap::new();
    let mut unknown = false;
    for event in turn {
        let data = &event.data;
        match event.kind.as_str() {
            "tool/call" => {
                if let Some(id) = data["callId"].as_str() {
                    let waiting = match data["name"].as_str() {
                        Some("wait_agents" | "ask_user_question") => true,
                        Some("job_output") => data["arguments"]
                            .as_str()
                            .and_then(|args| serde_json::from_str::<Value>(args).ok())
                            .is_some_and(|args| args["wait"] == true),
                        _ => false,
                    };
                    open.insert(id, waiting);
                }
            }
            "tool/result" => {
                if let Some(id) = data["message"]["source"]["callId"].as_str() {
                    open.remove(id);
                }
                unknown |= data["error"]["code"] == "TOOL_OUTCOME_UNKNOWN";
            }
            _ => {}
        }
    }
    (
        open.values().any(|waiting| *waiting),
        unknown || !open.is_empty(),
    )
}

/// 驱动尚未退出时只显示控制请求。旧执行和本次执行的结束事件不得互相覆盖。
fn status(row: &mut Value, run: &[Event], running: bool) {
    let turn = run
        .iter()
        .rposition(|e| e.kind == "turn/start")
        .map(|i| &run[i..]);
    let end = turn.and_then(|turn| {
        turn.iter()
            .rev()
            .find(|e| e.kind == "turn/end" && e.data["turn"] == turn[0].data["turn"])
    });
    let control = run.iter().rev().find(|e| {
        e.kind == CONTROL_RECORD
            && e.data["runId"] == row["runId"]
            && matches!(e.data["action"].as_str(), Some("pause" | "stop"))
    });
    let (waiting, unknown) = tool_state(turn.unwrap_or_default());
    if let Some(control) = control {
        if let Some(by) = control.data["by"].as_str() {
            row["stoppedBy"] = by.into();
        }
        if running {
            row["pending"] = control.data["action"].clone();
        } else {
            row["state"] = match (control.data["action"].as_str(), unknown) {
                (Some("stop"), _) => "cancelled",
                (_, true) => "blocked",
                _ => "paused",
            }
            .into();
            row["endedAt"] = end
                .filter(|e| e.seq > control.seq)
                .unwrap_or(control)
                .time
                .into();
            if unknown {
                row["reason"] = "TOOL_OUTCOME_UNKNOWN".into();
            } else if control.data["by"] == "replacement" {
                row["reason"] = "INTERRUPTED".into();
            }
            return;
        }
    }
    if running {
        row["state"] = match (turn, waiting) {
            (None, _) => "queued",
            (_, true) => "waiting",
            _ => "running",
        }
        .into();
        return;
    }
    if let Some(end) = end {
        row["endedAt"] = end.time.into();
    }
    let reason = end.map(|e| &e.data["reason"]).unwrap_or(&Value::Null);
    let kind = reason["kind"].as_str();
    let (state, code) = match kind {
        _ if unknown => ("blocked", "TOOL_OUTCOME_UNKNOWN"),
        Some("completed") => {
            row["state"] = "completed".into();
            return;
        }
        Some("aborted") => {
            let by = reason["reason"]["kind"].as_str();
            if let Some(by) = by {
                row["stoppedBy"] = by.into();
            }
            (
                if by == Some("parent") {
                    "paused"
                } else {
                    "cancelled"
                },
                "ABORTED",
            )
        }
        // 宿主已重启，旧记录没有活着的驱动。不能把半轮或刚入队的输入显示成仍在执行或已完成。
        None if run
            .iter()
            .rev()
            .find(|e| e.kind == crate::wake::STATE)
            .is_some_and(|e| e.data["state"] == "quota") =>
        {
            ("blocked", "QUOTA")
        }
        None | Some("interrupted" | "forked") => ("paused", "INTERRUPTED"),
        Some("max-tokens") => ("failed", "MAX_TOKENS"),
        Some("blocked") => ("blocked", "REFUSED"),
        _ => {
            let error = &reason["error"];
            let code = error["code"].as_str().unwrap_or("UNKNOWN");
            let code = if crate::wake::quota(code, error["providerCode"].as_str()) {
                "QUOTA"
            } else {
                code
            };
            let state = match code {
                "QUOTA"
                | "AUTH"
                | "MISSING_CREDENTIAL"
                | "MODEL_UNAVAILABLE"
                | "CWD_UNAVAILABLE"
                | "PATH_NOT_FOUND"
                | "PERMISSION_DENIED"
                | "TOOL_OUTCOME_UNKNOWN" => "blocked",
                _ => "failed",
            };
            (state, code)
        }
    };
    row["state"] = state.into();
    row["reason"] = code.into();
}

fn project(
    entry: &SubagentCatalogEntry,
    header: &Header,
    events: &[Event],
    running: bool,
) -> Value {
    let own = own_events(events);
    let spec = descriptor(own).unwrap_or(&Value::Null);
    // 旧版一次执行的跨度不可还原，按最后一轮区分。没有分组证据的任务各自成组。
    let marker = own
        .iter()
        .rposition(|e| e.kind == RUN_RECORD && e.data["runId"].is_string());
    let first = marker.or_else(|| own.iter().rposition(|e| e.kind == "turn/start"));
    let run = &own[first.unwrap_or(0)..];
    let record = marker.map(|i| &own[i].data).unwrap_or(&Value::Null);
    let run_id = record["runId"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("legacy:{}", first.map_or(0, |i| own[i].seq)));
    let group = super::group(own, &entry.id);
    let label = entry
        .label
        .as_deref()
        .or_else(|| spec["label"].as_str())
        .unwrap_or(&entry.id);
    let mut row = json!({
        "id": entry.id,
        "runId": run_id,
        "groupId": group,
        "label": label,
        "startedAt": first.map_or(header.created_at, |i| own[i].time),
        "controllable": spec["mode"] == "continuable" && record["notifyParent"] != false,
    });
    // 工作目录可沿用种子里的最后一次切换。模型、用量、执行和控制一律只取子会话自己的记录。
    let cwd = events
        .iter()
        .rev()
        .find(|e| e.kind == "working-directory/change")
        .and_then(|e| e.data["cwd"].as_str())
        .or(header.cwd.as_deref());
    if let Some(cwd) = cwd {
        row["cwd"] = cwd.into();
    }
    let route = own.iter().rev().find_map(|e| {
        let data = match e.kind.as_str() {
            "assistant/message" if e.data["message"]["source"]["kind"] == "model" => {
                &e.data["message"]["source"]
            }
            "request/header" => &e.data["header"]["config"],
            "model/selection" => &e.data,
            _ => return None,
        };
        Some((data["provider"].as_str()?, data["model"].as_str()?))
    });
    if let Some((provider, model)) = route.or_else(|| {
        Some((
            spec["agentProvider"].as_str()?,
            spec["agentModel"].as_str()?,
        ))
    }) {
        row["provider"] = provider.into();
        row["model"] = model.into();
    }
    if let Some(count) = tokens(run) {
        row["tokens"] = count.into();
    }
    status(&mut row, run, running);
    row
}

/// 目录只给候选项。每项还要校验直接归属或已提交的接替，普通分叉不能沿血缘读取后续结果。
/// 控制端可能已经持有常驻表锁，此处不再取它。校验和投影使用同一份日志，避免转交后旧父会话读到新结果。
pub(super) fn read_task(
    engine: &Engine,
    parent: &str,
    entry: &SubagentCatalogEntry,
) -> Option<Value> {
    let id = entry.id.as_str();
    if id == parent || engine.is_deleting(id) {
        return None;
    }
    let owned = |header: &Header, events: &[Event], running: bool| {
        ownership::owns_recorded(engine, parent, header, events)
            .then(|| project(entry, header, events, running))
    };
    if let Some(child) = engine.live(id) {
        let state = child.state.lock().unwrap();
        return owned(
            &state.header,
            &state.events,
            state.running && !state.maintenance,
        );
    }
    // 冷会话逐个读、折完即放，不进活动表，不触发 session/created，也不复制历史正文。
    let stored = engine.store.read(id).ok()??;
    owned(&stored.header, &stored.events, false)
}

pub(super) fn task(engine: &Arc<Engine>, parent: &str, id: &str) -> Option<Value> {
    let entry = list_children(engine, parent)?
        .into_iter()
        .find(|entry| entry.id == id)?;
    read_task(engine, parent, &entry)
}

const OUTPUT_BYTES: u64 = 4096;

fn job_row(registry: &JobRegistry, owner: &str, job: JobView) -> Value {
    let mut row = json!({
        "id": job.id,
        "owner": owner,
        "startedAt": job.started_at,
        "kind": job.kind,
        "label": job.label,
        "status": job.status,
    });
    if job.status.terminal() {
        // shell 在退出码之后可能附加沙箱说明，不能把信号、失联等情况猜成退出码 0。
        if let Some(code) = job.detail.as_deref().and_then(|detail| {
            detail
                .strip_prefix("exit code: ")?
                .split(';')
                .next()?
                .parse::<i32>()
                .ok()
        }) {
            row["exitCode"] = code.into();
        }
        // read_at 不推进模型游标，返回的首段可能跨过请求起点，按 UTF-8 边界截取。
        let from = job.output.total.saturating_sub(OUTPUT_BYTES);
        if job.output.total > 0
            && let Ok(read) = registry.read_at(&job.id, from, Some(owner))
        {
            let mut tail = String::new();
            for chunk in read.chunks {
                let start = from.saturating_sub(chunk.at) as usize;
                tail.push_str(&chunk.text[chunk.text.ceil_char_boundary(start)..]);
            }
            if !tail.is_empty() {
                row["output"] = tail.into();
            }
        }
    }
    row
}

fn refresh_commands(engine: &Engine, owner: &str, rows: &mut Vec<Value>) -> bool {
    let Some(registry) = engine.ctx.get(JOBS) else {
        return !std::mem::take(rows).is_empty();
    };
    // 同一进程内 Job id 唯一，命令标签和终态输出不会再变。新命令到来时只取有状态变化的行，
    // 避免重复 read_at 已结束命令的输出环（首段可能远大于面板实际显示的尾部）。
    let mut old: HashMap<_, _> = rows
        .drain(..)
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row)))
        .collect();
    let mut changed = false;
    for job in registry.list(Some(owner)) {
        // list 还会返回无归属的公共命令，当前会话的任务面板不能包含它们。
        if job.owner.as_deref() != Some(owner) {
            continue;
        }
        if let Some(row) = old.remove(&job.id)
            && row["status"] == job.status.as_str()
        {
            rows.push(row);
        } else {
            rows.push(job_row(&registry, owner, job));
            changed = true;
        }
    }
    changed || !old.is_empty()
}

struct Changes {
    members: HashSet<String>,
    sessions: HashSet<String>,
    jobs: HashSet<String>,
}

#[derive(Default)]
struct View {
    published: bool,
    parent_len: Option<usize>,
    entries: Vec<SubagentCatalogEntry>,
    tasks: HashMap<String, Value>,
    jobs: HashMap<String, Vec<Value>>,
    paused: bool,
    stopped: bool,
    blocked: bool,
}

impl View {
    fn parent(
        &mut self,
        engine: &Engine,
        parent: &str,
    ) -> anyhow::Result<Option<Vec<SubagentCatalogEntry>>> {
        let Some(session) = engine.session(parent)? else {
            self.parent_len = None;
            self.paused = false;
            self.stopped = false;
            self.blocked = false;
            return Ok(Some(Vec::new()));
        };
        // 接替过的目录可能要逐项核对冷日志。父会话普通的步骤、工具和流式回复都不需要重新列目录。
        let changed = {
            let state = session.state.lock().unwrap();
            // 两个调度标志与日志进度取自同一时点，避免恢复时读出 paused && !blocked。
            self.paused = state.wake.paused();
            self.stopped = state.wake.stopped();
            self.blocked = state.wake.blocked();
            let from = self.parent_len.replace(state.events.len());
            from.and_then(|n| state.events.get(n..)).is_none_or(|new| {
                new.iter().any(|event| {
                    event.kind == "subagent/catalog"
                        || event.kind.starts_with("plugin:ftai/subagent-")
                        || (event.kind == "session/end-seed" && event.data["inherited"] == true)
                })
            })
        };
        Ok(changed.then(|| list_children(engine, parent).unwrap_or_default()))
    }

    fn refresh(
        &mut self,
        engine: &Arc<Engine>,
        parent: &str,
        changes: &Mutex<Changes>,
    ) -> anyhow::Result<Option<Value>> {
        let (mut dirty, mut refresh_jobs) = {
            let mut changes = changes.lock().unwrap();
            (
                std::mem::take(&mut changes.sessions),
                std::mem::take(&mut changes.jobs),
            )
        };
        // Job 通知可能先于会话的转交通知到达。只刷新该命令的归属方，并在读取新输出前重新核对它。
        dirty.extend(refresh_jobs.iter().cloned());
        let flags = (self.paused, self.blocked, self.stopped);
        let mut changed = !self.published;
        if dirty.contains(parent)
            && let Some(mut entries) = self.parent(engine, parent)?
        {
            refresh_jobs.insert(parent.to_owned());
            let mut members = HashSet::from([parent.to_owned()]);
            entries.retain(|entry| members.insert(entry.id.clone()));
            // 先接收新成员的变化，再读首帧。读到一半的新通知会留在下一批，消除读与订阅间的空窗。
            changes.lock().unwrap().members = members.clone();
            let visible = |entry: &&SubagentCatalogEntry| self.tasks.contains_key(&entry.id);
            changed |= !self
                .entries
                .iter()
                .filter(visible)
                .map(|e| &e.id)
                .eq(entries.iter().filter(visible).map(|e| &e.id));
            self.tasks.retain(|id, _| members.contains(id));
            self.jobs.retain(|id, _| members.contains(id));
            let old: HashMap<_, _> = self.entries.iter().map(|e| (&e.id, e)).collect();
            for entry in &entries {
                if !self.tasks.contains_key(&entry.id) || old.get(&entry.id).copied() != Some(entry)
                {
                    dirty.insert(entry.id.clone());
                }
            }
            self.entries = entries;
        }
        for entry in &self.entries {
            let id = &entry.id;
            if !dirty.contains(id) {
                continue;
            }
            if let Some(row) = read_task(engine, parent, entry) {
                if self.tasks.get(id) != Some(&row) {
                    changed = true;
                    if self.tasks.insert(id.clone(), row).is_none() {
                        refresh_jobs.insert(id.clone());
                    }
                }
            } else {
                changed |= self.tasks.remove(id).is_some();
                self.jobs.remove(id);
                changes.lock().unwrap().members.remove(id);
            }
        }
        for owner in refresh_jobs {
            if owner == parent && self.parent_len.is_none() {
                changed |= self.jobs.remove(&owner).is_some();
            } else if owner == parent || self.tasks.contains_key(&owner) {
                let rows = self.jobs.entry(owner.clone()).or_default();
                changed |= refresh_commands(engine, &owner, rows);
                if rows.is_empty() {
                    self.jobs.remove(&owner);
                }
            }
        }
        // 无变化时不序列化整帧，特别是不要反复复制历史命令的输出。
        if !changed && flags == (self.paused, self.blocked, self.stopped) {
            return Ok(None);
        }
        self.published = true;
        let tasks: Vec<_> = self
            .entries
            .iter()
            .filter_map(|e| self.tasks.get(&e.id))
            .collect();
        let jobs: Vec<_> = std::iter::once(parent)
            .chain(self.entries.iter().map(|e| e.id.as_str()))
            .filter_map(|id| self.jobs.get(id))
            .flatten()
            .collect();
        Ok(Some(
            json!({ "tasks": tasks, "jobs": jobs, "paused": self.paused, "blocked": self.blocked, "stopped": self.stopped }),
        ))
    }
}

fn initial(parent: &str) -> Mutex<Changes> {
    let members = HashSet::from([parent.to_owned()]);
    Mutex::new(Changes {
        sessions: members.clone(),
        members,
        jobs: HashSet::new(),
    })
}

/// 订阅随流释放，不让查看面板的操作长期持有会话或留下 Job 监听器。
struct Subscription(Context);

impl Drop for Subscription {
    fn drop(&mut self) {
        self.0.dispose();
    }
}

pub(crate) fn watch(
    engine: Arc<Engine>,
    parent: String,
) -> impl Stream<Item = Result<Value, RemoteError>> + Send + 'static {
    let scope = engine.ctx.child("subagent-view");
    let changes = Arc::new(initial(&parent));
    let (tx, rx) = mpsc::channel(1);
    let _ = tx.try_send(());
    // 通道只发唤醒信号。快照构建或客户端背压期间，同一会话的多次变化合并成一次。
    let pending = changes.clone();
    let notify = move |id: &str, jobs: bool| {
        let mut pending = pending.lock().unwrap();
        if pending.members.contains(id) {
            if jobs {
                pending.jobs.insert(id.to_owned());
            } else {
                pending.sessions.insert(id.to_owned());
            }
            let _ = tx.try_send(());
        }
    };
    // flush 只带会话句柄，避免每个观察者都复制整条消息、工具输出或流式正文。
    let flush = notify.clone();
    scope.on_prepend::<SessionFlushPoint, _, _>(move |agent| {
        flush(&agent.id, false);
        std::future::ready(Ok(()))
    });
    let status = notify.clone();
    scope.on::<AgentStatusPoint, _, _>(move |change| {
        status(&change.agent.id, false);
        std::future::ready(())
    });
    let deleted = notify.clone();
    scope.on::<SessionDeleted, _, _>(move |ids| {
        for id in ids {
            deleted(&id, false);
        }
        std::future::ready(())
    });
    if let Some(registry) = engine.ctx.get(JOBS) {
        let subscription = registry.subscribe(move |event| {
            if !matches!(event, JobEvent::Output { .. } | JobEvent::Progress { .. })
                && let Some(owner) = event.owner()
            {
                notify(owner, true);
            }
        });
        scope.effect(move || registry.unsubscribe(subscription));
    }
    let initial = (Subscription(scope), rx, View::default());
    futures::stream::unfold(Some(initial), move |state| {
        let (engine, parent, changes) = (engine.clone(), parent.clone(), changes.clone());
        async move {
            let (guard, mut rx, mut view) = state?;
            loop {
                rx.recv().await?;
                let (e, p, c) = (engine.clone(), parent.clone(), changes.clone());
                let next = tokio::task::spawn_blocking(move || {
                    let frame = view.refresh(&e, &p, &c)?;
                    Ok::<_, anyhow::Error>((view, frame))
                })
                .await
                .map_err(RemoteError::internal)
                .and_then(|v| v.map_err(RemoteError::from));
                let (updated, frame) = match next {
                    Ok(pair) => pair,
                    Err(error) => return Some((Err(error), None)),
                };
                view = updated;
                if let Some(frame) = frame {
                    return Some((Ok(frame), Some((guard, rx, view))));
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(records: &[(&str, Value)], running: bool) -> Value {
        let entry = SubagentCatalogEntry {
            id: "child".into(),
            created_at: 10,
            mode: "continuable".into(),
            label: None,
        };
        let events: Vec<_> = records
            .iter()
            .enumerate()
            .map(|(seq, (kind, data))| {
                let mut event = Event::new(kind, data.clone());
                event.seq = seq as u64;
                event.time = 10 + event.seq;
                event.ignorable = kind.starts_with("plugin:");
                event
            })
            .collect();
        project(&entry, &Header::new(&entry.id, 10, None), &events, running)
    }

    fn spec() -> (&'static str, Value) {
        (
            "subagent/descriptor",
            json!({"version":super::super::DESCRIPTOR_VERSION,"mode":"continuable"}),
        )
    }

    #[test]
    fn legacy_run_uses_own_last_turn_and_never_inherits_authority() {
        let task = row(
            &[
                spec(),
                (RUN_RECORD, json!({"runId":"inherited","groupId":"other"})),
                (
                    "request/header",
                    json!({"header":{"config":{"provider":"p","model":"m"}}}),
                ),
                ("session/end-seed", json!({"inherited":true})),
                ("turn/start", json!({"turn":2})),
                ("assistant/message", json!({"usage":{"totalTokens":77}})),
                ("turn/end", json!({"turn":2,"reason":{"kind":"completed"}})),
                ("turn/start", json!({"turn":3})),
                (
                    "assistant/message",
                    json!({"stream":[
                        {"type":"chunk","chunk":{"type":"usage","usage":{"totalTokens":2}}},
                        {"type":"chunk","chunk":{"type":"usage","usage":{"inputTokens":1,"outputTokens":2,"cacheReadTokens":3,"cacheWriteTokens":4}}}
                    ]}),
                ),
                ("turn/end", json!({"turn":3,"reason":{"kind":"completed"}})),
            ],
            false,
        );
        assert_eq!(task["runId"], "legacy:7");
        assert_eq!(task["groupId"], "legacy:child");
        assert_eq!(task["state"], "completed");
        assert_eq!(task["tokens"], 10);
        assert_eq!(task["controllable"], false);
        assert!(task.get("provider").is_none());
    }

    #[test]
    fn current_run_spans_turns_but_ignores_old_controls_and_late_endings() {
        let task = row(
            &[
                spec(),
                (RUN_RECORD, json!({"runId":"old","groupId":"one"})),
                ("turn/start", json!({"turn":1})),
                ("assistant/message", json!({"usage":{"totalTokens":50}})),
                (RUN_RECORD, json!({"runId":"new","groupId":"one"})),
                ("turn/start", json!({"turn":2})),
                ("compaction/summary", json!({"usage":{"totalTokens":3}})),
                ("turn/end", json!({"turn":2,"reason":{"kind":"completed"}})),
                ("compaction/summary", json!({"usage":{"totalTokens":20}})),
                ("turn/start", json!({"turn":3})),
                (
                    "assistant/message",
                    json!({"usage":{"totalTokens":5},"message":{"source":{"kind":"model","provider":"p","model":"m"}}}),
                ),
                ("turn/end", json!({"turn":3,"reason":{"kind":"completed"}})),
                (
                    CONTROL_RECORD,
                    json!({"runId":"old","action":"stop","by":"user"}),
                ),
                (
                    "turn/end",
                    json!({"turn":1,"reason":{"kind":"error","error":{"code":"QUOTA"}}}),
                ),
            ],
            false,
        );
        assert_eq!(task["runId"], "new");
        assert_eq!(task["state"], "completed");
        assert_eq!(task["startedAt"], 14);
        assert_eq!(task["endedAt"], 21);
        assert_eq!(task["tokens"], 8);
        assert_eq!(task["model"], "m");
        assert!(task.get("stoppedBy").is_none());
    }

    #[test]
    fn pause_and_stop_wait_for_the_driver_to_exit() {
        for (action, by, expected) in [
            ("pause", "replacement", "paused"),
            ("stop", "user", "cancelled"),
        ] {
            let events = [
                spec(),
                (RUN_RECORD, json!({"runId":"r","groupId":"g"})),
                ("turn/start", json!({"turn":1})),
                (CONTROL_RECORD, json!({"runId":"r","action":action,"by":by})),
                (
                    "turn/end",
                    json!({"turn":1,"reason":{"kind":"aborted","reason":{"kind":"user"}}}),
                ),
            ];
            let active = row(&events, true);
            assert_eq!(active["state"], "running");
            assert_eq!(active["pending"], action);
            assert!(active.get("endedAt").is_none());
            let idle = row(&events, false);
            assert_eq!(idle["state"], expected);
            assert_eq!(idle["stoppedBy"], by);
            assert!(idle.get("pending").is_none());
        }
    }

    #[test]
    fn quota_is_distinct_from_retryable_errors_and_caller_delivery_is_read_only() {
        for (code, provider_code, state, reason) in [
            ("QUOTA", None, "blocked", "QUOTA"),
            ("SERVER", Some("ACCOUNT_QUOTA"), "blocked", "QUOTA"),
            ("MISSING_CREDENTIAL", None, "blocked", "MISSING_CREDENTIAL"),
            ("RATE_LIMIT", None, "failed", "RATE_LIMIT"),
            ("TRANSPORT", None, "failed", "TRANSPORT"),
        ] {
            let task = row(
                &[
                    spec(),
                    (
                        RUN_RECORD,
                        json!({"runId":"r","groupId":"g","notifyParent":false}),
                    ),
                    ("turn/start", json!({"turn":1})),
                    (
                        "turn/end",
                        json!({"turn":1,"reason":{"kind":"error","error":{"code":code,"providerCode":provider_code}}}),
                    ),
                ],
                false,
            );
            assert_eq!(task["state"], state);
            assert_eq!(task["reason"], reason);
            assert_eq!(task["controllable"], false);
            assert!(task.get("tokens").is_none());
        }
    }

    #[test]
    fn reboot_distinguishes_interruption_from_an_unknown_tool_outcome() {
        let mut events = vec![spec(), (RUN_RECORD, json!({"runId":"r","groupId":"g"}))];
        assert_eq!(row(&events, true)["state"], "queued");
        events.push(("turn/start", json!({"turn":1})));
        assert_eq!(row(&events, false)["reason"], "INTERRUPTED");
        events.push((
            "tool/call",
            json!({"callId":"a","name":"job_output","arguments":r#"{"wait":true}"#}),
        ));
        assert_eq!(row(&events, true)["state"], "waiting");
        events.push(("tool/result", json!({"message":{"source":{"callId":"a"}}})));
        assert_eq!(row(&events, true)["state"], "running");
        events.push(("tool/call", json!({"callId":"b","name":"write"})));
        assert_eq!(row(&events, false)["state"], "blocked");
        events.push((
            "tool/result",
            json!({"message":{"source":{"callId":"b"}},"error":{"code":"TOOL_OUTCOME_UNKNOWN"}}),
        ));
        events.push((
            "turn/end",
            json!({"turn":1,"reason":{"kind":"interrupted"}}),
        ));
        assert_eq!(row(&events, false)["reason"], "TOOL_OUTCOME_UNKNOWN");
    }
}
