//! 给 TS 插件驱动 agent 的服务（扩展点表的 `agents`、`turn`、`agentDefaultModel`，对应 0.12 的 `ctx.agents` 与 `Agent` 上的方法），
//! 这里只是翻译：建会话、投递、取消、收件箱都走核心原有的路径，核心之外多出的状态只有 [`Engine::plugin_agents`]：插件拿着哪些 agent、谁持有它们。

use std::path::Path;
use std::sync::{Arc, Weak};

use anyhow::Context as _;
use ftai_ext::{
    AGENT_DEFAULT_MODEL_API, AGENTS_API, AgentCancelCause, AgentCommandEnv, AgentCreated,
    AgentCreatedPoint, AgentDefaultModelApi, AgentOptions, AgentRef, AgentStatus, AgentsApi,
    ApiError, Caller, CancelOptions, CreateAgent, DefaultModelSelection, InboxState, InboxTarget,
    MaintenanceSignal, ResumeAgent, SESSION_WORKSPACES, TURN_API, TurnApi, UserContent, UserFile,
    UserMessage,
};
use ftai_framework::Context;
use ftai_remote::RemoteError;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::attachments::ATTACHMENTS;
use crate::catalog::{APP_RECORD, SessionApp};
use crate::engine::{Engine, HeldAgent, LiveSession, new_session_id};
use crate::inbox::Target;
use crate::turn;

/// 提供三个服务，随 Agent 核心插件撤销。
pub(crate) fn provide(ctx: &Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    let weak = Arc::downgrade(engine);
    ctx.provide(
        AGENTS_API,
        Arc::new(Service(weak.clone())) as Arc<dyn AgentsApi>,
    )?;
    ctx.provide(
        TURN_API,
        Arc::new(Service(weak.clone())) as Arc<dyn TurnApi>,
    )?;
    ctx.provide(
        AGENT_DEFAULT_MODEL_API,
        Arc::new(Service(weak.clone())) as Arc<dyn AgentDefaultModelApi>,
    )?;
    ctx.provide(
        ftai_ext::AGENT_PRESETS_API,
        Arc::new(crate::presets::Service(weak)) as Arc<dyn ftai_ext::AgentPresetsApi>,
    )?;
    Ok(())
}

/// 不持有引擎：服务存在插件框架里，引擎也持有框架的上下文。
struct Service(Weak<Engine>);

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0.upgrade().context("the agent core is gone")
    }

    /// 在引擎上跑一个方法。
    fn with<T, F, Fut>(&self, run: F) -> BoxFuture<'static, anyhow::Result<T>>
    where
        F: FnOnce(Arc<Engine>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<T>> + Send + 'static,
        T: Send + 'static,
    {
        let engine = self.engine();
        async move { run(engine?).await.map_err(for_plugins) }.boxed()
    }
}

/// 插件看到的失败：要的模型路由没有时给稳定的错误码与原因（同宿主协议上的，见 remote 的 `prompt_rejected`），插件据此
/// 告诉用户去登录或换模型；其余原样。
fn for_plugins(error: anyhow::Error) -> anyhow::Error {
    match error.downcast::<crate::turn::ProviderUnavailable>() {
        Ok(unavailable) => ApiError::from(unavailable).into(),
        Err(error) => error,
    }
}

fn not_found(id: &str) -> anyhow::Error {
    ApiError::new(
        "agent/session-not-found",
        format!("session {id} does not exist"),
    )
    .into()
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    ApiError::new("invalid_params", message).into()
}

pub(crate) fn existing(engine: &Engine, id: &str) -> anyhow::Result<Arc<LiveSession>> {
    engine.session(id)?.ok_or_else(|| not_found(id))
}

/// 改权限的服务对子 agent 的会话给稳定的错误码：子 agent 的权限由委派定，外面不能改。
pub(crate) fn ensure_settable(session: &LiveSession) -> anyhow::Result<()> {
    turn::ensure_ordinary(session)
        .map_err(|error| ApiError::new("agent/subagent-session", error.to_string()).into())
}

