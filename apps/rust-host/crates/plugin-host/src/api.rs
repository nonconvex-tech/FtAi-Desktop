//! Agent 核心与插件进程给 TS 插件的服务（扩展点表里的 `tools`、`systemPrompt`、`sessions`、`llm`、`pluginRemote`，
//! 以及只给一方插件的 `ftaiAccount`、`ftaiNetwork`、`sessionLog`、`ftaiMcp`、`ftaiPacks`）：把表生成的 trait 接到工具注册表、
//! 引擎、模型路由、宿主协议与账号、出网、MCP、能力包这几个核心插件上。核心插件之间直接用 `ToolRegistry`、`Engine` 与
//! `ModelRoutes`；这里只做跨进程需要的那一层，如插件工具的执行、模型路由的取凭据、remote 的调用经注册时留下的回调
//! 回到插件进程。`fs` 与 `attachments` 由 Agent 核心的文件服务与附件存储自己提供（`ftai_agent::fs`、`attachments`），
//! `llm` 的取模型信息与直接调用模型接到 `ftai_agent::generate`；`ctx.fs.watch` 的 `fsWatch` 接到文件插件的监听。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use ftai_agent::catalog::{APP_RECORD, SessionApp};
use ftai_agent::engine::{Engine, LiveSession, event_json, is_plugin_record_type};
use ftai_agent::fork::{self, ForkError};
use ftai_agent::generate::{Generator, model_info_of, resolve_call, route_modalities};
use ftai_agent::projection::ProjectionFailure;
use ftai_agent::registry::{Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_agent::sandbox;
use ftai_agent::tool_hooks::plugin_result;
use ftai_agent::turn::execute_tool;
use ftai_ext::{
    AgentRef, ApiError, BoundCall, Callback, Caller, FileRef, FsWatchApi, FsWatchFrame,
    FtaiAccountApi, FtaiFormPart, FtaiMcpApi, FtaiNetworkApi, FtaiPacksApi, FtaiRequest,
    FtaiResponse, FtaiTunnel, GenerateRequest, LlmApi, LlmCallConfig, LlmConfigurableProvider,
    LlmDiscoveredModel, LlmImageRequestPricing, LlmModelContext, LlmModelDiscoveryRequest,
    LlmModelInfo, LlmProviderInfo, ModelRef, PluginRemoteApi, PreparedCallInfo, PreparedSession,
    PromptAssembly, PromptContextSpec, PromptSectionSpec, Registration, RemoteInvocation,
    RemoteMethod, RemoteParam, ResolvedRetryPolicy, RouteCredentials, RouteDeclaration,
    SessionFlushPoint, SessionLifecycle, SessionLogApi, SessionPersistenceApi, SessionsApi,
    StoredRead, StoredSession, StreamCallback, SystemPromptApi, ToolContent, ToolErrorInfo,
    ToolExecuteInput, ToolExecuted, ToolExecution, ToolExecutionMode, ToolFilter, ToolModeQuery,
    ToolRegistration, ToolRequest, ToolResultData, ToolSchema, ToolsApi, failure_finish,
};
use ftai_framework::Context;
use ftai_llm::routes::{AdapterHandle, CredentialSource, DirectoryHandle, Resolved, StreamAdapter};
use ftai_llm::{ErrorCode, LlmError};
use ftai_plugin_files::types::{WatchFrame, WatchTarget};
use ftai_plugin_files::watch::{DEBOUNCE, watch_paths};
use ftai_plugin_ftai_account::ftai_api::{FormPart, FtaiRequestInit, RequestBody};
use ftai_plugin_ftai_account::types::FtaiConnection;
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, FtaiAccount};
use ftai_plugin_mcp::FtaiMcp;
use ftai_plugin_network::FtaiNetwork;
use ftai_plugin_packs::FtaiPacks;
use ftai_remote::{Remote, RemoteError};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::watch;

/// `ctx.fs.watch`：同界面的 `ftaiFiles.watch`，文件只报它自己，目录报直接子项，不存在的路径等它出现。
pub(crate) struct FsWatch(pub(crate) Context);

impl FsWatchApi for FsWatch {
    fn watch(
        &self,
        _caller: &Caller,
        path: String,
    ) -> BoxStream<'static, anyhow::Result<FsWatchFrame>> {
        let target = WatchTarget {
            path,
            recursive: false,
        };
        match watch_paths(&[target], DEBOUNCE) {
            Ok((frames, task)) => {
                // 驱动任务挂在这个进程的作用域上；丢掉流时任务随之结束，放掉系统监听
                self.0.spawn(task);
                frames
                    .map(|frame| {
                        Ok(match frame {
                            WatchFrame::Ready => FsWatchFrame::Ready,
                            WatchFrame::Changed { .. } => FsWatchFrame::Changed,
                        })
                    })
                    .boxed()
            }
            Err(error) => futures::stream::once(async move {
                Err(ApiError::new("invalid_params", error.message).into())
            })
            .boxed(),
        }
    }
}

pub(crate) struct Tools {
    pub(crate) registry: Arc<ToolRegistry>,
    pub(crate) engine: Arc<Engine>,
}

impl Tools {
    /// `agent` 看得到的工具（不论延迟加载与否）；不给时是全局注册的。
    fn view(&self, agent: Option<&str>) -> Vec<Tool> {
        match agent {
            Some(agent) => self.registry.view(agent),
            None => self.registry.global_view(),
        }
    }
}

impl ToolsApi for Tools {
    fn register(&self, registration: &Registration, tool: ToolRegistration) -> anyhow::Result<()> {
        let escalation = tool.sandbox_escalation == Some(true);
        let mut schema = tool.schema;
        if escalation {
            with_escalation(&mut schema.parameters)?;
        }
        let executor = Arc::new(PluginTool {
            callback: registration.callback.clone(),
            scope: registration.scope.clone(),
            concurrency_safe: tool.concurrency_safe == Some(true),
            classifies: tool.classify == Some(true),
            timeout: tool.timeout_ms.map(Duration::from_millis),
            finalizes: tool.finalize_content == Some(true),
            presents_call: tool.present_call == Some(true),
            presents_result: tool.present_result == Some(true),
            escalation,
        });
        self.registry.register(
            &registration.scope,
            tool.agent.as_deref(),
            Tool {
                schema,
                executor,
                needs_approval: tool.needs_approval,
            },
        )?;
        Ok(())
    }

    fn guard(
        &self,
        registration: &Registration,
        agent: Option<String>,
        fail_closed: Option<bool>,
    ) -> anyhow::Result<()> {
        let callback = registration.callback.clone();
        self.registry.guard(
            &registration.scope,
            agent.as_deref(),
            Arc::new(move |exec| {
                let reply = callback(serde_json::to_value(exec).expect("execution serializes"));
                async move { Ok(serde_json::from_value(reply.await?)?) }.boxed()
            }),
            fail_closed == Some(true),
        );
        Ok(())
    }

    fn get(
        &self,
        _caller: &Caller,
        name: String,
        agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Option<ToolSchema>>> {
        let schema = self
            .view(agent.as_deref())
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .map(|tool| tool.schema);
        async move { Ok(schema) }.boxed()
    }

    fn schemas(
        &self,
        _caller: &Caller,
        agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<ToolSchema>>> {
        let schemas = self
            .view(agent.as_deref())
            .into_iter()
            .map(|tool| tool.schema)
            .collect();
        async move { Ok(schemas) }.boxed()
    }

    fn execution_mode(
        &self,
        _caller: &Caller,
        query: ToolModeQuery,
    ) -> BoxFuture<'static, anyhow::Result<ToolExecutionMode>> {
        let tool = self
            .view(query.agent.as_deref())
            .into_iter()
            .find(|tool| tool.schema.name == query.name);
        async move {
            let safe = match tool {
                None => false,
                Some(tool) => match tool.executor.classify(&query.arguments) {
                    Some(classifying) => classifying.await,
                    None => tool.executor.concurrency_safe(&query.arguments),
                },
            };
            Ok(if safe {
                ToolExecutionMode::Parallel
            } else {
                ToolExecutionMode::Exclusive
            })
        }
        .boxed()
    }

    fn execute(
        &self,
        _caller: &Caller,
        input: ToolExecuteInput,
    ) -> BoxFuture<'static, anyhow::Result<ToolExecuted>> {
        let engine = self.engine.clone();
        async move {
            let (token, result) = execute_tool(&engine, input).await?;
            Ok(ToolExecuted {
                token,
                result: result.data(),
            })
        }
        .boxed()
    }

