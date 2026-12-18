//! Goal 的轮次（0.12 的 `goal-round-driver`）：会话空闲、Goal 进行中且激活时，宿主自己排进一条提示词开始下一轮；轮数到了上限
//! 就标为受阻。排着的这一轮在它那一步开始前再核对一次（期间 Goal 可能已经暂停、改过），不再有效的不交给模型，这一步
//! 被否决（这一轮以 blocked 结束），同一步认领的插话放回去。
//!
//! 这一轮被用户停下时暂停 Goal；别的轮次被停下、到了输出上限或出错时解除激活，等用户继续（同 0.12）。

use std::collections::HashMap;
use std::sync::Arc;

use ftai_ext::{PreStep, PreStepDecision, PreStepPoint};
use ftai_framework::Context;
use ftai_session::Event;
use serde_json::{Value, json};

use super::{GOALS, Goals, Phase, Reserved, Runtime, Snapshot, current};
use crate::engine::{Engine, LiveSession};
use crate::inbox::Target;

/// 每一轮交给模型的提示词（由 0.12 的 `goal-round-driver` 更新而来，将内部策略词替换为具体的连续轮数要求），留在会话历史里。
pub(super) fn round_prompt(goal: &Snapshot, round: u64) -> String {
    let objective = serde_json::to_string(&goal.objective).expect("strings serialize");
    format!(
        "<goal_round>\nObjective: {objective}\nRound: {round}/{}\n\nContinue working toward the objective in this same session. Treat the current workspace, tool results, and durable session state as authoritative; inspect them instead of assuming earlier narration is still current. Make concrete progress and verify the result. Before claiming completion, gather evidence that the whole objective is achieved, read the current goal, and mark it complete. If work remains, leave the goal active for the next round. Report a blocker only after the same blocking condition persists for at least {} consecutive goal rounds.\n</goal_round>",
        goal.max_goal_rounds,
        super::tools::BLOCKED_AFTER,
    )
}

/// 消息是不是 Goal 自动发起的一轮（来源 `goal`，轮次从 1 起）。
fn is_round(message: &Value) -> bool {
    message["source"]["kind"] == "goal" && message["source"]["round"].as_u64().unwrap_or(0) > 0
}

/// 这批消息里 Goal 自动发起的那一轮。
pub(crate) fn round_of(messages: &[Value]) -> Option<&Value> {
    messages.iter().find(|message| is_round(message))
}

/// 按这份日志，这一轮是进行中的这个修订的下一轮、没有超过上限（同严格折叠的规则，见 `Fold::round`）。
pub(crate) fn admitted(events: &[Event], round: &Value) -> bool {
    let source = &round["source"];
    match current(events) {
        Ok(Some(current)) => {
            current.goal.phase == Phase::Active
                && source["goalId"] == current.goal.id.as_str()
                && source["revision"] == current.goal.revision
                && source["round"] == current.rounds_started + 1
                && current.rounds_started < current.goal.max_goal_rounds
        }
        _ => false,
    }
}

/// 这一轮过了 `agent/pre-step` 的核对、写进日志之前作废了（见 `Runner::record_input`）：放掉它，同一步认领的插话放回去。
pub(crate) fn round_refused(engine: &Engine, session: &LiveSession, claimed: &[Value]) {
    let Some(round) = round_of(claimed) else {
        return;
    };
    if let Some(goals) = engine.ctx.get(GOALS) {
        goals.drop_round(&session.id, round);
    }
    restore_others(session, claimed, round);
}

/// 会话空闲时排 Goal 的下一轮并唤醒驱动：驱动回到空闲时、界面或模型改了 Goal 之后调用。会话在运行时什么也不做，由这段
/// 运行回到空闲时再排（两边都在改完自己的状态之后检查，不会漏掉；重复排由 [`Goals::reserve`] 挡住）。
pub(crate) fn kick(engine: &Arc<Engine>, session: &Arc<LiveSession>) {
    let Some(goals) = engine.ctx.get(GOALS) else {
        return;
    };
    if !session.running() && !engine.restricted(session) && goals.reserve(session) {
        crate::turn::wake(engine, session, false);
    }
}

/// 这一步的第一次请求是否开新的请求系列（0.12 的 driver 在 Goal 的一轮进入它那一步时给出 startsRequestSeries）：没有
/// 这一轮的就是这一轮的提示词通过了核对。
pub(crate) fn starts_series(engine: &Engine, messages: &[Value]) -> bool {
    engine.ctx.get(GOALS).is_some() && messages.iter().any(is_round)
}

/// 一轮结束了（`turn/end` 已记下）：按结束的原因处理 Goal。
pub(crate) fn turn_ended(engine: &Engine, session: &LiveSession, reason: &Value) {
    if let Some(goals) = engine.ctx.get(GOALS) {
        goals.turn_ended(session, reason);
    }
}

