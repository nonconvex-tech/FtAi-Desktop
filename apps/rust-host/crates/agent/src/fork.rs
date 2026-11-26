//! 会话分叉（0.12 会话控制器的 fork 与 `session` 的 buildForkSeed）：从一个会话的某个事件（含）起出一个新的普通会话，
//! 界面的「从这里分叉」与编辑重发都经它（编辑重发在被编辑的那一轮开始之前分叉，再在新会话里发送改过的消息）。
//!
//! - 新会话的日志以来源到分叉点的事件开头（原来的 seq 与时间），之后是 `session/end-seed {inherited: true}`；分叉点停在一轮
//!   中间时以 `forked` 补上闭合事件（措辞说明结果可能在来源里分叉之后才有）。
//! - 会话头记来源（`parentSession`）与 `isSeeded`，工作目录与预设照抄来源的会话头。
//! - 不给分叉点时取最近一轮完成之后，连同下一轮开始之前的零散事件。
//! - 继承的前缀里排着的输入不是新会话的：分叉时在种子的末尾记下撤掉它们（0.12 由界面在分叉后逐条删掉），收件箱同 0.12
//!   从头折叠，两个宿主读这份日志都是空的。
//! - 来源在某个工作区里（子 agent 的会话看它的祖先）时，新会话挂到同一个工作区（同 0.12 会话控制器的 forkWorkspace）。
//! - 新会话交出之前发 `agent/created`（startup）：先只在内存里建好（[`stage`]，会话头与种子），监听者据此看到继承的
//!   前缀；通过后才写下种子、挂到工作区（[`Staged::finish`]）。被拒绝时什么都不留下，错误原样交回。
//!
//! 侧聊是 sessions 插件在分叉之上记下的（哪些会话是侧聊、从哪里开始），不在这里：它在交出之前记下，`agent/created`
//! 的监听者查得到。

use std::sync::Arc;

use ftai_ext::{SESSION_WORKSPACES, SessionWorkspaces};
use ftai_remote::RemoteError;
use ftai_session::{Event, Header, now_millis};
use serde_json::json;

use crate::engine::{Closing, Engine, LiveSession, new_session_id, open_turn_closers};

/// 建普通会话，只复制来源当前的设置，不继承消息、队列或分叉关系。
pub async fn create_with_settings(
    engine: &Engine,
    source_id: &str,
) -> anyhow::Result<Arc<LiveSession>> {
    let source = engine
        .session(source_id)?
        .ok_or_else(|| anyhow::anyhow!("missing session {source_id}"))?;
    let settings = {
        let state = source.state.lock().unwrap();
        // 只取每类最后一次选择；不重新选默认模型，也不复制曾经的工作目录或权限变化通知。
        [
            "working-directory/change",
            "model/selection",
            crate::orchestrator::SELECTION_EVENT,
            "permission/preset",
            "sandbox/mode",
            "approval/policy",
            crate::catalog::WEB_SEARCH_RECORD,
            crate::catalog::DATA_SOURCES_RECORD,
        ]
        .into_iter()
        .filter_map(|kind| {
            state
                .events
                .iter()
                .rfind(|event| event.kind == kind)
                .map(|event| {
                    let mut setting = Event::new(kind, event.data.clone());
                    setting.ignorable = event.ignorable;
                    setting
                })
        })
        .collect::<Vec<_>>()
    };
    let id = new_session_id();
    let header = source.header();
    let preset = engine.session_preset(source_id)?;
    let workspace = engine.context().get(SESSION_WORKSPACES);
    let workspace_id = workspace
        .as_ref()
        .and_then(|workspaces| workspaces.workspace_of(source_id));
    let session = engine
        .create_with(&id, header.cwd.as_deref(), Vec::new(), preset.as_deref())
        .await?;
    if let (Some(workspaces), Some(workspace_id)) = (workspace, workspace_id) {
        workspaces
            .attach_session(&workspace_id, &session.header())
            .await?;
    }
    if !settings.is_empty() {
        engine.open_for_writing(&session)?;
        session.record(settings)?;
    }
    Ok(session)
}

