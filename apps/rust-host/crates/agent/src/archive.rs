//! 归档的会话（同 0.12 的 archive admission）：工作区登记（workspace 插件）归档会话之前问它有没有正在进行的工作，
//! 归档之后请它停下；之后再来的唤醒不再请求模型。
//!
//! - `workspace/session-activity`：在跑的一轮（含等审批与答复）回 `turn`（0.12 的 `agent`）。后台任务、子 agent 在 jobs、subagent
//!   里各自回。
//! - `workspace/session-stop`：取消在跑的一轮，同用户点停止，但先丢掉待处理的输入（0.12 的 `agent` 的 installTurnArchiveAdmission），
//!   免得归档的会话之后被它唤醒。
//! - 门禁（0.12 会话控制器的 ArchivedSessionGate）：一步开始之前，会话自己或沿 subagent 血缘往上的祖先在归档集里就否决，
//!   这一轮以 blocked 结束、不请求模型（迟到的子 agent 回报等）。分叉出的会话是独立的对话，不算血缘。取消归档即解除。
//!   归档集由工作区登记给出（[`SESSION_WORKSPACES`]），没有这个插件时不挡。

use std::collections::HashSet;
use std::sync::Arc;

use ftai_ext::{
    PreStep, PreStepDecision, PreStepPoint, SESSION_WORKSPACES, SessionActivity,
    SessionActivityRequest, SessionWorkspaces, WorkspaceSessionActivity, WorkspaceSessionStop,
};
use ftai_framework::Context;

use crate::engine::Engine;

pub(crate) fn register(ctx: &Context, engine: &Arc<Engine>) {
    let weak = Arc::downgrade(engine);
    ctx.on_waterfall::<WorkspaceSessionActivity, _, _>(
        move |request: SessionActivityRequest, next| {
            let engine = weak.clone();
            async move {
                let running = engine
                    .upgrade()
                    .and_then(|engine| engine.live(&request.session_id))
                    .is_some_and(|session| session.running());
                let mut activity = next.run(request).await;
                if running {
                    activity.insert(
                        0,
                        SessionActivity {
                            kind: "turn".into(),
                            items: None,
                        },
                    );
                }
                activity
            }
        },
    );

    let weak = Arc::downgrade(engine);
    ctx.on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
        if let Some(session) = weak
            .upgrade()
            .and_then(|engine| engine.live(&request.session_id))
            .filter(|session| session.running())
        {
            crate::turn::cancel_dropping_queue(&session, serde_json::json!({ "kind": "user" }));
        }
        async { Ok(()) }
    });

    let weak = Arc::downgrade(engine);
    ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
        let engine = weak.clone();
        async move {
            if let Some(engine) = engine.upgrade() {
                if engine.is_deleting(&input.agent.id) {
                    return PreStepDecision::Reject;
                }
                if let Some(workspaces) = engine.ctx.get(SESSION_WORKSPACES)
                    && under_archived(&engine, &*workspaces, &input.agent.id)
                {
                    return PreStepDecision::Reject;
                }
            }
            next.run(input).await
        }
    });
}

/// 这个会话归档了（门禁的同一判断）；没有工作区登记时不算。
pub(crate) fn is_archived(engine: &Engine, session_id: &str) -> bool {
    engine
        .ctx
        .get(SESSION_WORKSPACES)
        .is_some_and(|workspaces| under_archived(engine, &*workspaces, session_id))
}

/// 会话自己或沿 subagent 血缘往上的祖先在归档集里（0.12 的 underArchivedSession）。血缘读内存里的会话头；父会话不在内存里时
/// 只看它自己，读出的头链成环时每个只看一次。
fn under_archived(engine: &Engine, workspaces: &dyn SessionWorkspaces, session_id: &str) -> bool {
    let mut visited = HashSet::new();
    let mut current = session_id.to_owned();
    while visited.insert(current.clone()) {
        if workspaces.is_archived(&current) {
            return true;
        }
        let Some(session) = engine.live(&current) else {
            return false;
        };
        let is_subagent = session.header().origin.as_deref() == Some("subagent");
        match (is_subagent, crate::subagent::effective_parent_of(&session)) {
            (true, Some(parent)) => current = parent,
            _ => return false,
        }
    }
    false
}
