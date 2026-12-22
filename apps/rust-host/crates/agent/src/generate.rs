//! 插件直接调用模型（0.12 的 `ctx.llm.resolveModelInfo` 与 `ctx.llm.stream`，经 `llm` 的 LlmRuntime 与 `llm-pi-ai`）。
//!
//! - 模型信息只给六项，`defaultMaxTokens` 只在路由显式配了输出上限时有（同 pi-ai 的 configuredMaxTokens）。
//! - 请求不重试（0.12 的 `llm/stream` 上没有负责重试的监听者）。消息照 Agent 的请求投影：文件变成带路径的文本，图片发
//!   请求版本，不收图的模型收到的图片换成占位文本（0.12 的 `llm` 的 projectImagesForTextModel）。整个请求的图片超过上限时失败，
//!   没有卸载可退。
//! - 推理档位与输出上限照 0.12 的 `llm` 的 resolveCallWithInfo：不给档位时用模型的默认档位，模型不支持时失败（不推理的模型
//!   给了任何档位都失败）。
//! - 输出是会话格式 v4 的 StreamChunk，最后两条是 `usage` 与 `finish`；失败也作为 `finish` 给出（`reason.kind` 为
//!   `error`）。同 0.12：选路由、取凭据、投影这些在发请求之前的失败只有 `finish`；请求与流里的失败先给 `usage`（没有用量
//!   时为零）再给 `finish`（pi-ai 的 error 事件）。
//! - 块的结束（`block-end`）照 pi-ai 的两种协议：Responses 在每一项结束时给出，Chat Completions 在整个回复结束（或流里
//!   出错）时按序号一起给出；内容以服务端的定稿为准，工具调用的参数规范成紧凑的 JSON（pi-ai 解析后再序列化）。
//! - 调用方丢掉流即取消，HTTP 请求随之断开。
//! - 自带流式实现的路由（[`StreamAdapter`]）不经协议层：消息按路由投影后交给插件，插件给的流核对形状后原样给出。
//!
//! `llm/stream` 只包住 Agent 回路（[`Generator::agent_chunks`]）与 TS 插件的调用（[`Generator::plugin_stream`]）。
//! [`Generator::stream`] 是宿主内部的调用（Guardian、标题、ACN）用的，不经过它：插件改写审批模型的输出就等于放宽了安全判定。
//! 没有监听者时不组装载荷、不跨进程，路径同没有这个扩展点时一样。

use std::collections::BTreeMap;
use std::sync::Arc;

use ftai_ext::{
    ApiError, FileRef, GenerateRequest, InputModality, LlmCallAdapterDefaults, LlmCallConfig,
    LlmModelContext, LlmModelInfo, LlmModelReasoningInfo, LlmProviderInfo, LlmReasoningEffortInfo,
    LlmStreamPoint, LlmStreamRequest, ModelApi, RequestMessage, ToolSchema, UserContent,
    checked_chunks,
};
use ftai_framework::Context;
use ftai_llm::context::Context as LlmContext;
use ftai_llm::routes::{ModelRoutes, Resolved, StreamAdapter};
use ftai_llm::{BlockKind, FinishReason, LlmError, Request, StreamEvent, ToolSpec, Usage};
use futures::stream::{self, BoxStream};
use futures::{Stream, StreamExt};
use serde_json::{Value, json};

use crate::attachments::ATTACHMENTS;
use crate::attachments::request::file_handle_text;
use crate::chunk_reply::ErrorSlot;
use crate::context::{self, Projection};
use crate::engine::Engine;
use crate::turn::{Reply, usage_json};

/// 自带流式实现的路由出错（插件抛错、进程不在、超时）时 finish 的错误码。
const ADAPTER_FAILED: &str = "LLM_ADAPTER_FAILED";

/// 瀑布最里面的一环：每次调用发起一次下游请求。
type Inner = Arc<dyn Fn() -> BoxStream<'static, Value> + Send + Sync>;

/// Agent 回路的一次模型调用（走 chunk 路径时）。
pub(crate) struct AgentCall {
    pub(crate) route: Resolved,
    pub(crate) request: Request,
    /// 请求里的消息（v4 的写法）。
    pub(crate) messages: Vec<Value>,
    pub(crate) errors: ErrorSlot,
}