/// 要写的会话：子 agent 的会话拒绝（它们只经父会话收消息）；取写句柄，0.12 正开着时失败。
pub(crate) fn writable(engine: &Engine, id: &str) -> anyhow::Result<Arc<LiveSession>> {
    let session = existing(engine, id)?;
    ensure_settable(&session)?;
    engine.open_for_writing(&session)?;
    Ok(session)
}

fn target(target: InboxTarget) -> Target {
    match target {
        InboxTarget::NextTurn => Target::NextTurn,
        InboxTarget::NextStep => Target::NextStep,
    }
}

/// 一条 JSON 消息里的图片与文件都读得出来（`agent/pre-step` 的监听者加的消息用；形状已由扩展点核对）。
pub(crate) async fn attachments_readable(engine: &Engine, message: &Value) -> Result<(), String> {
    for block in message["content"].as_array().into_iter().flatten() {
        if block["type"] == "text" {
            continue;
        }
        let Ok(block) = serde_json::from_value::<UserContent>(block.clone()) else {
            continue;
        };
        block_readable(&engine.ctx, &block).await?;
    }
    Ok(())
}

pub(crate) async fn block_readable(ctx: &Context, block: &UserContent) -> Result<(), String> {
    let store = || {
        ctx.get(ATTACHMENTS)
            .ok_or("the attachment store is not available")
    };
    match block {
        UserContent::Text { .. } => Ok(()),
        UserContent::Image { attachment } => store()?
            .read_image(attachment)
            .await
            .map(drop)
            .map_err(|error| error.to_string()),
        UserContent::File {
            attachment: UserFile::Stored(file),
        } => store()?
            .file_host_path(file)
            .map_err(|error| error.to_string())
            .and_then(|path| {
                path.is_file()
                    .then_some(())
                    .ok_or_else(|| format!("file {} is gone", file.attachment_id))
            }),
        // 本机原路径进请求时只是一段写着路径的文本，文件不在了也不会让之后的请求失败，所以只核对写法
        UserContent::File {
            attachment: UserFile::Local(file),
        } => Path::new(&file.path)
            .is_absolute()
            .then_some(())
            .ok_or_else(|| format!("local file path {} is not absolute", file.path)),
    }
}

/// 插件给的消息：来源要有 `kind`，图片与文件要读得出来（编出来的引用写进会话后，之后的请求都读不出来）。
async fn checked(engine: &Engine, message: UserMessage) -> anyhow::Result<Value> {
    message.check_source().map_err(invalid)?;
    for block in &message.content {
        block_readable(&engine.ctx, block)
            .await
            .map_err(|error| invalid(format!("invalid attachment in message: {error}")))?;
    }
    Ok(serde_json::to_value(message)?)
}

/// 建 agent 期间的持有：建立失败或调用被取消（future 被丢掉）时解除持有，还没交出的新会话撤下，没发完的 `agent/created` 留给下一次。
struct Holding {
    engine: Arc<Engine>,
    id: String,
    /// 发起的插件进程。
    process: u64,
    /// 这个进程这次调用才开始持有；之前就持有（再次 `resume`）时失败也不解除。
    fresh: bool,
    /// 正在发 `agent/created` 的会话：没发完就被丢掉时下一次运行再发。
    announcing: Option<Arc<LiveSession>>,
    kept: bool,
}