/// 分叉被拒绝（错误码同 0.12 的会话控制器）。
#[derive(Debug)]
pub enum ForkError {
    /// `session/not-found`
    NotFound(String),
    /// `session/fork-unavailable`：没有完成的一轮可以分叉，或给的分叉点不存在。
    Unavailable(String),
    /// `session/workspace-attach-failed`：分叉出来了，但挂不到来源所在的工作区（新会话的 id 与工作区 id、说明）。
    AttachFailed {
        session_id: String,
        workspace_id: String,
        message: String,
    },
    /// `agent/created` 的监听者拒绝了新会话：它的错误，原样交回。
    Rejected(RemoteError),
    Failed(anyhow::Error),
}

/// 不给分叉点时的位置（0.12 的 latestCompletedPrefixBoundary）：最后一个 `turn/end`，连同之后到下一轮开始、下一条交给
/// 模型的用户消息或收件箱改动之前的事件。
fn latest_completed_boundary(events: &[Event]) -> Option<u64> {
    let end = events.iter().rposition(|event| event.kind == "turn/end")?;
    let mut boundary = events[end].seq;
    for event in &events[end + 1..] {
        let input = event.kind == "user/message"
            && event.surface_op == Some(ftai_session::SurfaceOp::Append);
        if event.kind == "turn/start" || input || event.kind == "agent/inbox/spliced" {
            break;
        }
        boundary = event.seq;
    }
    Some(boundary)
}

/// 分叉的种子（0.12 的 buildForkSeed）：到分叉点（含）的事件、继承的标记，以及停在一轮中间时补的闭合事件；最后撤掉
/// 继承来的待处理输入（0.12 由界面在分叉后做，见 [`crate::inbox::clear_inherited`]）。
pub(crate) fn fork_seed(events: &[Event], boundary: u64) -> Vec<Event> {
    let cut = boundary as usize;
    let mut seed = events[..=cut].to_vec();
    let mut marker = Event::new("session/end-seed", json!({ "inherited": true }));
    marker.seq = boundary + 1;
    marker.time = events[cut].time;
    seed.push(marker);
    let closers = open_turn_closers(&seed, Closing::Forked);
    seed.extend(closers);
    let clears = crate::inbox::clear_inherited(&seed);
    seed.extend(clears);
    seed
}

/// 从 `source_id` 的 `at_seq`（含）分叉出新会话并交出（[`stage`] 再 [`Staged::finish`]）；`at_seq` 为 None 时取最近一轮
/// 完成之后。
pub async fn fork(
    engine: &Engine,
    source_id: &str,
    at_seq: Option<u64>,
) -> Result<Arc<LiveSession>, ForkError> {
    stage(engine, source_id, at_seq)?.finish().await
}

/// 分叉出新会话，先只放在内存里：会话头与种子都有了，还没落盘、没发 `agent/created`。交出之前要先记下的（侧聊）在这之后、
/// [`Staged::finish`] 之前做。
pub fn stage<'a>(
    engine: &'a Engine,
    source_id: &str,
    at_seq: Option<u64>,
) -> Result<Staged<'a>, ForkError> {
    stage_as(engine, source_id, at_seq, None)
}

/// 同 [`stage`]，`child_id` 是新会话的 id（0.12 的 `sessions.fork` 可以指定），不给时生成一个。
pub fn stage_as<'a>(
    engine: &'a Engine,
    source_id: &str,
    at_seq: Option<u64>,
    child_id: Option<&str>,
) -> Result<Staged<'a>, ForkError> {
    let source = engine
        .session(source_id)
        .map_err(ForkError::Failed)?
        .ok_or_else(|| ForkError::NotFound(format!("session \"{source_id}\" not found")))?;
    // 分叉点由界面按它看到的事件给出：来源还没取写句柄时，含查看时补上的闭合事件（同 0.12 打开会话即写下的）
    let header = source.header();
    let events = source.viewed_events();
    let boundary = at_seq.or_else(|| latest_completed_boundary(&events));
    let Some(boundary) = boundary.filter(|boundary| {
        events
            .get(*boundary as usize)
            .is_some_and(|event| event.seq == *boundary)
    }) else {
        return Err(ForkError::Unavailable(match at_seq {
            None => format!("session \"{source_id}\" has no completed turn to fork from"),
            Some(at) => format!(
                "event {at} does not exist in session \"{source_id}\" (last seq: {})",
                events
                    .last()
                    .map_or("none".to_owned(), |event| event.seq.to_string())
            ),
        }));
    };
    let id = child_id.map_or_else(crate::engine::new_session_id, str::to_owned);
    let mut child = Header::new(&id, now_millis(), header.cwd.as_deref());
    child.parent_session = Some(header.id.clone());
    child.is_seeded = true;
    child.agent_preset = header.agent_preset.clone();
    let session = engine
        .stage_child(child, fork_seed(&events, boundary))
        .map_err(ForkError::Failed)?;
    Ok(Staged {
        engine,
        source: header,
        // 种子里标记紧跟分叉点，stage_child 按位置编 seq
        inherited_seq: boundary + 1,
        session: Some(session),
    })
}