    fn restrict(
        &self,
        registration: &Registration,
        agent: String,
        filter: ToolFilter,
    ) -> anyhow::Result<()> {
        self.registry.restrict(&registration.scope, &agent, filter)
    }
}

/// 声明了可以申请提权的工具：参数表加上与核心文件工具逐字相同的两个参数。参数表里自带同名参数的注册失败，免得插件自己的
/// 写法盖掉宿主据以审批的那两个。
fn with_escalation(parameters: &mut Value) -> anyhow::Result<()> {
    let properties = parameters
        .get_mut("properties")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| {
            anyhow::anyhow!("tool parameters must be an object schema with properties")
        })?;
    for (name, value) in sandbox::file_escalation_parameters() {
        if properties.contains_key(name) {
            anyhow::bail!(
                "tool parameters cannot declare {name}: the host adds it for sandboxEscalation"
            );
        }
        properties.insert(name.to_owned(), value);
    }
    Ok(())
}

pub(crate) struct SystemPrompt(pub(crate) Arc<Engine>);

impl SystemPromptApi for SystemPrompt {
    fn section(
        &self,
        registration: &Registration,
        agent: Option<String>,
        section: PromptSectionSpec,
    ) -> anyhow::Result<()> {
        self.0.registry().plugin_section(
            &registration.scope,
            agent.as_deref(),
            section,
            &registration.callback,
        )
    }

    fn context(
        &self,
        registration: &Registration,
        agent: Option<String>,
        context: PromptContextSpec,
    ) -> anyhow::Result<()> {
        self.0.registry().plugin_context(
            &registration.scope,
            agent.as_deref(),
            context,
            &registration.callback,
        )
    }

    fn suppress_runtime_context(
        &self,
        registration: &Registration,
        agent: Option<String>,
    ) -> anyhow::Result<()> {
        self.0
            .registry()
            .suppress_runtime_context(&registration.scope, agent.as_deref());
        Ok(())
    }

    fn tools(&self, registration: &Registration, agent: Option<String>) -> anyhow::Result<()> {
        self.0.registry().tool_provider(
            &registration.scope,
            agent.as_deref(),
            registration.callback.clone(),
        );
        Ok(())
    }

    fn variable(
        &self,
        registration: &Registration,
        agent: Option<String>,
        name: String,
    ) -> anyhow::Result<()> {
        self.0.registry().plugin_variable(
            &registration.scope,
            agent.as_deref(),
            &name,
            registration.callback.clone(),
        )
    }

    fn assemble(
        &self,
        _caller: &Caller,
        agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<PromptAssembly>> {
        let engine = self.0.clone();
        async move { ftai_agent::assembly::read(&engine, agent).await }.boxed()
    }

    fn refresh_context(
        &self,
        _caller: &Caller,
        assembly: PromptAssembly,
        agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<PromptAssembly>> {
        let engine = self.0.clone();
        async move { ftai_agent::assembly::refresh(&engine, assembly, agent).await }.boxed()
    }
}

pub(crate) struct Sessions(pub(crate) Arc<Engine>);

impl SessionsApi for Sessions {
    fn append_plugin_record(
        &self,
        _caller: &Caller,
        session_id: String,
        record_type: String,
        data: Value,
    ) -> BoxFuture<'static, anyhow::Result<u64>> {
        let seq = self.0.append_plugin_record(&session_id, &record_type, data);
        async move { seq }.boxed()
    }

    fn events(
        &self,
        _caller: &Caller,
        session_id: String,
        from_seq: Option<u64>,
        to_seq: Option<u64>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        let events = self.0.session(&session_id).map(|session| {
            session
                .map(|session| session.events_in(from_seq, to_seq))
                .unwrap_or_default()
        });
        async move { events }.boxed()
    }

    fn header(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        let header = self
            .0
            .session(&session_id)
            .and_then(|session| match session {
                Some(session) => Ok(Some(serde_json::to_value(session.header())?)),
                None => Ok(None),
            });
        async move { header }.boxed()
    }

    fn surface(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        let surface = self.0.session(&session_id).map(|session| {
            session
                .map(|session| session.surface_events())
                .unwrap_or_default()
        });
        async move { surface }.boxed()
    }

    fn seq(&self, _caller: &Caller, session_id: String) -> BoxFuture<'static, anyhow::Result<u64>> {
        let seq = self
            .0
            .session(&session_id)
            .map(|session| session.map_or(0, |session| (session.last_seq() + 1) as u64));
        async move { seq }.boxed()
    }