impl Goals {
    /// 排 Goal 的下一轮：已经排着一轮、没有激活、不在进行中时不排；轮数用完时标为受阻。返回是否排进了队列。
    pub(super) fn reserve(&self, session: &LiveSession) -> bool {
        let mut runtime = self.runtime.lock().unwrap();
        // 没有运行状态的会话就是没有激活的 Goal
        if !runtime
            .get(&session.id)
            .is_some_and(|entry| entry.round.is_none() && entry.armed)
        {
            return false;
        }
        // 先折叠完放掉会话的锁：解除激活时要再取
        let folded = current(&session.state.lock().unwrap().events);
        let current = match folded {
            Ok(Some(current)) if current.goal.phase == Phase::Active => current,
            Ok(_) => return false,
            Err(error) => {
                tracing::warn!(session = session.id, "goal round not queued: {error}");
                self.disarm(&mut runtime, session);
                return false;
            }
        };
        let at = super::GoalRef {
            id: current.goal.id.clone(),
            revision: current.goal.revision,
        };
        if current.rounds_started >= current.goal.max_goal_rounds {
            let message = format!(
                "Goal reached its configured limit of {} rounds.",
                current.goal.max_goal_rounds
            );
            if let Err(error) =
                self.block_locked(&mut runtime, session, &at, "round-limit", &message)
            {
                tracing::warn!(
                    session = session.id,
                    "goal round limit not recorded: {error}"
                );
            }
            return false;
        }
        let round = current.rounds_started + 1;
        let message = crate::prompt::user_message(
            &round_prompt(&current.goal, round),
            json!({ "kind": "goal", "goalId": current.goal.id, "revision": current.goal.revision, "round": round }),
        );
        let message_id = message["id"].as_str().unwrap_or_default().to_owned();
        // 与取消、停机及恢复共用会话锁。拦截后不保留旧预订，也不把主动停止误报成排队失败。
        let queued = crate::wake::reserve_goal(session, message);
        if matches!(queued, Ok(false)) {
            return false;
        }
        if let Err(error) = queued {
            tracing::warn!(
                session = session.id,
                "goal round {round} not queued: {error:#}"
            );
            let message = format!("Could not queue goal round {round}: {error:#}");
            if let Err(error) =
                self.block_locked(&mut runtime, session, &at, "queue-failed", &message)
            {
                tracing::warn!(
                    session = session.id,
                    "goal queue failure not recorded: {error}"
                );
            }
            return false;
        }
        runtime.entry(session.id.clone()).or_default().round = Some(Reserved {
            goal_id: current.goal.id,
            revision: current.goal.revision,
            round,
            message_id,
        });
        true
    }

    /// 一轮结束：排着的那一轮如果已被认领，这一轮就是它，到此结束。
    /// - 被停下：是 Goal 的一轮时暂停 Goal（还是同一个修订、进行中且激活时）；不是时解除激活，还排着的那一轮撤下。
    /// - 到了输出上限或出错：解除激活，还排着的那一轮撤下。
    /// - 其余（正常结束、被否决）：还排着的那一轮留着，下一轮就是它。
    fn turn_ended(&self, session: &LiveSession, reason: &Value) {
        let mut runtime = self.runtime.lock().unwrap();
        // 没有运行状态的会话没有激活的 Goal，也没有排着的轮次
        let Some(entry) = runtime.get_mut(&session.id) else {
            return;
        };
        let reserved = entry.round.take();
        let queued = reserved
            .as_ref()
            .is_some_and(|reserved| session.inbox().locate(&reserved.message_id).is_some());
        let withdraw = |reserved: &Reserved| {
            if let Err(error) = session.withdraw(&reserved.message_id) {
                tracing::warn!(session = session.id, "goal round not withdrawn: {error:#}");
            }
        };
        match reason["kind"].as_str() {
            Some("aborted") => match reserved {
                Some(reserved) if !queued => self.pause_cancelled(&mut runtime, session, &reserved),
                Some(reserved) => {
                    withdraw(&reserved);
                    self.disarm(&mut runtime, session);
                }
                None => self.disarm(&mut runtime, session),
            },
            Some("max-tokens" | "error") => {
                if let Some(reserved) = reserved.filter(|_| queued) {
                    withdraw(&reserved);
                }
                self.disarm(&mut runtime, session);
            }
            _ => {
                if queued {
                    entry.round = reserved;
                }
            }
        }
    }

    /// Goal 的一轮被停下：暂停这个 Goal，界面上它就停在暂停（不再接着跑）。
    fn pause_cancelled(
        &self,
        runtime: &mut HashMap<String, Runtime>,
        session: &LiveSession,
        reserved: &Reserved,
    ) {
        let armed = runtime.get(&session.id).is_some_and(|entry| entry.armed);
        let matches = match current(&session.state.lock().unwrap().events) {
            Ok(Some(current)) => {
                current.goal.id == reserved.goal_id
                    && current.goal.revision == reserved.revision
                    && current.goal.phase == Phase::Active
            }
            _ => false,
        };
        if !(armed && matches) {
            return;
        }
        let at = super::GoalRef {
            id: reserved.goal_id.clone(),
            revision: reserved.revision,
        };
        let paused = self.transition(
            runtime,
            session,
            &at,
            super::Operation::Pause,
            &[Phase::Active],
            Phase::Paused,
        );
        if let Err(error) = paused {
            tracing::warn!(
                session = session.id,
                "cancelled goal round not paused: {error}"
            );
            self.disarm(runtime, session);
        }
    }

