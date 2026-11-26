//! 消息投影（0.12 的 `ctx.sessions.registerMessageProjection`）：插件拥有的事件改写既有消息的内容。
//!
//! - 不扩大会话写法：这种事件就是插件记录（可忽略，不进模型可见节点），改写只在派生时留在内存里，日志里的事件本身不变。卸载插件后
//!   记录被忽略，模型看到的回到原文。
//! - 投影在插件进程里跑，派生之前宿主等回调（[`Engine::project_messages`]），结果留在 [`Projected`]，同步读取的地方（计量、Guardian）
//!   经 [`LiveSession::model_events`] 看到同一份。只有带已登记事件类型的会话才有这个开销：别的会话只在内存里扫一遍新事件。
//! - fail-closed：超时、插件进程不在、抛错或改写不合规时派生失败，这一步失败，不能按原文发给模型。插件进程还没起好时登记表是空的，
//!   分不清「没有这项登记」与「还没登记」：正在起（[`PluginProcess::Starting`]）时带第三方记录的会话先等它起好；崩溃后在退避、
//!   要过一阵才重启（[`PluginProcess::BackingOff`]）时直接失败，不让每次派生都等到上限。

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use ftai_ext::{ApiError, Callback, MessageProjectionCall};
use ftai_framework::Context;
use ftai_llm::{ErrorCode, LlmError};
use ftai_session::Event;
use serde_json::{Map, Value};
use tokio::sync::watch;

use crate::context;
use crate::engine::{Engine, LiveSession, event_json, is_plugin_record_type};

/// 等插件答复一次投影的上限，超时这一步失败。
const CALL_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(100)
} else {
    Duration::from_secs(30)
};
/// 等插件进程起好的上限（拉起加激活），超时这一步失败。退避期间不等，见 [`PluginProcess::BackingOff`]。
const READY_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(100)
} else {
    Duration::from_secs(60)
};
/// FtAi 自己的记录类型（核心插件写的 `plugin:ftai/...`）：不能登记投影，所以不用等插件进程，普通会话的路径不变。
const RESERVED_PREFIX: &str = "plugin:ftai/";

/// 第三方的记录：可能有投影要解释。
fn candidate(event: &Event) -> bool {
    event.ignorable && event.kind.starts_with("plugin:") && !event.kind.starts_with(RESERVED_PREFIX)
}

/// 一个会话折叠到哪里、改写了哪些消息（节点的 seq → 改写后的消息）。只在内存里，再读进来时重新问插件。
#[derive(Default)]
pub(crate) struct Projected {
    generation: u64,
    /// 下一个没看过的事件的下标。
    next: usize,
    pub(crate) messages: HashMap<u64, Value>,
}

/// 派生失败：这一步不能继续。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionFailure(String);

impl std::fmt::Display for ProjectionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ProjectionFailure {}

impl From<ProjectionFailure> for LlmError {
    fn from(failure: ProjectionFailure) -> LlmError {
        LlmError {
            recoverable: false,
            ..LlmError::new(ErrorCode::MessageProjection, failure.0)
        }
    }
}

/// 插件进程的状态，定下派生遇到表里没有的第三方记录时怎么办（[`MessageProjections::resolve`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginProcess {
    /// 没有插件进程，或它已经激活完：登记表可信，表里没有就是没有投影。
    Ready,
    /// 正在拉起或激活（第一次、装卸插件换进程、退避结束后的重启）：等它起好。
    Starting,
    /// 崩溃后在退避，要过一阵才重启：直接失败。
    BackingOff,
}

/// 插件登记的投影：事件类型 → 回到插件进程的回调。
pub struct MessageProjections {
    table: Mutex<HashMap<String, Callback>>,
    /// 登记表每变一次加一：已经折叠的会话要按新的表重来。
    generation: AtomicU64,
    process: watch::Sender<PluginProcess>,
}

impl Default for MessageProjections {
    fn default() -> MessageProjections {
        MessageProjections {
            table: Mutex::default(),
            generation: AtomicU64::new(0),
            process: watch::channel(PluginProcess::Ready).0,
        }
    }
}