    fn prepare(
        &self,
        _caller: &Caller,
        session_id: Option<String>,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<PreparedSession>> {
        let prepared = self.0.prepare_session(session_id, cwd);
        async move { prepared }.boxed()
    }

    fn enter(
        &self,
        _caller: &Caller,
        session: PreparedSession,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let entered = self.0.enter_session(&session);
        async move { entered }.boxed()
    }

    fn announce(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let session = self.0.live(&session_id);
        async move {
            let Some(session) = session else {
                return Err(session_not_found(&session_id));
            };
            session.notices_delivered().await;
            Ok(())
        }
        .boxed()
    }

    fn release(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.0.release_session(&session_id);
        async { Ok(()) }.boxed()
    }

    fn fork(
        &self,
        caller: &Caller,
        source: String,
        boundary: Option<u64>,
        child_session_id: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<AgentRef>> {
        let engine = self.0.clone();
        let app = caller.app.clone();
        async move {
            if let Some(child) = &child_session_id {
                // 校验 id 没人用；工作目录照抄来源，这里不校验
                engine.prepare_session(Some(child.clone()), None)?;
            }
            // 同 0.12：不给分叉点时是来源此刻的最后一个事件（界面的分叉取最近一轮完成之后）
            let boundary = match boundary {
                Some(boundary) => Some(boundary),
                None => existing_session(&engine, &source)?
                    .viewed_events()
                    .last()
                    .map(|event| event.seq),
            };
            let staged = fork::stage_as(&engine, &source, boundary, child_session_id.as_deref())
                .map_err(fork_failure)?;
            let session = staged.finish().await.map_err(fork_failure)?;
            // 外部应用分叉出的会话归它；列不列出沿用来源（种子带着来源的记录，没有时列出）。已经是它的就不再记
            if let Some(profile) = app {
                let inherited = SessionApp::of(&session.viewed_events());
                if inherited.as_ref().map(|app| app.profile.as_str()) != Some(profile.as_str()) {
                    let app = SessionApp {
                        profile,
                        listed: inherited.as_ref().is_none_or(|app| app.listed),
                        editable: false,
                    };
                    engine.append_plugin_record(&session.id, APP_RECORD, app.record())?;
                }
            }
            engine.hold_session(&session.id);
            Ok(session.agent_ref())
        }
        .boxed()
    }

    fn flush(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        let (engine, session) = (self.0.clone(), self.0.live(&session_id));
        async move {
            if let Some(session) = session {
                // 排在已发出的 `session/event` 之后；监听者按顺序等，失败交回调用方
                session.notices_delivered().await;
                engine
                    .context()
                    .serial::<SessionFlushPoint, RemoteError>(session.agent_ref())
                    .await?;
            }
            Ok(true)
        }
        .boxed()
    }

    fn lifecycle(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<SessionLifecycle>> {
        let lifecycle = existing_session(&self.0, &session_id).map(|session| session.lifecycle());
        async move { lifecycle }.boxed()
    }

    fn append(
        &self,
        _caller: &Caller,
        session_id: String,
        event_type: String,
        data: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        // 不扩大会话写法：0.12 核对过的第三方事件只有插件记录，核心事件类型更不能经这里写
        let appended = if is_plugin_record_type(&event_type) {
            self.0
                .append_record(&session_id, &event_type, data)
                .map(|event| event_json(&event))
        } else {
            Err(ApiError::new(
                "session/event-type-not-allowed",
                format!(
                    "session.append only writes plugin records (plugin:...), got `{event_type}`"
                ),
            )
            .into())
        };
        async move { appended }.boxed()
    }

    fn request_header(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        let header = existing_session(&self.0, &session_id).map(|session| session.request_header());
        async move { header }.boxed()
    }

    fn request_context(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        let context =
            existing_session(&self.0, &session_id).map(|session| session.request_context());
        async move { context }.boxed()
    }

    fn derive_messages(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        let engine = self.0.clone();
        async move {
            let session = existing_session(&engine, &session_id)?;
            engine
                .project_messages(&session)
                .await
                .map_err(projection_failure)?;
            Ok(session.derived_messages())
        }
        .boxed()
    }

    fn derive_event_message(
        &self,
        _caller: &Caller,
        session_id: String,
        event: Value,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        let engine = self.0.clone();
        async move {
            let session = existing_session(&engine, &session_id)?;
            engine
                .project_messages(&session)
                .await
                .map_err(projection_failure)?;
            session
                .derive_event_message(&event)
                .map_err(|error| ApiError::new("invalid_params", format!("{error:#}")).into())
        }
        .boxed()
    }

    fn register_message_projection(
        &self,
        registration: &Registration,
        event_type: String,
    ) -> anyhow::Result<()> {
        self.0.message_projections().register(
            &registration.scope,
            &event_type,
            registration.callback.clone(),
        )
    }
}

fn session_not_found(id: &str) -> anyhow::Error {
    ApiError::new("session/not-found", format!("session {id} does not exist")).into()
}

fn existing_session(engine: &Engine, id: &str) -> anyhow::Result<Arc<LiveSession>> {
    engine.session(id)?.ok_or_else(|| session_not_found(id))
}

fn projection_failure(failure: ProjectionFailure) -> anyhow::Error {
    ApiError::new("session/message-projection-failed", failure.to_string()).into()
}

fn fork_failure(error: ForkError) -> anyhow::Error {
    match error {
        ForkError::NotFound(message) => ApiError::new("session/not-found", message).into(),
        ForkError::Unavailable(message) => {
            ApiError::new("session/fork-unavailable", message).into()
        }
        ForkError::AttachFailed { message, .. } => {
            ApiError::new("session/workspace-attach-failed", message).into()
        }
        ForkError::Rejected(error) => ApiError::new("failed", error.message).into(),
        ForkError::Failed(error) => error,
    }
}

/// 内部服务 `ftaiAccount`：接到账号插件（ftai-account）上，登录令牌不出它。
pub(crate) struct Account(pub(crate) Arc<FtaiAccount>);

impl FtaiAccountApi for Account {
    fn current_user_id(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let account = self.0.clone();
        async move {
            account.restored().await;
            Ok(account.current_user_id())
        }
        .boxed()
    }

    fn current_user_internal(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<bool>> {
        let account = self.0.clone();
        async move {
            account.restored().await;
            Ok(account.current_user_internal())
        }
        .boxed()
    }

    fn request(
        &self,
        _caller: &Caller,
        path: String,
        init: FtaiRequest,
    ) -> BoxFuture<'static, anyhow::Result<FtaiResponse>> {
        let account = self.0.clone();
        async move {
            let method = init
                .method
                .map(|method| reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes()))
                .transpose()?;
            let body = match (init.body, init.form) {
                (Some(_), Some(_)) => anyhow::bail!("a request has either a body or a form"),
                (Some(body), None) => Some(RequestBody::Json(body)),
                (None, Some(form)) => Some(RequestBody::Form(
                    form.into_iter()
                        .map(form_part)
                        .collect::<anyhow::Result<_>>()?,
                )),
                (None, None) => None,
            };
            let request = FtaiRequestInit {
                method,
                body,
                headers: Vec::new(),
                timeout: init.timeout_ms.map(Duration::from_millis),
            };
            // 宿主刚启动时等保存的登录恢复完，第一个请求就带上令牌
            account.restored().await;
            let response = account
                .request(&path, request, init.anonymous.unwrap_or(false))
                .await
                .map_err(|error| anyhow::anyhow!("{}: {}", error.code, error.message))?;
            let status = response.status().as_u16();
            let headers = response
                .headers()
                .iter()
                .filter_map(|(name, value)| {
                    Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))
                })
                .collect();
            Ok(FtaiResponse {
                status,
                body: response.text().await?,
                headers,
            })
        }
        .boxed()
    }

    fn ocr_model(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Option<ModelRef>>> {
        let model = self.0.ocr_model().map(|(provider, model)| ModelRef {
            provider: provider.to_owned(),
            model: model.to_owned(),
        });
        async move { Ok(model) }.boxed()
    }
}

fn form_part(part: FtaiFormPart) -> anyhow::Result<FormPart> {
    Ok(match part {
        FtaiFormPart::Text { name, value } => FormPart::Text { name, value },
        FtaiFormPart::File {
            name,
            file_name,
            content_type,
            data_base64,
        } => FormPart::File {
            bytes: base64::engine::general_purpose::STANDARD
                .decode(data_base64)
                .map_err(|_| anyhow::anyhow!("form field `{name}` is not valid base64"))?,
            name,
            file_name,
            content_type,
        },
    })
}

/// 内部服务 `ftaiNetwork`：接到出网插件（network）的本机隧道代理上。
pub(crate) struct Network(pub(crate) Arc<FtaiNetwork>);

impl FtaiNetworkApi for Network {
    fn tunnel(
        &self,
        _caller: &Caller,
        url: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<FtaiTunnel>>> {
        let ticket = url::Url::parse(&url)
            .map_err(|_| anyhow::anyhow!("invalid tunnel url"))
            .and_then(|url| self.0.local_tunnel(&url));
        async move {
            Ok(ticket?.map(|ticket| FtaiTunnel {
                port: ticket.port,
                target: ticket.target,
                token: ticket.token,
            }))
        }
        .boxed()
    }
}

/// 内部服务 `ftaiMcp`：一方 TS 插件登记的 MCP 服务器，转给 mcp 插件。登记归属于调用方插件（用户对它的审批按插件名存在
/// `mcp.json` 的 `providedServers` 里），插件只能调自己登记的服务器，不能冒用别的插件名。
pub(crate) struct Mcp {
    pub(crate) mcp: Arc<FtaiMcp>,
    /// 取账号插件用：经 FTAI 服务端转发的服务器由它给出地址与登录头，令牌只在宿主进程里传递。
    pub(crate) ctx: Context,
}

/// 经 FTAI 服务端转发的服务器的完整配置：地址是 FTAI 服务端地址接上 `path`，请求头加上登录头（同名的以登录头为准，
/// 后端据此认出用户）。插件不能自己写地址，否则登录头可能被带到别处。
fn ftai_server_config(
    path: &str,
    config: Value,
    connection: Option<FtaiConnection>,
) -> anyhow::Result<Value> {
    let invalid = |reason: &str| ApiError::new("ftai-mcp/invalid-config", reason);
    if !path.starts_with('/') {
        return Err(invalid("path must start with /").into());
    }
    let Value::Object(mut config) = config else {
        return Err(invalid("server config must be an object").into());
    };
    if config.contains_key("url") {
        return Err(invalid("an FTAI server takes its url from the account").into());
    }
    let mut headers = match config.remove("http_headers") {
        None => Map::new(),
        Some(Value::Object(headers)) => headers,
        Some(_) => return Err(invalid("http_headers must be an object").into()),
    };
    let connection =
        connection.ok_or_else(|| ApiError::new("ftai-account/signed-out", "not signed in"))?;
    for (header, value) in connection.headers {
        headers.insert(header, value.into());
    }
    config.insert(
        "url".into(),
        format!("{}{path}", connection.base_url).into(),
    );
    config.insert("http_headers".into(), Value::Object(headers));
    Ok(Value::Object(config))
}

/// 登记方的插件名；不归属任何插件的调用（经 agent 的作用域）不能登记服务器。
fn provider(caller: &Caller) -> anyhow::Result<String> {
    caller
        .plugin
        .clone()
        .ok_or_else(|| ApiError::new("forbidden", "only a plugin can provide MCP servers").into())
}

impl FtaiMcpApi for Mcp {
    fn provide_server(
        &self,
        registration: &Registration,
        name: String,
        config: Value,
    ) -> anyhow::Result<()> {
        let provider = provider(&registration.caller)?;
        self.mcp
            .provide_server(&registration.scope, &provider, &name, &config)
    }