    /// 一步开始前核对认领的这一轮：就是排着的那一轮，Goal 还是那个修订、进行中、激活，轮次是下一轮。
    fn valid_round(&self, session: &LiveSession, message: &Value) -> bool {
        let runtime = self.runtime.lock().unwrap();
        let Some(entry) = runtime.get(&session.id) else {
            return false;
        };
        let source = &message["source"];
        let reserved = entry.round.as_ref().is_some_and(|reserved| {
            message["id"] == reserved.message_id.as_str()
                && source["goalId"] == reserved.goal_id.as_str()
                && source["revision"] == reserved.revision
                && source["round"] == reserved.round
        });
        reserved && entry.armed && admitted(&session.state.lock().unwrap().events, message)
    }

    /// 放掉排着的这一轮（核对没通过、或这一步被否决了）。
    fn drop_round(&self, session_id: &str, message: &Value) {
        let mut runtime = self.runtime.lock().unwrap();
        if let Some(entry) = runtime.get_mut(session_id)
            && entry
                .round
                .as_ref()
                .is_some_and(|reserved| message["id"] == reserved.message_id.as_str())
        {
            entry.round = None;
        }
    }

    /// Goal 的一轮被别的监听者否决、进不了它那一步：标为受阻（还是这一轮的修订、进行中且激活时）。
    fn rejected(&self, session: &LiveSession, message: &Value) {
        self.drop_round(&session.id, message);
        let mut runtime = self.runtime.lock().unwrap();
        let armed = runtime.get(&session.id).is_some_and(|entry| entry.armed);
        let source = &message["source"];
        let at = match current(&session.state.lock().unwrap().events) {
            Ok(Some(current))
                if armed
                    && current.goal.phase == Phase::Active
                    && source["goalId"] == current.goal.id.as_str()
                    && source["revision"] == current.goal.revision =>
            {
                super::GoalRef {
                    id: current.goal.id,
                    revision: current.goal.revision,
                }
            }
            _ => return,
        };
        let blocked = self.block_locked(
            &mut runtime,
            session,
            &at,
            "prompt-rejected",
            "Goal round was rejected before entering its step.",
        );
        if let Err(error) = blocked {
            tracing::warn!(
                session = session.id,
                "rejected goal round not recorded: {error}"
            );
        }
    }
}

/// 核对没通过时，把同一步认领的其他输入（插话）按原来的顺序放回插话的最前面。
fn restore_others(session: &LiveSession, claimed: &[Value], round: &Value) {
    let others: Vec<Value> = claimed
        .iter()
        .filter(|message| {
            *message != round
                && session
                    .inbox()
                    .locate(message["id"].as_str().unwrap_or_default())
                    .is_none()
        })
        .cloned()
        .collect();
    if others.is_empty() {
        return;
    }
    if let Err(error) = session.splice(Target::NextStep, 0, 0, others, false) {
        tracing::warn!(
            session = session.id,
            "claimed input not restored: {error:#}"
        );
    }
}

/// 一步开始前（`agent/pre-step`）核对 Goal 的一轮，排在已有的监听者之后、默认结论之前看到的是认领的输入。
pub(super) fn register(ctx: &Context, engine: &Arc<Engine>, goals: &Arc<Goals>) {
    let engine = Arc::downgrade(engine);
    let goals = goals.clone();
    ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
        let engine = engine.clone();
        let goals = goals.clone();
        async move {
            let Some(round) = input
                .claimed
                .iter()
                .find(|message| is_round(message))
                .cloned()
            else {
                return next.run(input).await;
            };
            let Some(session) = engine
                .upgrade()
                .and_then(|engine| engine.session(&input.agent.id).ok().flatten())
            else {
                return PreStepDecision::Reject;
            };
            if !goals.valid_round(&session, &round) {
                goals.drop_round(&session.id, &round);
                restore_others(&session, &input.claimed, &round);
                return PreStepDecision::Reject;
            }
            let claimed = input.claimed.clone();
            match next.run(input).await {
                PreStepDecision::Reject => {
                    goals.rejected(&session, &round);
                    PreStepDecision::Reject
                }
                // 等后面的监听者期间 Goal 可能又变了：再核对一次
                decision if goals.valid_round(&session, &round) => decision,
                _ => {
                    goals.drop_round(&session.id, &round);
                    restore_others(&session, &claimed, &round);
                    PreStepDecision::Reject
                }
            }
        }
    });
}