/// 还没交出的分叉（[`stage`]）。没交出就丢掉时撤下这个会话，什么也不留下。
pub struct Staged<'a> {
    engine: &'a Engine,
    /// 来源的会话头：交出时按它找工作区。
    source: Header,
    inherited_seq: u64,
    session: Option<Arc<LiveSession>>,
}

impl Staged<'_> {
    /// 新会话（还没落盘）：交出之前要记下的据此取 id 与种子（[`LiveSession::viewed_events`]）。
    pub fn session(&self) -> &Arc<LiveSession> {
        self.session
            .as_ref()
            .expect("a staged fork holds its session")
    }

    /// 这次分叉写下的继承标记（`session/end-seed {inherited: true}`）的 seq，即继承来的事件数（0.12 的
    /// inheritedEventCount）。来源自己是分叉出来的（编辑重发过）时，种子里还有祖先那次分叉的标记，都在它之前。
    pub fn inherited_seq(&self) -> u64 {
        self.inherited_seq
    }

    /// 交出新会话：发 `agent/created`（startup），通过后写下种子，挂到来源所在的工作区。被拒绝时会话撤下，报
    /// [`ForkError::Rejected`]。
    pub async fn finish(mut self) -> Result<Arc<LiveSession>, ForkError> {
        let session = self
            .session
            .take()
            .expect("a staged fork holds its session");
        let engine = self.engine;
        match engine.introduce(&session).await {
            Ok(true) => {}
            // 新分出的 id 只有这里在用，不会被别处撤下
            Ok(false) => {
                return Err(ForkError::Failed(anyhow::anyhow!(
                    "the forked session {} was discarded",
                    session.id
                )));
            }
            Err(error) => return Err(ForkError::Rejected(error)),
        }
        if let Err(error) = engine.open_for_writing(&session) {
            engine.discard(&session);
            return Err(ForkError::Failed(error));
        }
        if let Some(workspaces) = engine.ctx.get(SESSION_WORKSPACES)
            && let Some(workspace_id) = source_workspace(engine, &*workspaces, &self.source)
        {
            workspaces
                .attach_session(&workspace_id, &session.header())
                .await
                .map_err(|error| ForkError::AttachFailed {
                    session_id: session.id.clone(),
                    message: format!(
                        "session \"{}\" was forked but could not attach to workspace \"{workspace_id}\": {}",
                        session.id, error.message
                    ),
                    workspace_id,
                })?;
        }
        Ok(session)
    }
}

impl Drop for Staged<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.session.take() {
            self.engine.discard(&session);
        }
    }
}

