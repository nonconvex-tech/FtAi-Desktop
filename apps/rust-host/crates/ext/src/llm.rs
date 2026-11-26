//! 模型服务（0.12 的 `ctx.llm`）跨进程用到的类型：模型目录、可配置的 provider、模型发现、重试策略、图片定价、调用准备与
//! `llm/stream` 的载荷，以及插件交回的流式输出（v4 的 StreamChunk）的形状核对。
//!
//! 同步查询（重试策略、图片定价）跨进程答不了，注册时以数据给出（[`RouteDeclaration`]）。路由的 key 与请求头不在这里的任何类型里：
//! 凭据只在派发时由宿主向注册方取，不交给别的插件。

use std::collections::BTreeMap;

use futures::StreamExt;
use futures::stream::{self, BoxStream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::{
    InputModality, LlmCallConfig, LlmModelContext, LlmModelInfo, ModelRoute, RequestMessage,
    ToolSchema,
};

/// `ctx.llm.listProviders` 的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LlmProviderInfo {
    pub id: String,
    pub name: String,
}

/// 可以经配置启用的 provider（0.12 的 `LlmConfigurableProvider`）：不论路由此刻有没有注册。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfigurableProvider {
    pub provider: String,
    pub display_name: String,
    /// 配置这个 provider 的设置命名空间。
    pub settings_ns: String,
    /// 从命名空间的根到这个 provider 配置的路径；整段都是时为空。
    pub settings_path: Vec<String>,
    /// 这条路由是不是只因配置才存在（网关、自建服务）；注册方不区分时不给。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared: Option<bool>,
    /// 配置的问题，给界面提示修复。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 一次模型发现（0.12 的 `LlmModelDiscoveryRequest`）：问的是调用方手里的草稿，不是存下的路由。`apiKey` 是调用方自己给的，
/// 只交给这个命名空间的发现实现，宿主不存；宿主不会把路由的 key 填进来。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelDiscoveryRequest {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[ts(optional)]
    #[serde(rename = "baseURL", default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

/// 端点报告的一个模型（0.12 的 `LlmDiscoveredModel`）：除了 id 都可能没有。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmDiscoveredModel {
    pub id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<InputModality>>,
}

/// 一个可选的推理档位。`name` 就是档位 id：宿主不写自然语言名字，显示名由界面一半翻译。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LlmReasoningEffortInfo {
    pub id: String,
    pub name: String,
}

/// 模型可选的推理档位（0.12 的 `LlmModelReasoningInfo`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelReasoningInfo {
    pub efforts: Vec<LlmReasoningEffortInfo>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

/// 重试模式。0.12 的 `always` 不收：它写下的 `llm/retry` 没有 `maxRetries`，不在核对过的会话写法里。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum RetryMode {
    Normal,
}

/// 指数退避（0.12 的 `BackoffConfig`）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BackoffConfig {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_delay_ms: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_delay_ms: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jitter_ratio: Option<f64>,
}

/// 路由声明的重试策略（0.12 的 `NormalRetryPolicyConfig`）；不给的项用默认值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RetryPolicyConfig {
    pub mode: RetryMode,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable_codes: Option<Vec<String>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backoff: Option<BackoffConfig>,
}

/// 补全了默认值的重试策略（0.12 的 `ResolvedNormalRetryPolicy`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRetryPolicy {
    pub mode: RetryMode,
    pub max_retries: u32,
    pub retryable_codes: Vec<String>,
    pub initial_delay_ms: f64,
    pub max_delay_ms: f64,
    pub jitter_ratio: f64,
}

/// 路由给一个模型声明的图片定价（代替 0.12 的 `priceImages` 函数）：一张留在请求里的图片算
/// `baseTokens + ⌈宽×高 ÷ pixelsPerToken⌉`，不超过 `maxTokens`。宽高取附件的。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmImageRequestPricing {
    pub base_tokens: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixels_per_token: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
}

impl LlmImageRequestPricing {
    pub fn visual_tokens(&self, width: u32, height: u32) -> u64 {
        let pixels = u64::from(width) * u64::from(height);
        let by_pixels = self
            .pixels_per_token
            .filter(|per| *per > 0)
            .map_or(0, |per| pixels.div_ceil(u64::from(per)));
        let tokens = u64::from(self.base_tokens) + by_pixels;
        self.max_tokens
            .map_or(tokens, |max| tokens.min(u64::from(max)))
    }
}

/// 路由给一个模型另外声明的资料。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RouteModelOptions {
    /// 一句话说明，原样给 `listModels`、`resolveModelInfo`。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_pricing: Option<LlmImageRequestPricing>,
}

/// 插件注册路由时给的声明：路由本身，加上跨进程答不了的同步查询的答案。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RouteDeclaration {
    #[serde(flatten)]
    pub route: ModelRoute,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_policy: Option<RetryPolicyConfig>,
    /// 按模型 id。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_options: Option<BTreeMap<String, RouteModelOptions>>,
}

impl From<ModelRoute> for RouteDeclaration {
    fn from(route: ModelRoute) -> RouteDeclaration {
        RouteDeclaration {
            route,
            retry_policy: None,
            model_options: None,
        }
    }
}

