//! 任务控制只依赖宿主。桌面请求和模型调用共用同一批次校验，权限来源由调用入口给出。
use super::{
    CONTROL_RECORD, Failure, RUN_RECORD, Residents, agent_message, compose, descriptor, filter_of,
    group, list_children, marker, own_events, ownership, text_block, view,
};
use crate::engine::{Engine, LiveSession};
use crate::inbox::Target;
use crate::jobs::{JOBS, JobStatus, KillOutcome};
use crate::permissions::Knobs;
use ftai_llm::routes::Resolved;
use ftai_session::Event;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;

const RECEIPT: &str = "plugin:ftai/subagent-operation";

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Action {
    Pause,
    Stop,
    Resume,
    Retry,
    PauseAll,
    StopAll,
    StopJob,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkTarget {
    pub id: String,
    pub run_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Model {
    provider: String,
    model: String,
    reasoning_effort: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    pub(super) session_id: String,
    pub(super) operation_id: String,
    pub(super) action: Action,
    #[serde(default)]
    pub(super) targets: Vec<WorkTarget>,
    pub(super) job_id: Option<String>,
    pub(super) job_owner: Option<String>,
    pub(super) job_started_at: Option<u64>,
    pub(super) model: Option<Model>,
}

pub(super) fn controlled(child: &LiveSession, run_id: &str) -> bool {
    let state = child.state.lock().unwrap();
    own_events(&state.events)
        .iter()
        .rev()
        .take_while(|e| e.kind != RUN_RECORD)
        .any(|e| e.kind == CONTROL_RECORD && e.data["runId"] == run_id)
}

/// 普通消息没有恢复已取消或用户暂停任务的权限。已完成任务可以正常收到新的指令。
pub(super) fn protected(child: &LiveSession) -> bool {
    let state = child.state.lock().unwrap();
    own_events(&state.events)
        .iter()
        .rev()
        .take_while(|e| e.kind != RUN_RECORD)
        .any(|e| e.kind == CONTROL_RECORD && (e.data["by"] == "user" || e.data["action"] == "stop"))
}

/// 继续原子会话，重新组合原有工具和权限。只有明确的桌面操作可以切换路由，冷恢复不从历史借用订阅授权。
pub(super) fn continue_child(
    engine: &Arc<Engine>,
    residents: &mut Residents,
    parent_id: &str,
    child: &Arc<LiveSession>,
    mut message: Value,
    model: Option<&Model>,
    authorization: Option<&Arc<Resolved>>,
    operation: Option<&str>,
) -> Result<(), Failure> {
    let id = &child.id;
    let deny = |code| Failure::coded(format!("Cannot resume subagent {id}: {code}"), code);
    if child.active() || residents.map.contains_key(id) {
        return Err(deny("BUSY"));
    }
    let parent = engine
        .session(parent_id)
        .map_err(Failure::unavailable)?
        .ok_or_else(|| deny("UNAVAILABLE"))?;
    if crate::archive::is_archived(engine, parent_id)
        || engine.is_deleting(id)
        || !ownership::owns(engine, parent_id, child)
    {
        return Err(deny("UNAUTHORIZED"));
    }
    let (spec, depth, group_id, knobs, previous, transferred) = {
        let state = child.state.lock().unwrap();
        let Some(spec) = descriptor(&state.events).filter(|spec| spec["mode"] == "continuable")
        else {
            return Err(deny("NOT_RESUMABLE"));
        };
        let own = own_events(&state.events);
        let previous = own
            .iter()
            .rev()
            .find(|e| e.kind == RUN_RECORD)
            .map(|e| e.data.clone());
        (
            spec.clone(),
            state.header.delegation_depth.max(1),
            group(&state.events, id),
            Knobs::fold(&state.events),
            previous,
            state.header.parent_session.as_deref() != Some(parent_id),
        )
    };
    let parent_knobs = Knobs::fold(&parent.state.lock().unwrap().events);
    let rank = |k: &Knobs| match k.sandbox.as_deref() {
        Some("danger-full-access") => 2,
        None | Some("workspace-write") => 1,
        _ => 0,
    };
    if rank(&knobs) > rank(&parent_knobs)
        || (knobs.derive() == super::GUARDIAN_PRESET
            && parent_knobs.derive() != super::GUARDIAN_PRESET
            && rank(&parent_knobs) < 2)
    {
        return Err(deny("UNAUTHORIZED"));
    }
    if !engine.working_directory(child).is_dir() {
        return Err(deny("CWD_UNAVAILABLE"));
    }
    if let Some(m) = model {
        if crate::orchestrator::entry_of(&m.model).is_some()
            || (engine.routes.is_subscription(&m.provider) && authorization.is_none())
        {
            return Err(deny("UNAUTHORIZED"));
        }
        engine
            .ensure_choice(&m.provider, &m.model, authorization.map(Arc::as_ref))
            .map_err(|_| deny("MODEL_UNAVAILABLE"))?;
    } else {
        if engine.restricted(child) {
            return Err(deny("UNAUTHORIZED"));
        }
        let choice = engine.request_proposal(child);
        engine
            .ensure_model(&choice.provider, &choice.model)
            .map_err(|_| deny("MODEL_UNAVAILABLE"))?;
    }
    // 只允许本机用户明确选择并确认的订阅模型。父会话也必须选择相同路由，
    // 否则子任务回报会越过授权边界。历史记录和模型工具均不能替用户取得新授权。
    if let Some(route) = authorization {
        let choice = engine.request_proposal(&parent);
        if route.provider != choice.provider || route.model.id != choice.model || parent.active() {
            return Err(deny("UNAUTHORIZED"));
        }
    } else if engine.restricted(&parent) {
        return Err(deny("UNAUTHORIZED"));
    }
    let queued = child.state.lock().unwrap().queued_subscriptions.clone();
    if queued
        .values()
        .any(|previous| !authorization.is_some_and(|auth| auth.same_subscription(previous)))
    {
        return Err(deny("UNAUTHORIZED"));
    }
    let filter = filter_of(&spec).unwrap_or_else(super::denied_tools);
    let notify = previous.as_ref().is_none_or(|e| e["notifyParent"] != false);
    if transferred
        && notify
        && filter.admits("send_message")
        && let Some(items) = message["content"].as_array_mut()
    {
        items.push(text_block(&super::return_guidance(parent_id)));
    }
    let root = residents.root_of(parent_id);
    residents.reserve(&root)?;
    engine
        .presets
        .ensure_available(child)
        .map_err(|error| Failure::unavailable(error.into()))?;
    engine
        .open_for_writing(child)
        .map_err(Failure::unavailable)?;
    let scope = compose(engine, id, filter, depth, spec["persona"].as_str())
        .map_err(Failure::unavailable)?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let output_start = (child.last_seq() + 1) as u64;
    let result = (|| -> anyhow::Result<()> {
        let mut events = Vec::new();
        if let Some(m) = model {
            let mut data = json!({"provider":m.provider,"model":m.model});
            if let Some(effort) = &m.reasoning_effort {
                data["reasoningEffort"] = effort.as_str().into();
            }
            events.push(Event::new("model/selection", data));
        }
        events.push(marker(RUN_RECORD,json!({"runId":run_id,"groupId":group_id,"notifyParent":notify,"operationId":operation})));
        child.record(events)?;
        crate::wake::resume(engine, child)?;
        crate::turn::send_with(
            engine,
            child,
            message,
            Target::NextStep,
            authorization.cloned(),
        )
    })();
    if let Err(error) = result {
        scope.dispose();
        engine.registry.forget_agent(id);
        engine.release_writer(child);
        return Err(Failure::unavailable(error));
    }
    residents.activate(
        run_id,
        group_id,
        crate::wake::epoch(&parent),
        id,
        parent_id,
        root,
        output_start,
        scope,
        spec["provider"].as_str().unwrap_or_default().to_owned(),
        notify,
        authorization.cloned(),
    );
    Ok(())
}

fn accepted(id: &str) -> Value {
    json!({"id":id,"outcome":"accepted"})
}
fn rejected(id: &str, reason: &str) -> Value {
    json!({"id":id,"outcome":"rejected","reason":reason})
}
fn skip(id: &str, reason: &str) -> Value {
    json!({"id":id,"outcome":"skipped","reason":reason})
}

fn allowed(action: Action, state: &str) -> bool {
    match action {
        Action::Resume => matches!(state, "paused" | "blocked" | "failed"),
        Action::Retry => matches!(state, "blocked" | "failed"),
        Action::Pause | Action::PauseAll => matches!(state, "queued" | "running" | "waiting"),
        Action::Stop | Action::StopAll => matches!(
            state,
            "queued" | "running" | "waiting" | "paused" | "blocked" | "failed"
        ),
        Action::StopJob => false,
    }
}

fn change(
    engine: &Arc<Engine>,
    residents: &mut Residents,
    request: &Request,
    target: &WorkTarget,
    task: &Value,
    user: bool,
    authorization: Option<&Arc<Resolved>>,
) -> anyhow::Result<Value> {
    let id = &target.id;
    let parent = &request.session_id;
    if task["controllable"] != true {
        return Ok(rejected(id, "NOT_RESUMABLE"));
    }
    if task["runId"] != target.run_id {
        return Ok(rejected(id, "STALE_RUN"));
    }
    let Some(child) = engine.session(id)? else {
        return Ok(rejected(id, "UNAVAILABLE"));
    };
    if !ownership::owns(engine, parent, &child) {
        return Ok(rejected(id, "UNAUTHORIZED"));
    }
    let action = request.action;
    let stopping = matches!(action, Action::Stop | Action::StopAll);
    if !task["pending"].is_null() && !(stopping && task["pending"] == "pause") {
        return Ok(skip(id, "BUSY"));
    }
    if !allowed(action, task["state"].as_str().unwrap_or_default()) {
        return Ok(skip(id, "INVALID_STATE"));
    }
    if !user && (protected(&child) || task["stoppedBy"] == "user") {
        return Ok(rejected(id, "UNAUTHORIZED"));
    }
    if matches!(action, Action::Resume | Action::Retry) {
        if task["reason"] == "TOOL_OUTCOME_UNKNOWN" {
            return Ok(rejected(id, "CHECK_REQUIRED"));
        }
        if !user && crate::wake::blocked(&child) && task["stoppedBy"] != "parent" {
            return Ok(rejected(id, "NOT_RESUMABLE"));
        }
        let text = "Continue the original task from the recorded history. Check the current files and any outstanding external actions first. Do not repeat actions with uncertain outcomes. Report what remains unresolved.";
        let message = agent_message(parent, vec![text_block(text)]);
        return Ok(
            match continue_child(
                engine,
                residents,
                parent,
                &child,
                message,
                request.model.as_ref(),
                authorization,
                Some(&request.operation_id),
            ) {
                Ok(()) => accepted(id),
                Err(failure) => rejected(
                    id,
                    match failure.kind {
                        super::FailureKind::Subagent("ACTIVATION_LIMIT_REACHED") => "LIMIT_REACHED",
                        super::FailureKind::Subagent(code) => code,
                        _ => "UNAVAILABLE",
                    },
                ),
            },
        );
    }
    engine.open_for_writing(&child)?;
    let by = if user { "user" } else { "parent" };
    let action = if stopping { "stop" } else { "pause" };
    child.record_one(marker(
        CONTROL_RECORD,
        json!({"runId":target.run_id,"operationId":request.operation_id,"action":action,"by":by}),
    ))?;
    // 先关调度，再发出取消。保留真实未读输入，只有已终止的子任务才丢掉内部队列。
    crate::wake::pause(engine, &child)?;
    if stopping {
        crate::turn::cancel_dropping_queue(&child, json!({"kind":by}));
    }
    if !child.active() && !residents.map.contains_key(id) {
        engine.release_writer(&child);
    }
    Ok(accepted(id))
}

fn stop_jobs(engine: &Engine, owners: &HashSet<String>, selected: Option<&Request>) -> Vec<Value> {
    let Some(jobs) = engine.ctx.get(JOBS) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for owner in owners {
        for job in jobs.list(Some(owner)) {
            if job.owner.as_ref() != Some(owner)
                || selected.is_some_and(|q| q.job_id.as_ref() != Some(&job.id))
                || (selected.is_none() && job.status.terminal())
            {
                continue;
            }
            // 进程重启会重新分配短 Job ID，旧窗口里的命令只能操作它看到的那次启动。
            let result = if selected.is_some_and(|q| {
                q.job_owner.as_ref() != Some(owner) || q.job_started_at != Some(job.started_at)
            }) {
                rejected(&job.id, "STALE_RUN")
            } else if job.status == JobStatus::Stopping {
                skip(&job.id, "BUSY")
            } else {
                match jobs.kill(&job.id, Some(owner), Some("Stopped by task control")) {
                    Ok(KillOutcome::Requested) => accepted(&job.id),
                    Ok(KillOutcome::AlreadyFinished) => skip(&job.id, "ALREADY_FINISHED"),
                    Err(_) => rejected(&job.id, "UNAVAILABLE"),
                }
            };
            results.push(result);
        }
    }
    if results.is_empty()
        && let Some(id) = selected.and_then(|q| q.job_id.as_ref())
    {
        results.push(rejected(id, "UNAUTHORIZED"));
    }
    results
}

/// 一次操作在同一父会话上串行。重复投递直接返回原回执。即使进程在写回执前退出，旧 runId 也不能再次启动新执行。
pub(crate) fn manage(engine: &Arc<Engine>, request: Request, user: bool) -> anyhow::Result<Value> {
    let parent = &request.session_id;
    // 整批只认请求到达时的账号世代。排队/磁盘读取过程中发生切号，后续逐项校验失败。
    let authorization = request
        .model
        .as_ref()
        .filter(|_| user && matches!(request.action, Action::Resume | Action::Retry))
        .and_then(|m| engine.routes.subscription(&m.provider, &m.model))
        .map(Arc::new);
    let session = engine
        .session(parent)?
        .ok_or_else(|| crate::remote::not_found(parent))?;
    crate::turn::ensure_ordinary(&session)?;
    let _serial = session.work_control.lock().unwrap();
    anyhow::ensure!(
        !request.operation_id.is_empty()
            && !engine.is_deleting(parent)
            && !crate::archive::is_archived(engine, parent),
        "session is unavailable"
    );
    let all = matches!(request.action, Action::PauseAll | Action::StopAll);
    anyhow::ensure!(
        user || (!all && request.action != Action::StopJob && request.model.is_none()),
        "desktop action required"
    );
    {
        let state = session.state.lock().unwrap();
        if let Some(record) = own_events(&state.events).iter().rev().find(|e| {
            e.kind == RECEIPT
                && e.data["operationId"] == request.operation_id
                && e.data["user"] == user
        }) {
            return Ok(record.data["response"].clone());
        }
    }
    engine.open_for_writing(&session)?;
    let mut results = Vec::new();
    let mut owners = HashSet::new();
    {
        let mut residents = engine.subagents.lock().unwrap();
        if all {
            crate::wake::pause(engine, &session)?;
            results.push(accepted(parent));
        }
        let directory = list_children(engine, parent).unwrap_or_default();
        let mut apply = |target: &WorkTarget, task: &Value| {
            change(
                engine,
                &mut residents,
                &request,
                target,
                task,
                user,
                authorization.as_ref(),
            )
            .unwrap_or_else(|_| rejected(&target.id, "UNAVAILABLE"))
        };
        if all || request.action == Action::StopJob {
            owners.insert(parent.clone());
            for entry in directory {
                if let Some(task) = view::read_task(engine, parent, &entry)
                    && task["controllable"] == true
                {
                    owners.insert(entry.id.clone());
                    if all && allowed(request.action, task["state"].as_str().unwrap_or_default()) {
                        let target = WorkTarget {
                            id: entry.id,
                            run_id: task["runId"].as_str().unwrap_or_default().to_owned(),
                        };
                        results.push(apply(&target, &task));
                    }
                }
            }
        } else {
            for target in &request.targets {
                let result = match directory
                    .iter()
                    .find(|item| item.id == target.id)
                    .and_then(|entry| view::read_task(engine, parent, entry))
                {
                    Some(task) => apply(target, &task),
                    None => rejected(&target.id, "UNAUTHORIZED"),
                };
                if result["outcome"] == "accepted" && request.action == Action::Stop {
                    owners.insert(target.id.clone());
                }
                results.push(result);
            }
        }
    }
    // Job 取消回调有权同步触发其他插件，不能持有子任务表的锁。
    match request.action {
        Action::StopAll | Action::Stop => results.extend(stop_jobs(engine, &owners, None)),
        Action::StopJob => results.extend(stop_jobs(engine, &owners, Some(&request))),
        _ => {}
    }
    let response = json!({"results":results});
    session.record_one(marker(
        RECEIPT,
        json!({"operationId":request.operation_id,"user":user,"response":response}),
    ))?;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_and_retry_do_not_revive_cancelled_or_successful_tasks() {
        for state in ["completed", "cancelled", "unknown", "running"] {
            assert!(!allowed(Action::Resume, state));
            assert!(!allowed(Action::Retry, state));
        }
        assert!(allowed(Action::Resume, "paused"));
        assert!(!allowed(Action::Retry, "paused"));
        for state in ["failed", "blocked"] {
            assert!(allowed(Action::Retry, state));
            assert!(allowed(Action::Resume, state));
        }
    }
}