/// 来源所在的工作区（0.12 的 forkWorkspace）：来源直接所在的；来源是子 agent 的会话时沿血缘找最近的有工作区的祖先。
fn source_workspace(
    engine: &Engine,
    workspaces: &dyn SessionWorkspaces,
    source: &Header,
) -> Option<String> {
    let direct = workspaces.workspace_of(&source.id);
    if direct.is_some() || source.origin.as_deref() != Some("subagent") {
        return direct;
    }
    let mut seen = std::collections::HashSet::from([source.id.clone()]);
    let mut parent = source.parent_session.clone();
    while let Some(id) = parent.filter(|id| seen.insert(id.clone())) {
        if let Some(workspace) = workspaces.workspace_of(&id) {
            return Some(workspace);
        }
        parent = engine
            .session(&id)
            .ok()
            .flatten()
            .and_then(|session| session.header().parent_session);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn event(kind: &str, seq: u64, data: Value) -> Event {
        let mut event = if ftai_session::format::SURFACE_TYPES.contains(&kind) {
            Event::surface(kind, data)
        } else {
            Event::new(kind, data)
        };
        event.seq = seq;
        event.time = 100 + seq;
        event
    }

    fn log() -> Vec<Event> {
        vec![
            event(
                "agent/inbox/spliced",
                0,
                json!({ "target": "next-turn", "start": 0, "inserted": [] }),
            ),
            event("turn/start", 1, json!({ "turn": 1 })),
            event("step/start", 2, json!({ "turn": 1, "step": 1 })),
            event(
                "user/message",
                3,
                json!({ "role": "user", "content": [], "source": { "kind": "user" } }),
            ),
            event("step/end", 4, json!({ "turn": 1, "step": 1 })),
            event(
                "turn/end",
                5,
                json!({ "turn": 1, "reason": { "kind": "completed" } }),
            ),
            event("session/title", 6, json!({ "title": "t" })),
            event(
                "agent/inbox/spliced",
                7,
                json!({ "target": "next-turn", "start": 0, "inserted": [] }),
            ),
            event("turn/start", 8, json!({ "turn": 2 })),
            event("step/start", 9, json!({ "turn": 2, "step": 1 })),
            event(
                "assistant/message",
                10,
                json!({ "turn": 2, "step": 1, "message": { "content": [
                    { "type": "tool-call", "id": "a", "name": "bash", "arguments": "{}" }
                ] } }),
            ),
        ]
    }

    #[test]
    fn the_default_cut_is_after_the_last_completed_turn() {
        // 最后一轮之后的零散事件算进来，排进收件箱的改动之前停下
        assert_eq!(latest_completed_boundary(&log()), Some(6));
        assert_eq!(latest_completed_boundary(&log()[..5]), None);
    }

    #[test]
    fn a_cut_inside_a_turn_is_closed_as_forked() {
        let seed = fork_seed(&log(), 10);
        let tail: Vec<(&str, Value)> = seed[11..]
            .iter()
            .map(|event| (event.kind.as_str(), event.data.clone()))
            .collect();
        assert_eq!(tail[0], ("session/end-seed", json!({ "inherited": true })));
        assert_eq!(seed[11].time, 110, "the marker reuses the cut event's time");
        assert_eq!(tail[1].0, "tool/result");
        assert_eq!(tail[1].1["message"]["id"], "forked-tool-result-a-12");
        assert_eq!(tail[1].1["error"]["code"], "TOOL_NOT_STARTED");
        assert!(
            tail[1].1["message"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .starts_with("The history inherited by this branch has no record")
        );
        assert_eq!(tail[2], ("step/end", json!({ "turn": 2, "step": 1 })));
        assert_eq!(
            tail[3],
            (
                "turn/end",
                json!({ "turn": 2, "reason": { "kind": "forked" } })
            )
        );
        // 停在两轮之间时只有标记
        assert_eq!(fork_seed(&log(), 6).len(), 8);
    }

    #[test]
    fn inherited_pending_input_is_withdrawn_in_the_seed() {
        let message = |id: &str| json!({ "content": [], "source": { "kind": "user" }, "role": "user", "id": id });
        let mut events = log()[..7].to_vec();
        events.push(event(
            "agent/inbox/spliced",
            7,
            json!({ "target": "next-turn", "start": 0, "inserted": [message("q1"), message("q2")] }),
        ));
        events.push(event(
            "agent/inbox/spliced",
            8,
            json!({ "target": "next-step", "start": 0, "inserted": [message("s1")] }),
        ));
        let seed = fork_seed(&events, 8);
        let clears: Vec<Value> = seed[10..].iter().map(|event| event.data.clone()).collect();
        let withdrawn = |target: &str| json!({ "target": target, "start": 0, "removedCount": 1, "inserted": [], "outcome": "canceled" });
        assert_eq!(
            clears,
            [
                withdrawn("next-step"),
                withdrawn("next-turn"),
                withdrawn("next-turn")
            ]
        );
        assert_eq!(
            crate::inbox::Inbox::fold(&seed),
            crate::inbox::Inbox::default()
        );
    }
}
