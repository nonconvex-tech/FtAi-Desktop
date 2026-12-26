//! 会话与对话组对界面的方法（渲染进程的 services/rust/，载荷见那里的 protocol.ts）。
//! 宿主推送与向界面要答复都是流式方法：`catalog.watch`、`session.follow`、`interactions.watch`。

use std::path::PathBuf;
use std::sync::Arc;

use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_llm::routes::LLM;
use ftai_remote::{Caller, REMOTE, RemoteError};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::compaction;
use crate::engine::{Engine, FollowItem, event_json};
use crate::interactions::{Answer, Outcome};
use crate::registry::TOOLS;
use crate::turn::{self, Prompt, QueueAction};
use crate::uploads::AttachmentInvalid;

/// Agent 核心对其他插件提供的服务（插件记录、agent 句柄等经它）。
pub const ENGINE: ServiceKey<Engine> = ServiceKey::new("agents");

/// Agent 核心插件的配置：由宿主可执行文件给出。
#[derive(Clone)]
pub struct EngineConfig {
    /// 宿主数据目录（`FTAI_HOST_HOME`），会话在它下面。
    pub data_home: PathBuf,
    /// 共享的 agents 目录（`FTAI_AGENTS_HOME`，没有时 `~/.agents`），用户全局的工作区说明之一在这里。
    pub agents_home: PathBuf,
    /// 没有指定目录的会话的工作目录。
    pub default_cwd: PathBuf,
    pub http: reqwest::Client,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateParams {
    session_id: String,
    #[serde(default)]
    cwd: Option<String>,
    /// 建在这个工作区（界面的项目）里：会话的目录就是工作区的路径，建好后挂到它下面（同 0.12 的 `workspaceId`）。
    #[serde(default)]
    project_id: Option<String>,
    /// 新会话的 Agent 预设，不给时用默认的；会话已有时它还没开始过一轮就换成这个（`agentPresets.select`），开始过的报
    /// `agent-preset/locked`。
    #[serde(default)]
    agent_preset: Option<String>,
    /// 这个会话要用的模型：先等路由加载完、核对可用再建，不可用时报与发送被拒相同的错误、不建会话。只核对不记，发送时的
    /// `setup` 照常对齐。`ftai run` 新建会话时带上，免得发送被拒后留下一个空会话。
    #[serde(default)]
    model: Option<ModelChoice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelChoice {
    provider: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresetParams {
    agent_preset: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectPresetParams {
    session_id: String,
    agent_preset: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompactParams {
    session_id: String,
    #[serde(default)]
    instructions: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentStopParams {
    session_id: String,
    child_session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentResumeParams {
    session_id: String,
    child_session_ids: Vec<String>,
    #[serde(default)]
    prompt: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentTransferParams {
    old_session_id: String,
    new_session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobKillParams {
    session_id: String,
    job_id: String,
}

/// 轻量后台运行状态快照（仅读内存态，绝不触盘加载冷会话、绝不携带输出正文）。
fn background_snapshot(engine: &Engine, session_id: &str) -> Value {
    let auto_wake_paused = engine.auto_wake_gate_of(session_id).as_str();
    let running_jobs: Vec<Value> = engine
        .context()
        .get(crate::jobs::JOBS)
        .map(|jobs| {
            jobs.running_of(session_id)
                .into_iter()
                .map(|job| {
                    json!({
                        "id": job.id,
                        "kind": job.kind,
                        "label": job.label,
                        "startedAt": job.started_at,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "autoWakePaused": auto_wake_paused,
        "runningJobs": running_jobs,
    })
}

/// 订阅单个会话的轻量后台状态（自动唤醒暂停态 + 运行中后台命令）；流断开时自动退订 `JobRegistry`。
fn watch_background_stream(
    engine: Arc<Engine>,
    session_id: String,
) -> futures::stream::BoxStream<'static, Result<Value, RemoteError>> {
    struct JobsUnsubscribe {
        jobs: Option<Arc<crate::jobs::JobRegistry>>,
        subscription_id: u64,
    }
    impl Drop for JobsUnsubscribe {
        fn drop(&mut self) {
            if let Some(jobs) = &self.jobs {
                jobs.unsubscribe(self.subscription_id);
            }
        }
    }

    let (tx, rx) = mpsc::unbounded_channel();
    let initial = background_snapshot(&engine, &session_id);
    let _ = tx.send(initial.clone());

    let (job_tx, mut job_rx) = mpsc::unbounded_channel::<()>();
    let jobs_guard = engine.context().get(crate::jobs::JOBS).map(|jobs| {
        let owner_filter = session_id.clone();
        let notify = job_tx;
        let sub_id = jobs.subscribe(move |event| {
            let matches_owner = match event {
                crate::jobs::JobEvent::Registered { job }
                | crate::jobs::JobEvent::Stopping { job }
                | crate::jobs::JobEvent::Settled { job, .. }
                | crate::jobs::JobEvent::Removed { job } => {
                    job.owner.as_deref() == Some(owner_filter.as_str())
                }
                _ => false,
            };
            if matches_owner {
                let _ = notify.send(());
            }
        });
        JobsUnsubscribe {
            jobs: Some(jobs),
            subscription_id: sub_id,
        }
    });

    let mut gate_rx = engine.watch_auto_wake();
    tokio::spawn(async move {
        let _guard = jobs_guard;
        let mut last = initial;
        loop {
            tokio::select! {
                biased;
                _ = tx.closed() => break,
                changed = gate_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                received = job_rx.recv() => {
                    if received.is_none() {
                        // 无 JobRegistry 时继续监听 auto_wake_gate
                        if gate_rx.changed().await.is_err() {
                            break;
                        }
                    } else {
                        while job_rx.try_recv().is_ok() {}
                    }
                }
            }
            let next = background_snapshot(&engine, &session_id);
            if next != last {
                last = next.clone();
                if tx.send(next).is_err() {
                    break;
                }
            }
        }
    });

    receiver_stream(rx).map(Ok::<_, RemoteError>).boxed()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FollowParams {
    session_id: String,
    #[serde(default = "minus_one")]
    after_seq: i64,
}

fn minus_one() -> i64 {
    -1
}

/// `session.fork` 的参数：分叉点（含）不给时取最近一轮完成之后。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkParams {
    session_id: String,
    #[serde(default)]
    at_seq: Option<Value>,
}

#[derive(Deserialize)]
struct SearchParams {
    query: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameParams {
    session_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteParams {
    session_id: String,
    /// 先停下会话正在进行的工作再删除（界面的删除都带上）；不带时会话有工作就拒绝。
    #[serde(default)]
    stop_activity: bool,
}

/// `session.selectModel` 的参数（同 0.12 的 `session.selectModel`）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectModelParams {
    session_id: String,
    provider: String,
    model: String,
    #[serde(default)]
    reasoning_effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionPresetParams {
    session_id: String,
    preset: String,
}

#[derive(Deserialize)]
struct PromptParams {
    #[serde(flatten)]
    prompt: Prompt,
    // 桌面内的代发仍走同一个连接。此标记只能收紧权限，不能把非桌面调用变成用户输入。
    #[serde(default)]
    delegated: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateQueueParams {
    session_id: String,
    item_id: String,
    action: QueueAction,
}

/// `session.create`：给了项目时建在工作区里（[`Engine::create_in_workspace`]），否则按目录建；两个都给是参数错。
async fn create(engine: &Engine, params: CreateParams) -> Result<(), RemoteError> {
    if let Some(choice) = &params.model {
        engine.await_routes(Some(&choice.provider)).await;
        let subscription = (Caller::current() == Caller::Desktop)
            .then(|| engine.routes.subscription(&choice.provider, &choice.model))
            .flatten();
        engine
            .ensure_choice(&choice.provider, &choice.model, subscription.as_ref())
            .map_err(prompt_rejected)?;
    }
    let preset = params.agent_preset.as_deref();
    let session = match (params.project_id, params.cwd) {
        (Some(_), Some(_)) => {
            return Err(RemoteError::new(
                "gateway/bad-request",
                "session.create accepts projectId or cwd, not both",
            ));
        }
        (Some(workspace_id), None) => {
            engine
                .create_in_workspace(&params.session_id, &workspace_id, preset)
                .await?
        }
        (None, cwd) => engine
            .create_with(&params.session_id, cwd.as_deref(), Vec::new(), preset)
            .await
            .map_err(RemoteError::from)?,
    };
    // 已有的会话（界面重发、先建后发）：还没开始时对齐到要的预设
    if let Some(preset) = preset {
        engine.presets.select(engine, &session, preset)?;
    }
    Ok(())
}

/// 等到会话出现在宿主上（新对话的会话到第一次发送前才建）；宿主停下时一直等下去。
pub(crate) async fn created(engine: Arc<Engine>, id: String) -> Arc<crate::engine::LiveSession> {
    let mut changes = engine.watch_catalog();
    loop {
        if let Ok(Some(session)) = engine.session(&id) {
            return session;
        }
        if changes.recv().await.is_none() {
            futures::future::pending::<()>().await;
        }
    }
}

/// `session.queue` 的推送：会话的待处理输入（同 0.12 的 inbox 投影）与驱动是否在跑。
fn queue_view(session: &crate::engine::LiveSession) -> Value {
    let inbox = session.inbox();
    json!({
        "running": session.running(),
        "inbox": { "next-turn": inbox.next_turn, "next-step": inbox.next_step },
    })
}

#[derive(Deserialize)]
struct RespondParams {
    id: String,
    outcome: Outcome,
}

/// `question.answer` 的参数：`answers` 为 null 是用户关掉了提问。
#[derive(Deserialize)]
struct AnswerParams {
    id: String,
    answers: Option<Vec<Answer>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentParams {
    session_id: String,
    attachment_id: String,
}

pub(crate) fn not_found(id: &str) -> RemoteError {
    RemoteError::new("session_not_found", format!("session {id} does not exist"))
}

/// 发送被拒：附件不对的给界面分得出的错误码与原因（`session/attachment-invalid`），新会话被 `agent/created` 的监听者
/// 拒绝时是它的错误，其余是 `prompt_rejected`。
fn prompt_rejected(error: anyhow::Error) -> RemoteError {
    let error = match error.downcast::<AttachmentInvalid>() {
        Ok(invalid) => {
            // 准入失败不会留下会话事件；反馈日志只记稳定原因码，不记文件名、路径或附件内容。
            tracing::warn!("prompt attachment rejected: {}", invalid.reason);
            return invalid.into();
        }
        Err(error) => error,
    };
    let error = match error.downcast::<crate::turn::ProviderUnavailable>() {
        Ok(unavailable) => return unavailable.into(),
        Err(error) => error,
    };
    match error.downcast::<RemoteError>() {
        Ok(refused) => refused,
        Err(error) => RemoteError::new("prompt_rejected", format!("{error:#}")),
    }
}

/// 单独改模型或权限被拒（模型或路由不可用、预设不认得、子 agent 的会话）：这时什么都没记。
fn setting_rejected(error: anyhow::Error) -> RemoteError {
    RemoteError::new("session/setting-rejected", format!("{error:#}"))
}

/// 把接收端变成流。
pub(crate) fn receiver_stream<T: Send + 'static>(
    receiver: mpsc::UnboundedReceiver<T>,
) -> impl futures::Stream<Item = T> + Send {
    futures::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|item| (item, receiver))
    })
}

/// Agent 核心作为一个核心插件：依赖宿主协议服务；建引擎，提供工具注册表与引擎服务，注册自己的提示词段与运行环境段，
/// 登记会话与对话组的方法。
pub fn plugin(config: EngineConfig) -> PluginSpec {
    PluginSpec::new("agent", move |ctx: Context, (): ()| {
        let config = config.clone();
        async move {
            let routes = ctx
                .get(LLM)
                .ok_or_else(|| anyhow::anyhow!("model route service is gone"))?;
            let engine = Arc::new(Engine::new(
                ctx.clone(),
                &config.data_home,
                &config.agents_home,
                config.default_cwd.clone(),
                config.http.clone(),
                routes,
            ));
            engine.registry().notify_changes_on(&ctx);
            crate::prompt::register(engine.registry(), &ctx)?;
            crate::archive::register(&ctx, &engine);
            engine.unload_periodically();
            engine.start_search_index();
            crate::permissions::register(engine.registry(), &ctx, Arc::downgrade(&engine))?;
            // 通知要等监听者，注册与撤销是同步的：另起任务，没有监听者时什么都不做
            let notifier = ctx.clone();
            engine.registry().set_notice(move || {
                if notifier.listened::<ftai_ext::ToolsChange>() {
                    let emitting = notifier.clone();
                    notifier.spawn(async move { emitting.emit::<ftai_ext::ToolsChange>(()).await });
                }
            });
            ctx.provide(TOOLS, engine.registry().clone())?;
            ctx.provide(
                crate::peer_capabilities::PEER_CAPABILITIES,
                Arc::new(crate::peer_capabilities::PeerCapabilities::default()),
            )?;
            register(&ctx, engine.clone())?;
            // 给 TS 插件的审批、权限预设、沙箱与 shell
            ctx.provide(
                ftai_ext::APPROVAL_API,
                Arc::new(crate::approval::Service(Arc::downgrade(&engine)))
                    as Arc<dyn ftai_ext::ApprovalApi>,
            )?;
            // 给 TS 插件向用户提问（与 `ask_user_question` 同一条路）
            ctx.provide(
                ftai_ext::USER_QUESTIONS_API,
                Arc::new(crate::user_questions::Service(Arc::downgrade(&engine)))
                    as Arc<dyn ftai_ext::UserQuestionsApi>,
            )?;
            crate::commands::provide(&ctx, &engine)?;
            ctx.provide(
                ftai_ext::PERMISSION_PRESETS_API,
                Arc::new(crate::permissions::Service(Arc::downgrade(&engine)))
                    as Arc<dyn ftai_ext::PermissionPresetsApi>,
            )?;
            crate::sandbox::api::provide(&ctx, &engine)?;
            crate::shell::api::provide(&ctx, &engine)?;
            // 给 TS 插件驱动 agent
            crate::driving::provide(&ctx, &engine)?;
            crate::working_directory::provide(&ctx, &engine)?;
            crate::compaction::provide(&ctx, &engine)?;
            // 宿主没有客户端连着时（ftai_ext::presence），审批与提问按没有界面处理
            let following = Arc::downgrade(&engine);
            ftai_ext::presence::follow(&ctx, ftai_ext::presence::Tier::attended, move |attended| {
                if let Some(engine) = following.upgrade() {
                    engine.interactions().set_attended(attended);
                }
                async {}
            });
            ctx.provide(ENGINE, engine)?;
            Ok(())
        }
    })
    .inject(&[REMOTE.name(), LLM.name()])
}

fn register(ctx: &Context, engine: Arc<Engine>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote service is gone"))?;

    let e = engine.clone();
    remote.stream(ctx, "catalog.watch", move |(): ()| {
        let engine = e.clone();
        let changes = engine.watch_catalog();
        // 先给一次当前快照，之后每次变化给一次；取快照前到达的几次变化并成一次（流式输出时用量随每一步变）
        let initial = futures::stream::once(async {});
        let later = futures::stream::unfold(changes, |mut changes| async move {
            changes.recv().await?;
            while changes.try_recv().is_ok() {}
            Some(((), changes))
        });
        initial.chain(later).then(move |()| {
            let engine = engine.clone();
            async move {
                // 快照要核对磁盘，首次还要读全部会话，放到阻塞线程上
                let sessions = tokio::task::spawn_blocking({
                    let engine = engine.clone();
                    move || engine.catalog()
                })
                .await
                .map_err(RemoteError::internal)?;
                Ok::<_, RemoteError>(json!({ "sessions": sessions, "runs": engine.runs() }))
            }
        })
    })?;

    let e = engine.clone();
    remote.call(ctx, "models.catalog", move |(): ()| {
        let engine = e.clone();
        async move {
            Ok::<_, RemoteError>(json!(
                engine.catalog_for(Caller::current() == Caller::Desktop)
            ))
        }
    })?;

    // 模型目录的推送：先给一次当前快照，之后路由或清单每变一次给一次
    let e = engine.clone();
    remote.stream(ctx, "models.watch", move |(): ()| {
        let engine = e.clone();
        let changes = engine.routes.watch();
        futures::stream::once(async {})
            .chain(receiver_stream(changes))
            .map(move |()| {
                Ok::<_, RemoteError>(json!(
                    engine.catalog_for(Caller::current() == Caller::Desktop)
                ))
            })
    })?;

    let e = engine.clone();
    remote.call(ctx, "session.create", move |params: CreateParams| {
        let engine = e.clone();
        async move {
            create(&engine, params).await?;
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "session.delete", move |params: DeleteParams| {
        let engine = e.clone();
        async move {
            engine
                .delete_session(&params.session_id, params.stop_activity)
                .await?;
            Ok::<_, RemoteError>(json!({ "deleted": true }))
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "session.events", move |params: SessionParams| {
        let engine = e.clone();
        async move {
            Ok::<_, RemoteError>(match engine.session(&params.session_id)? {
                Some(session) => session.viewed_events().iter().map(event_json).collect(),
                None => Vec::new(),
            })
        }
    })?;

    let e = engine.clone();
    remote.stream(ctx, "session.follow", move |params: FollowParams| {
        let followed = e
            .session(&params.session_id)
            .map_err(RemoteError::from)
            .and_then(|session| session.ok_or_else(|| not_found(&params.session_id)));
        match followed {
            Ok(session) => receiver_stream(session.follow_view(params.after_seq))
                .map(Ok::<FollowItem, RemoteError>)
                .left_stream(),
            Err(error) => futures::stream::once(async move { Err(error) }).right_stream(),
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "session.prompt", move |params: PromptParams| {
        let engine = e.clone();
        async move {
            turn::prompt_from(
                &engine,
                params.prompt,
                !params.delegated && Caller::current() == Caller::Desktop,
            )
            .await
            .map_err(prompt_rejected)?;
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    // 历史里的一张图片（0.12 的 session.attachment）：这个会话引用过才给，返回引用与 base64 的字节
    let e = engine.clone();
    remote.call(ctx, "session.attachment", move |params: AttachmentParams| {
        let engine = e.clone();
        async move {
            let session = engine
                .session(&params.session_id)?
                .ok_or_else(|| not_found(&params.session_id))?;
            let image = crate::uploads::referenced_image(&session.events_json(), &params.attachment_id)
                .ok_or_else(|| AttachmentInvalid {
                    reason: "ATTACHMENT_NOT_REFERENCED",
                    message: "Image is not referenced by this session.".into(),
                    image: None,
                })?;
            let store = engine
                .ctx
                .get(crate::attachments::ATTACHMENTS)
                .ok_or_else(|| RemoteError::internal("the attachment store is not provided"))?;
            let data = store.read_image(&image).await.map_err(AttachmentInvalid::from)?;
            Ok::<_, RemoteError>(json!({
                "attachment": image,
                "data": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, data),
            }))
        }
    })?;

    let e = engine.clone();
    remote.call(
        ctx,
        "session.updateQueue",
        move |params: UpdateQueueParams| {
            let engine = e.clone();
            async move {
                turn::update_queue(&engine, &params.session_id, &params.item_id, params.action)?
                    .map_err(|rejection| {
                        RemoteError::new(
                            rejection.code(),
                            format!("queued item {} cannot be updated", params.item_id),
                        )
                    })?;
                Ok::<_, RemoteError>(Value::Null)
            }
        },
    )?;

    // 队列的推送：先给一次当前的，之后队列或运行状态每变一次给一次。新对话的会话到第一次发送前才建，
    // 那之前先给空队列，等目录里出现了再跟随
    let e = engine.clone();
    remote.stream(ctx, "session.queue", move |params: SessionParams| {
        let engine = e.clone();
        let id = params.session_id;
        let empty = matches!(engine.session(&id), Ok(None))
            .then(|| json!({ "running": false, "inbox": { "next-turn": [], "next-step": [] } }));
        futures::stream::iter(empty.map(Ok::<_, RemoteError>)).chain(
            futures::stream::once(created(engine, id)).flat_map(|session| {
                receiver_stream(session.follow(session.last_seq()))
                    .filter(|item| {
                        let relevant = match item {
                            FollowItem::Status { .. } => true,
                            FollowItem::Event { event } => event["type"] == "agent/inbox/spliced",
                            FollowItem::Chunk { .. } | FollowItem::Error { .. } => false,
                        };
                        futures::future::ready(relevant)
                    })
                    .map(move |_| Ok(queue_view(&session)))
            }),
        )
    })?;

    // 待办清单的推送（同 0.12 的 `todos` 投影）：先给一次当前的，之后每写一次清单、每开始一轮给一次；还没建出的会话同上
    let e = engine.clone();
    remote.stream(ctx, "session.todos", move |params: SessionParams| {
        let engine = e.clone();
        let id = params.session_id;
        let empty = matches!(engine.session(&id), Ok(None)).then_some(Value::Null);
        futures::stream::iter(empty.map(Ok::<_, RemoteError>)).chain(
            futures::stream::once(created(engine, id)).flat_map(|session| {
                let current = crate::todo::todos(&session.state.lock().unwrap().events);
                let changes =
                    receiver_stream(session.follow(session.last_seq())).filter_map(move |item| {
                        let changed = matches!(&item, FollowItem::Event { event }
                            if event["type"] == "todo/write" || event["type"] == "turn/start");
                        let todos = changed
                            .then(|| crate::todo::todos(&session.state.lock().unwrap().events));
                        futures::future::ready(todos.map(Ok))
                    });
                futures::stream::once(futures::future::ready(Ok(current))).chain(changes)
            }),
        )
    })?;

    // 分叉（0.12 会话控制器的 fork）：返回新会话的 id，错误码同 0.12
    let e = engine.clone();
    remote.call(ctx, "session.fork", move |params: ForkParams| {
        let engine = e.clone();
        async move {
            let at_seq = match &params.at_seq {
                None | Some(Value::Null) => None,
                Some(value) => {
                    Some(value.as_u64().filter(|seq| *seq < 1 << 53).ok_or_else(|| {
                        RemoteError::new(
                            "gateway/bad-request",
                            "atSeq must be a non-negative safe integer",
                        )
                    })?)
                }
            };
            let details = json!({ "sessionId": params.session_id });
            let session = crate::fork::fork(&engine, &params.session_id, at_seq)
                .await
                .map_err(|error| match error {
                    crate::fork::ForkError::NotFound(message) => {
                        RemoteError::new("session/not-found", message).with_details(details.clone())
                    }
                    crate::fork::ForkError::Unavailable(message) => {
                        RemoteError::new("session/fork-unavailable", message)
                            .with_details(details.clone())
                    }
                    crate::fork::ForkError::AttachFailed {
                        session_id,
                        workspace_id,
                        message,
                    } => RemoteError::new("session/workspace-attach-failed", message).with_details(
                        json!({ "sessionId": session_id, "workspaceId": workspace_id }),
                    ),
                    crate::fork::ForkError::Rejected(error) => error,
                    crate::fork::ForkError::Failed(error) => {
                        RemoteError::internal(format!("{error:#}"))
                    }
                })?;
            Ok::<_, RemoteError>(json!({ "sessionId": session.id }))
        }
    })?;

    // 按标题与正文搜没归档的会话：读索引，放到阻塞线程上
    let e = engine.clone();
    remote.call(ctx, "session.search", move |params: SearchParams| {
        let engine = e.clone();
        async move {
            tokio::task::spawn_blocking(move || engine.search_sessions(&params.query))
                .await
                .map_err(RemoteError::internal)
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "session.rename", move |params: RenameParams| {
        let engine = e.clone();
        async move {
            let session = engine
                .session(&params.session_id)?
                .ok_or_else(|| not_found(&params.session_id))?;
            let (title, seq) = engine.rename(&session, &params.title)?;
            Ok::<_, RemoteError>(json!({ "title": title, "seq": seq }))
        }
    })?;

    // 不经发送单独选模型、设权限（0.12 经 `session.selectModel` 与 `/permission <预设>`）：已安排任务的后台投递
    // 不带 setup，要靠这里先记下的；不发起模型请求，也不写用户消息。会话不在内存里时先读进来
    let e = engine.clone();
    remote.call(
        ctx,
        "session.selectModel",
        move |params: SelectModelParams| {
            let engine = e.clone();
            async move {
                let session = engine
                    .session(&params.session_id)?
                    .ok_or_else(|| not_found(&params.session_id))?;
                let subscription = (Caller::current() == Caller::Desktop)
                    .then(|| engine.routes.subscription(&params.provider, &params.model))
                    .flatten();
                engine
                    .select_for(
                        &session,
                        &params.provider,
                        &params.model,
                        params.reasoning_effort.as_deref(),
                        subscription.as_ref(),
                    )
                    .map_err(setting_rejected)?;
                Ok::<_, RemoteError>(Value::Null)
            }
        },
    )?;

    let e = engine.clone();
    remote.call(
        ctx,
        "session.setPermissionPreset",
        move |params: PermissionPresetParams| {
            let engine = e.clone();
            async move {
                let session = engine
                    .session(&params.session_id)?
                    .ok_or_else(|| not_found(&params.session_id))?;
                engine
                    .set_permission_preset(&session, &params.preset)
                    .map_err(setting_rejected)?;
                Ok::<_, RemoteError>(Value::Null)
            }
        },
    )?;

    let e = engine.clone();
    remote.call(ctx, "session.cancel", move |params: SessionParams| {
        let engine = e.clone();
        async move {
            turn::cancel(&engine, &params.session_id)?;
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    let e = engine.clone();
    remote.stream(
        ctx,
        "session.watchBackground",
        move |params: SessionParams| watch_background_stream(e.clone(), params.session_id),
    )?;

    let e = engine.clone();
    remote.call(ctx, "subagent.stop", move |params: SubagentStopParams| {
        let engine = e.clone();
        async move {
            let stopped = crate::subagent::stop_by_user(
                &engine,
                &params.session_id,
                &params.child_session_id,
            )
            .map_err(crate::subagent::Failure::remote_error)?;
            Ok::<_, RemoteError>(json!({ "stopped": stopped }))
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "subagent.stopAll", move |params: SessionParams| {
        let engine = e.clone();
        async move {
            let stopped = crate::subagent::stop_all_by_user(&engine, &params.session_id)
                .map_err(crate::subagent::Failure::remote_error)?;
            Ok::<_, RemoteError>(json!({ "stopped": stopped }))
        }
    })?;

    let e = engine.clone();
    remote.call(
        ctx,
        "subagent.resume",
        move |params: SubagentResumeParams| {
            let engine = e.clone();
            async move {
                let allow_subscription = Caller::current() == Caller::Desktop;
                // 涉及冷子会话读盘与写 model/selection，放到阻塞线程池，避免卡顿 Tokio 异步 worker。
                let outcomes = tokio::task::spawn_blocking(move || {
                    crate::subagent::resume_by_user(
                        &engine,
                        &params.session_id,
                        &params.child_session_ids,
                        params.prompt.as_deref(),
                        allow_subscription,
                    )
                })
                .await
                .map_err(|error| RemoteError::new("subagent/failed", error.to_string()))?
                .map_err(crate::subagent::Failure::remote_error)?;
                Ok::<_, RemoteError>(json!({ "outcomes": outcomes }))
            }
        },
    )?;

    let e = engine.clone();
    remote.call(
        ctx,
        "subagent.transferInherited",
        move |params: SubagentTransferParams| {
            let engine = e.clone();
            async move {
                let count = tokio::task::spawn_blocking(move || {
                    crate::subagent::transfer_inherited(
                        &engine,
                        &params.old_session_id,
                        &params.new_session_id,
                    )
                })
                .await
                .map_err(|error| RemoteError::new("subagent/failed", error.to_string()))?
                .map_err(crate::subagent::Failure::remote_error)?;
                Ok::<_, RemoteError>(json!({ "transferred": count }))
            }
        },
    )?;

    let e = engine.clone();
    remote.call(ctx, "jobs.kill", move |params: JobKillParams| {
        let engine = e.clone();
        async move {
            let Some(jobs) = engine.context().get(crate::jobs::JOBS) else {
                return Err(RemoteError::new(
                    "job/unavailable",
                    "jobs registry unavailable",
                ));
            };
            let outcome = jobs
                .kill_by_user(&params.job_id, &params.session_id)
                .map_err(|error| RemoteError::new(error.code, error.message))?;
            Ok::<_, RemoteError>(json!({
                "outcome": match outcome {
                    crate::jobs::KillOutcome::Requested => "requested",
                    crate::jobs::KillOutcome::AlreadyFinished => "alreadyFinished",
                }
            }))
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "jobs.killAll", move |params: SessionParams| {
        let engine = e.clone();
        async move {
            let count = engine.context().get(crate::jobs::JOBS).map_or(0, |jobs| {
                jobs.kill_all_for_owner(&params.session_id, "stopped by user", true)
            });
            Ok::<_, RemoteError>(json!({ "stopped": count }))
        }
    })?;

    // 手动压缩（界面的 /compact [focus]）：命令的结局落盘后返回；压缩卡片由跟随会话的事件显示
    let e = engine.clone();
    remote.call(ctx, "session.compact", move |params: CompactParams| {
        let engine = e.clone();
        async move {
            let outcome = compaction::compact_now_with_instructions(
                &engine,
                &params.session_id,
                params.instructions.as_deref(),
            )
            .await
            .map_err(prompt_rejected)?;
            Ok::<_, RemoteError>(json!(outcome))
        }
    })?;

    let e = engine.clone();
    remote.stream(ctx, "interactions.watch", move |(): ()| {
        receiver_stream(e.interactions().watch()).map(Ok::<_, RemoteError>)
    })?;

    // 答复已经撤回（轮次取消）或在别处答过的请求时什么也不做，同 0.12 界面对过期请求的处理
    let e = engine.clone();
    remote.call(ctx, "approval.respond", move |params: RespondParams| {
        let engine = e.clone();
        async move {
            engine.interactions().respond(&params.id, params.outcome);
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    let e = engine.clone();
    remote.call(ctx, "question.answer", move |params: AnswerParams| {
        let engine = e.clone();
        async move {
            engine.interactions().answer(&params.id, params.answers);
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;

    // Agent 预设（crate::presets）：名册、名册的推送（先给一次当前的，之后注册、撤销或改默认时再给）、用户改默认预设、空白会话换预设
    let e = engine.clone();
    remote.call(ctx, "agentPresets.list", move |(): ()| {
        let engine = e.clone();
        async move { Ok::<_, RemoteError>(json!(engine.presets().roster())) }
    })?;
    let e = engine.clone();
    remote.stream(ctx, "agentPresets.watch", move |(): ()| {
        let engine = e.clone();
        let changes = engine.presets().watch();
        futures::stream::once(async {})
            .chain(futures::stream::unfold(changes, |mut changes| async move {
                changes.changed().await.ok().map(|()| ((), changes))
            }))
            .map(move |()| Ok::<_, RemoteError>(json!(engine.presets().roster())))
    })?;
    let e = engine.clone();
    remote.call(
        ctx,
        "agentPresets.setDefault",
        move |params: PresetParams| {
            let engine = e.clone();
            async move {
                engine.presets().set_default(&params.agent_preset)?;
                Ok::<_, RemoteError>(Value::Null)
            }
        },
    )?;
    let e = engine;
    remote.call(
        ctx,
        "agentPresets.select",
        move |params: SelectPresetParams| {
            let engine = e.clone();
            async move {
                let session = engine
                    .session(&params.session_id)?
                    .ok_or_else(|| not_found(&params.session_id))?;
                let preset = engine
                    .presets()
                    .select(&engine, &session, &params.agent_preset)?;
                Ok::<_, RemoteError>(json!(preset))
            }
        },
    )?;
    // 对远程控制的控制端放开对话要用的。改会话的权限预设不放开：
    // 新会话的预设随第一条消息的设置给出，同手机
    remote.open_to_controllers(&[
        "catalog.watch",
        "session.create",
        "session.delete",
        "session.events",
        "session.follow",
        "session.prompt",
        "session.attachment",
        "session.queue",
        "session.updateQueue",
        "session.todos",
        "session.cancel",
        "session.watchBackground",
        "subagent.stop",
        "subagent.stopAll",
        "subagent.resume",
        "subagent.transferInherited",
        "jobs.kill",
        "jobs.killAll",
        "session.compact",
        "session.fork",
        "session.rename",
        "session.search",
        "session.selectModel",
        "models.catalog",
        "models.watch",
        "interactions.watch",
        "approval.respond",
        "question.answer",
    ])?;
    Ok(())
}
