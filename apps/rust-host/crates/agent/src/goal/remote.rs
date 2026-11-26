//! Goal 对界面的方法（渲染进程的 services/rust/goal.service.rust.ts）：读、订阅与改动；拒绝时的错误码同 0.12 的
//! GoalErrorCode。界面改了 Goal 之后，会话空闲时宿主随即排下一轮；界面暂停时停下正在跑的这一轮。

use std::sync::Arc;

use ftai_framework::Context;
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use futures::future::ready;
use serde::Deserialize;
use serde_json::{Value, json};

use super::service::{self, live};
use super::{GoalError, GoalRef, Goals};
use crate::engine::{Engine, FollowItem};
use crate::remote::{created, receiver_stream};
use crate::turn::Setup;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionParams {
    session_id: String,
}

/// `goals.create`：目标与这段运行要用的会话设置（同发送，之后每一轮都用会话上的设置）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateParams {
    session_id: String,
    objective: String,
    #[serde(default)]
    setup: Option<Setup>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangeParams {
    session_id: String,
    #[serde(rename = "ref")]
    at: GoalRef,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditParams {
    session_id: String,
    #[serde(rename = "ref")]
    at: GoalRef,
    objective: String,
}

fn remote_error(error: GoalError) -> RemoteError {
    match error.code {
        Some(code) => RemoteError::new(code, error.message),
        None => RemoteError::internal(error.message),
    }
}

/// 会话跟随里会改变 Goal 的事件：变更，与 Goal 的一轮开始（轮数）。
fn changes_goal(item: &FollowItem) -> bool {
    let FollowItem::Event { event } = item else {
        return false;
    };
    event["type"] == "goal/change"
        || (event["type"] == "user/message" && event["data"]["source"]["kind"] == "goal")
}

/// 注册一个界面方法：参数解出后交给 `change`（同步完成，不跨等待持锁）。
fn change<P, F>(
    ctx: &Context,
    engine: &Arc<Engine>,
    goals: &Arc<Goals>,
    name: &'static str,
    change: F,
) -> anyhow::Result<()>
where
    P: for<'de> Deserialize<'de> + Send + 'static,
    F: Fn(&Arc<Engine>, &Goals, P) -> Result<Value, RemoteError> + Send + Sync + 'static,
{
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is gone"))?;
    let (engine, goals) = (engine.clone(), goals.clone());
    let change = Arc::new(change);
    remote.call(ctx, name, move |params: P| {
        let (engine, goals, change) = (engine.clone(), goals.clone(), change.clone());
        async move { change(&engine, &goals, params) }
    })
}

pub(super) fn register(
    ctx: &Context,
    engine: &Arc<Engine>,
    goals: &Arc<Goals>,
) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is gone"))?;

    // 会话还不在宿主上（新对话）时没有 Goal
    change(
        ctx,
        engine,
        goals,
        "goals.get",
        |engine, goals, params: SessionParams| {
            let Some(session) = engine.session(&params.session_id)? else {
                return Ok(Value::Null);
            };
            Ok(json!(goals.get(&session).map_err(remote_error)?))
        },
    )?;

    // 创建前先建会话、对齐设置（同发送），之后在会话空闲时开始第一轮。建会话要等新会话的 agent/created，不走 `change`
    let (e, g) = (engine.clone(), goals.clone());
    remote.call(ctx, "goals.create", move |params: CreateParams| {
        let (engine, goals) = (e.clone(), g.clone());
        async move {
            let cwd = params.setup.as_ref().and_then(|setup| setup.cwd.as_deref());
            let session = engine.create(&params.session_id, cwd).await?;
            service::ensure_accepts_goals(&session).map_err(remote_error)?;
            engine.open_for_writing(&session)?;
            if let Some(setup) = &params.setup {
                engine.await_routes(Some(&setup.provider)).await;
                engine.apply_setup(&session, setup)?;
            }
            let goal = service::create(&engine, &goals, &session, &params.objective, None)
                .map_err(remote_error)?;
            Ok::<_, RemoteError>(json!(goal))
        }
    })?;

    change(
        ctx,
        engine,
        goals,
        "goals.edit",
        |engine, goals, params: EditParams| {
            let session = live(engine, &params.session_id).map_err(remote_error)?;
            let goal = service::edit(
                engine,
                goals,
                &session,
                &params.at,
                Some(&params.objective),
                None,
            )
            .map_err(remote_error)?;
            Ok(json!(goal))
        },
    )?;

    change(
        ctx,
        engine,
        goals,
        "goals.pause",
        |engine, goals, params: ChangeParams| {
            let session = live(engine, &params.session_id).map_err(remote_error)?;
            let goal = service::pause(engine, goals, &session, &params.at).map_err(remote_error)?;
            Ok(json!(goal))
        },
    )?;

    change(
        ctx,
        engine,
        goals,
        "goals.resume",
        |engine, goals, params: ChangeParams| {
            let session = live(engine, &params.session_id).map_err(remote_error)?;
            let goal =
                service::resume(engine, goals, &session, &params.at).map_err(remote_error)?;
            Ok(json!(goal))
        },
    )?;

    // 清除不停下正在跑的这一轮
    change(
        ctx,
        engine,
        goals,
        "goals.clear",
        |engine, goals, params: ChangeParams| {
            let session = live(engine, &params.session_id).map_err(remote_error)?;
            goals.clear(&session, &params.at).map_err(remote_error)?;
            Ok(Value::Null)
        },
    )?;

    // 会话的 Goal：先给一次当前的，之后每次变更、每开始一轮、激活状态变化时再给；还没建出的会话先给 null，建出后同上
    let (e, g) = (engine.clone(), goals.clone());
    remote.stream(ctx, "goals.watch", move |params: SessionParams| {
        let (engine, goals) = (e.clone(), g.clone());
        let id = params.session_id;
        let empty = matches!(engine.session(&id), Ok(None)).then_some(Value::Null);
        futures::stream::iter(empty.map(Ok::<_, RemoteError>)).chain(
            futures::stream::once(created(engine, id.clone())).flat_map(move |session| {
                let (goals, id) = (goals.clone(), id.clone());
                let events = receiver_stream(session.follow(session.last_seq()))
                    .filter_map(|item| ready(changes_goal(&item).then_some(())));
                let activations = receiver_stream(goals.watch())
                    .filter_map(move |changed| ready((changed == id).then_some(())));
                futures::stream::once(ready(()))
                    .chain(futures::stream::select(events, activations))
                    .filter_map(move |()| {
                        // 日志里的 Goal 记录不合规则时不推，界面停在最后一次读到的
                        let goal = match goals.get(&session) {
                            Ok(goal) => Some(Ok(json!(goal))),
                            Err(error) => {
                                tracing::warn!(session = session.id, "goal not readable: {error}");
                                None
                            }
                        };
                        ready(goal)
                    })
            }),
        )
    })?;

    // 任一会话的激活状态变了（界面据此重读没有订阅的会话）
    let g = goals.clone();
    remote.stream(ctx, "goals.changes", move |(): ()| {
        receiver_stream(g.watch()).map(|id| Ok::<_, RemoteError>(json!({ "sessionId": id })))
    })?;
    // 对远程控制的控制端放开（docs/rust-host/remote-control.md「虚拟宿主协议连接」）
    remote.open_to_controllers(&[
        "goals.get",
        "goals.create",
        "goals.edit",
        "goals.pause",
        "goals.resume",
        "goals.clear",
        "goals.watch",
        "goals.changes",
    ])?;
    Ok(())
}