/// 插件直接调用模型要用的宿主能力。
#[derive(Clone)]
pub struct Generator {
    pub routes: Arc<ModelRoutes>,
    /// 出网代理插件不在时用的 HTTP 客户端。
    pub http: reqwest::Client,
    /// 附件存储从这里现取（随附件插件装卸）。
    pub ctx: Context,
}

impl Engine {
    pub fn generator(&self) -> Generator {
        Generator {
            routes: self.routes.clone(),
            http: self.http.clone(),
            ctx: self.ctx.clone(),
        }
    }
}

impl Generator {
    /// 按 id 取模型信息（0.12 的 `resolveModelInfo`）。
    pub fn model_info(&self, provider: &str, model: &str) -> Result<LlmModelInfo, ApiError> {
        Ok(model_info_of(&self.bound_route(provider, model)?))
    }

    /// 注册了的路由（0.12 的 `listProviders`）。
    pub fn providers(&self) -> Vec<LlmProviderInfo> {
        self.routes.providers()
    }

    /// 一条路由的模型，藏起来的不列（0.12 的 `listModels`）。
    pub fn list_models(&self, provider: &str) -> Result<Vec<LlmModelInfo>, ApiError> {
        let models = self
            .routes
            .models(provider)
            .ok_or_else(|| no_adapter(provider))?;
        Ok(models
            .iter()
            .filter(|model| !model.hidden)
            .filter_map(|model| self.routes.resolve(provider, &model.id))
            .map(|route| model_info_of(&route))
            .collect())
    }

    /// 钉住路由的注册快照：之后的校验与派发都按它，路由中途替换也不混用两代。
    pub fn bound_route(&self, provider: &str, model: &str) -> Result<Resolved, ApiError> {
        resolve(&self.routes, provider, model)
            .map_err(|(code, message)| ApiError::new(code, message))
    }

    /// 文件附件进请求时的文本（0.12 的 `fileRequestText`），与派发时用的相同。
    pub fn file_request_text(&self, file: &FileRef) -> String {
        let attachments = self.ctx.get(ATTACHMENTS);
        let path = attachments
            .as_deref()
            .and_then(|store| store.file_host_path(file).ok());
        let path = path.as_deref().map(|path| path.to_string_lossy());
        file_handle_text(file, path.as_deref())
    }

    /// 宿主内部的调用：不经过 `llm/stream`，见模块说明。
    pub fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value> {
        self.direct(request, None, false)
    }

