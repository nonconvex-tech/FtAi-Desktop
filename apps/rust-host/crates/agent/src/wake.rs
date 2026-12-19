//! 内部通知的保存和调度分开处理。会话锁串行化停止、额度失败、入队与开轮，写锁重取时从同一份日志重建许可。
//! 暂停和恢复只影响目标会话。父子间的通知随启动时的父会话版本送回，不能借后来的一次用户输入重启旧工作。

use std::collections::HashSet;
use std::sync::{Arc, Weak};

use ftai_llm::routes::Resolved;
use ftai_session::{Event, Header};
use serde_json::{Value, json};

use crate::engine::{Engine, LiveSession, SessionState};
use crate::inbox::{Inbox, Target};

pub(crate) const STATE: &str = "plugin:ftai/wake-state";
pub(crate) const NOTIFICATION: &str = "plugin:ftai/notification";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Mode {
    #[default]
    Ready,
    Stopped,
    Paused,
    Quota,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Stopped => "stopped",
            Self::Paused => "paused",
            Self::Quota => "quota",
        }
    }

    fn event(self) -> Event {
        marker(STATE, json!({ "state": self.name() }))
    }
}

/// 只有宿主的发送入口能指定主动输入。不能从插件可写的消息正文、role 或 source 推断解除暂停的权限。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Admission {
    User,
    Schedule,
    Other,
    Unavailable,
}

#[derive(Default)]
pub(crate) struct State {
    mode: Mode,
    epoch: u64,
    stopped_at: u64,
    // 只保留宿主本次接收的插话与新计划触发，重放队列本身不构成新的调度许可。
    pub(crate) admitted: HashSet<String>,
    seen: HashSet<(String, String)>,
    // 进度与分批结算只在下一次正常步骤交付，不能作为单独的插话使驱动继续运行。
    deferred: Vec<(Value, Option<Weak<Resolved>>)>,
}

fn marker(kind: &str, data: Value) -> Event {
    let mut event = Event::new(kind, data);
    event.ignorable = true;
    event
}

pub(crate) fn quota(code: &str, provider_code: Option<&str>) -> bool {
    matches!(code, "QUOTA" | "ACCOUNT_QUOTA")
        || matches!(provider_code, Some("QUOTA" | "ACCOUNT_QUOTA"))
}

/// 父发给子的是指令，子发给父的才是回报。不能按 role 区分，三类内部消息都用 user/message 表示。
pub(crate) fn report(header: &Header, message: &Value) -> bool {
    let source = &message["source"];
    match source["kind"].as_str() {
        // 接替后原始 parent_session 不变。子会话收到的是父指令，来源身份与直接控制权由发送方验证。
        Some("agent-message") => {
            header.origin.is_none()
                || matches!(source["intent"].as_str(), Some("progress" | "decision"))
        }
        Some("subagent-settled" | "tool-jobs") => true,
        _ => false,
    }
}

fn key(message: &Value) -> Option<(String, String)> {
    let source = &message["source"];
    let kind = source["kind"].as_str()?;
    let id = match kind {
        "subagent-settled" => source["runId"].as_str(),
        // Job ID 只在当前宿主进程唯一，重启后可复用。
        "tool-jobs" => {
            if let (Some(job), Some(start)) =
                (source["jobId"].as_str(), source["startedAt"].as_u64())
            {
                return Some((kind.to_owned(), format!("{start}:{job}")));
            }
            None
        }
        // 同一执行可以发出多个进度和决策请求，每条消息分别处理。
        "agent-message" => None,
        _ => return None,
    };
    Some((
        kind.to_owned(),
        id.or_else(|| message["id"].as_str())?.to_owned(),
    ))
}

pub(crate) fn notification(message: &Value, reason: &str) -> Event {
    marker(
        NOTIFICATION,
        json!({ "message": message, "reason": reason }),
    )
}