impl MessageProjections {
    /// 登记一项，随 `scope` 撤销。
    pub fn register(
        self: &Arc<Self>,
        scope: &Context,
        event_type: &str,
        project: Callback,
    ) -> anyhow::Result<()> {
        if !is_plugin_record_type(event_type) || event_type.starts_with(RESERVED_PREFIX) {
            return Err(ApiError::new(
                "session/event-type-not-allowed",
                format!("cannot project events of type `{event_type}`"),
            )
            .into());
        }
        {
            let mut table = self.table.lock().unwrap();
            if table.contains_key(event_type) {
                return Err(ApiError::new(
                    "session/message-projection-exists",
                    format!("session message projection `{event_type}` is already registered"),
                )
                .into());
            }
            table.insert(event_type.to_owned(), project);
        }
        self.generation.fetch_add(1, Ordering::AcqRel);
        let (projections, event_type) = (self.clone(), event_type.to_owned());
        scope.effect(move || {
            projections.table.lock().unwrap().remove(&event_type);
            projections.generation.fetch_add(1, Ordering::AcqRel);
        });
        Ok(())
    }

    /// 插件进程的状态：进程退出时在撤销它的登记之前离开 [`PluginProcess::Ready`]，激活完回到它。
    pub fn set_process(&self, process: PluginProcess) {
        self.process.send_replace(process);
    }

    fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// 这种事件的投影。表里没有而插件进程正在起时先等：不等的话它的记录会被当成没有投影，按原文发给模型。等的过程中进了退避
    /// 也直接失败。
    async fn resolve(&self, kind: &str) -> Result<Option<Callback>, ProjectionFailure> {
        if let Some(project) = self.table.lock().unwrap().get(kind) {
            return Ok(Some(project.clone()));
        }
        let mut process = self.process.subscribe();
        let settled = *tokio::time::timeout(
            READY_TIMEOUT,
            process.wait_for(|process| *process != PluginProcess::Starting),
        )
        .await
        .map_err(|_| {
            ProjectionFailure(format!(
                "the plugin process is not running; cannot tell whether `{kind}` changes the messages"
            ))
        })?
        .map_err(|_| ProjectionFailure("the plugin process supervisor is gone".to_owned()))?;
        if settled == PluginProcess::BackingOff {
            return Err(ProjectionFailure(format!(
                "the plugin process is restarting after a crash; cannot tell whether `{kind}` changes the messages"
            )));
        }
        Ok(self.table.lock().unwrap().get(kind).cloned())
    }
}

/// 换掉事件里的消息（同 [`context::harness_message`] 读的位置）。
fn with_message(event: &mut Event, message: Value) {
    if event.kind == "user/message" {
        event.data = message;
    } else {
        event.data["message"] = message;
    }
}

/// 消息里除了内容的部分：身份、角色与来源都不能改。
fn identity(message: &Value) -> Map<String, Value> {
    let mut rest = message.as_object().cloned().unwrap_or_default();
    rest.remove("content");
    rest
}

fn tool_calls(message: &Value) -> Vec<&Value> {
    message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "tool-call")
        .collect()
}

/// 一项改写合规：对象是这个事件之前的可见节点，只改内容，块的类型属于这个角色。系统提示不让改：那是宿主的约束；工具调用不让改：
/// 它要与工具结果配对。
fn check_update(events: &[Event], nodes: &[u64], seq: u64, message: &Value) -> Result<(), String> {
    if !nodes.contains(&seq) {
        return Err(format!("seq {seq} is not a model-visible message"));
    }
    let original = events
        .get(seq as usize)
        .and_then(context::harness_message)
        .ok_or_else(|| format!("seq {seq} has no message"))?;
    if identity(message) != identity(original) {
        return Err(format!("seq {seq}: only the content may change"));
    }
    let allowed: &[&str] = match original["role"].as_str() {
        Some("user" | "tool") => &["text", "image", "file"],
        Some("assistant") => &["text", "reasoning", "tool-call"],
        role => return Err(format!("seq {seq}: {role:?} messages cannot be changed")),
    };
    let blocks = message["content"]
        .as_array()
        .ok_or_else(|| format!("seq {seq}: content is not an array"))?;
    if let Some(block) = blocks.iter().find(|block| {
        !block["type"]
            .as_str()
            .is_some_and(|kind| allowed.contains(&kind))
    }) {
        return Err(format!(
            "seq {seq}: unexpected block type {}",
            block["type"]
        ));
    }
    if tool_calls(message) != tool_calls(original) {
        return Err(format!("seq {seq}: tool calls cannot be changed"));
    }
    Ok(())
}