    fn provide_ftai_server(
        &self,
        registration: &Registration,
        name: String,
        path: String,
        config: Value,
    ) -> anyhow::Result<()> {
        let provider = provider(&registration.caller)?;
        // 按登记时的身份带登录头；换人后由插件撤销再登记（`ftai-account/user-changed`），这里不跟着换
        let connection = self
            .ctx
            .get(FTAI_ACCOUNT)
            .and_then(|account| account.ftai_connection());
        let config = ftai_server_config(&path, config, connection)?;
        self.mcp
            .provide_server(&registration.scope, &provider, &name, &config)
    }

    fn call_provided_tool(
        &self,
        caller: &Caller,
        name: String,
        tool: String,
        args: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        let mcp = self.mcp.clone();
        let provider = provider(caller);
        async move { mcp.call_provided_tool(&provider?, &name, &tool, args).await }.boxed()
    }
}

/// 内部服务 `ftaiPacks`：能力包开没开，转给 packs 插件。同 0.12 只看开关、不看装没装；packs 插件第一次读完开关之前一律为否，
/// 读完与之后每次变化都发 `ftai-packs/changed`，订阅它的插件据此重新问。
pub(crate) struct Packs(pub(crate) Arc<FtaiPacks>);

impl FtaiPacksApi for Packs {
    fn is_enabled(&self, _caller: &Caller, id: String) -> BoxFuture<'static, anyhow::Result<bool>> {
        let enabled = self.0.is_enabled(&id);
        async move { Ok(enabled) }.boxed()
    }
}

/// 内部服务 `sessionLog`：从磁盘读出会话日志的正文。
pub(crate) struct SessionLog(pub(crate) Arc<Engine>);

impl SessionLogApi for SessionLog {
    fn read(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let engine = self.0.clone();
        // 长会话的日志有几十 MB，解压与拼接不占宿主的异步线程
        async move { tokio::task::spawn_blocking(move || engine.log_text(&session_id)).await? }
            .boxed()
    }
}

/// `sessionPersistence`：只读地读存着的会话（插件读历史会话），读盘都放在阻塞线程里，长会话的日志有几十 MB。
pub(crate) struct SessionPersistence(pub(crate) Arc<Engine>);

/// 交给插件的会话快照：令牌是日志文件的长度与修改时间（纳秒），日志只追加，相同就是没变。
fn stored_session(stored: &ftai_agent::engine::StoredSession) -> anyhow::Result<StoredSession> {
    let modified = stored
        .stamp
        .modified
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    Ok(StoredSession {
        header: serde_json::to_value(&stored.header)?,
        revision: format!("{}-{modified}", stored.stamp.len),
        size_bytes: stored.stamp.len,
    })
}

fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> BoxFuture<'static, anyhow::Result<T>> {
    async move { tokio::task::spawn_blocking(work).await? }.boxed()
}

impl SessionPersistenceApi for SessionPersistence {
    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<StoredSession>>> {
        let engine = self.0.clone();
        blocking(move || {
            engine
                .stored_sessions()
                .iter()
                .map(stored_session)
                .collect()
        })
    }

    fn stat(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<StoredSession>>> {
        let engine = self.0.clone();
        blocking(move || {
            engine
                .stored_session(&session_id)
                .as_ref()
                .map(stored_session)
                .transpose()
        })
    }

    fn read(
        &self,
        _caller: &Caller,
        session_id: String,
        offset: Option<u64>,
        length: Option<u64>,
    ) -> BoxFuture<'static, anyhow::Result<Option<StoredRead>>> {
        let engine = self.0.clone();
        blocking(move || {
            let (stored, read) = match engine.read_stored(&session_id) {
                Ok(Some(found)) => found,
                Ok(None) => return Ok(None),
                Err(error) => {
                    return Err(ApiError::new("session/unreadable", error.to_string()).into());
                }
            };
            let start = offset.unwrap_or(0).min(read.events.len() as u64) as usize;
            let end = match length {
                Some(length) => start.saturating_add(length as usize).min(read.events.len()),
                None => read.events.len(),
            };
            Ok(Some(StoredRead {
                session: stored_session(&stored)?,
                inherited_event_count: read.inherited as u64,
                next_seq: read.events.len() as u64,
                events: read.events[start..end].iter().map(event_json).collect(),
            }))
        })
    }
}

/// 宿主里还没派发的 `prepareCall` 句柄最多这么多个，超出时最早的失效（派发报 `INVALID_PREPARED_CALL`）：插件可能拿了不用，句柄在插件
/// 进程里被回收时宿主不知道。
const MAX_PREPARED_CALLS: usize = 256;
/// 等插件的模型发现的上限。
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(60);

/// `prepareCall` 钉住的一次调用。只有路由的快照与配置：凭据在派发时才向注册方取，不经过这里。
struct PreparedCall {
    id: String,
    /// 只有准备它的插件能用。
    plugin: Option<String>,
    route: Resolved,
    /// 校验过的配置；第二步之前为 None。
    config: Option<LlmCallConfig>,
}

/// 模型服务给 TS 插件的一层。模型目录与路由的注册在 [`ModelRoutes`]，这里留着跨进程才有的状态：按 token 找注册的句柄、模型发现的回调与
/// 没派发的 `prepareCall`。这些注册都随它们的作用域撤销。
pub(crate) struct Llm {
    generator: Generator,
    adapters: Arc<Mutex<HashMap<String, AdapterHandle>>>,
    directories: Arc<Mutex<HashMap<String, DirectoryHandle>>>,
    discoveries: Arc<Mutex<HashMap<String, Callback>>>,
    prepared: Mutex<VecDeque<PreparedCall>>,
    next_prepared: AtomicU64,
}

impl Llm {
    pub(crate) fn new(generator: Generator) -> Llm {
        Llm {
            generator,
            adapters: Arc::default(),
            directories: Arc::default(),
            discoveries: Arc::default(),
            prepared: Mutex::default(),
            next_prepared: AtomicU64::new(1),
        }
    }

    /// 找到调用方自己的句柄，顺手做第二步：校验配置。
    fn configure(
        &self,
        caller: &Caller,
        id: &str,
        config: LlmCallConfig,
    ) -> Result<PreparedCallInfo, ApiError> {
        let mut prepared = self.prepared.lock().unwrap();
        let call = prepared
            .iter_mut()
            .find(|call| call.id == id && call.plugin == caller.plugin)
            .ok_or_else(invalid_prepared_call)?;
        if call.route.provider != config.provider || call.route.model.id != config.model {
            return Err(invalid_prepared_call());
        }
        let (config, adapter_defaults) = resolve_call(&call.route, config)?;
        call.config = Some(config.clone());
        Ok(PreparedCallInfo {
            config,
            retry_policy: call.route.extras.retry_policy.clone(),
            adapter_defaults,
            context: LlmModelContext {
                context_window: call.route.model.context_window,
            },
            input_modalities: route_modalities(&call.route),
        })
    }

    /// 取走一个句柄：只能派发一次。请求里的配置要与校验过的一样。
    fn dispatch(
        &self,
        caller: &Caller,
        id: &str,
        request: &GenerateRequest,
    ) -> Result<Resolved, ApiError> {
        let mut prepared = self.prepared.lock().unwrap();
        let position = prepared
            .iter()
            .position(|call| call.id == id && call.plugin == caller.plugin)
            .ok_or_else(invalid_prepared_call)?;
        let call = prepared.remove(position).expect("position is in range");
        let same = call.config.is_some_and(|config| {
            config.provider == request.provider
                && config.model == request.model
                && config.reasoning_effort == request.reasoning_effort
                && config.max_tokens == request.max_tokens
                && config.temperature == request.temperature
                && config.stop == request.stop
        });
        if !same {
            return Err(invalid_prepared_call());
        }
        Ok(call.route)
    }
}

fn invalid_prepared_call() -> ApiError {
    ApiError::new(
        "INVALID_PREPARED_CALL",
        "a prepared LLM call can only be dispatched once, with the config it was prepared with",
    )
}

/// 模型发现的结论（0.12 的 discoverModels）：按 id 去重，没有 id 或形状不对的项跳过。
fn discovered_models(value: Value) -> Vec<LlmDiscoveredModel> {
    let mut seen = std::collections::HashSet::new();
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| serde_json::from_value::<LlmDiscoveredModel>(model.clone()).ok())
        .filter(|model| !model.id.is_empty() && seen.insert(model.id.clone()))
        .collect()
}