/// 辅助模型调用的用途（0.12 的 `purpose`）：现有路由不据此改请求，只交给 `llm/stream` 的监听者与自带流式实现的适配器。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum LlmPurpose {
    Compaction,
    SessionTitle,
}

/// `prepareCall` 的第一步：钉住路由的注册快照，给出它的模型信息。`id` 是宿主里的句柄，不带凭据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BoundCall {
    pub id: String,
    pub model: LlmModelInfo,
}

/// 配置里由路由补上、不是调用方给的项（0.12 的 `LlmCallConfigAdapterDefaults`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmCallAdapterDefaults {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<bool>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<bool>,
}

/// `prepareCall` 的第二步：按钉住的快照校验过、补好默认值的配置（0.12 的 `PreparedLlmCall` 里的数据）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreparedCallInfo {
    pub config: LlmCallConfig,
    pub retry_policy: ResolvedRetryPolicy,
    pub adapter_defaults: LlmCallAdapterDefaults,
    pub context: LlmModelContext,
    pub input_modalities: Vec<InputModality>,
}

/// 一次模型调用交给 `llm/stream` 的监听者与自带流式实现的适配器的样子（0.12 的 `GenerateOptions`，没有 `signal`：`signal` 在
/// 插件进程那一头加上）。`messages` 是会话格式 v4 的消息；监听者看到的文件与图片还是引用，适配器看到的已经按路由投影。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LlmStreamRequest {
    pub provider: String,
    pub model: String,
    #[ts(as = "Vec<RequestMessage>")]
    pub messages: Vec<Value>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolSchema>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<Vec<String>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<LlmPurpose>,
    /// Agent 回路组装的请求（0.12 的 `isAgentLoopRequest`）：内容由会话日志决定。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_loop: Option<bool>,
}

/// 流式输出的一块（会话格式 v4 的 `StreamChunk`）：只用来核对插件交回的形状，TS 一侧的类型手写在 llm.ts。
#[derive(Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum Chunk {
    BlockStart {
        index: u32,
        block_type: BlockType,
    },
    TextDelta {
        index: u32,
        text: String,
    },
    ReasoningDelta {
        index: u32,
        text: String,
    },
    ToolCallDelta {
        index: u32,
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        arguments_delta: String,
    },
    BlockEnd {
        index: u32,
        block: Block,
    },
    Usage {
        usage: Usage,
    },
    Finish {
        reason: Reason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replay_state: Option<Replay>,
    },
}

/// 模型输出里只有这三种块：别的进不了回复，也不在核对过的会话写法里。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum BlockType {
    Text,
    Reasoning,
    ToolCall,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Block {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_tokens: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Reason {
    Stop,
    ToolCalls,
    MaxTokens,
    Aborted { failure: Failure },
    Error { failure: Failure },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Failure {
    message: String,
    code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provider_retry_after_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    offload_images: Option<u32>,
}

/// 适配器私有的重放状态（0.12 的 `ReplayEnvelope`）：内容不透明，原样存取。
#[derive(Serialize, Deserialize)]
struct Replay {
    response: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    blocks: Option<Vec<Value>>,
}

/// 流式输出在 finish 之前没有结束就断了（同 0.12 的 `STREAM_CLOSED`）。
const STREAM_CLOSED: &str = "STREAM_CLOSED";
/// 插件交回的一块形状不对。
const INVALID_STREAM_CHUNK: &str = "INVALID_STREAM_CHUNK";

/// 一个 `error` 的 finish 块。
pub fn failure_finish(code: &str, message: impl Into<String>) -> Value {
    json!({ "type": "finish", "reason": { "kind": "error", "failure": { "message": message.into(), "code": code } } })
}

/// 核对插件交回的一块，只留 v4 里有的字段。
fn checked_chunk(value: Value) -> Result<(Value, bool), String> {
    let chunk: Chunk = serde_json::from_value(value).map_err(|error| error.to_string())?;
    let finished = matches!(chunk, Chunk::Finish { .. });
    let value = serde_json::to_value(&chunk).map_err(|error| error.to_string())?;
    Ok((value, finished))
}

/// 把插件交回的结果换成核对过的 StreamChunk 流：宿主这边的消费者拿到的流总以一个 finish 结束。形状不对（`INVALID_STREAM_CHUNK`）、
/// 插件出错或进程不在（`failure_code`）、没有 finish 就结束（`STREAM_CLOSED`）都换成 `error` 的 finish，不回退到别的内容；
/// 给出 finish 之后丢掉 `items`，上游随之停下。
pub fn checked_chunks(
    items: BoxStream<'static, anyhow::Result<Value>>,
    failure_code: &'static str,
) -> BoxStream<'static, Value> {
    stream::unfold(Some(items), move |state| async move {
        let mut items = state?;
        Some(match items.next().await {
            Some(Ok(value)) => match checked_chunk(value) {
                Ok((chunk, finished)) => (chunk, (!finished).then_some(items)),
                Err(error) => (failure_finish(INVALID_STREAM_CHUNK, error), None),
            },
            Some(Err(error)) => (failure_finish(failure_code, format!("{error:#}")), None),
            None => (
                failure_finish(STREAM_CLOSED, "stream ended without a finish chunk"),
                None,
            ),
        })
    })
    .boxed()
}