    /// TS 插件的调用（0.12 的 `llm.stream`）：经过 `llm/stream`。`bound` 是 `prepareCall` 钉住的快照。
    pub fn plugin_stream(
        &self,
        request: GenerateRequest,
        bound: Option<Resolved>,
    ) -> BoxStream<'static, Value> {
        let options = self.listened().then(|| plugin_options(&request));
        let generator = self.clone();
        let inner: Inner = Arc::new(move || generator.direct(request.clone(), bound.clone(), true));
        match options {
            Some(options) => self.through_listeners(options, inner),
            None => inner(),
        }
    }

    /// `llm/stream` 此刻有没有监听者。
    pub(crate) fn listened(&self) -> bool {
        self.ctx.listened::<LlmStreamPoint>()
    }

    /// Agent 回路的一次调用，以 StreamChunk 给出：只在有监听者或路由自带流式实现时走这里。
    pub(crate) fn agent_chunks(&self, call: AgentCall) -> BoxStream<'static, Value> {
        let AgentCall {
            route,
            request,
            messages,
            errors,
        } = call;
        let options = agent_options(&request, messages);
        let inner: Inner = match route.extras.adapter.clone() {
            Some(adapter) => {
                let projected = self.adapter_options(options.clone(), &route, &adapter);
                Arc::new(move || adapter_chunks(adapter.clone(), &projected))
            }
            None => {
                let generator = self.clone();
                let request = Arc::new(request);
                Arc::new(move || {
                    generator.model_chunks(route.clone(), request.clone(), errors.clone())
                })
            }
        };
        if self.listened() {
            self.through_listeners(options, inner)
        } else {
            inner()
        }
    }

    /// 压缩的摘要走自带流式实现的路由：不经过 `llm/stream`。
    pub(crate) fn adapter_summary(
        &self,
        route: &Resolved,
        options: LlmStreamRequest,
    ) -> BoxStream<'static, Value> {
        let adapter = route
            .extras
            .adapter
            .clone()
            .expect("the caller checked the route has an adapter");
        let options = self.adapter_options(options, route, &adapter);
        adapter_chunks(adapter, &options)
    }

    /// 请求一次协议层的模型，给出带重放状态的 StreamChunk，失败记进 `errors`。
    fn model_chunks(
        &self,
        route: Resolved,
        request: Arc<Request>,
        errors: ErrorSlot,
    ) -> BoxStream<'static, Value> {
        let routes = self.routes.clone();
        let http = route.client(|| self.routes.client().unwrap_or_else(|| self.http.clone()));
        stream::once(async move {
            let target = ReplayTarget::of(&request);
            // 取不到凭据时 0.12 的适配器直接抛出，不经重试
            let credentials = route
                .source
                .credentials(&route.provider, route.model.api)
                .await
                .map_err(|error| LlmError {
                    recoverable: false,
                    ..error
                });
            let events = match (credentials, http) {
                (Ok(credentials), Ok(http)) => {
                    route.stream(&routes, &http, &credentials, &request).await
                }
                (Err(error), _) | (_, Err(error)) => Err(error),
            };
            match events {
                Ok(events) => chunks(request.model.api, events, Some(target), Some(errors)).boxed(),
                Err(error) => chunks(
                    request.model.api,
                    stream::iter([Err(error)]),
                    Some(target),
                    Some(errors),
                )
                .boxed(),
            }
        })
        .flatten()
        .boxed()
    }

    /// 包上 `llm/stream` 的监听者（有序的瀑布），`inner` 是最里面的一环。
    fn through_listeners(
        &self,
        options: LlmStreamRequest,
        inner: Inner,
    ) -> BoxStream<'static, Value> {
        let ctx = self.ctx.clone();
        stream::once(async move {
            ctx.waterfall::<LlmStreamPoint, _, _>(options, move |_| {
                let inner = inner.clone();
                async move { inner() }
            })
            .await
        })
        .flatten()
        .boxed()
    }

    /// 自带流式实现的路由收到的请求：消息按路由投影，只保留同一个适配器的路由写下的重放状态。
    fn adapter_options(
        &self,
        options: LlmStreamRequest,
        route: &Resolved,
        adapter: &Arc<dyn StreamAdapter>,
    ) -> LlmStreamRequest {
        let attachments = self.ctx.get(ATTACHMENTS);
        let projection = Projection {
            attachments: attachments.as_deref(),
            images: route.model.images,
        };
        let routes = self.routes.clone();
        let messages = context::project_for_adapter(&options.messages, projection, |provider| {
            routes
                .extras(provider)
                .and_then(|extras| extras.adapter.clone())
                .is_some_and(|owner| Arc::ptr_eq(&owner, adapter))
        });
        LlmStreamRequest {
            messages,
            ..options
        }
    }

    fn direct(
        &self,
        request: GenerateRequest,
        bound: Option<Resolved>,
        replay: bool,
    ) -> BoxStream<'static, Value> {
        let generator = self.clone();
        stream::once(async move {
            match generator.open(request, bound, replay).await {
                Ok(chunks) => chunks,
                // 发请求之前的失败：只有 finish（0.12 的 `llm` 的 adapterFailureChunk）
                Err(failure) => stream::iter([failure.finish()]).boxed(),
            }
        })
        .flatten()
        .boxed()
    }

    /// 选路由、取凭据、投影消息，再发出请求。顺序同 0.12 的 `llm-pi-ai` 的 streamWithSnapshot：模型 → 推理档位 → 凭据 → 图片。
    async fn open(
        &self,
        request: GenerateRequest,
        bound: Option<Resolved>,
        replay: bool,
    ) -> Result<BoxStream<'static, Value>, Failure> {
        let route = match bound {
            // 即使调用者递来已解析的快照，通用生成接口也不能代为使用桌面授权。
            Some(route) if route.is_subscription() => {
                return Err(Failure::new("NO_ADAPTER", "restricted model route"));
            }
            Some(route) => route,
            None => resolve(&self.routes, &request.provider, &request.model)
                .map_err(|(code, message)| Failure::new(code, message))?,
        };
        let spec = route.model.clone();
        let effort = reasoning_effort(&route, request.reasoning_effort.clone())
            .map_err(|(code, message)| Failure::new(code, message))?;
        if let Some(adapter) = route.extras.adapter.clone() {
            // 同 0.12：路由的默认值已经补上
            let options = LlmStreamRequest {
                reasoning_effort: effort,
                max_tokens: request
                    .max_tokens
                    .or(spec.reserve_output.then_some(spec.max_output_tokens)),
                ..plugin_options(&request)
            };
            let options = self.adapter_options(options, &route, &adapter);
            return Ok(adapter_chunks(adapter, &options));
        }
        let credentials = route
            .source
            .credentials(&route.provider, route.model.api)
            .await
            .map_err(Failure::from)?;
        let images = request.messages.iter().any(|message| match message {
            RequestMessage::User { content } => content
                .iter()
                .any(|block| matches!(block, UserContent::Image { .. })),
            RequestMessage::Tool { content, .. } => content
                .iter()
                .any(|block| matches!(block, ftai_ext::ToolContent::Image { .. })),
            _ => false,
        });
        let attachments = self.ctx.get(ATTACHMENTS);
        if images && spec.images && attachments.is_none() {
            return Err(Failure::new(
                "UNSUPPORTED_CONTENT",
                "pi-ai image input requires the durable attachment service",
            ));
        }
        let projection = Projection {
            attachments: attachments.as_deref(),
            images: spec.images,
        };
        let messages: Vec<Value> = request
            .messages
            .iter()
            .map(|message| serde_json::to_value(message).expect("request messages serialize"))
            .collect();
        let built = context::build_messages(&messages, projection)
            .await
            .map_err(Failure::from)?;
        // 消息开头的 system 排在 `system` 后面
        let system_prompt = match (request.system, built.system_prompt.is_empty()) {
            (Some(system), true) => system,
            (Some(system), false) => format!("{system}\n\n{}", built.system_prompt),
            (None, _) => built.system_prompt.clone(),
        };
        let tools = request
            .tools
            .unwrap_or_default()
            .into_iter()
            .map(|tool| ToolSpec::new(tool.name, tool.description, &tool.parameters))
            .collect();
        let request = Request {
            provider: route.provider.clone(),
            model: spec,
            max_output_tokens: request.max_tokens,
            context: LlmContext {
                system_prompt,
                tools,
                ..built
            },
            reasoning_effort: effort,
            service_tier: None,
            batch_deadline_minutes: None,
            session_id: request.session_id,
            temperature: request.temperature,
            stop: request.stop.unwrap_or_default(),
        };
        // 出网客户端每次请求现取（按设置页的代理）；代理插件不在时用宿主自建的
        let http = route
            .client(|| self.routes.client().unwrap_or_else(|| self.http.clone()))
            .map_err(Failure::from)?;
        let api = request.model.api;
        let target = replay.then(|| ReplayTarget::of(&request));
        match route
            .stream(&self.routes, &http, &credentials, &request)
            .await
        {
            Ok(events) => Ok(chunks(api, events, target, None).boxed()),
            // HTTP 层的失败在 pi-ai 里是流里的 error 事件：照样先给 usage 再给 finish
            Err(error) => Ok(chunks(api, stream::iter([Err(error)]), target, None).boxed()),
        }
    }
}