impl LlmApi for Llm {
    fn register_route(
        &self,
        registration: &Registration,
        route: RouteDeclaration,
    ) -> anyhow::Result<()> {
        let source = Arc::new(PluginCredentials {
            callback: registration.callback.clone(),
        });
        self.generator
            .routes
            .register_declared(&registration.scope, route, source)?;
        Ok(())
    }

    fn register_adapter(
        &self,
        registration: &Registration,
        token: String,
        routes: Vec<RouteDeclaration>,
    ) -> anyhow::Result<()> {
        let adapter = Arc::new(PluginAdapter {
            pull: registration.pull.clone(),
        });
        let handle =
            self.generator
                .routes
                .register_adapter(&registration.scope, routes, adapter)?;
        self.adapters.lock().unwrap().insert(token.clone(), handle);
        let adapters = self.adapters.clone();
        registration.scope.effect(move || {
            adapters.lock().unwrap().remove(&token);
        });
        Ok(())
    }

    fn replace_adapter_routes(
        &self,
        _caller: &Caller,
        token: String,
        routes: Vec<RouteDeclaration>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let replaced = match self.adapters.lock().unwrap().get(&token) {
            Some(handle) => handle.replace(routes),
            None => Err(registration_disposed()),
        };
        async move { replaced }.boxed()
    }

    /// 冷启动时路由可能还在加载（账号先恢复登录、再从服务端拉清单）：先等它们第一次加载完（最多 `SETTLE_TIMEOUT`），
    /// 外部应用一拉起就列模型也能拿到完整的目录。之后不再等。
    fn list_providers(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Vec<LlmProviderInfo>>> {
        let generator = self.generator.clone();
        async move {
            generator.routes.settled().await;
            Ok(generator.providers())
        }
        .boxed()
    }

    /// 同 [`Self::list_providers`]，要的路由还没有时先等。
    fn list_models(
        &self,
        _caller: &Caller,
        provider: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<LlmModelInfo>>> {
        let generator = self.generator.clone();
        async move {
            if !generator.routes.has_provider(&provider) {
                generator.routes.settled().await;
            }
            Ok(generator.list_models(&provider)?)
        }
        .boxed()
    }

    fn register_configurable_providers(
        &self,
        registration: &Registration,
        token: String,
        entries: Vec<LlmConfigurableProvider>,
    ) -> anyhow::Result<()> {
        let handle = self
            .generator
            .routes
            .register_directory(&registration.scope, entries)?;
        self.directories
            .lock()
            .unwrap()
            .insert(token.clone(), handle);
        let directories = self.directories.clone();
        registration.scope.effect(move || {
            directories.lock().unwrap().remove(&token);
        });
        Ok(())
    }

    fn replace_configurable_providers(
        &self,
        _caller: &Caller,
        token: String,
        entries: Vec<LlmConfigurableProvider>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let replaced = match self.directories.lock().unwrap().get(&token) {
            Some(handle) => handle.replace(entries),
            None => Err(registration_disposed()),
        };
        async move { replaced }.boxed()
    }

    fn list_configurable_providers(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Vec<LlmConfigurableProvider>>> {
        let directory = self.generator.routes.directory();
        async move { Ok(directory) }.boxed()
    }

    fn register_model_discovery(
        &self,
        registration: &Registration,
        settings_ns: String,
    ) -> anyhow::Result<()> {
        if settings_ns.is_empty() {
            return Err(ApiError::new(
                "INVALID_DISCOVERY",
                "model discovery needs a non-empty settings namespace",
            )
            .into());
        }
        {
            let mut discoveries = self.discoveries.lock().unwrap();
            if discoveries.contains_key(&settings_ns) {
                return Err(ApiError::new(
                    "DUPLICATE_DISCOVERY",
                    format!("model discovery for \"{settings_ns}\" is already registered"),
                )
                .into());
            }
            discoveries.insert(settings_ns.clone(), registration.callback.clone());
        }
        let discoveries = self.discoveries.clone();
        registration.scope.effect(move || {
            discoveries.lock().unwrap().remove(&settings_ns);
        });
        Ok(())
    }

    fn discover_models(
        &self,
        _caller: &Caller,
        settings_ns: String,
        request: LlmModelDiscoveryRequest,
    ) -> BoxFuture<'static, anyhow::Result<Vec<LlmDiscoveredModel>>> {
        let discover = self.discoveries.lock().unwrap().get(&settings_ns).cloned();
        async move {
            let discover = discover.ok_or_else(|| {
                ApiError::new(
                    "NO_DISCOVERY",
                    format!("no model discovery is registered for \"{settings_ns}\""),
                )
            })?;
            let named =
                |value: &Option<String>| value.as_deref().is_some_and(|value| !value.is_empty());
            if !named(&request.provider) && !named(&request.base_url) {
                return Err(ApiError::new(
                    "INVALID_DISCOVERY",
                    "model discovery needs a provider route or a baseURL",
                )
                .into());
            }
            let reply =
                tokio::time::timeout(DISCOVERY_TIMEOUT, discover(serde_json::to_value(&request)?))
                    .await
                    .map_err(|_| ApiError::new("TIMEOUT", "model discovery timed out"))?
                    .map_err(|error| ApiError::new("DISCOVERY_FAILED", format!("{error:#}")))?;
            Ok(discovered_models(reply))
        }
        .boxed()
    }

    fn provider_retry_policy(
        &self,
        _caller: &Caller,
        provider: String,
    ) -> BoxFuture<'static, anyhow::Result<ResolvedRetryPolicy>> {
        let policy = self
            .generator
            .routes
            .extras(&provider)
            .map(|extras| extras.retry_policy.clone())
            .ok_or_else(|| {
                ApiError::new(
                    "NO_ADAPTER",
                    format!("no adapter registered for provider \"{provider}\""),
                )
                .into()
            });
        async move { policy }.boxed()
    }

    fn image_request_pricing(
        &self,
        _caller: &Caller,
        provider: String,
        model: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<LlmImageRequestPricing>>> {
        let pricing = self.generator.routes.image_pricing(&provider, &model);
        async move { Ok(pricing) }.boxed()
    }

    fn file_request_text(
        &self,
        _caller: &Caller,
        file: FileRef,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let text = self.generator.file_request_text(&file);
        async move { Ok(text) }.boxed()
    }

    fn resolve_call_config(
        &self,
        _caller: &Caller,
        config: LlmCallConfig,
    ) -> BoxFuture<'static, anyhow::Result<LlmCallConfig>> {
        let resolved = self
            .generator
            .bound_route(&config.provider, &config.model)
            .and_then(|route| resolve_call(&route, config))
            .map(|(config, _)| config)
            .map_err(Into::into);
        async move { resolved }.boxed()
    }

    fn bind_call(
        &self,
        caller: &Caller,
        provider: String,
        model: String,
    ) -> BoxFuture<'static, anyhow::Result<BoundCall>> {
        let bound = self.generator.bound_route(&provider, &model).map(|route| {
            let id = format!(
                "call-{}",
                self.next_prepared.fetch_add(1, Ordering::Relaxed)
            );
            let model = model_info_of(&route);
            let mut prepared = self.prepared.lock().unwrap();
            if prepared.len() == MAX_PREPARED_CALLS {
                prepared.pop_front();
            }
            prepared.push_back(PreparedCall {
                id: id.clone(),
                plugin: caller.plugin.clone(),
                route,
                config: None,
            });
            BoundCall { id, model }
        });
        async move { Ok(bound?) }.boxed()
    }

    fn configure_bound_call(
        &self,
        caller: &Caller,
        id: String,
        config: LlmCallConfig,
    ) -> BoxFuture<'static, anyhow::Result<PreparedCallInfo>> {
        let info = self.configure(caller, &id, config).map_err(Into::into);
        async move { info }.boxed()
    }

    fn stream_prepared(
        &self,
        caller: &Caller,
        id: String,
        request: GenerateRequest,
    ) -> BoxStream<'static, anyhow::Result<Value>> {
        match self.dispatch(caller, &id, &request) {
            Ok(route) => self
                .generator
                .plugin_stream(request, Some(route))
                .map(Ok)
                .boxed(),
            Err(error) => {
                futures::stream::iter([Ok(failure_finish(error.code, error.message))]).boxed()
            }
        }
    }

    fn resolve_model_info(
        &self,
        _caller: &Caller,
        provider: String,
        model: String,
    ) -> BoxFuture<'static, anyhow::Result<LlmModelInfo>> {
        let info = self
            .generator
            .model_info(&provider, &model)
            .map_err(Into::into);
        async move { info }.boxed()
    }

    fn stream(
        &self,
        _caller: &Caller,
        request: GenerateRequest,
    ) -> BoxStream<'static, anyhow::Result<Value>> {
        // 失败也是 finish 块，流本身不出错
        self.generator.plugin_stream(request, None).map(Ok).boxed()
    }
}