impl State {
    pub(crate) fn fold(events: &[Event]) -> Self {
        let mut state = Self::default();
        let mut legacy = true;
        for event in events {
            // 旧记录没有 ready 事件。只有已进入后续轮次的真实输入能盖过旧停止，工具回报不能。
            if event.kind == "session/end-seed" && event.data["inherited"] == true {
                legacy = true;
            } else if event.kind == STATE {
                legacy = false;
            } else if legacy
                && event.kind == "user/message"
                && event.data["source"]["kind"] == "user"
            {
                state.mode = Mode::Ready;
            }
            state.apply(event);
        }
        state
    }

    pub(crate) fn apply(&mut self, event: &Event) {
        let data = &event.data;
        let mode = match event.kind.as_str() {
            // 分叉只共享前缀历史，不能继承原会话的控制状态、未读回报和去重表。普通重开也有 end-seed，但不带 inherited。
            "session/end-seed" if data["inherited"] == true => {
                *self = Self::default();
                return;
            }
            STATE => match data["state"].as_str() {
                Some("ready") => Mode::Ready,
                Some("paused") => Mode::Paused,
                Some("quota") => Mode::Quota,
                _ => Mode::Stopped,
            },
            // 兼容没有控制记录的旧日志。在已有暂停的情况下，迟到的 turn/end 不能把显式暂停降级为普通停止。
            "turn/end" if !self.blocked() => {
                let reason = &data["reason"];
                let failure = &reason["error"];
                match reason["kind"].as_str() {
                    Some("aborted") if reason["reason"]["kind"] == "user" => Mode::Stopped,
                    Some("error")
                        if quota(
                            failure["code"].as_str().unwrap_or_default(),
                            failure["providerCode"].as_str(),
                        ) =>
                    {
                        Mode::Quota
                    }
                    _ => return,
                }
            }
            NOTIFICATION => {
                let message = &data["message"];
                if let Some(key) = key(message)
                    && self.seen.insert(key)
                    && data["reason"] == "deferred"
                    && data["restricted"] != true
                    && !self.blocked()
                {
                    self.deferred.push((message.clone(), None));
                }
                return;
            }
            "agent/inbox/spliced" => {
                self.seen.extend(
                    data["inserted"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(key),
                );
                return;
            }
            "user/message" => {
                if let Some(id) = data["id"].as_str() {
                    self.admitted.remove(id);
                    self.deferred.retain(|(pending, _)| pending["id"] != id);
                }
                return;
            }
            _ => return,
        };
        self.mode = mode;
        if self.blocked() {
            // seq 从 0 起，0 专留给尚未发生过停止的会话。恢复不倒退版本，避免迟到回执越过停止边界。
            self.epoch = event.seq + 1;
            self.stopped_at = event.time;
            self.deferred.clear();
            if mode == Mode::Paused {
                self.admitted.clear();
            }
        }
    }

    pub(crate) fn blocked(&self) -> bool {
        self.mode != Mode::Ready
    }

    pub(crate) fn stopped(&self) -> bool {
        self.mode == Mode::Stopped
    }

    pub(crate) fn paused(&self) -> bool {
        self.mode == Mode::Paused
    }

    pub(crate) fn duplicate(&self, message: &Value) -> bool {
        key(message).is_some_and(|key| self.seen.contains(&key))
    }

    pub(crate) fn hold(&self, message: &Value) -> Option<&'static str> {
        let source = &message["source"];
        if self.blocked() {
            return Some(self.mode.name());
        }
        if source["wake"] == false {
            return Some("muted");
        }
        if source["wakeEpoch"]
            .as_u64()
            .is_some_and(|epoch| epoch != self.epoch)
            || (source["kind"] == "tool-jobs"
                && self.epoch != 0
                && source["startedAt"]
                    .as_u64()
                    .is_some_and(|start| start <= self.stopped_at))
        {
            return Some("stale");
        }
        if source["defer"] == true
            || (source["kind"] == "agent-message" && source["intent"] != "decision")
        {
            return Some("deferred");
        }
        None
    }