/// 模型信息（0.12 的 `LlmResolvedModelInfo`）。档位的 `name` 就是 id：宿主不写自然语言名字。
pub fn model_info_of(route: &Resolved) -> LlmModelInfo {
    let spec = &route.model;
    LlmModelInfo {
        provider: route.provider.clone(),
        id: spec.id.clone(),
        name: spec.name.clone(),
        input_modalities: input_modalities(spec.images),
        context: LlmModelContext {
            context_window: spec.context_window,
        },
        default_max_tokens: spec.reserve_output.then_some(spec.max_output_tokens),
        description: route
            .extras
            .models
            .get(&spec.id)
            .and_then(|options| options.description.clone()),
        reasoning: (!spec.reasoning_efforts.is_empty()).then(|| LlmModelReasoningInfo {
            efforts: spec
                .reasoning_efforts
                .iter()
                .map(|id| LlmReasoningEffortInfo {
                    id: id.clone(),
                    name: id.clone(),
                })
                .collect(),
            default_effort: spec.default_reasoning_effort.clone(),
        }),
    }
}

fn input_modalities(images: bool) -> Vec<InputModality> {
    if images {
        vec![InputModality::Text, InputModality::Image]
    } else {
        vec![InputModality::Text]
    }
}

/// 按模型校验配置、补上路由的默认值（0.12 的 `llm` 的 resolveCallWithInfo，与 [`Generator::stream`] 同一份规则）：不支持的档位报
/// `UNSUPPORTED_REASONING_EFFORT`。第二个结论标出哪些项是路由补的。
pub fn resolve_call(
    route: &Resolved,
    config: LlmCallConfig,
) -> Result<(LlmCallConfig, LlmCallAdapterDefaults), ApiError> {
    let spec = &route.model;
    let reasoning_effort = reasoning_effort(route, config.reasoning_effort.clone())
        .map_err(|(code, message)| ApiError::new(code, message))?;
    let max_tokens = config
        .max_tokens
        .or(spec.reserve_output.then_some(spec.max_output_tokens));
    let defaults = LlmCallAdapterDefaults {
        reasoning_effort: (config.reasoning_effort.is_none() && reasoning_effort.is_some())
            .then_some(true),
        max_tokens: (config.max_tokens.is_none() && max_tokens.is_some()).then_some(true),
    };
    Ok((
        LlmCallConfig {
            reasoning_effort,
            max_tokens,
            ..config
        },
        defaults,
    ))
}

