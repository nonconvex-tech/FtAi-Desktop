//! 界面（`remote`）与 TS 插件（服务 `goals`）共用的 Goal 操作：改了 Goal 之后会话空闲时随即排下一轮，界面与插件暂停时停下正在跑的
//! 这一轮，子 agent 的会话不接受新的 Goal。模型的工具不走这里：它自己就在一轮里。

use std::sync::{Arc, Weak};

use anyhow::Context as _;
use ftai_ext::{ApiError, Caller, GOALS_API, GoalCreateRequest, GoalEditRequest, GoalsApi};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

use super::{BlockReason, GoalError, GoalRef, Goals, View};
use crate::engine::{Engine, LiveSession};
use crate::turn;

/// 改动要会话在宿主上（读出来的也行）；没有时同 0.12 的 GOAL_AGENT_NOT_LIVE。
pub(super) fn live(engine: &Engine, id: &str) -> Result<Arc<LiveSession>, GoalError> {
    engine.session(id)?.ok_or_else(|| {
        GoalError::new(
            "GOAL_AGENT_NOT_LIVE",
            format!("agent \"{id}\" is not live in this registry"),
        )
    })
}

/// 子 agent 的会话不接受外面建的 Goal：它只经父会话收消息，轮次排不进去。
pub(super) fn ensure_accepts_goals(session: &LiveSession) -> Result<(), GoalError> {
    if session.header().origin.is_some() {
        return Err(GoalError::new(
            "GOAL_AGENT_NOT_LIVE",
            "subagent sessions do not take goals from the app",
        ));
    }
    // Orchestrator 模式的会话自己按轮接着跑，第一期不与 Goal 并存（docs/rust-host/orchestrator.md 的产品约束 4）
    if crate::orchestrator::pair(&session.state.lock().unwrap().events).is_some() {
        return Err(GoalError::new(
            "GOAL_UNAVAILABLE",
            "Orchestrator sessions do not take goals",
        ));
    }
    Ok(())
}

/// 创建并激活，会话空闲时开始第一轮。
pub(super) fn create(
    engine: &Arc<Engine>,
    goals: &Goals,
    session: &Arc<LiveSession>,
    objective: &str,
    max_rounds: Option<&Value>,
) -> Result<View, GoalError> {
    let goal = goals.create(session, objective, max_rounds)?;
    super::kick(engine, session);
    Ok(goal)
}

pub(super) fn edit(
    engine: &Arc<Engine>,
    goals: &Goals,
    session: &Arc<LiveSession>,
    at: &GoalRef,
    objective: Option<&str>,
    max_rounds: Option<&Value>,
) -> Result<View, GoalError> {
    let goal = goals.edit(session, at, objective, max_rounds)?;
    super::kick(engine, session);
    Ok(goal)
}

/// 暂停时停下正在跑的这一轮（不论是不是 Goal 的一轮，同 0.12），排着的输入留着。
pub(super) fn pause(
    engine: &Arc<Engine>,
    goals: &Goals,
    session: &Arc<LiveSession>,
    at: &GoalRef,
) -> Result<View, GoalError> {
    let goal = goals.pause(session, at)?;
    turn::cancel(engine, &session.id)?;
    Ok(goal)
}

pub(super) fn resume(
    engine: &Arc<Engine>,
    goals: &Goals,
    session: &Arc<LiveSession>,
    at: &GoalRef,
) -> Result<View, GoalError> {
    let goal = goals.resume(session, at)?;
    super::kick(engine, session);
    Ok(goal)
}

/// 给 TS 插件的服务。不持有引擎与 Goal 服务：服务存在插件框架里，它们也持有框架的上下文。
struct Service {
    engine: Weak<Engine>,
    goals: Weak<Goals>,
}

pub(super) fn provide(
    ctx: &Context,
    engine: &Arc<Engine>,
    goals: &Arc<Goals>,
) -> anyhow::Result<()> {
    ctx.provide(
        GOALS_API,
        Arc::new(Service {
            engine: Arc::downgrade(engine),
            goals: Arc::downgrade(goals),
        }) as Arc<dyn GoalsApi>,
    )?;
    Ok(())
}

/// 错误码同 0.12 的 GoalErrorCode；日志里的 Goal 记录不合规则、会话写不了时没有错误码（0.12 抛普通的 Error）。
fn api_error(error: GoalError) -> anyhow::Error {
    match error.code {
        Some(code) => ApiError::new(code, error.message).into(),
        None => anyhow::anyhow!(error.message),
    }
}

impl Service {
    /// 在会话上跑一个操作。都是同步完成的（不跨等待持锁），会话不在宿主上时报错。
    fn with<T, F>(&self, session_id: String, run: F) -> BoxFuture<'static, anyhow::Result<T>>
    where
        F: FnOnce(&Arc<Engine>, &Goals, &Arc<LiveSession>) -> Result<T, GoalError> + Send + 'static,
        T: Send + 'static,
    {
        let services = self.services();
        async move {
            let (engine, goals) = services?;
            let session = live(&engine, &session_id).map_err(api_error)?;
            run(&engine, &goals, &session).map_err(api_error)
        }
        .boxed()
    }

    fn services(&self) -> anyhow::Result<(Arc<Engine>, Arc<Goals>)> {
        let engine = self.engine.upgrade().context("the agent core is gone")?;
        let goals = self.goals.upgrade().context("the goal service is gone")?;
        Ok((engine, goals))
    }
}

impl GoalsApi for Service {
    /// 同界面：没有这个会话时是 null，不是错误。
    fn get(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<View>>> {
        let services = self.services();
        async move {
            let (engine, goals) = services?;
            match engine.session(&session_id)? {
                Some(session) => goals.get(&session).map_err(api_error),
                None => Ok(None),
            }
        }
        .boxed()
    }

    fn create(
        &self,
        _caller: &Caller,
        session_id: String,
        request: GoalCreateRequest,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |engine, goals, session| {
            ensure_accepts_goals(session)?;
            create(
                engine,
                goals,
                session,
                &request.objective,
                request.max_goal_rounds.as_ref(),
            )
        })
    }

    fn edit(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
        request: GoalEditRequest,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |engine, goals, session| {
            edit(
                engine,
                goals,
                session,
                &at,
                request.objective.as_deref(),
                request.max_goal_rounds.as_ref(),
            )
        })
    }

    fn pause(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |engine, goals, session| {
            pause(engine, goals, session, &at)
        })
    }

    fn resume(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |engine, goals, session| {
            resume(engine, goals, session, &at)
        })
    }

    fn complete(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |_, goals, session| {
            goals.complete(session, &at)
        })
    }

    fn block(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
        reason: BlockReason,
    ) -> BoxFuture<'static, anyhow::Result<View>> {
        self.with(session_id, move |_, goals, session| {
            goals.block(session, &at, &reason.code, &reason.message)
        })
    }

    fn clear(
        &self,
        _caller: &Caller,
        session_id: String,
        at: GoalRef,
    ) -> BoxFuture<'static, anyhow::Result<GoalRef>> {
        self.with(session_id, move |_, goals, session| {
            goals.clear(session, &at)
        })
    }

    fn disarm(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<View>>> {
        self.with(session_id, |_, goals, session| goals.disarm_now(session))
    }
}