impl Holding {
    /// 持有关系不能成环：放手沿着它级联，持有者要先于被持有者。环只会由 `resume` 造成。
    fn start(
        engine: &Arc<Engine>,
        id: &str,
        process: u64,
        parent: Option<String>,
    ) -> anyhow::Result<Holding> {
        let mut holders = engine.plugin_agents.lock();
        let mut owner = parent.as_deref();
        while let Some(current) = owner {
            if current == id {
                return Err(invalid(format!(
                    "agent {id} cannot be owned by itself or by an agent it owns"
                )));
            }
            owner = holders.get(current).and_then(|held| held.parent.as_deref());
        }
        let fresh = holders
            .entry(id.to_owned())
            .or_insert_with(|| HeldAgent {
                parent,
                processes: Default::default(),
            })
            .processes
            .insert(process);
        Ok(Holding {
            engine: engine.clone(),
            id: id.to_owned(),
            process,
            fresh,
            announcing: None,
            kept: false,
        })
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        if self.kept {
            return;
        }
        if let Some(session) = &self.announcing {
            session.state.lock().announced = false;
        }
        if !self.fresh {
            return;
        }
        if release(&self.engine, &self.id, self.process)
            && let Some(session) = self.engine.live(&self.id)
            && session.unannounced_fresh()
        {
            self.engine.discard(&session);
        }
    }
}

/// 插件进程 `process` 不再拿着这个 agent，返回还有没有别的进程拿着：没有了为真。
fn release(engine: &Engine, id: &str, process: u64) -> bool {
    let mut holders = engine.plugin_agents.lock();
    let Some(held) = holders.get_mut(id) else {
        return true;
    };
    held.processes.remove(&process);
    if !held.processes.is_empty() {
        return false;
    }
    holders.remove(id);
    true
}

/// 给 agent 定请求配置。`model/selection` 落盘，但不改新对话的默认模型：那是用户的设置，插件要改走 `agentDefaultModel`。
fn apply_options(
    engine: &Engine,
    session: &LiveSession,
    options: &AgentOptions,
) -> anyhow::Result<()> {
    if let (Some(provider), Some(model)) = (&options.provider, &options.model) {
        engine.ensure_external(session)?;
        engine.record_model(
            session,
            provider,
            model,
            options.reasoning_effort.as_deref(),
        )?;
    }
    if options.max_tokens.is_some() {
        session.state.lock().max_tokens = options.max_tokens;
    }
    Ok(())
}

/// `create` 没给模型时用新对话的默认模型（路由还没注册好时不选，这一轮以错误结束并写明）。给了的先核对，会话建好之前失败。
fn options_for_new(engine: &Engine, options: Option<AgentOptions>) -> anyhow::Result<AgentOptions> {
    let mut options = options.unwrap_or_default();
    if options.provider.is_some() != options.model.is_some() {
        return Err(invalid("agentOptions needs both provider and model"));
    }
    match (&options.provider, &options.model) {
        (Some(provider), Some(model)) => engine.ensure_model(provider, model)?,
        _ => {
            if let Some(default) = engine.model_catalog().default_selection
                && engine
                    .ensure_model(&default.provider_name, &default.model)
                    .is_ok()
            {
                options.provider = Some(default.provider_name);
                options.model = Some(default.model);
                options.reasoning_effort = options.reasoning_effort.or(default.reasoning_effort);
            }
        }
    }
    Ok(options)
}