/// 钉住的快照的模型资料（`prepareCall` 交给插件的 `inputModalities`）。
pub fn route_modalities(route: &Resolved) -> Vec<InputModality> {
    input_modalities(route.model.images)
}

/// 插件的调用交给监听者与适配器的样子。
fn plugin_options(request: &GenerateRequest) -> LlmStreamRequest {
    LlmStreamRequest {
        provider: request.provider.clone(),
        model: request.model.clone(),
        messages: request
            .messages
            .iter()
            .map(|message| serde_json::to_value(message).expect("request messages serialize"))
            .collect(),
        system: request.system.clone(),
        tools: request.tools.clone(),
        temperature: request.temperature,
        max_tokens: request.max_tokens,
        stop: request.stop.clone(),
        reasoning_effort: request.reasoning_effort.clone(),
        session_id: request.session_id.clone(),
        purpose: request.purpose,
        agent_loop: None,
    }
}

/// 监听者和适配器收到本步的工具与本地预算；内置协议可能不支持把预算发给服务端。
fn agent_options(request: &Request, messages: Vec<Value>) -> LlmStreamRequest {
    LlmStreamRequest {
        provider: request.provider.clone(),
        model: request.model.id.clone(),
        messages,
        tools: tool_schemas(&request.context.tools),
        max_tokens: Some(request.max_tokens()),
        reasoning_effort: request.reasoning_effort.clone(),
        session_id: request.session_id.clone(),
        agent_loop: Some(true),
        ..LlmStreamRequest::default()
    }
}

/// 交给监听者与适配器的工具声明；没有工具时不写。
pub(crate) fn tool_schemas(tools: &[ToolSpec]) -> Option<Vec<ToolSchema>> {
    (!tools.is_empty()).then(|| {
        tools
            .iter()
            .map(|tool| ToolSchema {
                name: tool.name.clone(),
                description: tool.description.clone(),
                parameters: tool.parameters().clone(),
            })
            .collect()
    })
}

/// 自带流式实现的路由的一次请求：核对过形状的 StreamChunk，以 finish 结束。
pub(crate) fn adapter_chunks(
    adapter: Arc<dyn StreamAdapter>,
    options: &LlmStreamRequest,
) -> BoxStream<'static, Value> {
    let request = serde_json::to_value(options).expect("request serializes");
    checked_chunks(adapter.stream(request), ADAPTER_FAILED)
}

fn no_adapter(provider: &str) -> ApiError {
    ApiError::new(
        "NO_ADAPTER",
        format!("no adapter registered for provider \"{provider}\""),
    )
}

/// finish 块带的重放状态写谁的（0.12 的 `finish` 的 `replayState`）。
struct ReplayTarget {
    api: ModelApi,
    provider: String,
    model: String,
}

impl ReplayTarget {
    fn of(request: &Request) -> ReplayTarget {
        ReplayTarget {
            api: request.model.api,
            provider: request.provider.clone(),
            model: request.model.id.clone(),
        }
    }
}