fn registration_disposed() -> anyhow::Error {
    ApiError::new("REGISTRATION_DISPOSED", "this registration was disposed").into()
}

/// TS 插件自带流式实现的路由：一次请求经注册的回调按批拉取，形状由调用方核对，超时或进程不在时流以错误结束。
struct PluginAdapter {
    pull: StreamCallback,
}

impl StreamAdapter for PluginAdapter {
    fn stream(&self, request: Value) -> BoxStream<'static, anyhow::Result<Value>> {
        (self.pull)(request)
    }
}

/// TS 插件注册的路由的凭据：每次请求经注册的回调向插件进程取。插件进程不在或回调失败时这一步按缺凭据结束（不重试）。
struct PluginCredentials {
    callback: Callback,
}

impl CredentialSource for PluginCredentials {
    fn credentials(
        &self,
        provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let reply = (self.callback)(Value::from(provider));
        async move {
            let value = reply.await.map_err(|error| {
                LlmError::new(ErrorCode::MissingCredential, format!("{error:#}"))
            })?;
            serde_json::from_value(value).map_err(|error| {
                LlmError::new(
                    ErrorCode::Other,
                    format!("invalid route credentials: {error}"),
                )
            })
        }
        .boxed()
    }
}

/// TS 插件注册的工具：执行时经注册的回调请求插件进程；工具定义上声明了的回调同样经它（`ToolRequest` 的 `op` 区分），没声明的不产生
/// 跨进程调用。
struct PluginTool {
    callback: Callback,
    /// 注册所在的作用域：核对结果里的图片时从这里取附件存储。
    scope: Context,
    concurrency_safe: bool,
    /// 并发安全要按参数问（函数形式的 `isConcurrencySafe`）。
    classifies: bool,
    /// `timeoutMs`。
    timeout: Option<Duration>,
    finalizes: bool,
    presents_call: bool,
    presents_result: bool,
    /// 可以为这次调用申请提权（`sandboxEscalation`）：交给插件之前定下这一次的模式（ftai_agent::sandbox::escalate）。
    escalation: bool,
}

/// 按参数判定并发最多等多久：每条回复里的工具调用都要等它才开始。超时按独占。
const CLASSIFY_TIMEOUT: Duration = Duration::from_secs(5);

impl PluginTool {
    fn request(&self, request: ToolRequest) -> BoxFuture<'static, anyhow::Result<Value>> {
        (self.callback)(serde_json::to_value(request).expect("tool request serializes"))
    }

    /// 工具卡片的视图：只影响显示，失败时没有（view_of 另有时限）。
    fn view(&self, request: ToolRequest) -> BoxFuture<'static, Option<Value>> {
        let reply = self.request(request);
        async move { reply.await.ok().filter(|view| !view.is_null()) }.boxed()
    }
}

/// 插件给的结果换成宿主的结果：图片要在附件存储里，上下文要能写进会话（ftai_agent::tool_hooks），对不上的整个调用记作失败。工具体抛错
/// 没给错误名与错误码时记作执行失败。
async fn checked(data: ToolResultData, scope: &Context) -> ToolResult {
    match plugin_result(scope, data).await {
        Ok(mut result) => {
            if result.is_error && result.error.is_none() {
                result.error = Some(ToolErrorInfo::new("ToolExecutionError", "TOOL_ERROR"));
            }
            result
        }
        Err(error) => ToolResult {
            error: Some(ToolErrorInfo::new("ToolExecutionError", "TOOL_ERROR")),
            is_error: true,
            ..ToolResult::ok(format!("invalid tool result: {error}"))
        },
    }
}

impl ToolExecutor for PluginTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (callback, scope, escalation) =
            (self.callback.clone(), self.scope.clone(), self.escalation);
        async move {
            // 提权的审批在执行任何操作之前（同核心文件工具）：参数不成对、没批准时插件不执行，说明回给模型
            if escalation {
                let Some(engine) = scope.get(ENGINE) else {
                    return ToolResult::error("the agent core is gone");
                };
                if let Err(message) = sandbox::escalate(&engine, &exec).await {
                    return ToolResult::error(&message);
                }
            }
            let request = ToolRequest::Execute {
                exec,
                cwd: cwd.to_string_lossy().into_owned(),
            };
            let reply = callback(serde_json::to_value(request).expect("tool request serializes"));
            match reply.await {
                Ok(value) => match serde_json::from_value(value) {
                    Ok(data) => checked(data, &scope).await,
                    Err(error) => {
                        checked(
                            ToolResultData {
                                content: vec![ToolContent::text(format!(
                                    "invalid tool result: {error}"
                                ))],
                                is_error: true,
                                error: None,
                                meta: None,
                                additional_contexts: None,
                                concludes_turn: None,
                            },
                            &scope,
                        )
                        .await
                    }
                },
                Err(error) => ToolResult {
                    error: Some(ToolErrorInfo::new("ToolExecutionError", "TOOL_ERROR")),
                    is_error: true,
                    ..ToolResult::ok(format!("The tool is unavailable: {error}"))
                },
            }
        }
        .boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        self.concurrency_safe
    }

    fn timeout(&self) -> Option<Duration> {
        self.timeout
    }

    /// 超时、崩溃或不是 true 都按独占。
    fn classify(&self, arguments: &str) -> Option<BoxFuture<'static, bool>> {
        if !self.classifies {
            return None;
        }
        let reply = self.request(ToolRequest::Classify {
            arguments: arguments.to_owned(),
        });
        Some(
            async move {
                matches!(
                    tokio::time::timeout(CLASSIFY_TIMEOUT, reply).await,
                    Ok(Ok(Value::Bool(true)))
                )
            }
            .boxed(),
        )
    }

    fn finalize(
        &self,
        exec: &ToolExecution,
        result: &ToolResult,
    ) -> Option<BoxFuture<'static, anyhow::Result<Option<Vec<ToolContent>>>>> {
        if !self.finalizes {
            return None;
        }
        let reply = self.request(ToolRequest::Finalize {
            exec: exec.clone(),
            result: result.data(),
        });
        Some(async move { Ok(serde_json::from_value(reply.await?)?) }.boxed())
    }

    fn present_call(&self, arguments: &str) -> Option<BoxFuture<'static, Option<Value>>> {
        self.presents_call.then(|| {
            self.view(ToolRequest::PresentCall {
                arguments: arguments.to_owned(),
            })
        })
    }

    fn present_result(
        &self,
        arguments: &str,
        result: &ToolResult,
    ) -> Option<BoxFuture<'static, Option<Value>>> {
        self.presents_result.then(|| {
            self.view(ToolRequest::PresentResult {
                arguments: arguments.to_owned(),
                result: result.data(),
            })
        })
    }
}

/// 插件 remote 的命名空间：TS 插件的 `TypertRemoteService` 挂载在这里，界面经宿主协议的 `pluginRemote.*` 调用
/// （[`register_host_methods`]）。宿主协议的方法名是固定的，命名空间与方法名在参数里，所以插件装卸不用改宿主协议的方法表。
#[derive(Default)]
pub(crate) struct PluginRemote {
    inner: Arc<Mounts>,
}

#[derive(Default)]
struct Mounts {
    mounts: Mutex<HashMap<String, Mount>>,
    /// 当前挂着的命名空间与它们的方法（按命名空间排好序），界面据此挂上、撤销 `remote.<命名空间>`。
    namespaces: watch::Sender<Vec<Namespace>>,
    next: AtomicU64,
}

/// 推给界面的一个命名空间。
#[derive(Debug, Clone, PartialEq, Serialize)]
struct Namespace {
    namespace: String,
    methods: Vec<RemoteMethod>,
}

struct Mount {
    id: u64,
    methods: Vec<RemoteMethod>,
    callback: Callback,
    stream: StreamCallback,
}