/// `app` 是发起调用的外部应用（`Caller::app`）：它建的会话随建立记下来源（[`APP_RECORD`]）与 `listed`。
/// `first_party` 是用户插件进程里的一方插件（`Caller::plugin` 为插件名）。
async fn create(
    engine: Arc<Engine>,
    process: u64,
    app: Option<String>,
    first_party: Option<String>,
    options: CreateAgent,
) -> anyhow::Result<AgentRef> {
    // 不列出给外部应用与一方插件。第三方插件不行：用户的插件进程里建的会话是用户的，藏起来用户就找不到了；一方插件藏起来的
    // 会话由它自己的页面给出入口，在桌面端打开时照常能对话
    let may_title = app.is_some() || first_party.is_some();
    let app = match (app, options.listed, first_party) {
        (Some(profile), listed, _) => Some(SessionApp {
            profile,
            listed: listed.unwrap_or(true),
            editable: false,
        }),
        (None, Some(false), Some(plugin)) => Some(SessionApp {
            profile: plugin,
            listed: false,
            editable: true,
        }),
        (None, Some(false), None) => {
            return Err(invalid(
                "listed: false is only for sessions an external app (`ftai app`) or a first-party plugin creates",
            ));
        }
        (None, _, _) => None,
    };
    // 标题与不列出同一道门槛：给自己页面里的会话起名的是外部应用与一方插件。先核对，免得建好会话才失败
    let title = match options.title {
        Some(_) if !may_title => {
            return Err(invalid(
                "title is only for sessions an external app (`ftai app`) or a first-party plugin creates",
            ));
        }
        Some(title) => {
            let title = crate::title::normalize(&title, crate::title::MAX_TITLE_BYTES);
            if title.is_empty() {
                return Err(ApiError::new(
                    "session/title-invalid",
                    "session title must contain visible characters",
                )
                .into());
            }
            Some(title)
        }
        None => None,
    };
    // 建在工作区里：目录取工作区的路径。先核对，工作区不在时不留下会话
    let workspace = match (options.workspace_id, &options.cwd) {
        (Some(_), Some(_)) => return Err(invalid("give either cwd or workspaceId, not both")),
        (Some(workspace_id), None) => {
            let path = engine
                .ctx
                .get(SESSION_WORKSPACES)
                .and_then(|workspaces| workspaces.workspace_path(&workspace_id));
            let Some(path) = path else {
                return Err(ApiError::new(
                    "workspace/not-found",
                    format!("workspace \"{workspace_id}\" not found"),
                )
                .with_details(json!({ "workspaceId": workspace_id }))
                .into());
            };
            Some((workspace_id, path))
        }
        (None, _) => None,
    };
    let cwd = workspace
        .as_ref()
        .map(|(_, path)| path.clone())
        .or(options.cwd);
    let id = options.session_id.unwrap_or_else(new_session_id);
    // 先拦下：往后走会先留下一个活的会话，到第一次写才失败
    if id.is_empty() {
        return Err(ApiError::new("invalid_params", "a session id must not be empty").into());
    }
    if engine.live(&id).is_some() || engine.store.find(&id).is_some() {
        return Err(ApiError::new(
            "agent/session-exists",
            format!("session {id} already exists; use resume"),
        )
        .into());
    }
    // 冷启动时路由可能还在加载：先等要的路由（没给时等默认模型所在的）
    engine
        .await_routes(
            options
                .agent_options
                .as_ref()
                .and_then(|options| options.provider.as_deref()),
        )
        .await;
    let requested = options_for_new(&engine, options.agent_options)?;
    let env = options.env.map(checked_env).transpose()?;
    let mut holding = Holding::start(&engine, &id, process, options.parent_agent)?;
    let records = app.iter().map(|app| (APP_RECORD, app.record())).collect();
    let session = engine
        .create_with(
            &id,
            cwd.as_deref(),
            records,
            options.agent_preset.as_deref(),
        )
        .await?;
    apply_options(&engine, &session, &requested)?;
    // 记成用户起的标题：之后用户在会话里发消息也不会被自动标题换掉
    if let Some(title) = title {
        engine.rename(&session, &title)?;
    }
    // 建成了才记：失败时持有随之解除，不留下没人拿着的环境变量
    if let Some(env) = env {
        engine.set_command_env(&id, process, env);
    }
    holding.kept = true;
    // 挂进工作区放在最后。挂不上不报错：会话已经建好、调用方随即持有它，报错会让调用方重试、再建一个重复的会话；
    // 项目归属只影响侧栏把它列在哪里（与界面的 `session.create` 报 `session/workspace-attach-failed` 不同）
    if let Some((workspace_id, _)) = workspace
        && let Some(workspaces) = engine.ctx.get(SESSION_WORKSPACES)
        && let Err(error) = workspaces
            .attach_session(&workspace_id, &session.header())
            .await
    {
        tracing::warn!(
            session = %id,
            workspace = %workspace_id,
            "agents.create could not attach the session to its workspace: {}",
            error.message
        );
    }
    Ok(session.agent_ref())
}