/// 没有这个 provider 是 `NO_ADAPTER`（0.12 的 `llm` 的 LlmRuntime），有 provider 没有这个模型是 `UNKNOWN_MODEL`（pi-ai）。
fn resolve(
    routes: &ModelRoutes,
    provider: &str,
    model: &str,
) -> Result<Resolved, (&'static str, String)> {
    if !routes.has_provider(provider) {
        return Err((
            "NO_ADAPTER",
            format!("no adapter registered for provider \"{provider}\""),
        ));
    }
    routes.resolve(provider, model).ok_or_else(|| {
        (
            "UNKNOWN_MODEL",
            format!("pi-ai provider \"{provider}\" has no configured model \"{model}\""),
        )
    })
}

/// 一次失败的事实（0.12 的 `LlmFailure` 里我们给出的几项）。
struct Failure {
    details: ftai_ext::RequestFailure,
    offload_images: Option<usize>,
}

impl Failure {
    fn new(code: &str, message: impl Into<String>) -> Failure {
        Failure {
            details: ftai_ext::RequestFailure {
                code: code.to_owned(),
                message: message.into(),
                status: None,
                provider_error: None,
                provider_retry_after_ms: None,
            },
            offload_images: None,
        }
    }

    fn finish(self) -> Value {
        let mut failure = json!(self.details);
        // LlmFailure 在结构化诊断字段之前已经有 requestId，保留这个读取入口。
        if let Some(id) = self
            .details
            .provider_error
            .and_then(|details| details.request_id)
        {
            failure["requestId"] = id.into();
        }
        if let Some(count) = self.offload_images {
            failure["offloadImages"] = count.into();
        }
        json!({ "type": "finish", "reason": { "kind": "error", "failure": failure } })
    }
}

impl From<LlmError> for Failure {
    fn from(error: LlmError) -> Failure {
        let offload_images = match error.code {
            ftai_llm::ErrorCode::ImageOffloadRequired(count) => Some(count),
            _ => None,
        };
        Failure {
            details: ftai_ext::RequestFailure::from(&error),
            offload_images,
        }
    }
}

/// 这次请求的推理档位（0.12 的 `llm` 的 resolveCallWithInfo）：不给时用模型的默认档位；不在模型的档位里时失败，不推理的
/// 模型给了任何档位都失败。
fn reasoning_effort(
    route: &Resolved,
    given: Option<String>,
) -> Result<Option<String>, (&'static str, String)> {
    let spec = &route.model;
    let Some(effort) = given.or_else(|| spec.default_reasoning_effort.clone()) else {
        return Ok(None);
    };
    if !spec.reasoning_efforts.contains(&effort) {
        return Err((
            "UNSUPPORTED_REASONING_EFFORT",
            format!(
                "provider \"{}\" model \"{}\" does not support reasoning effort \"{effort}\"",
                route.provider, spec.id
            ),
        ));
    }
    Ok(Some(effort))
}

/// 流式输出里还没结束的一块。
struct Open {
    kind: BlockKind,
    text: String,
    /// 服务端的定稿；与增量拼起来的不同时以它为准。
    done: Option<String>,
    /// 工具调用块：id、名字与规范过的参数。
    call: Option<(String, String, String)>,
}

impl Open {
    fn new(kind: BlockKind) -> Open {
        Open {
            kind,
            text: String::new(),
            done: None,
            call: None,
        }
    }

    fn block(self) -> Value {
        match (self.kind, self.call) {
            (BlockKind::ToolCall, call) => {
                let (id, name, arguments) = call.unwrap_or_default();
                json!({ "type": "tool-call", "id": id, "name": name, "arguments": arguments })
            }
            (kind, _) => {
                json!({ "type": block_type(kind), "text": self.done.unwrap_or(self.text) })
            }
        }
    }
}

/// 把请求的事件逐条换成 v4 的 StreamChunk（0.12 的 `llm-pi-ai` 的 toStreamChunks）。这里的直接调用与 Agent 的
/// `agent/assistant-stream` 共用。
pub(crate) struct Chunks {
    open: BTreeMap<usize, Open>,
    usage: Option<Usage>,
    /// Responses、Anthropic Messages 与 Google Gemini API 在每一块结束时就给出这一块的结束；
    /// Chat Completions 等整个回复结束（openai-completions）。
    per_item: bool,
}

impl Chunks {
    pub(crate) fn new(api: ModelApi) -> Chunks {
        Chunks {
            open: BTreeMap::new(),
            usage: None,
            per_item: matches!(
                api,
                ModelApi::OpenaiResponses
                    | ModelApi::AnthropicMessages
                    | ModelApi::GoogleGenerativeAi
            ),
        }
    }