impl Engine {
    pub fn message_projections(&self) -> &Arc<MessageProjections> {
        &self.projections
    }

    /// 让这个会话的改写追上日志。派生模型消息之前调用；没有要解释的事件时不跨进程，也不排队。
    pub async fn project_messages(&self, session: &LiveSession) -> Result<(), ProjectionFailure> {
        if session.projection_settled(self.projections.generation()) {
            return Ok(());
        }
        let _serial = session.projecting.lock().await;
        'fold: loop {
            let generation = self.projections.generation();
            if session.projection_settled(generation) {
                return Ok(());
            }
            let (events, start, mut messages) = session.projection_input(generation);
            for (index, event) in events.iter().enumerate().skip(start) {
                if !candidate(event) {
                    continue;
                }
                let project = self.projections.resolve(&event.kind).await?;
                if let Some(project) = project {
                    let updates = project_once(&project, &session.id, &events, index, &messages)
                        .await
                        .map_err(|message| {
                            ProjectionFailure(format!(
                                "message projection `{}` failed: {message}",
                                event.kind
                            ))
                        })?;
                    messages.extend(updates);
                }
                // 登记表变了（插件进程重启后重新登记、插件停用）：按新的表从头来
                if self.projections.generation() != generation {
                    continue 'fold;
                }
            }
            // 一次换上：别处同步读到的要么是旧的一份，要么是新的一份
            if self.projections.generation() == generation {
                session.state.lock().unwrap().projected = Projected {
                    generation,
                    next: events.len(),
                    messages,
                };
            }
        }
    }
}

/// 问插件一次，核对它的改写。
async fn project_once(
    project: &Callback,
    session_id: &str,
    events: &[Event],
    index: usize,
    messages: &HashMap<u64, Value>,
) -> Result<Vec<(u64, Value)>, String> {
    let prefix = &events[..index];
    let nodes: Vec<u64> = context::surface(prefix)
        .into_iter()
        .map(|node| prefix[node].seq)
        .collect();
    let mut projected: Vec<(u64, Value)> = messages
        .iter()
        .map(|(seq, message)| (*seq, message.clone()))
        .collect();
    projected.sort_by_key(|(seq, _)| *seq);
    let call = MessageProjectionCall {
        session_id: session_id.to_owned(),
        event: event_json(&events[index]),
        nodes: nodes.clone(),
        events: prefix.iter().map(event_json).collect(),
        base_seq: 0,
        messages: projected,
    };
    let input = serde_json::to_value(call).map_err(|error| error.to_string())?;
    let reply = tokio::time::timeout(CALL_TIMEOUT, project(input))
        .await
        .map_err(|_| "timed out".to_owned())?
        .map_err(|error| format!("{error:#}"))?;
    let updates: Vec<(u64, Value)> =
        serde_json::from_value(reply).map_err(|error| format!("invalid reply: {error}"))?;
    for (seq, message) in &updates {
        check_update(events, &nodes, *seq, message)?;
    }
    Ok(updates)
}

impl LiveSession {
    /// 这个代际下已经没有要解释的事件：直接记到日志末尾。代际变了时旧的改写作废，但只有真的有候选才要问插件。
    fn projection_settled(&self, generation: u64) -> bool {
        let mut state = self.state.lock().unwrap();
        let start = if state.projected.generation == generation {
            state.projected.next
        } else {
            0
        };
        if state
            .events
            .get(start..)
            .unwrap_or(&[])
            .iter()
            .any(candidate)
        {
            return false;
        }
        let next = state.events.len();
        if state.projected.generation == generation {
            state.projected.next = next;
        } else {
            state.projected = Projected {
                generation,
                next,
                messages: HashMap::new(),
            };
        }
        true
    }