impl Mounts {
    fn publish(&self, mounts: &HashMap<String, Mount>) {
        let mut namespaces: Vec<Namespace> = mounts
            .iter()
            .map(|(namespace, mount)| Namespace {
                namespace: namespace.clone(),
                // 参数的 schema 只给宿主自己核对，界面用不着
                methods: mount
                    .methods
                    .iter()
                    .map(|method| RemoteMethod {
                        params: None,
                        ..method.clone()
                    })
                    .collect(),
            })
            .collect();
        namespaces.sort_by(|a, b| a.namespace.cmp(&b.namespace));
        self.namespaces.send_replace(namespaces);
    }

    /// 找到命名空间里的方法，核对它是不是要的那种（请求/应答或流式），以及界面给的参数。
    fn method(
        &self,
        namespace: &str,
        method: &str,
        stream: bool,
        args: &[Value],
    ) -> Result<(Callback, StreamCallback), RemoteError> {
        let mounts = self.mounts.lock().unwrap();
        let mount = mounts.get(namespace).ok_or_else(|| {
            RemoteError::new(
                "unknown_namespace",
                format!("remote namespace `{namespace}` is not mounted"),
            )
        })?;
        match mount
            .methods
            .iter()
            .find(|candidate| candidate.name == method)
        {
            Some(candidate) if candidate.stream == stream => {
                if let Some(params) = &candidate.params {
                    check_args(namespace, method, params, args)?;
                }
                Ok((mount.callback.clone(), mount.stream.clone()))
            }
            _ => Err(RemoteError::new(
                "unknown_method",
                format!(
                    "`{namespace}.{method}` is not a remote {} method",
                    if stream { "stream" } else { "call" }
                ),
            )),
        }
    }
}

impl PluginRemoteApi for PluginRemote {
    fn mount(
        &self,
        registration: &Registration,
        namespace: String,
        methods: Vec<RemoteMethod>,
    ) -> anyhow::Result<()> {
        let id = self.inner.next.fetch_add(1, Ordering::Relaxed);
        {
            let mut mounts = self.inner.mounts.lock().unwrap();
            if mounts.contains_key(&namespace) {
                return Err(ApiError::new(
                    "already_mounted",
                    format!("remote namespace `{namespace}` is already mounted"),
                )
                .into());
            }
            mounts.insert(
                namespace.clone(),
                Mount {
                    id,
                    methods,
                    callback: registration.callback.clone(),
                    stream: registration.stream.clone(),
                },
            );
            self.inner.publish(&mounts);
        }
        // 服务撤销、插件停用或进程退出时摘掉；只摘这一次挂上的（id 相同），不误删之后同名挂上的
        let inner = Arc::downgrade(&self.inner);
        registration.scope.effect(move || {
            if let Some(inner) = inner.upgrade() {
                let mut mounts = inner.mounts.lock().unwrap();
                if mounts.get(&namespace).is_some_and(|mount| mount.id == id) {
                    mounts.remove(&namespace);
                    inner.publish(&mounts);
                }
            }
        });
        Ok(())
    }
}

#[derive(Deserialize)]
struct RemoteCall {
    namespace: String,
    method: String,
    #[serde(default)]
    args: Vec<Value>,
}

fn invocation(call: &RemoteCall) -> Value {
    serde_json::to_value(RemoteInvocation {
        method: call.method.clone(),
        args: call.args.clone(),
    })
    .expect("remote invocation serializes")
}

/// 按插件声明的参数类型核对界面给的参数，同 0.12 网关在调用前按参数的 schema 校验（`gateway/input-invalid`）：插件方法拿到的
/// 参数就是它声明的类型，照 0.12 写法写的方法不用自己再核对形状。多给的参数也拒绝，否则宿主代传的 `signal` 会错位。
/// 每个参数包成以参数名为键的对象再校验，违规里的路径从参数名开始（如 `request.details`）。
fn check_args(
    namespace: &str,
    method: &str,
    params: &[RemoteParam],
    args: &[Value],
) -> Result<(), RemoteError> {
    let mut issues = Vec::new();
    if args.len() > params.len() {
        issues.push(format!(
            "expected at most {} arguments, got {}",
            params.len(),
            args.len()
        ));
    }
    for (index, param) in params.iter().enumerate() {
        match args.get(index) {
            None | Some(Value::Null) if param.optional => {}
            None => issues.push(format!("missing argument \"{}\"", param.name)),
            Some(value) => {
                let schema = serde_json::json!({
                    "type": "object",
                    "properties": { param.name.clone(): param.schema.clone() },
                });
                let wrapped = serde_json::json!({ param.name.clone(): value.clone() });
                issues.extend(ftai_agent::args::violations(&schema, &wrapped));
            }
        }
    }
    if issues.is_empty() {
        return Ok(());
    }
    Err(RemoteError::new(
        "invalid_params",
        format!(
            "invalid arguments for `{namespace}.{method}`: {}",
            issues.join("; ")
        ),
    )
    .with_details(serde_json::json!({ "issues": issues })))
}

fn unavailable(error: anyhow::Error) -> RemoteError {
    RemoteError::new("unavailable", format!("{error:#}"))
}