    pub(crate) fn event(&mut self, event: StreamEvent, out: &mut Vec<Value>) {
        match event {
            StreamEvent::BlockStart { index, kind } => {
                out.push(
                    json!({ "type": "block-start", "index": index, "blockType": block_type(kind) }),
                );
                self.open.insert(index, Open::new(kind));
            }
            StreamEvent::TextDelta { index, text } => self.delta("text-delta", index, text, out),
            StreamEvent::ReasoningDelta { index, text } => {
                self.delta("reasoning-delta", index, text, out)
            }
            StreamEvent::BlockEnd { index, text, .. } => {
                if let (Some(open), Some(text)) = (self.open.get_mut(&index), text) {
                    open.done = Some(text);
                }
                if self.per_item
                    && let Some(open) = self.open.remove(&index)
                {
                    out.push(json!({ "type": "block-end", "index": index, "block": open.block() }));
                }
            }
            // 加密隐去的推理：这一块定稿为空文本（重放的内容由回复记进重放状态）
            StreamEvent::Redacted { index, .. } => {
                if let Some(open) = self.open.get_mut(&index) {
                    open.done = Some(String::new());
                }
                if self.per_item
                    && let Some(open) = self.open.remove(&index)
                {
                    out.push(json!({ "type": "block-end", "index": index, "block": open.block() }));
                }
            }
            StreamEvent::ToolCallDelta {
                index,
                id,
                name,
                arguments_delta,
            } => {
                let mut delta = json!({ "type": "tool-call-delta", "index": index, "id": id, "argumentsDelta": arguments_delta });
                if !name.is_empty() {
                    delta["name"] = name.into();
                }
                out.push(delta);
            }
            // 工具调用定稿：结束的块里参数规范成紧凑的 JSON（pi-ai 解析后再序列化）
            StreamEvent::ToolCall {
                index,
                id,
                name,
                arguments,
                ..
            } => {
                let normalized = serde_json::from_str::<Value>(&arguments)
                    .map_or(arguments, |value| value.to_string());
                let mut open = self
                    .open
                    .remove(&index)
                    .unwrap_or_else(|| Open::new(BlockKind::ToolCall));
                open.call = Some((id, name, normalized));
                if self.per_item {
                    out.push(json!({ "type": "block-end", "index": index, "block": open.block() }));
                } else {
                    self.open.insert(index, open);
                }
            }
            StreamEvent::ResponseId(_) | StreamEvent::ResponseModel(_) => {}
            StreamEvent::Usage(usage) => self.usage = Some(usage),
            StreamEvent::Finish(reason) => {
                self.close(out);
                out.push(self.usage_chunk());
                let kind = match reason {
                    FinishReason::Stop => "stop",
                    FinishReason::MaxTokens => "max-tokens",
                    FinishReason::ToolCalls => "tool-calls",
                };
                out.push(json!({ "type": "finish", "reason": { "kind": kind } }));
            }
        }
    }

    fn delta(&mut self, kind: &str, index: usize, text: String, out: &mut Vec<Value>) {
        if let Some(open) = self.open.get_mut(&index) {
            open.text.push_str(&text);
        }
        out.push(json!({ "type": kind, "index": index, "text": text }));
    }

    /// 请求或流里的失败：结束开着的块，再 usage、finish（pi-ai 的 error 事件）。
    pub(crate) fn failed(&mut self, error: LlmError, out: &mut Vec<Value>) {
        self.close(out);
        out.push(self.usage_chunk());
        out.push(Failure::from(error).finish());
    }

    /// 结束还开着的块，按序号。
    fn close(&mut self, out: &mut Vec<Value>) {
        for (index, open) in std::mem::take(&mut self.open) {
            out.push(json!({ "type": "block-end", "index": index, "block": open.block() }));
        }
    }

    fn usage_chunk(&self) -> Value {
        let usage = self.usage.clone().unwrap_or_default();
        json!({ "type": "usage", "usage": usage_json(&usage) })
    }
}

fn block_type(kind: BlockKind) -> &'static str {
    match kind {
        BlockKind::Text => "text",
        BlockKind::Reasoning => "reasoning",
        BlockKind::ToolCall => "tool-call",
    }
}