    /// 折叠的起点：整份日志（下标就是 seq）、从哪个事件开始、已有的改写。
    fn projection_input(&self, generation: u64) -> (Vec<Event>, usize, HashMap<u64, Value>) {
        let state = self.state.lock().unwrap();
        let (start, messages) = if state.projected.generation == generation {
            (state.projected.next, state.projected.messages.clone())
        } else {
            (0, HashMap::new())
        };
        (state.events.clone(), start, messages)
    }

    /// 派生模型消息用的事件：日志加上此刻的改写。日志本身不变，没有改写时就是日志。读之前要先
    /// [`Engine::project_messages`]；它之后才写下的记录还没算进来。
    pub(crate) fn model_events(&self) -> Vec<Event> {
        let state = self.state.lock().unwrap();
        let mut events = state.events.clone();
        for (seq, message) in &state.projected.messages {
            if let Some(event) = events.get_mut(*seq as usize) {
                with_message(event, message.clone());
            }
        }
        events
    }

    /// 模型此刻看到的消息（0.12 的 `session.deriveMessages()`），先 [`Engine::project_messages`]。
    pub fn derived_messages(&self) -> Vec<Value> {
        context::derived_messages(&self.model_events())
    }

    /// 一条事件（v4 的行）对应的模型可见消息（0.12 的 `session.deriveEventMessage()`），先 [`Engine::project_messages`]。
    /// 行的形状不对时报错。
    pub fn derive_event_message(&self, event: &Value) -> anyhow::Result<Option<Value>> {
        let mut event = Event::from_line(&event.to_string())?;
        let state = self.state.lock().unwrap();
        if let Some(message) = state.projected.messages.get(&event.seq) {
            with_message(&mut event, message.clone());
        }
        Ok(context::derive_event_message(&state.events, &event))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use ftai_framework::App;
    use ftai_llm::routes::ModelRoutes;
    use futures::FutureExt;
    use serde_json::json;

    use super::*;

    const RECORD: &str = "plugin:demo/redact";

    fn engine(app: &App, home: &std::path::Path) -> Arc<Engine> {
        Arc::new(Engine::new(
            app.context().clone(),
            home,
            &home.join("agents"),
            home.to_path_buf(),
            ftai_llm::http_client().unwrap(),
            Arc::new(ModelRoutes::default()),
        ))
    }

    /// 一个会话：一条用户消息（seq 0）与一条第三方记录（seq 1）。
    async fn session_with_record(engine: &Engine) -> Arc<LiveSession> {
        let session = engine.create("session-p", None).await.unwrap();
        engine.open_for_writing(&session).unwrap();
        session
            .record_one(Event::surface(
                "user/message",
                json!({ "role": "user", "id": "m1", "source": { "kind": "user" }, "content": [{ "type": "text", "text": "secret" }] }),
            ))
            .unwrap();
        engine
            .append_plugin_record("session-p", RECORD, json!({}))
            .unwrap();
        session
    }

    fn visible_text(session: &LiveSession) -> String {
        session.model_messages()[0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn rewrite(text: &'static str) -> Callback {
        Arc::new(move |_| {
            async move {
                Ok(json!([[0, { "role": "user", "id": "m1", "source": { "kind": "user" }, "content": [{ "type": "text", "text": text }] }]]))
            }
            .boxed()
        })
    }

    #[tokio::test]
    async fn rewrites_stay_in_memory_and_follow_the_registration() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = session_with_record(&engine).await;
        // 没有登记：记录被忽略，原文
        engine.project_messages(&session).await.unwrap();
        assert_eq!(visible_text(&session), "secret");

        let scope = app.context().child("projection");
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let project: Callback = Arc::new(move |input| {
            counted.fetch_add(1, Ordering::SeqCst);
            assert_eq!(input["nodes"], json!([0]));
            assert_eq!(input["event"]["seq"], 1);
            rewrite("redacted")(input)
        });
        engine
            .message_projections()
            .register(&scope, RECORD, project)
            .unwrap();
        engine.project_messages(&session).await.unwrap();
        assert_eq!(visible_text(&session), "redacted");
        // 日志不变；派生结果缓存，下一次不再问插件
        assert_eq!(
            session.events_json()[0]["data"]["content"][0]["text"],
            "secret"
        );
        engine.project_messages(&session).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // 同一个类型只能有一项
        assert!(
            engine
                .message_projections()
                .register(&scope, RECORD, rewrite("again"))
                .is_err()
        );

        // 撤销（插件停用、卸载）：记录被忽略，回到原文
        scope.dispose();
        engine.project_messages(&session).await.unwrap();
        assert_eq!(visible_text(&session), "secret");
    }

    #[tokio::test]
    async fn failures_never_fall_back_to_the_original() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = session_with_record(&engine).await;
        let projections = engine.message_projections().clone();

        // 超时
        let scope = app.context().child("hang");
        let hang: Callback = Arc::new(|_| futures::future::pending().boxed());
        projections.register(&scope, RECORD, hang).unwrap();
        assert!(engine.project_messages(&session).await.is_err());
        scope.dispose();

        // 抛错
        let scope = app.context().child("throw");
        let throw: Callback = Arc::new(|_| async { anyhow::bail!("boom") }.boxed());
        projections.register(&scope, RECORD, throw).unwrap();
        let failed = engine.project_messages(&session).await.unwrap_err();
        assert!(failed.to_string().contains("boom"), "{failed}");
        scope.dispose();

        // 改写不合规：改了身份、改了不是节点的 seq
        for reply in [
            json!([[0, { "role": "user", "id": "other", "source": { "kind": "user" }, "content": [] }]]),
            json!([[1, { "role": "user", "id": "m1", "source": { "kind": "user" }, "content": [] }]]),
        ] {
            let scope = app.context().child("invalid");
            let invalid: Callback = Arc::new(move |_| {
                let reply = reply.clone();
                async move { Ok(reply) }.boxed()
            });
            projections.register(&scope, RECORD, invalid).unwrap();
            assert!(engine.project_messages(&session).await.is_err());
            scope.dispose();
        }

        // 插件进程正在起：等不到它起好就失败，起好之后还是没有这项登记才算没有投影
        projections.set_process(PluginProcess::Starting);
        let failed = engine.project_messages(&session).await.unwrap_err();
        assert!(failed.to_string().contains("not running"), "{failed}");
        projections.set_process(PluginProcess::Ready);
        engine.project_messages(&session).await.unwrap();
        assert_eq!(visible_text(&session), "secret");
    }

    /// 崩溃后在退避：不等它重启，直接失败；正在起时等着，等的过程中进了退避也随即失败。
    #[tokio::test]
    async fn a_crashed_plugin_process_fails_at_once_while_it_backs_off() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = session_with_record(&engine).await;
        let projections = engine.message_projections().clone();

        projections.set_process(PluginProcess::BackingOff);
        let failed = engine.project_messages(&session).await.unwrap_err();
        assert!(
            failed.to_string().contains("restarting after a crash"),
            "{failed}"
        );

        projections.set_process(PluginProcess::Starting);
        let backing_off = {
            let projections = projections.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                projections.set_process(PluginProcess::BackingOff);
            }
        };
        let (failed, ()) = tokio::join!(engine.project_messages(&session), backing_off);
        let failed = failed.unwrap_err();
        assert!(
            failed.to_string().contains("restarting after a crash"),
            "{failed}"
        );
    }

    #[tokio::test]
    async fn sessions_without_third_party_records_never_wait() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = engine.create("session-q", None).await.unwrap();
        engine.open_for_writing(&session).unwrap();
        engine
            .append_plugin_record("session-q", "plugin:ftai/web-search", json!({}))
            .unwrap();
        engine
            .message_projections()
            .set_process(PluginProcess::BackingOff);
        engine.project_messages(&session).await.unwrap();
    }
}