    pub(crate) fn defer_restricted(&mut self, message: Value, route: &Arc<Resolved>) {
        self.deferred.push((message, Some(Arc::downgrade(route))));
    }

    pub(crate) fn include_deferred(
        &mut self,
        claimed: &mut Vec<Value>,
        subscription: Option<&Resolved>,
    ) {
        // 只借用当前步骤已经独立取得的授权。旧订阅的回报不能转给另一个账号，也不从历史恢复密钥或路由。
        let pending =
            self.deferred
                .drain(..)
                .filter_map(|(message, bound)| match (bound, subscription) {
                    (None, None) => Some(message),
                    (Some(bound), Some(route))
                        if bound
                            .upgrade()
                            .is_some_and(|old| route.same_subscription(&old)) =>
                    {
                        Some(message)
                    }
                    _ => None,
                });
        claimed.splice(..0, pending);
    }

    pub(crate) fn can_start(&self, inbox: &Inbox) -> bool {
        if !self.blocked() {
            return inbox.has_pending();
        }
        inbox
            .next_step
            .iter()
            .any(|message| self.permitted(message))
    }

    fn permitted(&self, message: &Value) -> bool {
        matches!(
            message["source"]["kind"].as_str(),
            Some("user" | "schedule")
        ) && message["id"]
            .as_str()
            .is_some_and(|id| self.admitted.contains(id))
    }

    pub(crate) fn user_resume(&self, inbox: &Inbox) -> Option<Event> {
        // 独立的新计划触发不沿用上一次的额度错误，也不能解除用户暂停。真实输入在真正开轮时生效。
        (self.blocked()
            && inbox.next_step.iter().any(|message| {
                self.permitted(message)
                    && (message["source"]["kind"] == "user" || self.mode == Mode::Quota)
            }))
        .then(|| Mode::Ready.event())
    }
}

pub(crate) fn returning(state: &SessionState, claimed: Vec<Value>) -> (Vec<Value>, Vec<Event>) {
    let mut held = Vec::new();
    let restored = claimed
        .into_iter()
        .filter(|message| {
            if !state.wake.blocked() {
                return true;
            }
            if report(&state.header, message) {
                held.push(notification(message, state.wake.mode.name()));
                return false;
            }
            // Goal 预订会随取消失效，不能在解除暂停后再认领。
            message["source"]["kind"] != "goal"
        })
        .collect();
    (restored, held)
}

pub(crate) fn blocked(session: &LiveSession) -> bool {
    session.state.lock().unwrap().wake.blocked()
}

pub(crate) fn quota_blocked(session: &LiveSession) -> bool {
    session.state.lock().unwrap().wake.mode == Mode::Quota
}

pub(crate) fn epoch(session: &LiveSession) -> u64 {
    session.state.lock().unwrap().wake.epoch
}

/// 订阅权限只活在原进程。已入队但未认领的回报在冷重开时只留档，不能跟着新账号的输入发出去。
pub(crate) fn retire_unbound_reports(state: &SessionState) -> Vec<Event> {
    let mut events = Vec::new();
    for target in [Target::NextStep, Target::NextTurn] {
        for (index, message) in state.inbox.list(target).iter().enumerate().rev() {
            if message["source"]["restricted"] != true || !report(&state.header, message) {
                continue;
            }
            if message["id"]
                .as_str()
                .is_some_and(|id| state.queued_subscriptions.contains_key(id))
            {
                continue;
            }
            if let Some((change, _)) = state.inbox.splice(target, index, 1, Vec::new(), true) {
                events.push(notification(message, "unavailable"));
                events.push(Event::new("agent/inbox/spliced", change));
            }
        }
    }
    events
}