/// 插件给的环境变量（[`ftai_ext::AgentCommandEnv`]）先核对：起进程时才发现名字不对，模型只会看到命令跑不起来。
fn checked_env(env: AgentCommandEnv) -> anyhow::Result<AgentCommandEnv> {
    for (name, value) in &env {
        if name.is_empty() || name.contains(['=', '\0']) {
            return Err(invalid(format!(
                "env name {name:?} must be non-empty without '=' or NUL"
            )));
        }
        if value.contains('\0') {
            return Err(invalid(format!("env value of {name} must not contain NUL")));
        }
    }
    Ok(env)
}

async fn resume(
    engine: Arc<Engine>,
    process: u64,
    options: ResumeAgent,
) -> anyhow::Result<AgentRef> {
    let id = options.resume_session_id;
    let session = existing(&engine, &id)?;
    let env = options.env.map(checked_env).transpose()?;
    let mut holding = Holding::start(&engine, &id, process, options.parent_agent)?;
    // 这个宿主进程里第一次用到它：在这里发 agent/created，不等第一步。监听者失败或调用被取消时报错，下一次运行再发
    if let Some(source) = session.take_announcement() {
        holding.announcing = Some(session.clone());
        let created = AgentCreated {
            agent: session.agent_ref(),
            source,
        };
        engine
            .ctx
            .serial::<AgentCreatedPoint, RemoteError>(created)
            .await?;
        holding.announcing = None;
    }
    if let Some(options) = &options.agent_options {
        if options.provider.is_some() != options.model.is_some() {
            return Err(invalid("agentOptions needs both provider and model"));
        }
        apply_options(&engine, &session, options)?;
    }
    if let Some(env) = env {
        engine.set_command_env(&id, process, env);
    }
    holding.kept = true;
    Ok(session.agent_ref())
}

/// 插件进程 `process` 放手：先放手这个 agent 持有的 agent，再停下它在跑的一轮（待处理的输入留着）并等它停下。之后让它在下一次
/// 核对时卸下：放手之后没有理由再留在内存里，有人在跟随或还在跑时那一次核对会留下它。别的插件进程还拿着它时只放开自己的，不停。
async fn dispose(engine: Arc<Engine>, id: String, process: u64) {
    engine.clear_command_env(&id, process);
    if !release(&engine, &id, process) {
        return;
    }
    let children: Vec<String> = engine
        .plugin_agents
        .lock()
        .iter()
        .filter(|(_, held)| held.parent.as_deref() == Some(id.as_str()))
        .map(|(child, _)| child.clone())
        .collect();
    for child in children {
        Box::pin(dispose(engine.clone(), child, process)).await;
    }
    if let Some(session) = engine.live(&id) {
        turn::cancel_turn(
            &session,
            json!({ "kind": "hook", "reason": "plugin-disposed" }),
        );
        session.when_idle().await;
        session.expire_idle();
    }
}

/// 建立的先后，同 0.12 的 `agents.list`（会话的建立时间相同时按 id，顺序仍然确定）。
fn in_order(mut sessions: Vec<Arc<LiveSession>>) -> Vec<AgentRef> {
    sessions.sort_by_cached_key(|session| (session.header().created_at, session.id.clone()));
    sessions.iter().map(|session| session.agent_ref()).collect()
}

