//! 编辑重发时的任务归属。只把会话头当作创建来源，写入子会话的转交记录才是控制权提交点。
//! 两边的清单是候选索引。进程在任一步中断，都不会因此多出一个能控制任务的父会话。
use super::{CONTROL_RECORD, RUN_RECORD, catalog, marker, own_events};
use crate::engine::{Engine, LiveSession};
use ftai_ext::SubagentCatalogEntry;
use ftai_session::{Event, Header};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;

const PREPARED: &str = "plugin:ftai/subagent-replacement";
const OUTGOING: &str = "plugin:ftai/subagent-outgoing";
const FINISHED: &str = "plugin:ftai/subagent-transferred";
pub(crate) const OWNER: &str = "plugin:ftai/subagent-owner";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Replacement {
    session_id: String,
    target_id: String,
}

pub(crate) fn effective_header(header: &Header, events: &[Event]) -> Header {
    let mut current = header.clone();
    if header.origin.as_deref() == Some("subagent") {
        for entry in own_events(events).iter().filter(|e| e.kind == OWNER) {
            if let Some(next) = entry.data["target"].as_str()
                && entry.data["from"].as_str().is_some()
                && entry.data["from"].as_str() == current.parent_session.as_deref()
            {
                current.parent_session = Some(next.to_owned());
            }
        }
    }
    current
}

pub(super) fn owns_recorded(
    engine: &Engine,
    parent: &str,
    header: &Header,
    events: &[Event],
) -> bool {
    header.origin.as_deref() == Some("subagent")
        && !engine.is_deleting(&header.id)
        && effective_header(header, events).parent_session.as_deref() == Some(parent)
}

pub(super) fn owns(engine: &Engine, parent: &str, child: &LiveSession) -> bool {
    let state = child.state.lock().unwrap();
    owns_recorded(engine, parent, &state.header, &state.events)
}

/// 只有编辑重发有接替意图。主动分叉、侧聊和继承来的旧意图一律不能作为授权。
pub(crate) fn prepare(session: &LiveSession, source: &str) -> anyhow::Result<()> {
    session.record_one(marker(PREPARED, json!({"from":source})))?;
    Ok(())
}

pub(super) fn children(engine: &Engine, parent: &LiveSession) -> Option<Vec<SubagentCatalogEntry>> {
    let (entries, check) = {
        let state = parent.state.lock().unwrap();
        let own = own_events(&state.events);
        let mut entries = catalog(own);
        let mut check = HashSet::new();
        for event in own {
            if event.kind == OUTGOING {
                check.extend(
                    event.data["ids"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_owned)),
                );
            }
            if event.kind == PREPARED {
                // 准备标记之后，原来的目录仍在继承段里。尚未提交的候选项不能出现在新主会话里。
                for entry in inherited(&state.events) {
                    check.insert(entry.id.clone());
                    entries.push(entry);
                }
            }
        }
        (entries, check)
    };
    let mut seen = HashSet::new();
    Some(
        entries
            .into_iter()
            .filter(|entry| {
                if !seen.insert(entry.id.clone()) {
                    return false;
                }
                if !check.contains(&entry.id) {
                    return true;
                }
                if let Some(child) = engine.live(&entry.id) {
                    return owns(engine, &parent.id, &child);
                }
                engine
                    .store
                    .read(&entry.id)
                    .ok()
                    .flatten()
                    .is_some_and(|loaded| {
                        owns_recorded(engine, &parent.id, &loaded.header, &loaded.events)
                    })
            })
            .collect(),
    )
}

fn inherited(events: &[Event]) -> Vec<SubagentCatalogEntry> {
    let end = events.len() - own_events(events).len();
    if end == 0 {
        return Vec::new();
    }
    // 多次编辑重发时，首次委派可能来自更早的种子。下面仍逐个匹配当前真实的控制方。
    events[..end - 1]
        .iter()
        .filter(|e| e.kind == "subagent/catalog")
        .flat_map(|e| catalog(std::slice::from_ref(e)))
        .collect()
}