/// 在宿主协议上登记 `pluginRemote.call`、`pluginRemote.stream` 与 `pluginRemote.namespaces`，随 `ctx` 撤销。
/// 插件的答复与流式的每一条是 `{ ok, value | error }`，原样转给界面（业务错误带 `details`，由界面按错误码分支）；
/// 宿主协议的错误只用于命名空间或方法不存在、参数与声明的类型不符（`invalid_params`）、插件进程不在。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    plugin_remote: &PluginRemote,
) -> anyhow::Result<()> {
    let mounts = plugin_remote.inner.clone();
    remote.call(ctx, "pluginRemote.call", move |call: RemoteCall| {
        let target = mounts.method(&call.namespace, &call.method, false, &call.args);
        async move {
            let (callback, _) = target?;
            callback(invocation(&call)).await.map_err(unavailable)
        }
    })?;
    let mounts = plugin_remote.inner.clone();
    remote.stream(
        ctx,
        "pluginRemote.stream",
        move |call: RemoteCall| match mounts.method(&call.namespace, &call.method, true, &call.args)
        {
            Ok((_, stream)) => stream(invocation(&call))
                .map(|item| item.map_err(unavailable))
                .boxed(),
            Err(error) => futures::stream::once(async move { Err(error) }).boxed(),
        },
    )?;
    let mounts = plugin_remote.inner.clone();
    remote.stream(ctx, "pluginRemote.namespaces", move |_: Value| {
        let namespaces = mounts.namespaces.subscribe();
        futures::stream::unfold((namespaces, true), |(mut namespaces, first)| async move {
            if !first && namespaces.changed().await.is_err() {
                return None;
            }
            let current = namespaces.borrow_and_update().clone();
            Some((Ok::<_, RemoteError>(current), (namespaces, false)))
        })
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_agent::attachments::ATTACHMENTS;
    use ftai_ext::{ModelApi, ModelSpec};
    use ftai_framework::App;
    use ftai_llm::routes::ModelRoutes;

    fn route() -> ftai_ext::ModelRoute {
        ftai_ext::ModelRoute {
            provider: "plugin-route".into(),
            display_name: "Plugin".into(),
            models: vec![ModelSpec {
                id: "m".into(),
                name: "M".into(),
                api: ModelApi::OpenaiResponses,
                context_window: 1000,
                max_output_tokens: 100,
                reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
                images: false,
                hidden: false,
                reserve_output: false,
                compat: None,
            }],
        }
    }

    fn generator(app: &App, routes: &Arc<ModelRoutes>) -> Generator {
        Generator {
            routes: routes.clone(),
            http: reqwest::Client::new(),
            ctx: app.context().clone(),
        }
    }

    #[tokio::test]
    async fn plugin_routes_fetch_credentials_through_the_callback() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let scope = app.context().child("plugin-registration");
        // 插件进程里的回调：按 provider 名给出地址与密钥
        let callback: Callback = Arc::new(|input: Value| {
            async move {
                Ok(serde_json::json!({ "baseUrl": "http://gateway/v1", "apiKey": format!("key-for-{}", input.as_str().unwrap()) }))
            }
            .boxed()
        });
        let registration = Registration {
            scope: scope.clone(),
            caller: Caller {
                plugin: Some("example".into()),
                first_party: false,
                app: None,
                capabilities: ftai_ext::Capabilities::ALL,
            },
            callback,
            stream: Arc::new(|_| futures::stream::empty().boxed()),
            pull: Arc::new(|_| futures::stream::empty().boxed()),
        };
        Llm::new(generator(&app, &routes))
            .register_route(&registration, route().into())
            .unwrap();
        let resolved = routes.resolve("plugin-route", "m").unwrap();
        let credentials = resolved
            .source
            .credentials("plugin-route", ModelApi::OpenaiCompletions)
            .await
            .unwrap();
        assert_eq!(credentials.base_url, "http://gateway/v1");
        assert_eq!(credentials.api_key.as_deref(), Some("key-for-plugin-route"));
        // 插件撤销这项注册（或插件进程退出）时路由随之撤下
        scope.dispose();
        assert!(routes.resolve("plugin-route", "m").is_none());
    }

    #[tokio::test]
    async fn failing_callback_is_a_missing_credential() {
        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let callback: Callback =
            Arc::new(|_| async { Err(anyhow::anyhow!("plugin process is gone")) }.boxed());
        let registration = Registration {
            scope: app.context().child("plugin-registration"),
            caller: Caller {
                plugin: None,
                first_party: true,
                app: None,
                capabilities: ftai_ext::Capabilities::ALL,
            },
            callback,
            stream: Arc::new(|_| futures::stream::empty().boxed()),
            pull: Arc::new(|_| futures::stream::empty().boxed()),
        };
        Llm::new(generator(&app, &routes))
            .register_route(&registration, route().into())
            .unwrap();
        let error = routes
            .resolve("plugin-route", "m")
            .unwrap()
            .source
            .credentials("plugin-route", ModelApi::OpenaiCompletions)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::MissingCredential);
    }

    #[tokio::test]
    async fn tool_results_keep_only_images_the_store_holds() {
        let home = tempfile::tempdir().unwrap();
        let app = App::new();
        let scope = app.context().child("plugin-tool");
        let data = |content: Vec<ToolContent>| ToolResultData {
            content,
            is_error: false,
            error: None,
            meta: None,
            additional_contexts: None,
            concludes_turn: None,
        };
        let png = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
            .unwrap();
        let store = ftai_agent::attachments::AttachmentStore::new(home.path());
        let image = store
            .save_image(ftai_agent::attachments::ImageInput {
                data: png,
                media_type: "image/png".into(),
                name: None,
            })
            .await
            .unwrap();
        let with = |image: &ftai_ext::ImageRef| {
            data(vec![
                ToolContent::text("page 1"),
                ToolContent::Image {
                    attachment: image.clone(),
                },
            ])
        };
        // 没有附件存储时带图的结果一律失败，只有文本的照原样
        assert_eq!(
            checked(data(vec![ToolContent::text("ok")]), &scope).await,
            ToolResult::ok("ok")
        );
        assert!(checked(with(&image), &scope).await.is_error);
        app.context().provide(ATTACHMENTS, store).unwrap();
        assert_eq!(
            checked(with(&image), &scope).await,
            ToolResult::with_content(with(&image).content)
        );
        // 尺寸对不上、对象不在：整个调用记作失败
        let resized = ftai_ext::ImageRef {
            width: 2,
            ..image.clone()
        };
        let failed = checked(with(&resized), &scope).await;
        assert!(failed.is_error);
        assert_eq!(
            failed.content,
            [ToolContent::text(format!(
                "invalid tool result: image {}: Stored attachment metadata does not match its reference.",
                image.attachment_id
            ))]
        );
        let missing = ftai_ext::ImageRef {
            attachment_id: format!("sha256:{}", "0".repeat(64)),
            ..image
        };
        assert!(checked(with(&missing), &scope).await.is_error);
    }

    fn connection() -> FtaiConnection {
        FtaiConnection {
            base_url: "https://ftai.example/prefix".into(),
            user_id: "u1".into(),
            headers: vec![("authorization".into(), "Bearer t1".into())],
        }
    }

    fn code(error: &anyhow::Error) -> &'static str {
        error
            .downcast_ref::<ApiError>()
            .map_or("", |error| error.code)
    }

    #[test]
    fn an_ftai_server_gets_the_account_url_and_login_headers() {
        let config = ftai_server_config(
            "/mcp/example",
            serde_json::json!({
                "enabled_tools": [],
                "http_headers": { "x-extra": "1", "authorization": "Bearer forged" },
            }),
            Some(connection()),
        )
        .unwrap();
        assert_eq!(
            config,
            serde_json::json!({
                "enabled_tools": [],
                "url": "https://ftai.example/prefix/mcp/example",
                "http_headers": { "x-extra": "1", "authorization": "Bearer t1" },
            })
        );
    }

    #[test]
    fn an_ftai_server_refuses_its_own_url_bad_shapes_and_no_sign_in() {
        let cases = [
            (
                "/mcp",
                serde_json::json!({ "url": "https://elsewhere.example/mcp" }),
                true,
                "ftai-mcp/invalid-config",
            ),
            (
                "mcp",
                serde_json::json!({}),
                true,
                "ftai-mcp/invalid-config",
            ),
            (
                "/mcp",
                serde_json::json!([]),
                true,
                "ftai-mcp/invalid-config",
            ),
            (
                "/mcp",
                serde_json::json!({ "http_headers": "x" }),
                true,
                "ftai-mcp/invalid-config",
            ),
            (
                "/mcp",
                serde_json::json!({}),
                false,
                "ftai-account/signed-out",
            ),
        ];
        for (path, config, signed_in, expected) in cases {
            let error =
                ftai_server_config(path, config.clone(), signed_in.then(connection)).unwrap_err();
            assert_eq!(code(&error), expected, "{path} {config}");
        }
    }

    fn param(name: &str, optional: bool, schema: Value) -> RemoteParam {
        RemoteParam {
            name: name.into(),
            optional,
            schema,
        }
    }

    fn issues(params: &[RemoteParam], args: Value) -> Vec<String> {
        match check_args("ns", "m", params, args.as_array().unwrap()) {
            Ok(()) => Vec::new(),
            Err(error) => {
                assert_eq!(error.code, "invalid_params");
                serde_json::from_value(error.details.unwrap()["issues"].clone()).unwrap()
            }
        }
    }

    #[test]
    fn remote_arguments_are_checked_against_the_declared_types() {
        let params = [
            param("symbol", false, serde_json::json!({ "type": "string" })),
            param(
                "query",
                false,
                serde_json::json!({
                    "type": "object",
                    "properties": { "interval": { "type": "string", "enum": ["day", "week"] }, "limit": { "type": "number" } },
                    "required": ["interval"],
                }),
            ),
            param("cursor", true, serde_json::json!({ "type": "string" })),
        ];
        assert_eq!(
            issues(
                &params,
                serde_json::json!(["600000", { "interval": "day" }])
            ),
            Vec::<String>::new()
        );
        assert_eq!(
            issues(
                &params,
                serde_json::json!(["600000", { "interval": "day", "extra": 1 }, null])
            ),
            Vec::<String>::new()
        );
        assert_eq!(
            issues(&params, serde_json::json!([42, { "limit": "9" }])),
            [
                "\"symbol\" must be a string",
                "missing required property \"query.interval\"",
                "\"query.limit\" must be a number",
            ]
        );
        assert_eq!(
            issues(
                &params,
                serde_json::json!(["600000", { "interval": "../x" }, "c", "extra"])
            ),
            [
                "expected at most 3 arguments, got 4",
                "\"query.interval\" must be one of [\"day\",\"week\"]",
            ]
        );
        assert_eq!(
            issues(&params, serde_json::json!(["600000"])),
            ["missing argument \"query\""]
        );
    }

    #[test]
    fn with_escalation_injects_shared_sandbox_parameters_and_rejects_conflicts() {
        let mut params = serde_json::json!({
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"],
        });
        with_escalation(&mut params).unwrap();
        let props = params["properties"].as_object().unwrap();
        for (name, value) in sandbox::file_escalation_parameters() {
            assert_eq!(props.get(name), Some(&value));
        }

        let mut conflict = serde_json::json!({
            "type": "object",
            "properties": { "justification": { "type": "string" } },
        });
        let err = with_escalation(&mut conflict).unwrap_err().to_string();
        assert!(err.contains("cannot declare justification"));
    }
}