/// 同一批日志同时保存拦截点、未送达的内部结果与队列移除；按逆序删去部分项，保留其他排队项的原始顺序与订阅授权。
fn block_locked(session: &LiveSession, state: &mut SessionState, mode: Mode) -> anyhow::Result<()> {
    let mut events = vec![mode.event()];
    let mut discarded = Vec::new();
    let mut steers = Vec::new();
    for target in [Target::NextStep, Target::NextTurn] {
        for (index, message) in state.inbox.list(target).iter().enumerate().rev() {
            if report(&state.header, message) {
                events.push(notification(message, mode.name()));
                if let Some(id) = message["id"].as_str() {
                    discarded.push(id.to_owned());
                }
            } else if target == Target::NextStep
                && message["source"]["kind"] == "user"
                && (mode == Mode::Paused || !state.wake.permitted(message))
            {
                // 开轮前就被停止的首条输入不能和下一条用户消息拼成插话。
                steers.push(message.clone());
            } else {
                continue;
            }
            let (splice, _) = state
                .inbox
                .splice(target, index, 1, Vec::new(), true)
                .expect("pending message");
            events.push(Event::new("agent/inbox/spliced", splice));
        }
    }
    steers.reverse();
    if let Some((splice, _)) = state.inbox.splice(Target::NextTurn, 0, 0, steers, false) {
        events.push(Event::new("agent/inbox/spliced", splice));
    }
    state.wake_requested = false;
    session.record_locked(state, events)?;
    for id in discarded {
        state.queued_subscriptions.remove(&id);
    }
    Ok(())
}

fn suspend(engine: &Engine, session: &LiveSession, mode: Mode) -> anyhow::Result<()> {
    engine.open_for_writing(session)?;
    let mut state = session.state.lock().unwrap();
    let mode = if state.wake.mode == Mode::Paused {
        Mode::Paused
    } else {
        mode
    };
    let written = block_locked(session, &mut state, mode);
    // 即使写盘失败也必须向本次执行发出取消，调用方会得到持久化失败。
    if let Some(cancel) = &state.cancel {
        cancel.send_replace(true);
        state.cancel_reason = json!({ "kind": "user" });
    }
    drop(state);
    // Goal 的锁序是 runtime -> session。退出会话锁后撤销已预订的轮次，覆盖驱动刚好已结束的窗口。
    crate::goal::turn_ended(engine, session, &json!({ "kind": "aborted" }));
    written
}

pub(crate) fn stop(engine: &Engine, session: &LiveSession) -> anyhow::Result<()> {
    suspend(engine, session, Mode::Stopped)
}

pub(crate) fn pause(engine: &Engine, session: &LiveSession) -> anyhow::Result<()> {
    suspend(engine, session, Mode::Paused)
}

/// 持锁取得失败时的版本，只有首次发现额度不足的请求可向同代委派传播。
pub(crate) fn block_quota(session: &LiveSession) -> anyhow::Result<Option<u64>> {
    let mut state = session.state.lock().unwrap();
    if state.wake.blocked() {
        return Ok(None);
    }
    let previous = state.wake.epoch;
    block_locked(session, &mut state, Mode::Quota)?;
    Ok(Some(previous))
}

/// 调用方先校验恢复权限和目标模型，再显式投递新输入。解除暂停本身不重放历史通知也不开轮。
pub(crate) fn resume(engine: &Engine, session: &LiveSession) -> anyhow::Result<()> {
    engine.open_for_writing(session)?;
    let mut state = session.state.lock().unwrap();
    if state.wake.blocked() {
        session.record_locked(&mut state, vec![Mode::Ready.event()])?;
    }
    Ok(())
}