/// 子任务在分叉点之后读过被撤回的父指令，就只能在原对话里查看，不能把它的上下文带到新会话。
fn eligible(events: &[Event], boundary: u64) -> bool {
    let own = own_events(events);
    super::descriptor(events).is_some_and(|d| d["mode"] == "continuable")
        && !own.iter().any(|e| {
            if e.kind == RUN_RECORD && e.data["notifyParent"] == false {
                return true;
            }
            if e.time <= boundary {
                return false;
            }
            let direction =
                |m: &Value| matches!(m["source"]["kind"].as_str(), Some("user" | "agent-message"));
            (e.kind == "user/message" && direction(&e.data))
                || (e.kind == "agent/inbox/spliced"
                    && e.data["inserted"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(direction)))
        })
}

pub(crate) async fn transfer(engine: &Arc<Engine>, params: Replacement) -> anyhow::Result<Value> {
    let _guard = engine.work_transfer.lock().await;
    let from = params.session_id;
    let to = params.target_id;
    let target = engine
        .session(&to)?
        .ok_or_else(|| crate::remote::not_found(&to))?;
    let (candidates, boundary) = {
        let state = target.state.lock().unwrap();
        let events = own_events(&state.events);
        anyhow::ensure!(
            from != to
                && state.header.origin.is_none()
                && state.header.is_seeded
                && state.header.parent_session.as_ref() == Some(&from)
                && events
                    .iter()
                    .any(|e| e.kind == PREPARED && e.data["from"] == from),
            "invalid replacement"
        );
        if let Some(done) = events.iter().find(|e| e.kind == FINISHED) {
            return Ok(done.data.clone());
        }
        anyhow::ensure!(
            !state.running && !events.iter().any(|e| e.kind == "turn/start"),
            "replacement already in use"
        );
        let end = state.events.len() - events.len();
        anyhow::ensure!(end > 1, "missing replacement boundary");
        (inherited(&state.events), state.events[end - 2].time)
    };
    let source = engine
        .session(&from)?
        .ok_or_else(|| crate::remote::not_found(&from))?;
    anyhow::ensure!(
        source.header().origin.is_none()
            && !source.active()
            && !crate::archive::is_archived(engine, &from)
            && !crate::archive::is_archived(engine, &to),
        "replacement unavailable"
    );
    engine.open_for_writing(&target)?;
    engine.open_for_writing(&source)?;
    let ids: Vec<_> = candidates.iter().map(|e| e.id.as_str()).collect();
    if !ids.is_empty() {
        source.record_one(marker(OUTGOING, json!({"ids":ids,"target":to})))?;
    }
    let mut transferred = 0;
    for entry in candidates {
        let Some(child) = engine.session(&entry.id)? else {
            continue;
        };
        if owns(engine, &to, &child) {
            transferred += 1;
            continue;
        }
        if !owns(engine, &from, &child) || !eligible(&child.state.lock().unwrap().events, boundary)
        {
            continue;
        }
        // 不在持有常驻表的锁时等待驱动退出。再次取锁后核实权限、执行和分叉边界。
        {
            let mut residents = engine.subagents.lock().unwrap();
            if let Some(run) = residents.map.get_mut(&entry.id) {
                if run.parent != from || !run.notify_parent {
                    continue;
                }
                if !super::control::controlled(&child, &run.run_id) {
                    child.record_one(marker(CONTROL_RECORD,json!({"runId":run.run_id,"action":"pause","by":"replacement","operationId":to})))?;
                    crate::wake::pause(engine, &child)?;
                }
            }
        }
        child.when_idle().await;
        super::settle(engine, &entry.id);
        let residents = engine.subagents.lock().unwrap();
        anyhow::ensure!(
            !residents.map.contains_key(&entry.id)
                && !child.active()
                && !source.active()
                && !target.active(),
            "session busy during replacement"
        );
        if !owns(engine, &from, &child) || !eligible(&child.state.lock().unwrap().events, boundary)
        {
            continue;
        }
        engine.open_for_writing(&child)?;
        let written = child.record_one(marker(OWNER, json!({"from":from,"target":to})));
        engine.release_writer(&child);
        written?;
        transferred += 1;
    }
    let result = json!({"transferred":transferred});
    target.record_one(marker(FINISHED, result.clone()))?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn partially_committed_transfer_is_recoverable_and_unique_after_reopening() {
        let home = tempfile::tempdir().unwrap();
        let app = ftai_framework::App::new();
        let new_engine = || {
            Arc::new(Engine::new(
                app.context().clone(),
                home.path(),
                home.path(),
                home.path().into(),
                ftai_llm::http_client().unwrap(),
                Arc::default(),
            ))
        };
        let from = "parent";
        let to = "target";
        let request = || Replacement {
            session_id: from.into(),
            target_id: to.into(),
        };
        let list = |engine: &Engine, id: &str| {
            super::super::list_children(engine, id)
                .unwrap()
                .into_iter()
                .map(|x| x.id)
                .collect::<Vec<_>>()
        };
        {
            let engine = new_engine();
            let source = engine.create(from, None).await.unwrap();
            engine.open_for_writing(&source).unwrap();
            for id in ["one", "two"] {
                let mut h = Header::new(id, 1, None);
                h.origin = Some("subagent".into());
                h.parent_session = Some(from.into());
                let task=engine.create_child(h,vec![Event::new("subagent/descriptor",json!({"version":super::super::DESCRIPTOR_VERSION,"mode":"continuable"}))]).unwrap();
                source
                    .record_one(Event::new(
                        "subagent/catalog",
                        json!({"childId":id,"mode":"continuable"}),
                    ))
                    .unwrap();
                engine.release_writer(&task);
            }
            let mut h = Header::new(to, 2, None);
            h.parent_session = Some(from.into());
            h.is_seeded = true;
            let target = engine
                .create_child(
                    h,
                    crate::fork::fork_seed(&source.state.lock().unwrap().events, 1),
                )
                .unwrap();
            prepare(&target, from).unwrap();
            source
                .record_one(marker(OUTGOING, json!({"ids":["one","two"],"target":to})))
                .unwrap();
            let child = engine.session("one").unwrap().unwrap();
            engine.open_for_writing(&child).unwrap();
            child
                .record_one(marker(OWNER, json!({"from":from,"target":to})))
                .unwrap();
            for session in [source, target, child] {
                engine.release_writer(&session);
            }
        }
        let current = new_engine();
        assert_eq!(list(&current, from), ["two"]);
        assert_eq!(list(&current, to), ["one"]);
        let first = transfer(&current, request()).await.unwrap();
        assert_eq!(first["transferred"], 2);
        assert_eq!(transfer(&current, request()).await.unwrap(), first);
        assert!(list(&current, from).is_empty());
        assert_eq!(list(&current, to), ["one", "two"]);
        let headers = current.session_headers().await.unwrap();
        assert!(
            headers["one"].parent_session.as_deref() == Some(to)
                && headers["two"].parent_session.as_deref() == Some(to)
        );
    }

    #[test]
    fn ownership_requires_a_contiguous_chain_in_the_current_session() {
        let mut h = Header::new("child", 0, None);
        h.origin = Some("subagent".into());
        h.parent_session = Some("a".into());
        let mut records = vec![marker(OWNER, json!({"from":"b","target":"c"}))];
        assert_eq!(
            effective_header(&h, &records).parent_session.as_deref(),
            Some("a")
        );
        records.push(marker(OWNER, json!({"from":"a","target":"b"})));
        records.push(marker(OWNER, json!({"from":"b","target":"c"})));
        assert_eq!(
            effective_header(&h, &records).parent_session.as_deref(),
            Some("c")
        );
        records.push(Event::new("session/end-seed", json!({"inherited":true})));
        assert_eq!(
            effective_header(&h, &records).parent_session.as_deref(),
            Some("a")
        );
    }
    #[test]
    fn late_parent_input_prevents_context_transfer() {
        let mut events = vec![Event::new(
            "subagent/descriptor",
            json!({"version":super::super::DESCRIPTOR_VERSION,"mode":"continuable"}),
        )];
        assert!(eligible(&events, 100));
        let mut late = Event::new(
            "agent/inbox/spliced",
            json!({"inserted":[{"source":{"kind":"agent-message"}}]}),
        );
        late.time = 101;
        events.push(late);
        assert!(!eligible(&events, 100));
    }
}