impl AgentsApi for Service {
    fn create(
        &self,
        caller: &Caller,
        options: CreateAgent,
    ) -> BoxFuture<'static, anyhow::Result<AgentRef>> {
        let app = caller.app.clone();
        let first_party = caller.plugin.clone().filter(|_| caller.first_party);
        let process = caller.process;
        self.with(move |engine| create(engine, process, app, first_party, options))
    }

    fn resume(
        &self,
        caller: &Caller,
        options: ResumeAgent,
    ) -> BoxFuture<'static, anyhow::Result<AgentRef>> {
        let process = caller.process;
        self.with(move |engine| resume(engine, process, options))
    }

    fn dispose(
        &self,
        caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let process = caller.process;
        self.with(move |engine| async move {
            dispose(engine, session_id, process).await;
            Ok(())
        })
    }

    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<AgentRef>>> {
        self.with(|engine| async move { Ok(in_order(engine.live_sessions())) })
    }

    fn roots(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<AgentRef>>> {
        self.with(|engine| async move {
            let sessions = engine
                .live_sessions()
                .into_iter()
                .filter(|session| {
                    !engine.subagents.lock().owned(&session.id)
                        && !engine
                            .plugin_agents
                            .lock()
                            .get(&session.id)
                            .is_some_and(|held| held.parent.is_some())
                })
                .collect();
            Ok(in_order(sessions))
        })
    }

    fn is_owned_by(
        &self,
        _caller: &Caller,
        session_id: String,
        owner: String,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.with(|engine| async move {
            let by_plugin = engine
                .plugin_agents
                .lock()
                .get(&session_id)
                .and_then(|held| held.parent.clone());
            let by_subagent = engine
                .subagents
                .lock()
                .parent_of(&session_id)
                .map(str::to_owned);
            Ok(by_plugin.or(by_subagent).as_deref() == Some(owner.as_str()))
        })
    }
}

/// 占着会话做维护的这段时间：丢掉时放开。
struct Maintaining {
    engine: Arc<Engine>,
    session: Arc<LiveSession>,
}

impl Drop for Maintaining {
    fn drop(&mut self) {
        crate::compaction::finish_maintenance(&self.engine, &self.session);
    }
}

/// [`TurnApi::maintain`] 的流走到哪一步。
enum Maintenance {
    Acquire(anyhow::Result<Arc<Engine>>, String),
    Held(Maintaining, watch::Receiver<bool>),
    Cancelled(Maintaining),
    Failed,
}