/// 逐条换成 StreamChunk，给出 finish 后停下。流没有给出结束就断了时按 0.12 的 `STREAM_CLOSED`。给了 `target` 时 finish 带重放状态；
/// 给了 `errors` 时失败记进去（chunk 上没有的事实，见 [`ErrorSlot`]）。
fn chunks(
    api: ModelApi,
    events: impl Stream<Item = Result<StreamEvent, LlmError>> + Send + 'static,
    target: Option<ReplayTarget>,
    errors: Option<ErrorSlot>,
) -> impl Stream<Item = Value> + Send + 'static {
    let chunks = Chunks::new(api);
    let state = (events.boxed(), chunks, Reply::default());
    stream::unfold(Some((state, target, errors)), |state| async move {
        let ((mut events, mut chunks, mut reply), target, errors) = state?;
        let mut out = Vec::new();
        let next = match events.next().await {
            Some(Ok(event)) => {
                let finished = matches!(event, StreamEvent::Finish(_));
                chunks.event(event.clone(), &mut out);
                reply.apply(event);
                if finished && let (Some(target), Some(finish)) = (&target, out.last_mut()) {
                    finish["replayState"] = reply.emitted_replay_state(
                        target.api.as_str(),
                        &target.provider,
                        &target.model,
                    );
                }
                (!finished).then_some(((events, chunks, reply), target, errors))
            }
            Some(Err(error)) => {
                if let Some(errors) = &errors {
                    *errors.lock().unwrap() = Some(error.clone());
                }
                chunks.failed(error, &mut out);
                None
            }
            None => {
                out.push(
                    Failure::new(
                        "STREAM_CLOSED",
                        "pi-ai event stream ended without done/error",
                    )
                    .finish(),
                );
                None
            }
        };
        Some((stream::iter(out), next))
    })
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_failures_expose_the_same_diagnostics_as_request_errors() {
        let error = LlmError {
            status: Some(429),
            retry_after_ms: Some(500),
            provider: Some(Box::new(ftai_ext::ProviderErrorDetails {
                code: Some("insufficient_quota".into()),
                param: None,
                request_id: Some("req_demo".into()),
            })),
            ..LlmError::new(ftai_llm::ErrorCode::Quota, "limit")
        };
        let chunk = Failure::from(error).finish();
        let failure = &chunk["reason"]["failure"];
        assert_eq!(failure["code"], "QUOTA");
        assert_eq!(failure["status"], 429);
        assert_eq!(failure["providerError"]["code"], "insufficient_quota");
        assert_eq!(failure["providerRetryAfterMs"], 500);
        assert_eq!(failure["requestId"], "req_demo");
        assert_eq!(failure["providerError"]["requestId"], failure["requestId"]);
    }

    /// 工具调用块的结束：Responses 一收到协议层定稿就关闭，Chat Completions 等整个回复结束。
    #[test]
    fn tool_call_blocks_end_like_the_protocol() {
        let types = |api| {
            let mut chunks = Chunks::new(api);
            let mut out = Vec::new();
            for event in [
                StreamEvent::BlockStart {
                    index: 0,
                    kind: BlockKind::ToolCall,
                },
                StreamEvent::ToolCallDelta {
                    index: 0,
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments_delta: "{ }".into(),
                },
                StreamEvent::ToolCall {
                    index: 0,
                    id: "call_1".into(),
                    name: "bash".into(),
                    arguments: "{ }".into(),
                    signature: None,
                },
                StreamEvent::BlockStart {
                    index: 1,
                    kind: BlockKind::Text,
                },
                StreamEvent::Finish(FinishReason::Stop),
            ] {
                chunks.event(event, &mut out);
            }
            let kinds: Vec<String> = out
                .iter()
                .map(|chunk| chunk["type"].as_str().unwrap().to_owned())
                .collect();
            // 结束的块里参数规范成紧凑的 JSON
            let block = out
                .iter()
                .find(|chunk| chunk["block"]["type"] == "tool-call");
            assert_eq!(block.unwrap()["block"]["arguments"], "{}");
            kinds
        };
        assert_eq!(
            types(ModelApi::OpenaiResponses),
            [
                "block-start",
                "tool-call-delta",
                "block-end",
                "block-start",
                "block-end",
                "usage",
                "finish"
            ]
        );
        assert_eq!(
            types(ModelApi::OpenaiCompletions),
            [
                "block-start",
                "tool-call-delta",
                "block-start",
                "block-end",
                "block-end",
                "usage",
                "finish"
            ]
        );
    }
}