/// 旧 Goal 的自动续跑不能恢复会话。用户重新创建或恢复 Goal 时，必须是拦截点之后的新修订，且上一轮已退出。
pub(crate) fn reserve_goal(session: &LiveSession, message: Value) -> anyhow::Result<bool> {
    let mut state = session.state.lock().unwrap();
    if state.running {
        return Ok(false);
    }
    let mut events = Vec::new();
    if state.wake.blocked() {
        let explicit = state
            .events
            .iter()
            .rev()
            .take_while(|event| event.seq >= state.wake.epoch)
            .any(|event| {
                event.kind == "goal/change"
                    && matches!(event.data["operation"].as_str(), Some("create" | "resume"))
            });
        if !explicit || state.wake.mode == Mode::Paused {
            return Ok(false);
        }
        events.push(Mode::Ready.event());
    }
    let (splice, _) = state
        .inbox
        .splice(Target::NextTurn, usize::MAX, 0, vec![message], true)
        .expect("new goal round");
    events.push(Event::new("agent/inbox/spliced", splice));
    session.record_locked(&mut state, events)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::is_plugin_record_type;
    use crate::turn;
    use ftai_framework::App;
    use ftai_llm::routes::ModelRoutes;
    use std::path::Path;

    fn engine(app: &App, home: &Path) -> Arc<Engine> {
        Arc::new(Engine::new(
            app.context().clone(),
            home,
            &home.join("agents"),
            home.to_path_buf(),
            ftai_llm::http_client().unwrap(),
            Arc::new(ModelRoutes::default()),
        ))
    }

    fn message(id: &str, source: Value) -> Value {
        json!({"id":id,"role":"user","source":source,"content":[{"type":"text","text":id}]})
    }

    fn job(id: &str, start: u64) -> Value {
        message(
            id,
            json!({"kind":"tool-jobs","jobId":"job-1","startedAt":start}),
        )
    }

    #[tokio::test]
    async fn reopening_does_not_use_a_new_account_to_dispatch_an_old_report() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let first = engine(&app, home.path());
        let session = first.create("pending", None).await.unwrap();
        first.open_for_writing(&session).unwrap();
        let report = message(
            "old",
            json!({"kind":"subagent-settled","runId":"lost","restricted":true}),
        );
        let user = message("user", json!({"kind":"user"}));
        session
            .splice(Target::NextStep, 0, 0, vec![report, user.clone()], false)
            .unwrap();
        first.release_writer(&session);
        let second = engine(&app, home.path());
        let cold = second.session("pending").unwrap().unwrap();
        second.open_for_writing(&cold).unwrap();
        assert_eq!(cold.inbox().next_step, vec![user]);
        assert!(
            cold.events_json()
                .iter()
                .any(|row| row["type"] == NOTIFICATION && row["data"]["message"]["id"] == "old")
        );
        assert!(!cold.active());
    }

    #[tokio::test]
    async fn cancel_before_start_parks_the_original_prompt_separately() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = engine.create("pre-start", None).await.unwrap();
        engine.open_for_writing(&session).unwrap();
        let user = |id| message(id, json!({"kind":"user","rpcId":id}));
        assert!(
            session
                .enqueue(
                    &engine,
                    Target::NextStep,
                    user("first"),
                    None,
                    Admission::User
                )
                .unwrap()
        );
        stop(&engine, &session).unwrap();
        assert!(!session.stop_running());
        assert!(
            session
                .enqueue(
                    &engine,
                    Target::NextStep,
                    user("second"),
                    None,
                    Admission::User
                )
                .unwrap()
        );
        let (_, claimed, _) = session
            .open_turn(&session.cancel_receiver().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(claimed, vec![user("second")]);
        assert_eq!(session.inbox().next_turn, vec![user("first")]);
    }

    #[test]
    fn legacy_boundaries_and_forks_do_not_reactivate_each_other() {
        for (code, provider, expected) in [
            ("QUOTA", None, true),
            ("ACCOUNT_QUOTA", None, true),
            ("SERVER", Some("ACCOUNT_QUOTA"), true),
            ("RATE_LIMIT", None, false),
            ("AUTH", None, false),
            ("TRANSPORT", None, false),
        ] {
            let end = Event::new(
                "turn/end",
                json!({"reason":{"kind":"error","error":{"code":code,"providerCode":provider}}}),
            );
            assert_eq!(State::fold(&[end]).blocked(), expected);
        }
        let mut events = vec![
            Event::new(
                "turn/end",
                json!({"reason":{"kind":"aborted","reason":{"kind":"user"}}}),
            ),
            Event::new("session/end-seed", json!({})),
        ];
        assert!(State::fold(&events).blocked());
        events.push(Event::new("session/end-seed", json!({"inherited":true})));
        assert!(!State::fold(&events).blocked());
        for name in [STATE, NOTIFICATION, "plugin:ftai/subagent-run"] {
            assert!(!is_plugin_record_type(name));
        }
    }

    #[tokio::test]
    async fn stopping_before_open_and_during_exit_preserves_reports_without_a_turn() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let first = engine(&app, home.path());
        let session = first.create("s-stop", None).await.unwrap();
        first.open_for_writing(&session).unwrap();
        // 拿到启动权但尚未开轮，模拟取消与待启动的驱动交错。
        assert!(
            session
                .enqueue(
                    &first,
                    Target::NextTurn,
                    job("before", 1),
                    None,
                    Admission::Other
                )
                .unwrap()
        );
        let cancel = session.cancel_receiver().unwrap();
        turn::cancel(&first, &session.id).unwrap();
        let decision = message(
            "during",
            json!({"kind":"agent-message","intent":"decision"}),
        );
        turn::send(&first, &session, decision, Target::NextStep).unwrap();
        assert!(session.open_turn(&cancel).unwrap().is_none());
        assert!(!session.renew_cancel());
        assert!(!session.stop_running());
        assert!(!session.inbox().has_pending());
        first.release_writer(&session);
        let cold = engine(&app, home.path());
        let reopened = cold.session(&session.id).unwrap().unwrap();
        assert!(blocked(&reopened));
        turn::send(
            &cold,
            &reopened,
            message("late", json!({"kind":"subagent-settled","runId":"a"})),
            Target::NextTurn,
        )
        .unwrap();
        assert!(!reopened.active());
        assert!(!reserve_goal(&reopened, message("old", json!({"kind":"goal"}))).unwrap());
        let events = reopened.events_json();
        let notices: Vec<_> = events
            .iter()
            .filter(|event| event["type"] == NOTIFICATION)
            .map(|event| &event["data"]["message"]["id"])
            .collect();
        assert_eq!(notices, ["before", "during", "late"]);
        assert!(!events.iter().any(|event| event["type"] == "turn/start"));
        resume(&cold, &reopened).unwrap();
        assert!(!blocked(&reopened));
        turn::send(
            &cold,
            &reopened,
            message("obsolete", json!({"kind":"subagent-settled","wakeEpoch":0})),
            Target::NextStep,
        )
        .unwrap();
        turn::send(&cold, &reopened, job("obsolete-job", 2), Target::NextStep).unwrap();
        assert!(!reopened.active());
    }

    #[tokio::test]
    async fn stop_preserves_only_real_steering_and_pause_parks_it_with_the_queue() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        for all in [false, true] {
            let session = engine
                .create(if all { "s-all" } else { "s-one" }, None)
                .await
                .unwrap();
            engine.open_for_writing(&session).unwrap();
            let enqueue = |id, target| {
                session
                    .enqueue(
                        &engine,
                        target,
                        message(id, json!({"kind":"user","rpcId":id})),
                        None,
                        Admission::User,
                    )
                    .unwrap()
            };
            assert!(enqueue("start", Target::NextStep));
            session
                .open_turn(&session.cancel_receiver().unwrap())
                .unwrap()
                .unwrap();
            assert!(!enqueue("queue", Target::NextTurn));
            assert!(!enqueue("steer", Target::NextStep));
            turn::send(&engine, &session, job("claimed", 1), Target::NextStep).unwrap();
            let claimed = session.claim(Target::NextStep).unwrap();
            if all {
                pause(&engine, &session).unwrap();
            } else {
                stop(&engine, &session).unwrap();
            }
            session.return_claimed(claimed, false).unwrap();
            assert_eq!(session.stop_running(), !all);
            let pending = session.inbox();
            if all {
                assert!(pending.next_step.is_empty());
                assert_eq!(pending.next_turn[0]["id"], "steer");
                assert_eq!(pending.next_turn[1]["id"], "queue");
            } else {
                assert_eq!(pending.next_turn[0]["id"], "queue");
                assert!(session.start_running(false));
                let (_, claimed, _) = session
                    .open_turn(&session.cancel_receiver().unwrap())
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    claimed,
                    [message("steer", json!({"kind":"user","rpcId":"steer"}))]
                );
                assert!(!blocked(&session));
            }
        }
    }

    #[tokio::test]
    async fn progress_and_partial_results_join_one_valid_wakeup_and_replays_are_ignored() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = engine.create("s-group", None).await.unwrap();
        let progress = |id| {
            message(
                id,
                json!({"kind":"agent-message","intent":"progress","runId":"one"}),
            )
        };
        let intermediate = message(
            "partial",
            json!({"kind":"subagent-settled","runId":"one","defer":true}),
        );
        let settled = message("final", json!({"kind":"subagent-settled","runId":"two"}));
        for report in [
            progress("p1"),
            progress("p2"),
            progress("p2"),
            intermediate.clone(),
        ] {
            turn::send(&engine, &session, report, Target::NextStep).unwrap();
        }
        assert!(!session.active());
        assert!(!session.inbox().has_pending());
        let accept = |report| {
            session
                .enqueue(&engine, Target::NextTurn, report, None, Admission::Other)
                .unwrap()
        };
        assert!(accept(settled.clone()));
        assert!(!accept(job("job", 100)));
        let (_, claimed, _) = session
            .open_turn(&session.cancel_receiver().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            claimed,
            [
                progress("p1"),
                progress("p2"),
                intermediate,
                settled,
                job("job", 100)
            ]
        );
        session
            .record(
                claimed
                    .into_iter()
                    .map(|message| Event::surface("user/message", message))
                    .collect(),
            )
            .unwrap();
        assert!(!session.stop_running());
        assert!(!accept(job("replay", 100)));
        assert!(!accept(message(
            "replayed-final",
            json!({"kind":"subagent-settled","runId":"two"})
        )));
        assert!(accept(job("new-process", 101)));
    }

    #[tokio::test]
    async fn quota_keeps_notifications_archived_until_new_authorized_input() {
        let (home, app) = (tempfile::tempdir().unwrap(), App::new());
        let engine = engine(&app, home.path());
        let session = engine.create("s-quota", None).await.unwrap();
        engine.open_for_writing(&session).unwrap();
        block_quota(&session).unwrap();
        for i in 0..9 {
            let source = match i % 3 {
                0 => json!({"kind":"agent-message","intent":"progress"}),
                1 => json!({"kind":"subagent-settled","runId":i.to_string()}),
                _ => json!({"kind":"tool-jobs","jobId":i.to_string(),"startedAt":1}),
            };
            turn::send(
                &engine,
                &session,
                message(&format!("m{i}"), source),
                Target::NextStep,
            )
            .unwrap();
        }
        assert!(quota_blocked(&session));
        assert!(!session.active());
        assert_eq!(
            session
                .events_json()
                .iter()
                .filter(|event| event["type"] == NOTIFICATION)
                .count(),
            9
        );
        let input = message("retry", json!({"kind":"user","rpcId":"r"}));
        assert!(
            session
                .enqueue(
                    &engine,
                    Target::NextStep,
                    input.clone(),
                    None,
                    Admission::User
                )
                .unwrap()
        );
        let (_, claimed, _) = session
            .open_turn(&session.cancel_receiver().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(claimed, [input]);
        assert!(!quota_blocked(&session));
    }
}