impl TurnApi for Service {
    fn send(
        &self,
        _caller: &Caller,
        session_id: String,
        message: UserMessage,
        list: InboxTarget,
        wakeup: bool,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            let message = checked(&engine, message).await?;
            let session = writable(&engine, &session_id)?;
            engine.ensure_external(&session)?;
            if wakeup {
                turn::send(&engine, &session, message, target(list))
            } else {
                session
                    .splice(target(list), usize::MAX, 0, vec![message], true)
                    .map(drop)
            }
        })
    }

    fn cancel(
        &self,
        _caller: &Caller,
        session_id: String,
        cause: AgentCancelCause,
        options: Option<CancelOptions>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            let reason = serde_json::to_value(&cause)?;
            let keep = options.and_then(|options| options.keep_inbox) == Some(true);
            if keep {
                if let Some(session) = engine.live(&session_id) {
                    turn::cancel_turn(&session, reason);
                }
                return Ok(());
            }
            let session = existing(&engine, &session_id)?;
            // 子 agent 的收件箱不从外面改：只停下在跑的这一轮
            if turn::ensure_ordinary(&session).is_err() {
                turn::cancel_turn(&session, reason);
                return Ok(());
            }
            if session.inbox().has_pending() {
                engine.open_for_writing(&session)?;
            }
            turn::cancel_dropping_queue(&session, reason);
            Ok(())
        })
    }

    fn status(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<AgentStatus>> {
        self.with(move |engine| async move {
            Ok(engine
                .live(&session_id)
                .map_or(AgentStatus::Idle, |session| session.status()))
        })
    }

    fn when_idle(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            if let Some(session) = engine.live(&session_id) {
                session.when_idle().await;
                session.notices_delivered().await;
            }
            Ok(())
        })
    }

    fn options(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<AgentOptions>> {
        self.with(move |engine| async move {
            let session = existing(&engine, &session_id)?;
            // 同下一次请求的默认配置：最后一次选择，不是上一次请求头（用户可能已经换了模型）
            let config = engine.request_proposal(&session);
            let named = |text: String| (!text.is_empty()).then_some(text);
            Ok(AgentOptions {
                provider: named(config.provider),
                model: named(config.model),
                reasoning_effort: config.reasoning_effort,
                max_tokens: config.max_tokens,
            })
        })
    }

    fn inbox(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<InboxState>> {
        self.with(move |engine| async move {
            let inbox = existing(&engine, &session_id)?.inbox();
            Ok(InboxState {
                next_turn: inbox.next_turn,
                next_step: inbox.next_step,
            })
        })
    }

    fn splice_inbox(
        &self,
        _caller: &Caller,
        session_id: String,
        list: InboxTarget,
        start: i64,
        delete_count: u32,
        inserted: Vec<UserMessage>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        self.with(move |engine| async move {
            let mut messages = Vec::with_capacity(inserted.len());
            for message in inserted {
                messages.push(checked(&engine, message).await?);
            }
            let session = writable(&engine, &session_id)?;
            engine.ensure_external(&session)?;
            session.splice_relative(target(list), start, delete_count as usize, messages)
        })
    }

    fn remove_from_inbox(
        &self,
        _caller: &Caller,
        session_id: String,
        message_id: String,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.with(
            move |engine| async move { writable(&engine, &session_id)?.withdraw(&message_id) },
        )
    }

    fn replace_in_inbox(
        &self,
        _caller: &Caller,
        session_id: String,
        message_id: String,
        message: UserMessage,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.with(move |engine| async move {
            let message = checked(&engine, message).await?;
            let session = writable(&engine, &session_id)?;
            engine.ensure_external(&session)?;
            session.replace_pending(&message_id, message)
        })
    }

    fn clear_inbox(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            let session = writable(&engine, &session_id)?;
            let inbox = session.inbox();
            session.splice(Target::NextStep, 0, inbox.next_step.len(), Vec::new(), true)?;
            session.splice(Target::NextTurn, 0, inbox.next_turn.len(), Vec::new(), true)?;
            Ok(())
        })
    }

    fn maintain(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxStream<'static, anyhow::Result<MaintenanceSignal>> {
        stream::unfold(
            Maintenance::Acquire(self.engine(), session_id),
            |stage| async move {
                match stage {
                    Maintenance::Acquire(engine, id) => {
                        let acquired = engine.and_then(|engine| {
                            let session = existing(&engine, &id)?;
                            let cancel = session.start_maintenance().ok_or_else(|| {
                                anyhow::Error::from(ApiError::new(
                                    "agent/busy",
                                    format!("agent {id} is not idle"),
                                ))
                            })?;
                            Ok((Maintaining { engine, session }, cancel))
                        });
                        Some(match acquired {
                            Ok((held, cancel)) => (
                                Ok(MaintenanceSignal::Started),
                                Maintenance::Held(held, cancel),
                            ),
                            Err(error) => (Err(error), Maintenance::Failed),
                        })
                    }
                    Maintenance::Held(held, mut cancel) => {
                        let _ = cancel.wait_for(|cancelled| *cancelled).await;
                        Some((
                            Ok(MaintenanceSignal::Cancelled),
                            Maintenance::Cancelled(held),
                        ))
                    }
                    // 取消之后任务还在收尾：占着，直到插件丢掉流
                    Maintenance::Cancelled(_held) => futures::future::pending().await,
                    Maintenance::Failed => None,
                }
            },
        )
        .boxed()
    }
}

impl AgentDefaultModelApi for Service {
    fn current_selection(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Option<DefaultModelSelection>>> {
        self.with(|engine| async move {
            Ok(engine
                .model_catalog()
                .default_selection
                .map(|selection| DefaultModelSelection {
                    provider: selection.provider_name,
                    model: selection.model,
                    reasoning_effort: selection.reasoning_effort,
                }))
        })
    }

    fn save_selection(
        &self,
        _caller: &Caller,
        selection: DefaultModelSelection,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            engine.ensure_model(&selection.provider, &selection.model)?;
            let saved = serde_json::to_value(&selection)?;
            let (row, name) = crate::models::DEFAULT_MODEL_ROW;
            engine.profile.edit(row, name, |_| Ok(Some(saved))).await
        })
    }
}
