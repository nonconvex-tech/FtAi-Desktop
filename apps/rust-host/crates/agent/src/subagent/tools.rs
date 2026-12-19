//! 模型只能管理自己的子任务，不继承桌面端的用户权限。等待直接订阅当次执行，取消等待不取消执行。
use super::{
    Engine, Failure, RUN_RECORD, ToolExecution, ToolResult, control, list_children, own_events,
    ownership, view,
};
use futures::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) fn schemas() -> Vec<(&'static str, String, Value)> {
    let ids = json!({"type":"array","items":{"type":"string"},"description":"Direct child ids from list_agents."});
    vec![
        ("manage_agents","Pause, resume, retry failed work, or cancel a list of your direct subagents. User pauses and stops are protected. Accepted means requested; check the final result separately.".into(),json!({
            "type":"object","properties":{"action":{"type":"string","enum":["pause","resume","retry","stop"]},"agent_ids":ids},"required":["action","agent_ids"]
        })),
        ("wait_agents","Wait for any or all selected subagent runs to end. Use when blocked on their results. Omit ids to wait for your current children. A decision request also ends the wait.".into(),json!({
            "type":"object","properties":{"mode":{"type":"string","enum":["all","any"]},"agent_ids":ids},"required":["mode"]
        })),
        ("get_agent_result","Read the latest outcome and available closing text for one direct subagent without restarting it.".into(),json!({
            "type":"object","properties":{"agent_id":{"type":"string"}},"required":["agent_id"]
        })),
    ]
}

fn row(engine: &Arc<Engine>, parent: &str, id: &str) -> Result<Value, Failure> {
    let mut record = view::task(engine, parent, id)
        .ok_or_else(|| Failure::coded("Unavailable child task", "UNAUTHORIZED"))?;
    if record["controllable"] != true {
        return Err(Failure::coded(
            "The task belongs to another caller.",
            "UNAUTHORIZED",
        ));
    }
    // 保留状态和身份，不把 Job、工具参数、模型凭据或本机工作路径拼进工具结果。
    if let Some(object) = record.as_object_mut() {
        object.remove("cwd");
    }
    Ok(record)
}

fn result(engine: &Arc<Engine>, parent: &str, id: &str) -> Result<Value, Failure> {
    let _guard = engine.subagents.lock().unwrap();
    let mut out = row(engine, parent, id)?;
    let child = engine
        .session(id)
        .map_err(Failure::unavailable)?
        .ok_or_else(|| Failure::other("Task is unavailable"))?;
    if !ownership::owns(engine, parent, &child) {
        return Err(Failure::coded("Unavailable child task", "UNAUTHORIZED"));
    }
    if !child.active() {
        let state = child.state.lock().unwrap();
        let events = own_events(&state.events);
        let start = events
            .iter()
            .rposition(|e| e.kind == RUN_RECORD)
            .or_else(|| events.iter().rposition(|e| e.kind == "turn/start"))
            .unwrap_or(0);
        let text = super::final_output(&events[start..])
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            out["closingText"] = text.into();
        }
    }
    Ok(out)
}

pub(super) async fn execute(
    engine: &Arc<Engine>,
    parent: &str,
    name: &str,
    args: &Value,
    exec: &ToolExecution,
) -> Result<ToolResult, Failure> {
    let ok = |v: Value| Ok(ToolResult::ok(v.to_string()));
    if name == "get_agent_result" {
        return ok(result(
            engine,
            parent,
            args["agent_id"].as_str().unwrap_or_default(),
        )?);
    }
    let ids: Vec<String> = if let Some(ids) = args["agent_ids"].as_array() {
        ids.iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    } else if name == "wait_agents" {
        list_children(engine, parent)
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.mode == "continuable")
            .map(|r| r.id)
            .collect()
    } else {
        return Err(Failure::other("Specify agent_ids"));
    };
    if name == "manage_agents" {
        let mut targets = Vec::new();
        for id in ids {
            let state = view::task(engine, parent, &id);
            let run_id = state
                .as_ref()
                .and_then(|v| v["runId"].as_str())
                .unwrap_or_default()
                .to_owned();
            targets.push(control::WorkTarget { id, run_id });
        }
        let action = serde_json::from_value(args["action"].clone())
            .map_err(|_| Failure::other("Invalid action"))?;
        let request = control::Request {
            session_id: parent.into(),
            operation_id: exec.call_id.clone(),
            action,
            targets,
            model: None,
            job_id: None,
            job_owner: None,
            job_started_at: None,
        };
        return ok(control::manage(engine, request, false).map_err(Failure::unavailable)?);
    }
    let session = engine
        .session(parent)
        .map_err(Failure::unavailable)?
        .ok_or_else(|| Failure::other("Session not available"))?;
    let mut changes = session.follow(session.last_seq());
    let mut pending = FuturesUnordered::new();
    let mut ended = Vec::new();
    {
        let residents = engine.subagents.lock().unwrap();
        for id in ids {
            if let Some(run) = residents
                .map
                .get(&id)
                .filter(|a| a.parent == parent && a.notify_parent)
            {
                let mut outcome = run.outcome.subscribe();
                let run_id = run.run_id.clone();
                pending.push(async move {
                    let reason = outcome
                        .wait_for(Option::is_some)
                        .await
                        .ok()
                        .and_then(|v| v.as_ref().map(|r| r.stop_reason.clone()));
                    json!({"id":id,"runId":run_id,"outcome":reason})
                });
            } else if args["agent_ids"].is_array() {
                ended.push(row(engine, parent, &id)?);
            }
        }
    }
    while !pending.is_empty() && (args["mode"] != "any" || ended.is_empty()) {
        tokio::select! {
            Some(item)=pending.next()=>ended.push(item),
            item=changes.recv()=>{
                if item.is_none() || session.cancel_requested() {break;}
                // 决策请求不能被等待工具堵在下一步，用户插话也需要及时交还主会话。
                if session.state.lock().unwrap().inbox.next_step.iter().any(|m|m["source"]["intent"]=="decision" || m["source"]["kind"]=="user") {break;}
            }
        }
    }
    ok(json!({"ended":ended,"pending":pending.len()}))
}
