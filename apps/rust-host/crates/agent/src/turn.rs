//! 一轮对话（0.12 的 `agent-loop` 的 ReactLoopAgent）。事件的顺序与形状照 0.12 写出的会话：
//!
//! ```text
//! [permission/preset] [model/selection]
//! turn/start
//!   agent/inbox/spliced（认领）
//!   step/start
//!     [system/message]（会话里还没有、或文本变了）  认领的 user/message  [工作区说明]  [运行环境快照]
//!     [agent/pre-step 追加的]
//!     [时间]  [换模型的提示]（这些都是 user/message，见 crate::prompt）
//!     每次请求：[request/header]  [request/context]
//!       [超过压力时：compaction/prune  tool/result（替换）… 或 compaction/start  compaction/summary  user/message（替换）  compaction/end]
//!       [补齐必要上下文并重开请求系列]
//!       失败：assistant/attempt  可重试时 llm/retry … llm/retry-started，再请求一次；
//!             超出上下文窗口时压缩（同上，不看压力），表层变了就再请求一次
//!     assistant/message
//!     每个工具调用：tool/call  [插件记录 tool-view/call]  [approval/asked  approval/decided]  [执行者结算时写的，如 deliverables/presented]  [插件记录 tool-view/result]  tool/result
//!   step/end
//!   …有工具调用就再来一步（不限步数，同 0.12）…
//! turn/end（completed / max-tokens / aborted / error；agent/pre-step 否决时 blocked；宿主退出时 interrupted）
//! ```
//!
//! 取消在发请求前的准备（插件的消息投影、组装上下文）、等模型、等重试、等审批、执行工具几处生效：
//! 流到一半的回复留下已输出的正文与推理（`interrupted`），没有结果的工具调用补上取消的结果，再以 aborted 结束这一轮，
//! 日志保持闭合。用户的输入不丢：开轮之前就取消的，这一轮不开，输入留在队列；
//! 认领之后、写进对话之前取消的，放回队列最前面；写进对话之后取消的，留在对话里。
//! 每步开始前与请求超出上下文窗口时的压缩见 crate::compaction。工具调用按并发方式分组执行（`run_group`）。会话标题见 crate::title。
//!
//! 插件在回路上的扩展点：每次模型调用之前经 `agent/request` 定下配置（第一次在这一步的输入落盘之前，换模型的提示与请求头都按
//! 定下的配置写）；调用的过程以 `agent/assistant-stream` 的帧发出；调用失败时经 `agent/request-error` 决定要不要再请求一次；
//! 这一轮失败时发 `agent/error`。工具调用的几个点见 [`Turn::prepare`]、[`Turn::settle`] 与 crate::tool_hooks。

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ftai_ext::{
    AgentCreated, AgentCreatedPoint, AgentErrorInfo, AgentErrorPoint, AgentFailure, AgentRef,
    AgentRequest, AgentRequestDecision, AgentRequestError, AgentRequestErrorPoint,
    AgentRequestPoint, AssistantStream, AssistantStreamPoint, LlmCallConfig, ModelRef, PreAssemble,
    PreAssemblePoint, PreStep, PreStepDecision, PreStepPoint, PreToolDecision, RequestErrorAction,
    RequestFailure, ResolvedRetryPolicy, StreamFrame, StreamOutcome, ToolErrorInfo,
    ToolExecuteInput, ToolExecution, ToolSettled, ToolsPreExecute, ToolsResult, TurnStopping,
    TurnStoppingPoint,
};
use ftai_llm::routes::{ModelRoutes, Resolved};
use ftai_llm::{
    BlockKind, ErrorCode, FinishReason, LlmError, Request, StreamEvent, ToolSpec, Usage,
};
use ftai_remote::RemoteError;
use ftai_session::{Event, SurfaceOp, now_millis};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::approval::{
    ApprovalRequest, GUARDIAN_PRESET, REVIEWER_UNAVAILABLE, REVIEWER_UNAVAILABLE_CODE, Review,
    ReviewDecision,
};
use crate::assembly::{self, AssembleFailure, StepAssembly};
use crate::attachments::ATTACHMENTS;
use crate::chunk_reply::{ChunkReply, ErrorSlot};
use crate::compaction;
use crate::context::{self, Projection};
use crate::engine::{Engine, FollowItem, LiveSession};
use crate::generate::{AgentCall, Chunks};
use crate::inbox::{Target, is_request};
use crate::instructions;
use crate::interactions::Outcome;
use crate::prompt::{self, user_message};
use crate::registry::{Assemble, Tool, ToolExecutor, ToolResult};
use crate::sandbox::{self, fence};
use crate::spill::{self, SPILL};
use crate::tool_hooks;
use crate::wake::Admission;

/// 界面发送时一起给出的会话设置。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    #[serde(default)]
    pub cwd: Option<String>,
    pub permission_preset: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// 发送的方式：排队（`queue`，当前这一轮正常跑完之后单独成一轮）或插话（`steer`，尽快交给模型：打断正在流式输出的回复，
/// 工具在跑时等它跑完）。空闲时两者一样，都开始新的一轮。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    #[default]
    Queue,
    Steer,
}

/// 一次发送。运行中追加的输入（排队、插话）不带设置，用会话当前的模型与权限。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub session_id: String,
    pub request_id: String,
    pub texts: Vec<String>,
    /// 跟在文本之后的附件（0.12 提示词内容里文本之后的块）。
    #[serde(default)]
    pub attachments: Vec<PromptAttachment>,
    #[serde(default)]
    pub setup: Option<Setup>,
    #[serde(default)]
    pub mode: Mode,
    /// 界面的时区（IANA 名或 `UTC`），记在消息来源里，时间注入据此给出「浏览器时区」。
    #[serde(default)]
    pub client_time_zone: Option<String>,
}

/// 发送里的一个附件。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PromptAttachment {
    /// 上传好的文件：这个会话的收据（[`Engine::upload_file`](crate::engine::Engine::upload_file)）。
    #[serde(rename_all = "camelCase")]
    File { receipt_id: String },
    /// 图片：base64 的原始字节与声明的格式，准入时规范化后存进附件存储。
    #[serde(rename_all = "camelCase")]
    Image {
        media_type: String,
        data: String,
        #[serde(default)]
        name: Option<String>,
    },
}

pub(crate) fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 这一轮怎么结束（`turn/end` 的 reason）。
enum Ending {
    Completed,
    /// 回复到了输出上限：这一步的工具调用不执行，这一轮就此结束（同 0.12）。
    MaxTokens,
    Aborted,
    /// `agent/pre-step` 否决了这一步。
    Blocked,
    /// 失败（0.12 的 LlmFailure：说明、错误码与服务端的 HTTP 状态）。
    Failed {
        message: String,
        code: String,
        status: Option<u16>,
        provider: Option<String>,
        provider_code: Option<String>,
    },
}

impl Ending {
    fn failed(error: &LlmError, provider: &str) -> Ending {
        Ending::Failed {
            message: error.message.clone(),
            code: error.code_str().to_owned(),
            status: error.status,
            provider: Some(provider.to_owned()),
            provider_code: error
                .provider
                .as_deref()
                .and_then(|details| details.code.clone()),
        }
    }

    /// 不是模型请求的失败（钩子、组装、模型解析），没有 HTTP 状态。
    fn failed_with(code: impl Into<String>, message: impl Into<String>) -> Ending {
        Ending::Failed {
            message: message.into(),
            code: code.into(),
            status: None,
            provider: None,
            provider_code: None,
        }
    }
}

/// 写进会话日志的失败（0.12 的 LlmFailure）：说明与错误码，有 HTTP 状态时带上，界面据此显示状态。
fn failure_json(
    message: &str,
    code: &str,
    status: Option<u16>,
    provider: Option<&str>,
    provider_code: Option<&str>,
) -> Value {
    let mut failure = json!({ "message": message, "code": code });
    // 仅保留恢复操作需要的两个结构化标识，不把响应体、请求头或凭据写进会话。
    if let Some(provider) = provider {
        failure["provider"] = provider.into();
    }
    if let Some(code) = provider_code {
        failure["providerCode"] = code.into();
    }
    if let Some(status) = status {
        failure["status"] = status.into();
    }
    failure
}

/// 一步里模型给出的回复（压缩的摘要请求也用它收流）。
#[derive(Default)]
pub(crate) struct Reply {
    /// 按块序号：(种类, 文本或参数, 工具调用的 id 与名字)
    blocks: Vec<(usize, BlockKind, String, Option<(String, String)>)>,
    /// 按块序号的重放签名（Chat Completions 的推理字段名、Responses 的推理项、正文消息 id 和工具身份、Anthropic 的推理签名、Gemini 的 `thoughtSignature`）。
    signatures: Vec<(usize, String)>,
    /// 加密隐去的推理块的序号（Anthropic 的 `redacted_thinking`）：签名是它的 data，重放状态里标 `redacted`（同 0.12）。
    redacted: Vec<usize>,
    response_id: Option<String>,
    response_model: Option<String>,
    pub(crate) usage: Option<Usage>,
    pub(crate) finish: Option<FinishReason>,
    /// 流式输出的 finish 带来的重放状态（[`Reply::carry_replay`]）：这时不是协议层的事件，不按上面的字段算。
    carried_replay: Option<Option<Value>>,
}

impl Reply {
    /// 收下流里的一个事件。服务端给的定稿以它为准；签名续聊时原样写回。
    pub(crate) fn apply(&mut self, event: StreamEvent) {
        match event {
            StreamEvent::BlockStart { index, kind } => {
                self.block(index, kind);
            }
            StreamEvent::BlockEnd {
                index,
                text,
                signature,
            } => {
                if let Some(text) = text {
                    let kind = self
                        .blocks
                        .iter()
                        .find(|block| block.0 == index)
                        .map_or(BlockKind::Text, |block| block.1);
                    self.block(index, kind).2 = text;
                }
                if let Some(signature) = signature {
                    self.signature(index, signature);
                }
            }
            // 会话里这一块是空文本的推理，界面不显示
            StreamEvent::Redacted { index, data } => {
                self.block(index, BlockKind::Reasoning).2.clear();
                self.signature(index, data);
                if !self.redacted.contains(&index) {
                    self.redacted.push(index);
                }
            }
            StreamEvent::ResponseId(id) => self.response_id = Some(id),
            StreamEvent::ResponseModel(model) => self.response_model = Some(model),
            StreamEvent::TextDelta { index, text } => {
                self.block(index, BlockKind::Text).2.push_str(&text)
            }
            StreamEvent::ReasoningDelta { index, text } => {
                self.block(index, BlockKind::Reasoning).2.push_str(&text)
            }
            // 回复里的工具调用只取定稿；增量只发给观察者
            StreamEvent::ToolCallDelta { .. } => {}
            StreamEvent::ToolCall {
                index,
                id,
                name,
                arguments,
                signature,
            } => {
                let block = self.block(index, BlockKind::ToolCall);
                block.2 = arguments;
                block.3 = Some((id, name));
                if let Some(signature) = signature {
                    self.signature(index, signature);
                }
            }
            StreamEvent::Usage(usage) => self.usage = Some(usage),
            StreamEvent::Finish(reason) => self.finish = Some(reason),
        }
    }

    fn block(
        &mut self,
        index: usize,
        kind: BlockKind,
    ) -> &mut (usize, BlockKind, String, Option<(String, String)>) {
        if let Some(position) = self.blocks.iter().position(|block| block.0 == index) {
            return &mut self.blocks[position];
        }
        self.blocks.push((index, kind, String::new(), None));
        self.blocks.last_mut().expect("just pushed")
    }

    /// 记进回复的块，按块序号。到了输出上限时工具调用的参数可能被截断，不能执行，整个去掉；重放状态的块随之去掉，
    /// 两边对得上（0.12 的 `llm` 的 BlockAssembler.assembled）。
    fn kept_blocks(&self) -> Vec<&(usize, BlockKind, String, Option<(String, String)>)> {
        let truncated = self.finish == Some(FinishReason::MaxTokens);
        let mut blocks: Vec<_> = self
            .blocks
            .iter()
            .filter(|block| !(truncated && block.1 == BlockKind::ToolCall))
            .collect();
        blocks.sort_by_key(|block| block.0);
        blocks
    }

    pub(crate) fn content(&self) -> Vec<Value> {
        let blocks = self.kept_blocks();
        blocks
            .into_iter()
            .map(|(_, kind, text, call)| match (kind, call) {
                (BlockKind::Reasoning, _) => json!({ "type": "reasoning", "text": text }),
                (BlockKind::Text, _) => json!({ "type": "text", "text": text }),
                (BlockKind::ToolCall, Some((id, name))) => {
                    json!({ "type": "tool-call", "id": id, "name": name, "arguments": text })
                }
                (BlockKind::ToolCall, None) => {
                    json!({ "type": "tool-call", "id": "", "name": "", "arguments": text })
                }
            })
            .collect()
    }

    /// 取消打断流式输出时留下的部分（0.12 的 `llm` 的 interruptedBlocks）：已输出的正文与推理，空白的不留；工具调用不完整，不留。
    fn interrupted_content(&self) -> Vec<Value> {
        let mut blocks: Vec<_> = self
            .blocks
            .iter()
            .filter(|block| block.1 != BlockKind::ToolCall && !block.2.trim().is_empty())
            .collect();
        blocks.sort_by_key(|block| block.0);
        blocks
            .into_iter()
            .map(|(_, kind, text, _)| match kind {
                BlockKind::Reasoning => json!({ "type": "reasoning", "text": text }),
                _ => json!({ "type": "text", "text": text }),
            })
            .collect()
    }

    /// 这次回复是否包含非空白可见正文或工具调用；仅含推理或纯空白正文返回 false。
    fn has_visible_output(&self) -> bool {
        self.kept_blocks()
            .into_iter()
            .any(|(_, kind, text, _)| match kind {
                BlockKind::ToolCall => true,
                BlockKind::Text => !text.trim().is_empty(),
                BlockKind::Reasoning => false,
            })
    }

    fn tool_calls(&self) -> Vec<(String, String, String)> {
        let blocks = self.kept_blocks();
        blocks
            .into_iter()
            .filter_map(|(_, _, arguments, call)| {
                call.as_ref()
                    .map(|(id, name)| (id.clone(), name.clone(), arguments.clone()))
            })
            .collect()
    }

    fn signature(&mut self, index: usize, signature: String) {
        match self.signatures.iter_mut().find(|entry| entry.0 == index) {
            Some(entry) => entry.1 = signature,
            None => self.signatures.push((index, signature)),
        }
    }

    /// pi-ai 的重放状态（0.12 的 `llm-pi-ai` 的 toPiReplayState）：0.12 续聊这个会话时据此判断是同一个模型，
    /// 把推理与签名原样写回。
    fn replay_state(&self, api: &str, provider: &str, model: &str) -> Value {
        self.envelope(self.kept_blocks(), api, provider, model)
    }

    /// finish 块带的重放状态（0.12 的 `ReplayEnvelope`）：一项对应一个发出的块，要去掉工具调用时由拼回复的一方连同它的一项去掉。
    pub(crate) fn emitted_replay_state(&self, api: &str, provider: &str, model: &str) -> Value {
        let mut blocks: Vec<_> = self.blocks.iter().collect();
        blocks.sort_by_key(|block| block.0);
        self.envelope(blocks, api, provider, model)
    }

    /// 记下 finish 块带的重放状态（0.12 的 BlockAssembler.assembled）：不带 `blocks` 的原样；项数与块数对不上的整个不要；到了输出上限时
    /// 工具调用连同它的一项去掉。块不是按序号先后出现的也不要：会话里按序号存块，对不上。
    pub(crate) fn carry_replay(&mut self, envelope: Option<Value>) {
        let aligned = envelope.and_then(|mut envelope| {
            let Some(entries) = envelope.get("blocks").and_then(Value::as_array) else {
                return Some(envelope);
            };
            let in_order = self.blocks.windows(2).all(|pair| pair[0].0 < pair[1].0);
            if entries.len() != self.blocks.len() || !in_order {
                return None;
            }
            if self.finish == Some(FinishReason::MaxTokens) {
                let kept: Vec<Value> = entries
                    .iter()
                    .zip(&self.blocks)
                    .filter(|(_, block)| block.1 != BlockKind::ToolCall)
                    .map(|(entry, _)| entry.clone())
                    .collect();
                envelope["blocks"] = kept.into();
            }
            Some(envelope)
        });
        self.carried_replay = Some(aligned);
    }

    /// 记进回复来源的重放状态。
    pub(crate) fn logged_replay_state(
        &self,
        api: &str,
        provider: &str,
        model: &str,
    ) -> Option<Value> {
        match &self.carried_replay {
            Some(carried) => carried.clone(),
            None => Some(self.replay_state(api, provider, model)),
        }
    }

    fn envelope(
        &self,
        blocks: Vec<&(usize, BlockKind, String, Option<(String, String)>)>,
        api: &str,
        provider: &str,
        model: &str,
    ) -> Value {
        let signature = |index: &usize| {
            self.signatures
                .iter()
                .find(|entry| entry.0 == *index)
                .map(|entry| entry.1.clone())
        };
        let blocks: Vec<Value> = blocks
            .into_iter()
            .map(|(index, kind, _, _)| match (kind, signature(index)) {
                (BlockKind::Text, Some(signature)) => {
                    json!({ "type": "text", "textSignature": signature })
                }
                (BlockKind::Text, None) => json!({ "type": "text" }),
                (BlockKind::Reasoning, Some(signature)) if self.redacted.contains(index) => {
                    json!({ "type": "reasoning", "thinkingSignature": signature, "redacted": true })
                }
                (BlockKind::Reasoning, Some(signature)) => {
                    json!({ "type": "reasoning", "thinkingSignature": signature })
                }
                (BlockKind::Reasoning, None) => json!({ "type": "reasoning" }),
                (BlockKind::ToolCall, Some(signature)) => {
                    json!({ "type": "tool-call", "thoughtSignature": signature })
                }
                (BlockKind::ToolCall, None) => json!({ "type": "tool-call" }),
            })
            .collect();
        let stop_reason = match self.finish {
            Some(FinishReason::ToolCalls) => "toolUse",
            Some(FinishReason::MaxTokens) => "length",
            _ => "stop",
        };
        let mut response = json!({ "kind": "pi-ai", "version": 2, "api": api, "provider": provider, "model": model });
        if let Some(response_model) = &self.response_model {
            response["responseModel"] = response_model.clone().into();
        }
        if let Some(response_id) = &self.response_id {
            response["responseId"] = response_id.clone().into();
        }
        response["stopReason"] = stop_reason.into();
        json!({ "response": response, "blocks": blocks })
    }
}

pub(crate) fn usage_json(usage: &Usage) -> Value {
    let mut value = json!({ "inputTokens": usage.input_tokens, "outputTokens": usage.output_tokens, "totalTokens": usage.total_tokens });
    if usage.cache_read_tokens > 0 {
        value["cacheReadTokens"] = usage.cache_read_tokens.into();
    }
    // 0.12 的 llm-pi-ai 也只在有缓存写入时写（mapUsage）
    if usage.cache_write_tokens > 0 {
        value["cacheWriteTokens"] = usage.cache_write_tokens.into();
    }
    value
}

/// 等到取消，或 `future` 完成。
pub(crate) async fn or_cancelled<F: Future>(
    cancel: &mut watch::Receiver<bool>,
    future: F,
) -> Option<F::Output> {
    tokio::select! {
        // 两边同时就绪时先认取消，避免已经停止仍先轮询一次请求、重试或工具派发。
        biased;
        _ = cancel.wait_for(|cancelled| *cancelled) => None,
        output = future => Some(output),
    }
}

struct Turn<'a> {
    engine: &'a Engine,
    session: &'a LiveSession,
    turn: u64,
    cwd: PathBuf,
    cancel: watch::Receiver<bool>,
    /// 这一步交给模型的工具（每步开始时从注册表取一次，见 crate::deferred）。
    tools: Vec<Tool>,
    /// 这一步 agent 看得到的被延迟的工具，不论加载与否。
    deferred: Vec<Tool>,
    /// 这一步接受的组装里发请求前还要用到的部分（见 crate::assembly）。
    assembly: StepAssembly,
    /// 上下文溢出后压缩重试过几次，有了成功的回复就清零（0.12 的 `compaction-basic` 的 overflowRetries）。
    overflow_retries: u32,
    /// 这一步记下的结果里有要结束这一轮的（0.12 的 `concludesTurn`）。
    concluded: bool,
}

/// 一步开始前准备好的输入（0.12 的 preStep 结论）。
struct Prepared {
    /// 交给模型的消息，按顺序落盘；其中的运行环境快照在落盘时按当时的取值换成最新的。
    messages: Vec<Value>,
    /// 这一步的系统提示。
    system: String,
    /// 认领的输入：还没写进对话就取消时放回队列。
    claimed: Vec<Value>,
    /// 这一步提示换模型（没有输入的第一步与插话被删光的一步不提示，同 0.12 的 `agent` 的 installModelSelection）。
    model_notice: bool,
    /// 这一步的第一次请求开始新的请求系列（0.12 preStep 结论的 startsRequestSeries：Goal 的一轮，见 crate::goal）。
    starts_series: bool,
}

enum PreStepOutcome {
    Enter(Prepared),
    Reject,
    Cancelled,
    /// 准备失败（找不到工作区说明的项目根等）：同 0.12，这一轮以 error 结束。
    Failed(String),
    /// 组装失败（取值失败或超时、瀑布失败、变量写错、工具没有执行者）：不能缺段或少工具地继续，这一轮以 error 结束。
    AssemblyFailed(AssembleFailure),
}

/// 一次调用的配置与模型目录分开，避免用调用方预算覆盖模型的输出能力。
struct Selected {
    route: Resolved,
    effort: Option<String>,
    max_tokens: Option<u32>,
}

/// 系统提示要写的 system/message：会话里还没有时追加（文本为空也写，同 0.12）；有了而文本变了时替换开头那条
/// （同 0.12 新开请求系列时的写法；开头不是 system 的会话没法替换，不写）。
fn system_update(events: &[Event], text: &str, turn: u64, step: u64) -> Option<Event> {
    let content = if text.is_empty() {
        json!([])
    } else {
        json!([{ "type": "text", "text": text }])
    };
    let message = json!({ "role": "system", "content": content, "source": { "kind": "system-prompt" }, "id": uuid() });
    let data = json!({ "turn": turn, "step": step, "message": message });
    let surface = context::surface(events);
    let systems: Vec<&Event> = surface
        .iter()
        .map(|index| &events[*index])
        .filter(|event| event.kind == "system/message")
        .collect();
    let Some(head) = surface.first().map(|index| &events[*index]) else {
        return Some(Event::surface("system/message", data));
    };
    if systems.is_empty() {
        return None;
    }
    let current: String = systems
        .iter()
        .rev()
        .map(|event| {
            event.data["message"]["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|block| block["text"].as_str())
                .collect::<String>()
        })
        .find(|text| !text.is_empty())
        .unwrap_or_default();
    if head.kind != "system/message" || current == text {
        return None;
    }
    let mut replacement = Event::surface("system/message", data).citing(vec![head.seq]);
    replacement.surface_op = Some(SurfaceOp::Replace {
        start_seq: head.seq,
        end_seq: head.seq,
    });
    Some(replacement)
}

/// 换了模型时给模型的提示（0.12 的 `agent` 的 modelSwitchNotice）：这次的路由与日志里最后一次请求头的不同，就在这一步的
/// 输入后面追加一条用户消息；只换推理强度不算，还没请求过也不算。同一个 provider 时只写模型名。
fn model_switch_notice(events: &[Event], provider: &str, model: &str) -> Option<Value> {
    let header = events
        .iter()
        .rev()
        .find(|event| event.kind == "request/header")?;
    let config = &header.data["header"]["config"];
    let (previous_provider, previous_model) =
        (config["provider"].as_str()?, config["model"].as_str()?);
    if previous_provider == provider && previous_model == model {
        return None;
    }
    let label = |provider: &str, model: &str, other: &str| {
        if provider == other {
            model.to_owned()
        } else {
            format!("{provider}/{model}")
        }
    };
    let from = label(previous_provider, previous_model, provider);
    let to = label(provider, model, previous_provider);
    let text = format!(
        "[model changed: assistant turns above this point were generated by {from}; the session continues with {to}]"
    );
    let summary = bound_summary(&format!("{from} → {to}"));
    Some(user_message(
        &text,
        json!({ "kind": "model-selection", "form": "notice", "summary": summary }),
    ))
}

/// 消息来源里的摘要最长 120 个 UTF-16 单元，超出截到 119 再加省略号（0.12 的 `llm` 的 boundContextSummary）。
pub(crate) fn bound_summary(summary: &str) -> String {
    if summary.encode_utf16().count() <= 120 {
        return summary.to_owned();
    }
    let mut units = 0;
    let mut bounded: String = summary
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 119
        })
        .collect();
    bounded.push('…');
    bounded
}

/// 普通请求和压缩摘要共用路由的退避策略；`retried` 分别按当前步骤或当前压缩计数。
pub(crate) fn retry_delay(
    policy: &ResolvedRetryPolicy,
    error: &LlmError,
    retried: u32,
) -> Option<f64> {
    ftai_llm::policy_retry_delay_ms(policy, error, retried, rand::random::<f64>())
}

/// 推给手机端（remote-control）的 chunk：手机协议只有这三种，不含 `tool-call-delta`、`block-end`、`usage`、`finish`。
pub fn is_interface_chunk(chunk: &Value) -> bool {
    matches!(
        chunk["type"].as_str(),
        Some("block-start" | "text-delta" | "reasoning-delta")
    )
}

/// 推给桌面会话跟随流（`session.chunk` 的实时跟随与中途补放）的 chunk：在 [`is_interface_chunk`] 的三种之外，带上
/// `tool-call-delta` 供内联可视化（`show_widget`）流式渐进渲染；其余帧仍只发给 `agent/assistant-stream` 监听者。
pub fn is_follow_chunk(chunk: &Value) -> bool {
    is_interface_chunk(chunk) || chunk["type"].as_str() == Some("tool-call-delta")
}

/// 模型调用的序号（`StreamFrame` 的 `revision`），从 1 起。在宿主进程里全局递增，不按 agent 分开数：同一个 agent 的取值严格递增，
/// 但不连续。不从会话事件数出来，因为放弃的调用不落盘，下一次调用的序号会重复。
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

/// 一次模型调用发给 `agent/assistant-stream` 的帧（0.12 的 AssistantStreamAttempt）：开始时一个 start，过程中按序的 chunk，
/// 落盘之后一个 end。
struct LiveAttempt<'a> {
    engine: &'a Engine,
    session: &'a LiveSession,
    agent: AgentRef,
    /// 重试时界面据此撤掉上一次流出来的临时块。
    id: String,
    revision: u64,
    turn: u64,
    step: u64,
    /// 已经发出的 chunk 帧数。
    index: u64,
}

impl<'a> LiveAttempt<'a> {
    fn new(engine: &'a Engine, session: &'a LiveSession, turn: u64, step: u64) -> Self {
        LiveAttempt {
            engine,
            session,
            agent: session.agent_ref(),
            id: uuid(),
            revision: NEXT_REVISION.fetch_add(1, Ordering::Relaxed),
            turn,
            step,
            index: 0,
        }
    }

    async fn emit(&self, frame: StreamFrame) {
        self.engine
            .ctx
            .emit::<AssistantStreamPoint>(AssistantStream {
                agent: self.agent.clone(),
                frame,
            })
            .await;
    }

    async fn start(&self) {
        self.emit(StreamFrame::Start {
            attempt_id: self.id.clone(),
            revision: self.revision,
            turn: self.turn,
            step: self.step,
        })
        .await;
    }

    /// 发一个 chunk，推给会话跟随流的那几种同时推给跟随者。
    async fn chunk(&mut self, chunk: Value) {
        let index = self.index;
        self.index += 1;
        if is_follow_chunk(&chunk) {
            self.session
                .chunk(&self.id, self.turn, self.step, index, chunk.clone());
        }
        self.emit(StreamFrame::Chunk {
            attempt_id: self.id.clone(),
            revision: self.revision,
            index,
            time: now_millis(),
            turn: self.turn,
            step: self.step,
            chunk,
        })
        .await;
    }

    /// 记下这次调用的结局，再发 end 帧：观察者收到时事件已经落盘，拿 seq 读得到。写不下时发 abandoned，错误交回去，这一轮
    /// 按写失败结束。
    async fn settle(&self, kind: &str, data: Value) -> anyhow::Result<()> {
        self.settle_with_receipt(kind, data, None).await
    }

    async fn settle_with_receipt(
        &self,
        kind: &str,
        mut data: Value,
        receipt: Option<Event>,
    ) -> anyhow::Result<()> {
        // 流式记录可以为空（0.12 总是接受）；界面靠 session.follow 的增量显示过程
        data["stream"] = json!([]);
        let event = if kind == "assistant/message" {
            Event::surface(kind, data)
        } else {
            Event::new(kind, data)
        };
        // 交付凭据和成功回复共用一个写批次；对流观察者仍引用回复本身的序号。
        let recorded = self
            .session
            .record(std::iter::once(event).chain(receipt).collect())
            .map(|mut written| written.remove(0));
        let outcome = match &recorded {
            Ok(event) => StreamOutcome::Committed {
                event_type: kind.to_owned(),
                seq: event.seq,
            },
            Err(_) => StreamOutcome::Abandoned,
        };
        self.emit(StreamFrame::End {
            attempt_id: self.id.clone(),
            revision: self.revision,
            index: self.index,
            outcome,
        })
        .await;
        recorded.map(|_| ())
    }
}

/// 一次调用失败时最后的 chunk：结束开着的块，再 usage、finish（pi-ai 的 error 事件）。
async fn publish_failure(live: &mut LiveAttempt<'_>, chunks: &mut Chunks, error: &LlmError) {
    let mut out = Vec::new();
    chunks.failed(error.clone(), &mut out);
    for chunk in out {
        live.chunk(chunk).await;
    }
}

/// 会话日志里最近的位置：最后一个开始的轮次与其中最后开始的一步，这一轮还没开始一步或已经结束时步数是 0。`turn` 出错返回时
/// 已经拿不到它局部的轮次与步数，从日志取。
fn last_position(events: &[Event]) -> (u64, u64) {
    let number = |event: &Event, key: &str| event.data[key].as_u64().unwrap_or(0);
    events
        .iter()
        .rev()
        .find_map(|event| match event.kind.as_str() {
            "step/start" => Some((number(event, "turn"), number(event, "step"))),
            "turn/start" | "turn/end" => Some((number(event, "turn"), 0)),
            _ => None,
        })
        .unwrap_or((0, 0))
}

impl Engine {
    /// 会话的驱动（0.12 的 ReactLoopAgent.kick）：一轮接一轮，直到队列空了，或这一轮没有正常结束（取消、失败时排着的
    /// 消息留在队列里，等下一次发送）。调用方已经把会话标为运行中，退出时清掉；取消之后又来了发送就接着跑。
    pub(crate) async fn drive(self: Arc<Self>, session: Arc<LiveSession>) {
        self.announce(&session).await;
        loop {
            if self.exiting.load(Ordering::Relaxed) {
                break;
            }
            let Some(cancel) = session.cancel_receiver() else {
                break;
            };
            match self.turn(&session, cancel).await {
                Ok(true) if session.renew_cancel() => continue,
                Ok(_) => break,
                Err(error) => {
                    let code = classify_turn_error(&error);
                    let message = format!("{error:#}");
                    if code == "UNKNOWN" {
                        tracing::error!(session = session.id, "turn failed: {message}");
                    } else {
                        tracing::warn!(
                            session = session.id,
                            code,
                            "turn failed (local environment): {message}"
                        );
                    }
                    let (turn, step) = last_position(&session.state.lock().unwrap().events);
                    self.ctx
                        .emit::<AgentErrorPoint>(AgentFailure {
                            agent: session.agent_ref(),
                            turn,
                            step,
                            error: AgentErrorInfo {
                                message: message.clone(),
                                code: code.into(),
                            },
                        })
                        .await;
                    // 轮次失败（往往是落盘 I/O 出错，写不进 turn/end）：通过跟随流即时告知界面，避免界面等不到 turn/end 卡死
                    session.broadcast_error(code, message);
                    // 这一轮没能记下结束：作为子 agent 时按失败结算（0.12 的 agent/error 留下的 failureAt），Goal 不再接着跑
                    crate::subagent::mark_failed(&self, &session.id);
                    crate::goal::turn_ended(&self, &session, &json!({ "kind": "error" }));
                    break;
                }
            }
        }
        let again = session.stop_running();
        self.catalog_changed();
        // 宿主在退出：不接着跑，也不结算子 agent、不排 Goal 的下一轮，留给下次打开
        if self.exiting.load(Ordering::Relaxed) {
            return;
        }
        if again {
            wake(&self, &session, false);
        } else {
            // 子 agent 空闲了：没有待处理的输入、名下也没有子 agent 时结算，把结果通知父会话
            crate::subagent::settle(&self, &session.id);
            // 空闲了：进行中的 Goal 排下一轮（0.12 的 `goal-round-driver` 在 agent 回到空闲时 followup）
            crate::goal::kick(&self, &session);
        }
    }

    /// 这个宿主进程里第一次运行这个会话、还没发过 agent/created 时（续上已有的会话，或刚建出的子 agent）：先发，等全部
    /// 监听者（含 TS 插件）返回，它们在这里按会话注册的工具、提示词段与收起工具从第一步起生效。监听者失败只记日志，这一轮
    /// 照常开始（同 0.12 的 resume）。别的新会话在交出之前就发过了（[`Engine::introduce`]）。
    async fn announce(&self, session: &LiveSession) {
        let Some(source) = session.take_announcement() else {
            return;
        };
        let created = AgentCreated {
            agent: session.agent_ref(),
            source,
        };
        if let Err(error) = self
            .ctx
            .serial::<AgentCreatedPoint, RemoteError>(created)
            .await
        {
            tracing::warn!(session = session.id, "agent/created failed: {error}");
        }
    }

    /// 一轮（0.12 的 ReactLoopAgent.turn）：每步开始前认领输入（第一步认领排队的一条与全部插话，之后只认领插话），
    /// 模型不再调用工具且没有插话时结束。返回驱动是否接着跑下一轮。
    async fn turn(
        &self,
        session: &LiveSession,
        cancel: watch::Receiver<bool>,
    ) -> anyhow::Result<bool> {
        let Some((turn, claimed, is_retry)) = session.open_turn(&cancel)? else {
            // 还没开始就停了：这一轮没开、不记 turn/start，输入留在队列（同 0.12 的 turn() 开头）。Goal 照样知道这次被停下了
            crate::goal::turn_ended(self, session, &self.cancelled_reason(session));
            return Ok(false);
        };
        // Orchestrator 模式：认领的是交接消息时，这一轮从第一次请求起就用执行模型
        let mut runner = Turn {
            engine: self,
            session,
            turn,
            cwd: self.working_directory(session),
            cancel,
            tools: Vec::new(),
            deferred: Vec::new(),
            assembly: StepAssembly::default(),
            overflow_retries: 0,
            concluded: false,
        };
        let mut target = Target::NextTurn;
        let mut step = 0;
        // 已经能结束时的结局；之后还有插话就再走一步（到了输出上限的结局不被后面的步骤改掉，同 0.12）
        let mut stopping: Option<Ending> = None;
        // 第一步的输入在开轮时已经认领
        let mut opening = Some(claimed);
        let ending = loop {
            let claimed = match opening.take() {
                Some(claimed) => claimed,
                None => {
                    if *runner.cancel.borrow() {
                        break Ending::Aborted;
                    }
                    session.claim(target)?
                }
            };
            // 与后续出站和工具调用通过会话、轮次与步骤关联，不记录消息内容或凭据。
            for message in &claimed {
                tracing::debug!(
                    session = session.id,
                    turn,
                    step = step + 1,
                    message_id = message["id"].as_str(),
                    source = message["source"]["kind"].as_str(),
                    "claimed turn input"
                );
            }
            // 否决时认领的输入已出队却不交给模型（同 0.12 的 preStep）；准备期间取消时放回队列，写进对话之后才算这一轮的
            match runner.pre_assemble(step + 1).await {
                Some(Ok(())) => {}
                Some(Err(message)) => {
                    break Ending::failed_with("UNKNOWN", message);
                }
                None => {
                    session.return_claimed(claimed, target == Target::NextTurn)?;
                    break Ending::Aborted;
                }
            }
            let toolset = self.registry.toolset(&session.id);
            runner.tools =
                crate::deferred::step_tools(&toolset, &session.state.lock().unwrap().events);
            runner.deferred = toolset.deferred;
            let prepared = match runner.pre_step(step + 1, claimed.clone()).await? {
                PreStepOutcome::Enter(prepared) => prepared,
                PreStepOutcome::Reject => break Ending::Blocked,
                PreStepOutcome::Cancelled => {
                    session.return_claimed(claimed, target == Target::NextTurn)?;
                    break Ending::Aborted;
                }
                PreStepOutcome::Failed(message) => {
                    break Ending::failed_with("UNKNOWN", message);
                }
                PreStepOutcome::AssemblyFailed(failure) => {
                    break Ending::failed_with(failure.code, failure.message);
                }
            };
            if prepared.messages.is_empty() {
                if let Some(ending) = stopping.take() {
                    break ending;
                }
                // 第一步就没有输入（排着的消息在认领前被删掉了）：这一轮空着结束；
                // 网络自动重试轮次沿用已有上下文继续请求模型，不追加新的用户消息。
                if step == 0 && !is_retry {
                    break Ending::Completed;
                }
            }
            step += 1;
            session.record_one(Event::new(
                "step/start",
                json!({ "turn": turn, "step": step }),
            ))?;
            let outcome = runner.step(step, prepared).await?;
            session.record_one(Event::new(
                "step/end",
                json!({ "turn": turn, "step": step }),
            ))?;
            match outcome {
                StepOutcome::Continue => {
                    if !matches!(stopping, Some(Ending::MaxTokens)) {
                        stopping = None;
                    }
                }
                StepOutcome::Done(ending @ (Ending::Aborted | Ending::Failed { .. })) => {
                    break ending;
                }
                StepOutcome::Done(ending) => {
                    if !matches!(stopping, Some(Ending::MaxTokens)) {
                        stopping = Some(ending);
                    }
                }
            }
            // Orchestrator 模式：执行模型没交回就停下时换回规划模型，这一轮接着走
            if matches!(stopping, Some(Ending::Completed)) {
                crate::orchestrator::execution_stopped(session);
            }
            // 停止点（0.12 在这里发 agent/turn-stopping）：监听者可以记下这一轮的收尾，插进来的输入让这一轮再走一步
            if stopping.is_some() && session.inbox().next_step.is_empty() {
                let waiting = self
                    .ctx
                    .serial::<TurnStoppingPoint, RemoteError>(TurnStopping {
                        agent: session.agent_ref(),
                        turn,
                    });
                match or_cancelled(&mut runner.cancel, waiting).await {
                    None => break Ending::Aborted,
                    Some(Err(error)) => {
                        tracing::warn!(session = session.id, "agent/turn-stopping failed: {error}");
                    }
                    Some(Ok(())) => {}
                }
                if session.inbox().next_step.is_empty() {
                    break stopping.take().expect("checked above");
                }
            }
            target = Target::NextStep;
        };
        let carry_on = matches!(ending, Ending::Completed | Ending::MaxTokens);
        let reason = match ending {
            Ending::Completed => json!({ "kind": "completed" }),
            Ending::MaxTokens => json!({ "kind": "max-tokens" }),
            Ending::Aborted => self.cancelled_reason(session),
            Ending::Blocked => json!({ "kind": "blocked" }),
            Ending::Failed {
                message,
                code,
                status,
                provider,
                provider_code,
            } => {
                // 先通知再记 turn/end（同 0.12 的 throwError 在 finally 之前）
                self.ctx
                    .emit::<AgentErrorPoint>(AgentFailure {
                        agent: session.agent_ref(),
                        turn,
                        step,
                        error: AgentErrorInfo {
                            message: message.clone(),
                            code: code.clone(),
                        },
                    })
                    .await;
                json!({ "kind": "error", "error": failure_json(&message, &code, status, provider.as_deref(), provider_code.as_deref()) })
            }
        };
        session.record_one(Event::new(
            "turn/end",
            json!({ "turn": turn, "reason": reason }),
        ))?;
        crate::goal::turn_ended(self, session, &reason);
        Ok(carry_on && session.inbox().has_pending())
    }

    /// 被取消的一轮的结束原因：记下的取消原因；宿主退出时是 interrupted，与崩溃后下次打开时补记的同一种。
    fn cancelled_reason(&self, session: &LiveSession) -> Value {
        if self.exiting.load(Ordering::Relaxed) {
            return json!({ "kind": "interrupted" });
        }
        let reason = session.state.lock().unwrap().cancel_reason.clone();
        json!({ "kind": "aborted", "reason": reason })
    }

    /// 这一步默认的调用配置（`agent/request` 的默认结论）：会话最后一次的选择与插件给这个 agent 定的输出上限。每步取一次，
    /// 运行中换了模型从下一步起生效（同 0.12 的 model-selection）。这里不解析路由：监听者可以把没有路由的选择换成有路由的。
    pub(crate) fn request_proposal(&self, session: &LiveSession) -> LlmCallConfig {
        let state = session.state.lock().unwrap();
        let selection = proposed_selection(&state.events);
        LlmCallConfig {
            provider: selection["provider"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            model: selection["model"].as_str().unwrap_or_default().to_owned(),
            reasoning_effort: selection["reasoningEffort"].as_str().map(str::to_owned),
            max_tokens: state.max_tokens,
            ..LlmCallConfig::default()
        }
    }

    /// 解析调用配置：provider 要有注册的路由，模型在它的清单里。凭据每次请求向路由现取。
    fn resolve_config(
        &self,
        config: LlmCallConfig,
        subscription: Option<&Resolved>,
    ) -> Result<Selected, Ending> {
        let route = self
            .routes
            .resolve_task(&config.provider, &config.model, subscription)
            .ok_or_else(|| {
                Ending::failed_with(
                    "INVALID_REQUEST",
                    unavailable(&self.routes, &config.provider, &config.model),
                )
            })?;
        Ok(Selected {
            route,
            max_tokens: config.max_tokens,
            effort: config.reasoning_effort,
        })
    }

    /// 发送时对齐界面给的设置：权限预设（[`Engine::set_permission_preset`]）与模型（[`Engine::select_model`]）。
    pub(crate) fn apply_setup(&self, session: &LiveSession, setup: &Setup) -> anyhow::Result<()> {
        self.apply_setup_for(session, setup, None)
    }

    fn apply_setup_for(
        &self,
        session: &LiveSession,
        setup: &Setup,
        subscription: Option<&Resolved>,
    ) -> anyhow::Result<()> {
        // 模型不可用时什么都不记；先对齐权限再对齐模型（同 0.12 界面发送前的顺序）
        self.ensure_choice(&setup.provider, &setup.model, subscription)?;
        self.set_permission_preset(session, &setup.permission_preset)?;
        self.select_for(
            session,
            &setup.provider,
            &setup.model,
            setup.reasoning_effort.as_deref(),
            subscription,
        )
    }

    pub(crate) fn ensure_choice(
        &self,
        provider: &str,
        model: &str,
        subscription: Option<&Resolved>,
    ) -> anyhow::Result<()> {
        if subscription.is_none() {
            return self.ensure_model(provider, model);
        }
        if self
            .routes
            .resolve_task(provider, model, subscription)
            .is_none()
        {
            return Err(ProviderUnavailable::of(&self.routes, provider).into());
        }
        Ok(())
    }

    pub(crate) fn restricted(&self, session: &LiveSession) -> bool {
        let state = session.state.lock().unwrap();
        state.subscription.is_some()
            || !state.queued_subscriptions.is_empty()
            || proposed_selection(&state.events)["provider"]
                .as_str()
                .is_some_and(|provider| self.routes.is_subscription(provider))
    }

    /// 不给历史、定时或第三方 API 借用已选的受限通道，包括向在跑的桌面任务追加插话。
    pub(crate) fn ensure_external(&self, session: &LiveSession) -> anyhow::Result<()> {
        if self.restricted(session) {
            return Err(ProviderUnavailable::of(
                &self.routes,
                &self.request_proposal(session).provider,
            )
            .into());
        }
        Ok(())
    }

    pub(crate) fn ensure_model(&self, provider: &str, model: &str) -> anyhow::Result<()> {
        if !self.routes.has_provider(provider) {
            return Err(ProviderUnavailable::of(&self.routes, provider).into());
        }
        // Orchestrator 的合成项：这条路由配着它指的那一对模型、现在能用就算可用
        let available = if let Some(entry) = crate::orchestrator::entry_of(model) {
            self.orchestrator_pair(provider, entry).is_some()
        } else {
            self.routes.resolve(provider, model).is_some()
        };
        anyhow::ensure!(available, "model {model} is not available");
        Ok(())
    }

    /// 冷启动时路由可能还在加载（账号先恢复登录、再从服务端拉清单）：要的路由还没注册就等它们第一次加载完，最多
    /// `SETTLE_TIMEOUT`（`ftai_llm::routes`）；已经有了的不等。不给 provider（用新对话的默认模型）时同样等。
    pub(crate) async fn await_routes(&self, provider: Option<&str>) {
        if provider.is_none_or(|provider| !self.routes.has_provider(provider)) {
            self.routes.settled().await;
        }
    }

    /// 给会话设权限预设（0.12 的 `/permission <预设>`；0.12 的 remote-control 按桌面端的默认权限模式这样设）：对齐沙箱
    /// 模式、审批策略与可写根，审批策略变了的说明排进下一步、不唤醒（0.12 的 inject）。预设不认得时报错、什么都不记；
    /// 子 agent 的会话拒绝。
    pub fn set_permission_preset(&self, session: &LiveSession, preset: &str) -> anyhow::Result<()> {
        self.set_permission_preset_by(session, preset, None)
    }

    /// 同 [`Engine::set_permission_preset`]，`plugin` 是发起切换的插件：记在 `permission/preset` 上，给模型的通知不说是用户改的。
    pub(crate) fn set_permission_preset_by(
        &self,
        session: &LiveSession,
        preset: &str,
        plugin: Option<&str>,
    ) -> anyhow::Result<()> {
        // 取写句柄会给读进来的会话补恢复事件、给新会话建目录，所以先查预设
        crate::permissions::known(preset)?;
        ensure_ordinary(session)?;
        self.open_for_writing(session)?;
        let permissions =
            crate::permissions::align(&session.state.lock().unwrap().events, preset, plugin)?;
        session.record(permissions.events)?;
        if let Some(notice) = permissions.notice {
            session.splice(Target::NextStep, usize::MAX, 0, vec![notice], true)?;
        }
        Ok(())
    }

    /// 给会话选模型（0.12 会话控制器的 selectModel）：下一次请求起用它，同时在后台存成新会话的默认模型（失败只记日志）。
    /// 与上一次的选择相同时不记。路由或模型不可用时报错、什么都不记；子 agent 的会话拒绝。
    pub fn select_model(
        &self,
        session: &LiveSession,
        provider: &str,
        model: &str,
        reasoning_effort: Option<&str>,
    ) -> anyhow::Result<()> {
        self.select_for(session, provider, model, reasoning_effort, None)
    }

    pub(crate) fn select_for(
        &self,
        session: &LiveSession,
        provider: &str,
        model: &str,
        reasoning_effort: Option<&str>,
        subscription: Option<&Resolved>,
    ) -> anyhow::Result<()> {
        // 运行中的受限任务不能被远控、插件或桌面另一次选择切到别的计费来源，反向也不行。
        if session.active() && (subscription.is_some() || self.restricted(session)) {
            let selected = self.request_proposal(session);
            anyhow::ensure!(
                selected.provider == provider && selected.model == model,
                "cannot switch restricted model during a task"
            );
        }
        // 选的是 Orchestrator 的合成项：开这个模式，会话的模型记成规划模型。选了别的模型：这个模式随之关掉
        let selection = if let Some(entry) = crate::orchestrator::entry_of(model) {
            let pair = self
                .orchestrator_pair(provider, entry)
                .ok_or_else(|| anyhow::anyhow!("model {model} is not available"))?;
            if !self.select_orchestrator(session, Some(&pair))? {
                return Ok(());
            }
            // 新对话的默认模型存规划模型，另记下是哪一对：不认识这个模式的读者照普通模型用
            let mut selection = serde_json::to_value(&pair.planner)?;
            selection["orchestrator"] = pair.id.into();
            selection
        } else {
            // 先核对模型：不可用时什么都不记，这个模式也不动
            self.ensure_choice(provider, model, subscription)?;
            let turned_off = self.select_orchestrator(session, None)?;
            match self.record_choice(session, provider, model, reasoning_effort, subscription)? {
                Some(selection) => selection,
                // 从这个模式换回它的规划模型：会话的模型没变，新对话的默认模型要改回普通的
                None if turned_off => {
                    let mut selection = json!({ "provider": provider, "model": model });
                    if let Some(effort) = reasoning_effort {
                        selection["reasoningEffort"] = effort.into();
                    }
                    selection
                }
                None => return Ok(()),
            }
        };
        let mut selection = selection;
        if subscription.is_some() {
            selection["subscription"] = true.into();
        }
        let profile = self.profile.clone();
        self.ctx.spawn(async move {
            let (row, name) = crate::models::DEFAULT_MODEL_ROW;
            if let Err(error) = profile.edit(row, name, |_| Ok(Some(selection))).await {
                tracing::warn!("the default model was not saved: {error:#}");
            }
        });
        Ok(())
    }

    /// 记下会话的模型选择，不动新对话的默认模型；返回记下的内容，与上一次相同时不记、为 None。路由或模型不可用时报错、什么都不记；
    /// 子 agent 的会话拒绝。
    pub(crate) fn record_model(
        &self,
        session: &LiveSession,
        provider: &str,
        model: &str,
        reasoning_effort: Option<&str>,
    ) -> anyhow::Result<Option<Value>> {
        self.record_choice(session, provider, model, reasoning_effort, None)
    }

    fn record_choice(
        &self,
        session: &LiveSession,
        provider: &str,
        model: &str,
        reasoning_effort: Option<&str>,
        subscription: Option<&Resolved>,
    ) -> anyhow::Result<Option<Value>> {
        self.ensure_choice(provider, model, subscription)?;
        anyhow::ensure!(
            crate::orchestrator::entry_of(model).is_none(),
            "model {model} is not a concrete model"
        );
        ensure_ordinary(session)?;
        self.open_for_writing(session)?;
        let mut selection = json!({ "provider": provider, "model": model });
        if let Some(effort) = reasoning_effort {
            selection["reasoningEffort"] = effort.into();
        }
        let last_selection = session
            .state
            .lock()
            .unwrap()
            .events
            .iter()
            .rev()
            .find(|event| event.kind == "model/selection")
            .map(|event| event.data.clone());
        if last_selection.as_ref() == Some(&selection) {
            return Ok(None);
        }
        session.record_one(Event::new("model/selection", selection.clone()))?;
        Ok(Some(selection))
    }

    /// 检查会话当前选中的模型（以及 Orchestrator 模式的规划/执行双模型）在当前账号路由下是否可用。
    ///
    /// 已安排任务到点或手动触发前调用：切换账号/主体后旧模型可能不再可用，此时跳过执行、提示用户手动更换模型，
    /// 而不自动切换模型偷偷消耗新账号额度。冷启动阶段若涉及的路由尚未初始化完成，先等路由就绪后再判断。
    pub async fn session_model_available(&self, session_id: &str) -> anyhow::Result<bool> {
        let Some(session) = self.session(session_id)? else {
            return Ok(false);
        };
        let (selection, pair) = {
            let state = session.state.lock().unwrap();
            let selection = state
                .events
                .iter()
                .rev()
                .find(|event| event.kind == "model/selection")
                .map(|event| {
                    (
                        event.data["provider"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned(),
                        event.data["model"].as_str().unwrap_or_default().to_owned(),
                    )
                });
            let pair = crate::orchestrator::pair(&state.events);
            (selection, pair)
        };
        if let Some((provider, _)) = &selection
            && !provider.is_empty()
        {
            self.await_routes(Some(provider)).await;
        }
        if let Some(pair) = &pair {
            let main_provider = selection.as_ref().map(|(p, _)| p.as_str()).unwrap_or("");
            if !pair.planner.provider.is_empty() && pair.planner.provider != main_provider {
                self.await_routes(Some(&pair.planner.provider)).await;
            }
            if !pair.executor.provider.is_empty()
                && pair.executor.provider != main_provider
                && pair.executor.provider != pair.planner.provider
            {
                self.await_routes(Some(&pair.executor.provider)).await;
            }
        }
        // 尚未写入过 model/selection 的会话没有绑定旧账号模型，不按模型不可用拦截
        let selected_ok = selection
            .as_ref()
            .is_none_or(|(provider, model)| self.ensure_model(provider, model).is_ok());
        let pair_ok = pair.as_ref().is_none_or(|pair| {
            self.ensure_model(&pair.planner.provider, &pair.planner.model)
                .is_ok()
                && self
                    .ensure_model(&pair.executor.provider, &pair.executor.model)
                    .is_ok()
        });
        Ok(selected_ok && pair_ok)
    }

    /// 订阅模型路由变动（账号/主体切换、自定义模型增删等），供定时调度器在模型恢复可用时重新唤醒。
    pub fn watch_routes(&self) -> tokio::sync::mpsc::UnboundedReceiver<()> {
        self.routes.watch()
    }
}

/// 子 agent 的会话只经父会话收消息、改设置（0.12 会话控制器的 resolveAgent 拒绝它们）。
pub(crate) fn ensure_ordinary(session: &LiveSession) -> anyhow::Result<()> {
    anyhow::ensure!(
        session.state.lock().unwrap().header.origin.as_deref() != Some("subagent"),
        "subagent sessions accept messages only through their parent"
    );
    Ok(())
}

/// 路由或模型不可用时的说明。
fn unavailable(routes: &ModelRoutes, provider: &str, model: &str) -> String {
    if routes.has_provider(provider) {
        format!("model {model} is not available")
    } else {
        ProviderUnavailable::of(routes, provider).to_string()
    }
}

/// 要的模型路由没有注册（[`Engine::ensure_model`]）。`reason` 是注册方说明的原因（`llm` 服务的 `missing`，如 `signed-out`、
/// `unreachable`），没说明时为 None。宿主协议与插件接口上都是 `llm/provider-unavailable`，`details` 带 provider 与 reason。
#[derive(Debug)]
pub(crate) struct ProviderUnavailable {
    pub provider: String,
    pub reason: Option<String>,
}

impl ProviderUnavailable {
    const CODE: &'static str = "llm/provider-unavailable";

    fn of(routes: &ModelRoutes, provider: &str) -> ProviderUnavailable {
        ProviderUnavailable {
            provider: provider.to_owned(),
            reason: routes.missing(provider),
        }
    }

    fn details(&self) -> Value {
        json!({ "provider": self.provider, "reason": self.reason })
    }
}

impl std::fmt::Display for ProviderUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "provider {} is not available", self.provider)?;
        if let Some(reason) = &self.reason {
            write!(f, " ({reason})")?;
        }
        Ok(())
    }
}

impl std::error::Error for ProviderUnavailable {}

impl From<ProviderUnavailable> for RemoteError {
    fn from(error: ProviderUnavailable) -> RemoteError {
        RemoteError::new(ProviderUnavailable::CODE, error.to_string()).with_details(error.details())
    }
}

impl From<ProviderUnavailable> for ftai_ext::ApiError {
    fn from(error: ProviderUnavailable) -> ftai_ext::ApiError {
        ftai_ext::ApiError::new(ProviderUnavailable::CODE, error.to_string())
            .with_details(error.details())
    }
}

impl Turn<'_> {
    /// 请求头：这个宿主进程里第一次请求写 initial（日志里还没有）或 resume；之后模型或工具变了才写 change。
    /// 模型或上下文窗口变了时补 request/context。`starts_series` 是这一步的结论要求开新的请求系列。
    fn request_header(&self, selected: &Selected, starts_series: bool) -> anyhow::Result<()> {
        // 注册表给出的已经按名字排好
        let tools: Vec<Value> = self
            .tools
            .iter()
            .map(|tool| json!({ "name": tool.schema.name, "description": tool.schema.description, "parameters": tool.schema.parameters }))
            .collect();
        let mut config =
            json!({ "provider": selected.route.provider, "model": selected.route.model.id });
        if let Some(effort) = &selected.effort {
            config["reasoningEffort"] = effort.clone().into();
        }
        // 没有工具时省略 tools（v4 不允许写空数组）
        let mut header = json!({ "config": config });
        if !tools.is_empty() {
            header["tools"] = tools.into();
        }
        let context = json!({ "provider": selected.route.provider, "model": selected.route.model.id, "contextWindow": selected.route.model.context_window });
        let (reason, starts_series, write_context) = {
            let mut state = self.session.state.lock().unwrap();
            // 上一次请求之后表层被替换过（压缩、换系统提示）或图片卸载过：这次开始新的请求系列（0.12 的 startsSeries）
            let generation = compaction::content_generation(&state.events);
            let starts_series = (std::mem::replace(&mut state.request_generation, generation)
                != generation)
                || starts_series;
            let last = |kind: &str| {
                state
                    .events
                    .iter()
                    .rev()
                    .find(|event| event.kind == kind)
                    .map(|event| event.data.clone())
            };
            let last_header = last("request/header");
            let reason = if !state.requested {
                Some(if last_header.is_none() {
                    "initial"
                } else {
                    "resume"
                })
            } else if last_header.as_ref().map(|data| &data["header"]) != Some(&header) {
                Some("change")
            } else if starts_series {
                Some("series")
            } else {
                None
            };
            let write_context = last("request/context").as_ref() != Some(&context);
            state.requested = true;
            (reason, starts_series, write_context)
        };
        let mut events = Vec::new();
        if let Some(reason) = reason {
            let mut data = json!({ "header": header, "reason": reason });
            if starts_series && reason != "series" {
                data["startsSeries"] = true.into();
            }
            events.push(Event::new("request/header", data));
        }
        if write_context {
            events.push(Event::new("request/context", context));
        }
        self.session.record(events)?;
        Ok(())
    }

    fn assemble<'b>(&'b self, events: &'b [Event]) -> Assemble<'b> {
        Assemble {
            session_id: &self.session.id,
            cwd: &self.cwd,
            events,
            tools: &self.tools,
            deferred: &self.deferred,
        }
    }

    /// 取这一步的工具与组装之前（0.12 在 preStep 里认领输入之后、组装之前）：先确认工作目录还在（0.12 的 `working-directory` 在
    /// 组装的瀑布最前面做），不在而退不回去时这一轮失败；再经 `agent/pre-assemble` 等全部监听者返回，它们这时注册的
    /// 工具、读好的运行环境从这一步起生效。这一轮被取消时不再等，返回 None。
    async fn pre_assemble(&mut self, step: u64) -> Option<Result<(), String>> {
        let ensured = self.engine.ensure_working_directory(self.session);
        match or_cancelled(&mut self.cancel, ensured).await? {
            Ok(cwd) => self.cwd = cwd,
            Err(error) => return Some(Err(format!("{error:#}"))),
        }
        let waiting = self.engine.ctx.emit::<PreAssemblePoint>(PreAssemble {
            agent: self.session.agent_ref(),
            turn: self.turn,
            step,
        });
        or_cancelled(&mut self.cancel, waiting).await?;
        Some(Ok(()))
    }

    /// 组装这一步的系统提示与工具（见 crate::assembly）：先经回调取值，再跑瀑布，定下 `self.tools` 与之后发请求要用的部分。这一轮被
    /// 取消时不再等，返回 None。
    async fn assemble_step(&mut self) -> Option<Result<String, AssembleFailure>> {
        let agent = self.session.agent_ref();
        let registry = &self.engine.registry;
        let fetched = match or_cancelled(&mut self.cancel, registry.fetch(Some(&agent))).await? {
            Ok(fetched) => fetched,
            Err(failure) => return Some(Err(failure)),
        };
        let events = self.session.state.lock().unwrap().events.clone();
        let input = Assemble {
            session_id: &self.session.id,
            cwd: &self.cwd,
            events: &events,
            tools: &self.tools,
            deferred: &self.deferred,
        };
        let accepted = assembly::run(&self.engine.ctx, registry, Some(agent), &input, fetched);
        match or_cancelled(&mut self.cancel, accepted).await? {
            Ok(accepted) => {
                self.tools = accepted.tools;
                self.assembly = accepted.step;
                Some(Ok(accepted.system))
            }
            Err(failure) => Some(Err(failure)),
        }
    }

    /// 一步开始之前（0.12 的 preStep）：组装系统提示与运行环境，经 `agent/pre-step` 定下交给模型的消息，插上工作区说明，
    /// 再在最外层加上时间。认领的输入此时还没落盘。
    async fn pre_step(&mut self, step: u64, claimed: Vec<Value>) -> anyhow::Result<PreStepOutcome> {
        let system = match self.assemble_step().await {
            Some(Ok(system)) => system,
            Some(Err(failure)) => return Ok(PreStepOutcome::AssemblyFailed(failure)),
            None => return Ok(PreStepOutcome::Cancelled),
        };
        let sections = {
            let events = self.session.state.lock().unwrap().events.clone();
            let input = self.assemble(&events);
            self.engine.registry.step_contexts(&input, &self.assembly)
        };
        // 此时还没有准入本步输入，也没确定最后使用的路由。等它们齐备后再决定压缩范围。
        let events = Arc::new(self.session.state.lock().unwrap().events.clone());
        let mut inner = claimed.clone();
        inner.extend(prompt::runtime_context(&events, &sections));
        let decision = self.engine.ctx.waterfall::<PreStepPoint, _, _>(
            PreStep {
                agent: self.session.agent_ref(),
                turn: self.turn,
                step,
                claimed: claimed.clone(),
            },
            move |_| {
                let messages = inner.clone();
                async move { PreStepDecision::Enter { messages } }
            },
        );
        let Some(decision) = or_cancelled(&mut self.cancel, decision).await else {
            return Ok(PreStepOutcome::Cancelled);
        };
        let PreStepDecision::Enter { mut messages } = decision else {
            return Ok(PreStepOutcome::Reject);
        };
        // 插件加的消息随后写进会话：编出来的附件引用写进去之后，之后的请求都读不出来，整步否决
        for message in messages.iter().filter(|message| !claimed.contains(message)) {
            if let Err(error) = crate::driving::attachments_readable(self.engine, message).await {
                tracing::warn!(session = self.session.id, "agent/pre-step refused: {error}");
                return Ok(PreStepOutcome::Reject);
            }
        }
        // 工作区说明（0.12 的 `agent-instructions` 的 agent/pre-step 监听者，在内层的结果上）：插在认领的输入之后；第一步
        // 没有输入时不插，留到有输入的那一步
        if step > 1 || !messages.is_empty() {
            match self.instructions(events.clone(), claimed.clone()).await {
                Some(Ok(Some(message))) => {
                    let same = |other: &Value| {
                        other["content"] == message["content"]
                            && other["source"] == message["source"]
                    };
                    if !messages.iter().any(same) {
                        let at = messages
                            .iter()
                            .rposition(|other| claimed.contains(other))
                            .map_or(0, |index| index + 1);
                        messages.insert(at, message);
                    }
                }
                Some(Ok(None)) => {}
                Some(Err(error)) => return Ok(PreStepOutcome::Failed(format!("{error:#}"))),
                None => return Ok(PreStepOutcome::Cancelled),
            }
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as u64);
        messages.extend(prompt::time_context(
            &events,
            self.turn,
            step,
            &messages,
            now,
            &prompt::system_time_zone(),
        ));
        let model_notice = !(messages.is_empty() && (step == 1 || !claimed.is_empty()));
        let starts_series = crate::goal::starts_series(self.engine, &messages);
        Ok(PreStepOutcome::Enter(Prepared {
            messages,
            system,
            claimed,
            model_notice,
            starts_series,
        }))
    }

    /// 这次调用的配置（0.12 的 prepareRequest）：`agent/request` 的结论解析出的路由。结论失败（超时、崩溃）或路由解析不到时是
    /// 这一轮的结局。这一轮被取消时不再等，返回 None。
    async fn request_config(
        &mut self,
        step: u64,
        proposal: &LlmCallConfig,
    ) -> Option<Result<Selected, Ending>> {
        // 受限请求不能交给插件改写，避免换模型、重放 next() 额外收费，或因账号失效改用另一条路由。
        let pinned = self.session.state.lock().unwrap().subscription.clone();
        if pinned.is_some() || self.engine.routes.is_subscription(&proposal.provider) {
            return Some(
                self.engine
                    .resolve_config(proposal.clone(), pinned.as_deref()),
            );
        }
        let proposal = proposal.clone();
        let decision = self.engine.ctx.waterfall::<AgentRequestPoint, _, _>(
            AgentRequest {
                agent: self.session.agent_ref(),
                turn: self.turn,
                step,
            },
            move |_| {
                let proposal = proposal.clone();
                async move { AgentRequestDecision::Use(proposal) }
            },
        );
        Some(match or_cancelled(&mut self.cancel, decision).await? {
            AgentRequestDecision::Use(config) => self.engine.resolve_config(config, None),
            AgentRequestDecision::Failed(reason) => Err(Ending::failed_with("UNKNOWN", reason)),
        })
    }

    /// 一次请求失败，内置的重试判断之前：`agent/request-error` 的监听者要不要接手。这一轮被取消时不再等，返回 None。
    async fn request_error(
        &mut self,
        step: u64,
        provider: &str,
        error: &LlmError,
    ) -> Option<Option<RequestErrorAction>> {
        if self.session.state.lock().unwrap().subscription.is_some() {
            return Some(None);
        }
        let waiting = self.engine.ctx.waterfall::<AgentRequestErrorPoint, _, _>(
            AgentRequestError {
                agent: self.session.agent_ref(),
                turn: self.turn,
                step,
                provider: provider.to_owned(),
                failure: RequestFailure::from(error),
            },
            |_| async { None },
        );
        or_cancelled(&mut self.cancel, waiting).await
    }

    /// 这一步的工作区说明消息（见 crate::instructions）。读文件放在阻塞线程上；取消时不等它，返回 None。
    async fn instructions(
        &mut self,
        events: Arc<Vec<Event>>,
        claimed: Vec<Value>,
    ) -> Option<anyhow::Result<Option<Value>>> {
        let homes = self.engine.homes.clone();
        let cwd = self.cwd.clone();
        let prepared = self.session.state.lock().unwrap().instructions.clone();
        let task = tokio::task::spawn_blocking(move || {
            instructions::compose(&homes, &cwd, &events, &claimed, prepared.as_ref())
        });
        let composed = match or_cancelled(&mut self.cancel, task).await? {
            Ok(composed) => composed,
            Err(error) => return Some(Err(error.into())),
        };
        Some(composed.map(|(message, preparation)| {
            if let Some(preparation) = preparation {
                self.session.state.lock().unwrap().instructions = Some(preparation);
            }
            message
        }))
    }

    /// 每次请求前落盘交给模型的输入（0.12 的 step 开头）：系统提示变了先写 system/message；第一次请求再写准备好的消息，
    /// 其中的运行环境快照按此刻的取值重新对一次，没有占位而快照变了就追加在最后；重试时只补变了的系统提示与快照。
    ///
    /// Goal 的一轮过了 `agent/pre-step` 的核对之后还要等监听者与组装，这期间 Goal 可能已经暂停、改过或清除。这样的一轮写进去，严格
    /// 折叠就再也读不出这个 Goal（读写都拒绝），所以在会话锁里、与 Goal 的变更互斥地再核对一次；作废时什么都不写，返回 false。
    fn record_input(
        &self,
        step: u64,
        system: &str,
        messages: Option<Vec<Value>>,
    ) -> anyhow::Result<bool> {
        let round = messages.as_deref().and_then(crate::goal::round_of).cloned();
        let events = self.session.state.lock().unwrap().events.clone();
        let mut input: Vec<Event> = system_update(&events, system, self.turn, step)
            .into_iter()
            .collect();
        let sections = self
            .engine
            .registry
            .step_contexts(&self.assemble(&events), &self.assembly);
        let mut context = prompt::runtime_context(&events, &sections);
        for message in messages.into_iter().flatten() {
            if message["source"]["kind"] == prompt::RUNTIME_CONTEXT {
                input.extend(
                    context
                        .take()
                        .map(|context| Event::surface("user/message", context)),
                );
            } else {
                input.push(Event::surface("user/message", message));
            }
        }
        input.extend(context.map(|context| Event::surface("user/message", context)));
        self.session.record_with(|current| {
            // 输入提交和取消共用会话锁，未写入的用户插话由调用方放回去。
            let admitted = !*self.cancel.borrow()
                && round
                    .as_ref()
                    .is_none_or(|round| crate::goal::admitted(current, round));
            Ok::<_, anyhow::Error>((if admitted { input } else { Vec::new() }, admitted))
        })
    }

    /// 压缩可能移除工作区说明基线或运行环境。只补模型所需的上下文，不再执行 pre-step、认领输入或开始 Goal 轮次。
    async fn restore_context(
        &mut self,
        step: u64,
        system: &str,
    ) -> anyhow::Result<Result<(), Ending>> {
        let events = Arc::new(self.session.state.lock().unwrap().events.clone());
        let instructions = match self.instructions(events, Vec::new()).await {
            None => return Ok(Err(Ending::Aborted)),
            Some(Err(error)) => {
                return Ok(Err(Ending::failed_with("UNKNOWN", format!("{error:#}"))));
            }
            Some(Ok(value)) => value,
        };
        if self.record_input(step, system, instructions.map(|message| vec![message]))? {
            Ok(Ok(()))
        } else {
            Ok(Err(Ending::Aborted))
        }
    }

    /// 一步：定下这次调用的配置，记下输入后请求模型，失败按重试策略再请求（见 [`retry_delay`]）；回复落盘后执行其中的工具调用。
    async fn step(&mut self, step: u64, prepared: Prepared) -> anyhow::Result<StepOutcome> {
        let Prepared {
            messages,
            system,
            claimed,
            model_notice,
            starts_series,
        } = prepared;
        let proposal = self.engine.request_proposal(self.session);
        // 这一步还没落盘的输入，第一次请求时写下
        let mut input = Some(messages);
        // 这一步重试过几次；一串重试共用一个 id（0.12 的 `llm-retry` 按步计数，新的一步从头算）
        let mut retried: u32 = 0;
        let retry_id = uuid();
        let mut first = true;
        let mut checked_route = None;
        let (reply, selected) = loop {
            // agent/request 在每次请求之前跑（0.12 的 prepareRequest 在重试的循环里），监听者可以在重试时换路由
            let Some(selected) = self.request_config(step, &proposal).await else {
                if input.is_some() {
                    // 第一步认领的是开轮时取的输入（见 run 的认领）
                    self.session.return_claimed(claimed, step == 1)?;
                }
                return Ok(StepOutcome::Done(Ending::Aborted));
            };
            let mut pending = input.take();
            if model_notice && let Ok(selected) = &selected {
                let notice = model_switch_notice(
                    &self.session.state.lock().unwrap().events,
                    &selected.route.provider,
                    &selected.route.model.id,
                );
                if let Some(notice) = notice {
                    pending.get_or_insert_default().push(notice);
                }
            }
            // 输入总是记下（界面等认领的消息出现才认为这一轮开始了），路由不可用时这一步随即结束
            if !self.record_input(step, &system, pending)? {
                if *self.cancel.borrow() {
                    if first {
                        self.session.return_claimed(claimed, step == 1)?;
                    }
                    return Ok(StepOutcome::Done(Ending::Aborted));
                }
                crate::goal::round_refused(self.engine, self.session, &claimed);
                return Ok(StepOutcome::Done(Ending::Blocked));
            }
            let selected = match selected {
                Ok(selected) => selected,
                Err(ending) => return Ok(StepOutcome::Done(ending)),
            };
            // 同一额度范围的其他执行可能在配置解析、重试退避期间失败。保留已认领的输入，不再发新的请求。
            if *self.cancel.borrow() {
                return Ok(StepOutcome::Done(Ending::Aborted));
            }
            if crate::wake::quota_blocked(self.session) {
                return Ok(StepOutcome::Done(Ending::failed_with("QUOTA", "QUOTA")));
            }
            // 只有这一步的第一次请求按结论开新的系列，重试沿用（同 0.12 的 firstAttempt）
            self.request_header(&selected, first && starts_series)?;
            // 重试时插件可以改路由。新窗口重新计量，同路由退避或溢出重发不重复触发压力摘要。
            let key = (
                selected.route.provider.clone(),
                selected.route.model.id.clone(),
                selected.route.model.context_window,
                selected.max_tokens,
            );
            if checked_route.as_ref() != Some(&key) {
                checked_route = Some(key);
                let generation =
                    compaction::content_generation(&self.session.state.lock().unwrap().events);
                compaction::before_send(
                    self.engine,
                    self.session,
                    self.turn,
                    selected.max_tokens,
                    &mut self.cancel,
                )
                .await;
                // 摘要或修剪已改变请求系列。复查工作区基线、运行环境和缓存系列，不能拿旧上下文继续。
                if generation
                    != compaction::content_generation(&self.session.state.lock().unwrap().events)
                {
                    if let Err(ending) = self.restore_context(step, &system).await? {
                        return Ok(StepOutcome::Done(ending));
                    }
                    self.request_header(&selected, false)?;
                }
            }
            first = false;
            let error = match self.attempt(step, &selected).await? {
                Attempt::Replied(reply) => break (reply, selected),
                Attempt::Cancelled => return Ok(StepOutcome::Done(Ending::Aborted)),
                Attempt::Steered => return Ok(StepOutcome::Continue),
                Attempt::Failed(error) => error,
            };
            // 同组回报先到时保留本次在途请求的实际错误，不再压缩、退避或把同一次共享阻塞广播回去。
            if crate::wake::quota_blocked(self.session) {
                return Ok(StepOutcome::Done(Ending::failed(
                    &error,
                    &selected.route.provider,
                )));
            }
            // 明确的额度错误不进入插件重试或退避。先持久化阻塞，避免等待错误监听者期间的回报又触发一轮。
            if crate::wake::quota(
                error.code_str(),
                error
                    .provider
                    .as_deref()
                    .and_then(|details| details.code.as_deref()),
            ) {
                if let Some(epoch) = crate::wake::block_quota(self.session)? {
                    crate::subagent::share_quota(self.engine, self.session, &selected.route, epoch);
                }
                return Ok(StepOutcome::Done(Ending::failed(
                    &error,
                    &selected.route.provider,
                )));
            }
            // 图片超过路由的预算：卸载最早的几张后重建再发（0.12 的 `compaction-image-offload` 在 agent/request-error 给出 retry，
            // 不记重试事件）；没有能卸载的就照原样失败
            if let ErrorCode::ImageOffloadRequired(count) = error.code {
                let events = self.session.model_events();
                if let Some(offload) =
                    context::offload_oldest_images(&events, context::surface(&events), count)
                {
                    self.session.record_one(offload)?;
                    continue;
                }
            }
            // 超出上下文窗口：压缩后表层前进了就重发（不记重试事件，同 0.12 的 agent/request-error 给出 retry）
            if error.code == ErrorCode::ContextWindowExceeded
                && self.overflow_retries < compaction::MAX_OVERFLOW_RETRIES
                && !*self.cancel.borrow()
            {
                let engine = self.engine;
                let session = self.session;
                let estimate = || {
                    crate::meter::measure_routed(
                        &session.model_events(),
                        engine.ctx.get(ATTACHMENTS).as_deref(),
                        &engine.routes,
                    )
                    .total_tokens
                };
                let previous = estimate();
                if compaction::recover_overflow(
                    self.engine,
                    self.session,
                    self.turn,
                    selected.max_tokens,
                    &mut self.cancel,
                )
                .await
                {
                    if let Err(ending) = self.restore_context(step, &system).await? {
                        return Ok(StepOutcome::Done(ending));
                    }
                    let model = &selected.route.model;
                    let reserve = selected
                        .max_tokens
                        .or(model.reserve_output.then_some(model.max_output_tokens))
                        .unwrap_or(0);
                    let budget = u64::from(model.context_window.saturating_sub(reserve));
                    let after = estimate();
                    if after >= budget && budget > 0 {
                        compaction::release_remaining_space(
                            engine,
                            session,
                            after - budget + 1,
                            &mut self.cancel,
                        )
                        .await;
                    }
                    // 服务端实测与本地估算可能不同；有净收益才尝试一次，仍放不下时保留服务端错误。
                    if estimate() < previous {
                        self.overflow_retries += 1;
                        continue;
                    }
                }
                if *self.cancel.borrow() {
                    return Ok(StepOutcome::Done(Ending::Aborted));
                }
            }
            // 监听者接手：立即再请求一次，退避由它自己等，不记重试事件、不占内置重试的次数（同 0.12 的 agent/request-error 给出 retry）
            match self
                .request_error(step, &selected.route.provider, &error)
                .await
            {
                None => return Ok(StepOutcome::Done(Ending::Aborted)),
                Some(Some(RequestErrorAction::Retry)) => continue,
                Some(None) => {}
            }
            let policy = &selected.route.extras.retry_policy;
            let Some(delay_ms) = retry_delay(policy, &error, retried) else {
                return Ok(StepOutcome::Done(Ending::failed(
                    &error,
                    &selected.route.provider,
                )));
            };
            retried += 1;
            self.session.record_one(Event::new(
                "llm/retry",
                json!({
                    "retryId": retry_id,
                    "turn": self.turn,
                    "step": step,
                    "provider": selected.route.provider,
                    "mode": "normal",
                    "policyKey": ftai_llm::retry_policy_key(policy),
                    "retry": retried,
                    "maxRetries": policy.max_retries,
                    "delayMs": delay_ms,
                    "failure": failure_json(&error.message, error.code_str(), error.status, Some(&selected.route.provider), error.provider.as_deref().and_then(|details| details.code.as_deref())),
                }),
            ))?;
            // 等待可以取消；等完先记 llm/retry-started，再按日志重建上下文请求一次
            let wait = tokio::time::sleep(Duration::from_secs_f64(delay_ms / 1000.0));
            if or_cancelled(&mut self.cancel, wait).await.is_none() {
                return Ok(StepOutcome::Done(Ending::Aborted));
            }
            self.session.record_one(Event::new(
                "llm/retry-started",
                json!({ "retryId": retry_id, "turn": self.turn, "step": step, "retry": retried }),
            ))?;
        };

        self.overflow_retries = 0;

        // 到了输出上限时不执行工具调用，这一轮就此结束（同 0.12）
        if reply.finish == Some(FinishReason::MaxTokens) {
            return Ok(StepOutcome::Done(Ending::MaxTokens));
        }
        let calls = reply.tool_calls();
        if calls.is_empty() {
            return Ok(StepOutcome::Done(Ending::Completed));
        }
        // 按并发方式分组执行（0.12 的 `agent-loop` 的 executeToolCalls）：相邻的并发安全调用一起跑，其余一个一个来
        let model = ModelRef {
            provider: selected.route.provider.clone(),
            model: selected.route.model.id.clone(),
        };
        let safe = self.concurrency_safe(&calls).await;
        self.concluded = false;
        let mut next = 0;
        while next < calls.len() {
            let end = if safe[next] {
                next + safe[next..].iter().take_while(|safe| **safe).count()
            } else {
                next + 1
            };
            if !self.run_group(step, &model, &calls[next..end]).await? {
                // 取消：后面的组没开始，各补一对调用与派发前取消的结果
                for call in &calls[end..] {
                    let call_seq = self.record_call(step, call)?;
                    self.record_result(step, &call.0, call_seq, ToolResult::aborted(false))?;
                }
                return Ok(StepOutcome::Done(Ending::Aborted));
            }
            next = end;
        }
        // 这一批都记下之后才结束（同 0.12 的 executeToolCalls：标记不跳过后面的组）；插话照常让这一轮再走一步
        Ok(if self.concluded {
            StepOutcome::Done(Ending::Completed)
        } else {
            StepOutcome::Continue
        })
    }

    /// 请求一次模型并落盘它的结局：成功记 `assistant/message`；失败（含取不到凭据）记 `assistant/attempt`；取消时流出来的
    /// 正文与推理记成 `interrupted` 的回复，什么都没流出来记 `assistant/attempt`（同 0.12 的 AssistantStreamAttempt 收尾）。
    async fn attempt(&mut self, step: u64, selected: &Selected) -> anyhow::Result<Attempt> {
        let mut live = LiveAttempt::new(self.engine, self.session, self.turn, step);
        // 通知界面开始不放进下面可取消的一段：对插件公开的帧顺序要求 start 先于 end，放进去的话一进来就已取消时 start
        // 会被跳过、只剩收尾发的 end。现有的监听者（TS 插件的桥接、远程控制）都立即返回，这里不会久等；监听者若卡住，
        // 这里与收尾发 end 一样会等它，打断 start 也救不了这一轮
        live.start().await;
        let mut chunks = Chunks::new(selected.route.model.api);
        let engine = self.engine;
        let session = self.session;
        // 这次请求期间用户插话就让流式输出打住（见 用户插话）；先登记，准备期间来的插话也算，请求不再发出
        let steered = session.steered.notified();
        tokio::pin!(steered);
        steered.as_mut().enable();
        // 压缩和 start 回调期间来的插话不会留下通知。先注册再查队列，避免先把过时指令发给模型。
        let has_steer = session
            .state
            .lock()
            .unwrap()
            .inbox
            .list(Target::NextStep)
            .iter()
            .any(|message| {
                message["source"]["kind"] == "user" && message["source"]["rpcId"].is_string()
            });
        if has_steer {
            live.settle("assistant/attempt", json!({"turn":self.turn,"step":step}))
                .await?;
            return Ok(if *self.cancel.borrow() {
                Attempt::Cancelled
            } else {
                Attempt::Steered
            });
        }
        let attachments = engine.ctx.get(ATTACHMENTS);
        let images = selected.route.model.images;
        let adapter = selected.route.extras.adapter.is_some();
        // 插件的消息投影与组装上下文（读附件、压缩图片，要排队等阻塞线程）都可能久等，放在同一段里都能被停止打断，
        // 卡在其中任何一处时停止照样生效，这一轮不会一直结束不了。被打断时这次请求不发，与等模型时取消、什么都没流出来
        // 一样记 assistant/attempt
        let prepared = or_cancelled(&mut self.cancel, async {
            // 插件的消息投影先追上日志：等不到它的结论时这次请求不发，不按原文发给模型
            let projected = engine.project_messages(session).await;
            let events = session.model_events();
            // 附件读不出来、图片超过预算时不发请求，同 0.12 适配器在转换时失败：记 assistant/attempt，交给请求失败的处理。
            // 自带流式实现的路由不用协议层的上下文，图片由它自己读
            let built = match projected {
                Err(failure) => Err(failure.into()),
                Ok(()) if adapter => Ok(Default::default()),
                Ok(()) => {
                    let projection = Projection {
                        attachments: attachments.as_deref(),
                        images,
                    };
                    context::build(&events, projection).await
                }
            };
            (events, built)
        })
        .await;
        let Some((events, built)) = prepared else {
            live.settle(
                "assistant/attempt",
                json!({ "turn": self.turn, "step": step }),
            )
            .await?;
            return Ok(Attempt::Cancelled);
        };
        let generator = self.engine.generator();
        let mut built = match built {
            Ok(built) => built,
            Err(error) => {
                publish_failure(&mut live, &mut chunks, &error).await;
                live.settle(
                    "assistant/attempt",
                    json!({ "turn": self.turn, "step": step }),
                )
                .await?;
                return Ok(Attempt::Failed(error));
            }
        };
        built.tools = self
            .tools
            .iter()
            .map(|tool| {
                ToolSpec::new(
                    &tool.schema.name,
                    &tool.schema.description,
                    &tool.schema.parameters,
                )
            })
            .collect();
        let request = Request {
            provider: selected.route.provider.clone(),
            model: selected.route.model.clone(),
            context: built,
            reasoning_effort: selected.effort.clone(),
            max_output_tokens: selected.max_tokens,
            session_id: Some(self.session.id.clone()),
            temperature: None,
            stop: Vec::new(),
        };
        // 有 `llm/stream` 的监听者或路由自带流式实现时走 StreamChunk 的路径，写进会话的是它们给出的结果；否则照旧，不多出任何跨进程往返
        let errors = ErrorSlot::default();
        let intercepted = !selected.route.is_subscription() && (adapter || generator.listened());
        // 流里的失败已经作为 chunk 发给观察者了，不再补一遍
        let mut failure_published = false;
        let failure_published_ref = &mut failure_published;
        let mut reply = Reply::default();
        // 出网客户端每次请求现取（按设置页的代理）；代理插件不在时用宿主自建的
        let route = &selected.route;
        let reply_ref = &mut reply;
        let live_ref = &mut live;
        let chunks_ref = &mut chunks;
        let streaming = async {
            if intercepted {
                let call = AgentCall {
                    route: selected.route.clone(),
                    request: request.clone(),
                    messages: context::request_messages(&events, context::surface(&events)),
                    errors: errors.clone(),
                };
                if session.cancel_requested() {
                    return Ok(false);
                }
                if crate::wake::quota_blocked(session) {
                    return Err(LlmError::unrecoverable(ErrorCode::Quota, "QUOTA"));
                }
                tracing::debug!(
                    session = session.id,
                    turn = self.turn,
                    step,
                    "dispatching model stream"
                );
                let mut stream = generator.agent_chunks(call);
                let mut assembling = ChunkReply::new(errors);
                while let Some(chunk) = stream.next().await {
                    let ended = assembling.push(reply_ref, &chunk);
                    live_ref.chunk(chunk).await;
                    if let Some(ended) = ended {
                        *failure_published_ref = ended.is_err();
                        return ended.map(|()| true);
                    }
                }
                return Ok::<bool, LlmError>(true);
            }
            // 取不到凭据时 0.12 的适配器直接抛出，不经重试
            let credentials = route
                .source
                .credentials(&route.provider, route.model.api)
                .await
                .map_err(|error| LlmError {
                    recoverable: false,
                    ..error
                })?;
            let reply = reply_ref;
            let http = route.client(|| {
                engine
                    .routes
                    .client()
                    .unwrap_or_else(|| engine.http.clone())
            })?;
            // 获取凭据期间可以收到停止；这里重新取得会话锁，等并发的停止写入和取消信号都完成再决定是否出站。
            if session.cancel_requested() {
                return Ok(false);
            }
            if crate::wake::quota_blocked(session) {
                return Err(LlmError::unrecoverable(ErrorCode::Quota, "QUOTA"));
            }
            tracing::debug!(
                session = session.id,
                turn = self.turn,
                step,
                "dispatching model request"
            );
            let mut stream = route
                .stream(&engine.routes, &http, &credentials, &request)
                .await?;
            while let Some(event) = stream.next().await {
                let event = event?;
                let mut out = Vec::new();
                chunks_ref.event(event.clone(), &mut out);
                reply.apply(event);
                for chunk in out {
                    live_ref.chunk(chunk).await;
                }
            }
            Ok::<bool, LlmError>(true)
        };
        let streamed = or_cancelled(&mut self.cancel, async {
            tokio::select! {
                // 先看插话：准备期间已经来了插话时，请求不再发出
                biased;
                () = &mut steered => None,
                result = streaming => Some(result),
            }
        })
        .await;
        // 取消与插话都让流在半路打住，收尾相同：流出来的正文与推理记成中断的回复
        let (streamed, steered) = match streamed {
            Some(Some(Ok(false))) | None => (None, false),
            Some(Some(result)) => (Some(result.map(|_| ())), false),
            Some(None) => (None, true),
        };
        match streamed {
            Some(Ok(())) => {
                // 非 max_tokens 结束却没有任何可见正文或工具调用（例如仅输出推理块后异常停止，
                // 且来自自定义适配器或 `llm/stream` 拦截路径）：按可重试的空回复落盘 attempt 并触发重试。
                if reply.finish != Some(FinishReason::MaxTokens) && !reply.has_visible_output() {
                    let error = LlmError::new(
                        ErrorCode::EmptyResponse,
                        "empty response (no visible output or tool calls)",
                    );
                    if !failure_published {
                        publish_failure(&mut live, &mut chunks, &error).await;
                    }
                    live.settle(
                        "assistant/attempt",
                        json!({ "turn": self.turn, "step": step }),
                    )
                    .await?;
                    return Ok(Attempt::Failed(error));
                }
                let mut source = json!({ "kind": "model", "provider": selected.route.provider, "model": selected.route.model.id });
                if let Some(state) = reply.logged_replay_state(
                    selected.route.model.api.as_str(),
                    &selected.route.provider,
                    &selected.route.model.id,
                ) {
                    source["replayState"] = state;
                }
                let mut data = json!({
                    "turn": self.turn,
                    "step": step,
                    "message": {
                        "role": "assistant",
                        "content": reply.content(),
                        "source": source,
                        "id": uuid(),
                    },
                });
                if let Some(usage) = &reply.usage {
                    data["usage"] = usage_json(usage);
                }
                // 使用组装这次请求时的投影快照，不能把等待过程中才出现的结果也标为已交付。
                let receipt = if matches!(
                    reply.finish,
                    Some(FinishReason::Stop | FinishReason::ToolCalls)
                ) && reply.has_visible_output()
                    && !self.session.cancel_requested()
                {
                    compaction::delivery::receipt(&events)
                } else {
                    None
                };
                live.settle_with_receipt("assistant/message", data, receipt)
                    .await?;
                Ok(Attempt::Replied(reply))
            }
            Some(Err(error)) => {
                if !failure_published {
                    publish_failure(&mut live, &mut chunks, &error).await;
                }
                live.settle(
                    "assistant/attempt",
                    json!({ "turn": self.turn, "step": step }),
                )
                .await?;
                Ok(Attempt::Failed(error))
            }
            None => {
                let content = reply.interrupted_content();
                if content.is_empty() {
                    live.settle(
                        "assistant/attempt",
                        json!({ "turn": self.turn, "step": step }),
                    )
                    .await?;
                } else {
                    // 中断的回复没有重放状态（流没有走到结束），续聊时按外来回复处理
                    let mut data = json!({
                        "turn": self.turn,
                        "step": step,
                        "message": {
                            "role": "assistant",
                            "content": content,
                            "source": { "kind": "model", "provider": selected.route.provider, "model": selected.route.model.id },
                            "id": uuid(),
                        },
                        "interrupted": true,
                    });
                    if let Some(usage) = &reply.usage {
                        data["usage"] = usage_json(usage);
                    }
                    live.settle("assistant/message", data).await?;
                }
                Ok(if steered {
                    Attempt::Steered
                } else {
                    Attempt::Cancelled
                })
            }
        }
    }

    /// 每个调用能不能与相邻的同类调用一起跑（0.12 的 executionMode）：执行者声明并发安全才行，不认识的工具独占。要按参数问
    /// 插件的工具在这里一起问完，这一轮被取消时不再等（后面的派发也不会开始）。
    async fn concurrency_safe(&mut self, calls: &[(String, String, String)]) -> Vec<bool> {
        let asking = calls.iter().map(|(_, name, arguments)| {
            let tool = self.tools.iter().find(|tool| &tool.schema.name == name);
            match tool.map(|tool| (tool.executor.classify(arguments), tool)) {
                Some((Some(classifying), _)) => classifying,
                Some((None, tool)) => {
                    futures::future::ready(tool.executor.concurrency_safe(arguments)).boxed()
                }
                None => futures::future::ready(false).boxed(),
            }
        });
        let asking = futures::future::join_all(asking);
        or_cancelled(&mut self.cancel, asking)
            .await
            .unwrap_or_else(|| vec![false; calls.len()])
    }

    /// 一组调用（0.12 的 runGroup）：按模型给的顺序逐个记下调用、经过执行前的判定与审批再派发，最多同时跑
    /// [`MAX_PARALLEL_TOOL_CALLS`] 个。派发的执行放到单独的任务里，后面的调用等审批时前面的照常在跑；结果按顺序记下，
    /// 前面的还没好时后面好了的先等着。这一轮被取消时不再派发，在跑的不再等、记下执行者声明的取消结果，没开始的补上
    /// 派发前取消的结果。返回是否跑完（没有被取消）。
    async fn run_group(
        &mut self,
        step: u64,
        model: &ModelRef,
        group: &[(String, String, String)],
    ) -> anyhow::Result<bool> {
        let mut slots: Vec<Option<ToolResult>> = vec![None; group.len()];
        let mut call_seqs = Vec::with_capacity(group.len());
        // 已经开始的调用，结果定下来时要用；在跑的按下标记着，取消时依次问执行者以什么结束
        let mut calls: Vec<StartedCall> = Vec::with_capacity(group.len());
        let mut committed = 0;
        let mut running = tokio::task::JoinSet::new();
        let mut in_flight: BTreeSet<usize> = BTreeSet::new();
        let mut cancelled = *self.cancel.borrow();
        for (index, call) in group.iter().enumerate() {
            if cancelled {
                break;
            }
            // 池满时先等一个跑完
            while running.len() >= MAX_PARALLEL_TOOL_CALLS {
                let Some(joined) = or_cancelled(&mut self.cancel, running.join_next()).await else {
                    cancelled = true;
                    break;
                };
                let (done, result) = finished(joined);
                in_flight.remove(&done);
                slots[done] = Some(result);
                committed = self
                    .commit_ready(step, group, &calls, &call_seqs, &mut slots, committed)
                    .await?;
            }
            if cancelled {
                break;
            }
            call_seqs.push(self.record_call(step, call)?);
            let exec = self.execution(Some(model), None, call);
            self.present_call(&exec).await?;
            let executor = self.executor_of(&exec.name);
            let dispatch = self.prepare(&exec).await?;
            // 经过审批、拦截器之后重新核对，已取消的调用仍按原协议补齐配对的取消结果。
            let dispatch =
                if matches!(&dispatch, Dispatch::Run { .. }) && self.session.cancel_requested() {
                    Dispatch::Cancelled(ToolResult::aborted(false))
                } else {
                    dispatch
                };
            match dispatch {
                Dispatch::Run {
                    tool,
                    cwd,
                    escalation,
                } => {
                    calls.push(StartedCall {
                        exec: exec.clone(),
                        executor,
                        dispatched: true,
                        aborted: false,
                    });
                    let timeout = tool.executor.timeout();
                    // 执行期间登记着这次调用；任务结束或被取消丢掉时随守卫撤掉
                    let registered = self.engine.running(&exec, escalation);
                    let execution =
                        tool_hooks::dispatch(&self.engine.ctx, tool.executor, exec, cwd);
                    running.spawn(async move {
                        let _registered = registered;
                        (index, bounded(timeout, execution).await)
                    });
                    in_flight.insert(index);
                }
                Dispatch::Done(result) => {
                    calls.push(StartedCall {
                        exec,
                        executor,
                        dispatched: false,
                        aborted: false,
                    });
                    slots[index] = Some(result);
                }
                Dispatch::Cancelled(result) => {
                    calls.push(StartedCall {
                        exec,
                        executor,
                        dispatched: false,
                        aborted: true,
                    });
                    slots[index] = Some(result);
                    cancelled = true;
                }
            }
            committed = self
                .commit_ready(step, group, &calls, &call_seqs, &mut slots, committed)
                .await?;
            cancelled |= *self.cancel.borrow();
        }
        while !cancelled && !running.is_empty() {
            let Some(joined) = or_cancelled(&mut self.cancel, running.join_next()).await else {
                cancelled = true;
                break;
            };
            let (done, result) = finished(joined);
            in_flight.remove(&done);
            slots[done] = Some(result);
            committed = self
                .commit_ready(step, group, &calls, &call_seqs, &mut slots, committed)
                .await?;
        }
        if !cancelled {
            return Ok(true);
        }
        running.abort_all();
        // 等中止的任务真的被丢掉再记结果：执行中途的审批在丢掉时记下取消（crate::approval），要落在这次调用的结果之前、
        // 这一轮之内。丢掉在下一个等待点立刻发生，不会久等
        while running.join_next().await.is_some() {}
        for index in in_flight {
            calls[index].aborted = true;
            let result = calls[index]
                .executor
                .as_ref()
                .and_then(|executor| executor.aborted())
                .unwrap_or_else(|| ToolResult::aborted(true));
            slots[index] = Some(result);
        }
        let started = call_seqs.len();
        self.commit_ready(step, group, &calls, &call_seqs, &mut slots, committed)
            .await?;
        for call in &group[started..] {
            let call_seq = self.record_call(step, call)?;
            self.record_result(step, &call.0, call_seq, ToolResult::aborted(false))?;
        }
        Ok(false)
    }

    /// 一次调用的句柄。`root` 是嵌套调用的根调用（`ctx.tools.execute` 传来的），模型发起的调用没有。
    fn execution(
        &self,
        model: Option<&ModelRef>,
        root: Option<String>,
        (call_id, name, arguments): &(String, String, String),
    ) -> ToolExecution {
        ToolExecution {
            token: uuid(),
            call_id: call_id.clone(),
            root_call_id: root,
            name: name.clone(),
            arguments: arguments.clone(),
            agent: self.session.agent_ref(),
            model: model.cloned(),
        }
    }

    fn executor_of(&self, name: &str) -> Option<Arc<dyn ToolExecutor>> {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .map(|tool| tool.executor.clone())
    }

    /// 工具声明了待定视图时记下（工具卡片的标题在调用还没结束时就要有）。只影响显示，等不到就没有。
    async fn present_call(&mut self, exec: &ToolExecution) -> anyhow::Result<()> {
        let presenting = self
            .executor_of(&exec.name)
            .and_then(|executor| executor.present_call(&exec.arguments));
        if let Some(presenting) = presenting
            && let Some(view) = tool_hooks::view_of(&mut self.cancel, presenting).await
        {
            self.session
                .record_one(tool_hooks::call_view_event(&exec.call_id, view))?;
        }
        Ok(())
    }

    /// 工具声明了完成视图时记下，排在这次调用的 tool/result 之前。
    async fn present_result(
        &mut self,
        call: &StartedCall,
        result: &ToolResult,
    ) -> anyhow::Result<()> {
        let presenting = call
            .executor
            .as_ref()
            .and_then(|executor| executor.present_result(&call.exec.arguments, result));
        if let Some(presenting) = presenting
            && let Some(view) = tool_hooks::view_of(&mut self.cancel, presenting).await
        {
            self.session
                .record_one(tool_hooks::result_view_event(&call.exec.call_id, view))?;
        }
        Ok(())
    }

    /// 这次调用的结果定下来（0.12 的 finalize 与 finish，按模型给的顺序）：`tools/post-execute`（看的是完整结果，脱敏之后才存溢出
    /// 文件）、超长截短、`finalizeContent`，结算派发过的调用（同 0.12 在 `tools/result` 里追加的事件，先于这次调用的 tool/result），
    /// 最后通知 `tools/result`。没有监听者、工具没声明时结果原样往下走。
    async fn settle(
        &mut self,
        call: &StartedCall,
        result: ToolResult,
    ) -> anyhow::Result<ToolResult> {
        let ctx = self.engine.ctx.clone();
        let result = if call.aborted {
            result
        } else {
            let registry = self.engine.registry.clone();
            tool_hooks::post_execute(&ctx, &registry, &mut self.cancel, &call.exec, result).await
        };
        let result = match (call.dispatched, ctx.get(SPILL)) {
            (true, Some(store)) => {
                spill::bound(&store, &self.session.id, &call.exec.name, result).await
            }
            _ => result,
        };
        let result = match &call.executor {
            Some(executor) => {
                tool_hooks::finalize_content(&ctx, &mut self.cancel, executor, &call.exec, result)
                    .await
            }
            None => result,
        };
        if call.dispatched
            && let Some(executor) = &call.executor
        {
            let events = executor.settled(&call.exec, &result);
            if !events.is_empty() {
                self.session.record(events)?;
            }
        }
        if ctx.listened::<ToolsResult>() {
            ctx.emit::<ToolsResult>(ToolSettled {
                exec: call.exec.clone(),
                result: result.data(),
            })
            .await;
        }
        Ok(result)
    }

    /// 按顺序记下已经有结果的调用，返回记到了哪里。
    async fn commit_ready(
        &mut self,
        step: u64,
        group: &[(String, String, String)],
        calls: &[StartedCall],
        call_seqs: &[u64],
        slots: &mut [Option<ToolResult>],
        mut committed: usize,
    ) -> anyhow::Result<usize> {
        while committed < call_seqs.len() {
            let Some(result) = slots[committed].take() else {
                break;
            };
            let result = self.settle(&calls[committed], result).await?;
            self.present_result(&calls[committed], &result).await?;
            self.concluded |= result.concludes_turn && !result.is_error;
            self.record_result(step, &group[committed].0, call_seqs[committed], result)?;
            committed += 1;
        }
        Ok(committed)
    }

    fn record_call(
        &self,
        step: u64,
        (call_id, name, arguments): &(String, String, String),
    ) -> anyhow::Result<u64> {
        Ok(self
            .session
            .record_one(Event::new(
                "tool/call",
                json!({ "turn": self.turn, "step": step, "callId": call_id, "name": name, "arguments": arguments }),
            ))?
            .seq)
    }

    /// 派发之前（0.12 的 `tools` 的 prepare）：先经 `tools/pre-execute`，ask 再请用户审批，最后过只能拒绝的关口。放行时交回工具，交给
    /// 注册它的执行者（核心插件或 TS 插件进程）。
    ///
    /// 默认结论先过文件工具的围栏（crate::sandbox::fence，越界的拒绝），再看工具要不要审批；监听者经下游看到它，TS 插件
    /// 只能改严。「替我审批」的会话里，判定为 ask 的与参数里申请了严格更宽模式的调用在这里送审一次，结论就是最终结果；
    /// 放行了提权的，工具体内为它申请时直接批准。
    async fn prepare(&mut self, exec: &ToolExecution) -> anyhow::Result<Dispatch> {
        let name = &exec.name;
        let arguments = &exec.arguments;
        let Some(tool) = self
            .tools
            .iter()
            .find(|tool| &tool.schema.name == name)
            .cloned()
        else {
            // 还没加载的被延迟工具：不执行；这次调用已记下，下一步它就在工具里（见 crate::deferred）
            if self.deferred.iter().any(|tool| &tool.schema.name == name) {
                return Ok(Dispatch::Done(crate::deferred::not_loaded(name)));
            }
            return Ok(Dispatch::Done(ToolResult {
                is_error: true,
                error: Some(ToolErrorInfo::new("UnknownToolError", "UNKNOWN_TOOL")),
                ..ToolResult::ok(format!("Unknown tool: {name}"))
            }));
        };
        // 拦截点所在的插件进程不在：不能趁它重启的空档放行（见 ToolRegistry::hold_hooks）
        if self.engine.registry.held_hooks().dispatch {
            return Ok(Dispatch::Done(ToolResult::dispatch_held()));
        }
        // 上游模型或网关偶发截断工具参数 JSON：在围栏、审批与工具派发之前直接返回明确的 JSON 语法错误，
        // 避免把截断参数误报为 `"arguments" must be an object` 或为残缺调用弹出审批。
        if let Err(error) = crate::args::parse_json(arguments) {
            return Ok(Dispatch::Done(ToolResult::failed(
                &format!(
                    "invalid arguments: malformed JSON ({error}). Retry the tool call with complete, valid JSON arguments."
                ),
                "ToolArgsError",
                "INVALID_ARGS",
            )));
        }
        // 前面的调用可能换了目录（working_directory），每次派发现取；围栏与执行用同一个
        let cwd = self.engine.working_directory(self.session);
        let permissions = self
            .engine
            .permissions(&self.session.id)?
            .ok_or_else(|| anyhow::anyhow!("session {} is not open", self.session.id))?;
        let needs_approval = tool.needs_approval;
        // 围栏判的是将要执行的这份参数，不是监听者往下传的（改过参数再传下来也绕不过）
        let fenced = (
            exec.name.clone(),
            exec.arguments.clone(),
            permissions.sandbox(),
            cwd.clone(),
            self.engine.sandbox_homes.clone(),
            permissions.escalation_available(),
        );
        let decision =
            self.engine
                .ctx
                .waterfall::<ToolsPreExecute, _, _>(exec.clone(), move |_| {
                    let (name, arguments, policy, cwd, homes, escalation_available) =
                        fenced.clone();
                    async move {
                        let fenced = fence::decision_for(
                            &name,
                            &arguments,
                            &policy,
                            &cwd,
                            &homes,
                            escalation_available,
                        );
                        match fenced.await {
                            Some(denied) => denied,
                            // 工具本身要求审批：插件可以用 `allow` 代答
                            None if needs_approval => PreToolDecision::answerable_ask(),
                            None => PreToolDecision::Allow,
                        }
                    }
                });
        let Some(decision) = or_cancelled(&mut self.cancel, decision).await else {
            return Ok(Dispatch::Cancelled(ToolResult::aborted(false)));
        };
        // 「替我审批」时参数里严格更宽的提权申请（成对校验不过的交给工具报错，不送审）
        let guardian = permissions.preset == GUARDIAN_PRESET;
        let escalation = sandbox::escalation_of(&crate::args::parse(arguments))
            .ok()
            .flatten()
            .filter(|escalation| guardian && sandbox::is_wider(escalation.mode, permissions.mode));
        let asked = match decision {
            PreToolDecision::Allow => None,
            // 监听者取消的只是这一个调用，这一轮照常继续（同 0.12 的 `tools` 的 prepareExecution）
            PreToolDecision::Cancel => return Ok(Dispatch::Done(ToolResult::aborted(false))),
            // 拒绝同 0.12 的 `tools`：`Error: <reason>`，监听者给了错误名与错误码才带
            PreToolDecision::Deny { reason, info } => {
                return Ok(Dispatch::Done(ToolResult {
                    error: info,
                    ..ToolResult::error(&reason)
                }));
            }
            PreToolDecision::Ask {
                reason,
                display_reason,
                approved_by,
                suggested_by,
                ..
            } => Some((reason, display_reason, approved_by, suggested_by)),
        };
        if guardian && (asked.is_some() || escalation.is_some()) {
            let review = Review {
                mode: permissions.mode,
                escalation: escalation.clone(),
                reason: asked.and_then(|(reason, ..)| reason),
            };
            if let Some(result) = self.review(exec, review).await {
                return Ok(result);
            }
        } else if let Some((reason, display_reason, approved_by, suggested_by)) = asked
            && let Some(result) = self
                .approve(exec, reason, display_reason, approved_by, suggested_by)
                .await?
        {
            return Ok(result);
        }
        if let Some(result) = self.guarded(exec).await {
            return Ok(result);
        }
        Ok(Dispatch::Run {
            tool,
            cwd,
            escalation: escalation.is_some(),
        })
    }

    /// 只能拒绝的关口（0.12 的 `guardReason`）：排在全部 `tools/pre-execute` 与审批之后，没有放行这个结论，所以谁先谁后都翻不了案。
    /// 超时或插件进程不在时按拒绝。全部通过时返回 None。
    async fn guarded(&mut self, exec: &ToolExecution) -> Option<Dispatch> {
        for guard in self.engine.registry.guards(&self.session.id) {
            let checking = tokio::time::timeout(GUARD_TIMEOUT, (guard.check)(exec.clone()));
            let Some(checked) = or_cancelled(&mut self.cancel, checking).await else {
                return Some(Dispatch::Cancelled(ToolResult::aborted(false)));
            };
            let failure = match checked {
                Ok(Ok(None)) => continue,
                Ok(Ok(Some(reason))) => {
                    return Some(Dispatch::Done(ToolResult::error(&reason)));
                }
                Ok(Err(error)) => format!("tool guard failed: {error:#}"),
                Err(_) => "tool guard timed out".to_owned(),
            };
            tracing::warn!(
                tool = exec.name,
                fail_closed = guard.fail_closed,
                "{failure}"
            );
            // 失败当它没表态，声明了失败即拒绝的才拒绝
            if guard.fail_closed {
                return Some(Dispatch::Done(ToolResult::guard_failed()));
            }
        }
        None
    }

    /// 「替我审批」的会话交给审查者，结论就是最终结果、不弹用户卡，不记 asked/decided（同 0.12 的 Guardian 在 pre-execute
    /// 里改判）；没有审查者时拒绝。放行时返回 None，否则返回这次调用的结局。
    async fn review(&mut self, exec: &ToolExecution, review: Review) -> Option<Dispatch> {
        let decision = match self.engine.approvals.reviewer() {
            None => ReviewDecision::Deny {
                reason: REVIEWER_UNAVAILABLE.into(),
                info: Some(ToolErrorInfo::new("guardian", REVIEWER_UNAVAILABLE_CODE)),
            },
            Some(reviewer) => {
                let review = reviewer.review(exec.clone(), review);
                match or_cancelled(&mut self.cancel, review).await {
                    Some(decision) => decision,
                    None => return Some(Dispatch::Cancelled(ToolResult::aborted(false))),
                }
            }
        };
        match decision {
            ReviewDecision::Allow => None,
            ReviewDecision::Deny { reason, info } => Some(Dispatch::Done(ToolResult {
                error: info,
                ..ToolResult::error(&reason)
            })),
            ReviewDecision::Cancel => Some(Dispatch::Done(ToolResult::aborted(false))),
        }
    }

    /// 执行前判定要审批的调用向用户申请（crate::approval，记 asked/decided）。批准时返回 None；不批准时返回这次调用的结局，
    /// 原文同 0.12 的 `tools` 的 serviceAsk：拒绝、关掉卡片、没有应答方各一句，不带错误名与错误码；这一轮被取消时按派发前取消。
    /// `approved_by` 是在 `tools/pre-execute` 里代答了这次询问的插件：不弹卡，审批策略照样生效。`suggested_by` 是想代答、
    /// 但没有授权的插件：照常弹卡，卡上写明它的建议。
    async fn approve(
        &mut self,
        exec: &ToolExecution,
        reason: Option<String>,
        display_reason: Option<Value>,
        approved_by: Option<String>,
        suggested_by: Option<String>,
    ) -> anyhow::Result<Option<Dispatch>> {
        let name = &exec.name;
        let decision = self
            .engine
            .request_approval(ApprovalRequest {
                session_id: self.session.id.clone(),
                tool_name: name.clone(),
                call_id: Some(exec.call_id.clone()),
                arguments: Some(exec.arguments.clone()),
                reason,
                display_reason,
                approved_by,
                suggested_by,
                explicit_user_consent: false,
            })
            .await?;
        let denied = match decision.outcome {
            Outcome::AllowedOnce => return Ok(None),
            Outcome::Cancelled if *self.cancel.borrow() => {
                return Ok(Some(Dispatch::Cancelled(ToolResult::aborted(false))));
            }
            // 与沙箱提权拒绝和 approval:policy 保持一致：明确告知模型不要重试或绕过用户拒绝的工具调用。
            Outcome::Rejected if decision.by_user => {
                format!("the user rejected tool \"{name}\". Do not retry it or work around it.")
            }
            // 策略、审查者或插件的拒绝：不是用户拒绝的不能说是用户
            Outcome::Rejected => format!("approval for tool \"{name}\" was rejected"),
            Outcome::Cancelled => format!("approval for tool \"{name}\" was cancelled"),
            Outcome::Unavailable => {
                format!("tool \"{name}\" requires approval, but no approval channel is available")
            }
        };
        Ok(Some(Dispatch::Done(ToolResult::error(&denied))))
    }

    fn record_result(
        &self,
        step: u64,
        call_id: &str,
        call_seq: u64,
        result: ToolResult,
    ) -> anyhow::Result<()> {
        let mut message = json!({
            "role": "tool",
            "source": { "kind": "tool", "callId": call_id },
            "toolCallId": call_id,
            "content": result.content,
            "isError": result.is_error,
            "id": uuid(),
        });
        let mut data = json!({ "turn": self.turn, "step": step });
        if let Some(error) = result.error {
            data["error"] = json!({ "name": error.name, "code": error.code });
        }
        if let Some(meta) = result.meta {
            data["meta"] = meta;
        }
        data["message"] = std::mem::take(&mut message);
        self.session
            .record_one(Event::surface("tool/result", data).citing(vec![call_seq]))?;
        // 结果附带的上下文在结果之后排进插话（同 0.12 收下结果时 splice 进 next-step）
        if !result.contexts.is_empty() {
            self.session
                .splice(Target::NextStep, usize::MAX, 0, result.contexts, false)?;
        }
        Ok(())
    }
}

enum StepOutcome {
    Continue,
    Done(Ending),
}

/// 一次模型请求的结局。
enum Attempt {
    Replied(Reply),
    Failed(LlmError),
    Cancelled,
    /// 用户插话打断了流式输出：已流出的部分记成中断的回复，这一步就此结束，下一步带上插话。
    Steered,
}

/// 同时在跑的工具调用最多几个（0.12 的 `agent-loop` 的 `maxParallelToolCalls` 默认值）。
const MAX_PARALLEL_TOOL_CALLS: usize = 10;

/// 等只能拒绝的关口的上限，超时按拒绝（同拦截类的扩展点）。
const GUARD_TIMEOUT: Duration = Duration::from_secs(60);

/// 派发之前的结论：交给执行者（带着执行用的工作目录，与审查者是否放行了这次调用的提权），已经有结果（未知工具、拒绝、
/// 监听者取消、用户没批准），或这一轮被取消（带上这个调用要记的派发前取消的结果）。
enum Dispatch {
    Run {
        tool: Tool,
        cwd: PathBuf,
        escalation: bool,
    },
    Done(ToolResult),
    Cancelled(ToolResult),
}

/// 一组里已经开始的一次调用。
struct StartedCall {
    exec: ToolExecution,
    /// 注册它的执行者；未知工具没有。
    executor: Option<Arc<dyn ToolExecutor>>,
    dispatched: bool,
    /// 结果是取消时宿主给的固定文本，`tools/post-execute` 不用再看。
    aborted: bool,
}

/// 声明了时限的到时丢掉、记作超时（0.12 的 `tool-call-timeout-policy`）。时限把 `tools/execute` 的包装者也算在内。
async fn bounded(limit: Option<Duration>, execution: BoxFuture<'static, ToolResult>) -> ToolResult {
    match limit {
        Some(limit) => tokio::time::timeout(limit, execution)
            .await
            .unwrap_or_else(|_| ToolResult::timed_out(limit)),
        None => execution.await,
    }
}

/// 跑完的一个执行。执行者自己 panic 时照旧往上抛（同在这一轮的任务里直接执行）。
fn finished(
    joined: Option<Result<(usize, ToolResult), tokio::task::JoinError>>,
) -> (usize, ToolResult) {
    match joined.expect("a running tool execution was awaited") {
        Ok(done) => done,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

impl ToolResult {
    /// 取消的结果（0.12 的 `tools` 的 toolAbortedResult 与 toolAbortedBeforeDispatchResult）。
    pub(crate) fn aborted(body_started: bool) -> ToolResult {
        if body_started {
            ToolResult::failed("tool call aborted", "AbortError", "ABORTED")
        } else {
            ToolResult::failed(
                "tool call aborted before dispatch",
                "AbortError",
                "ABORTED_BEFORE_DISPATCH",
            )
        }
    }

    /// 超时的结果（0.12 的 `tool-call-timeout-policy` 的 toolTimeoutResult）。
    fn timed_out(limit: Duration) -> ToolResult {
        ToolResult::failed(
            &format!("tool call timed out after {}ms", limit.as_millis()),
            "ToolTimeoutError",
            "TOOL_TIMEOUT",
        )
    }
}

/// 一次发送（0.12 会话服务的 prompt）：对齐界面给的设置，把消息排进队列并唤醒驱动。同一个请求 id 已经在队列或
/// 日志里时什么也不做（界面重发）。
pub async fn prompt(engine: &Arc<Engine>, prompt: Prompt) -> anyhow::Result<()> {
    prompt_from(engine, prompt, false).await
}

pub(crate) async fn prompt_from(
    engine: &Arc<Engine>,
    prompt: Prompt,
    desktop: bool,
) -> anyhow::Result<()> {
    // 快照在进入异步的建会话、附件准入之前取得；不能在准备期间切到另一个账号。
    let mut subscription = prompt
        .setup
        .as_ref()
        .filter(|_| desktop)
        .and_then(|setup| engine.routes.subscription(&setup.provider, &setup.model))
        .map(Arc::new);
    let cwd = prompt.setup.as_ref().and_then(|setup| setup.cwd.as_deref());
    // 新会话在这里交出之前发 agent/created：被拒绝时输入还没排进队列，原样退回
    let session = engine.create(&prompt.session_id, cwd).await?;
    ensure_ordinary(&session)?;
    // 预设不在了（插件停用、卸载）的会话能看，不能接着对话
    engine.presets.ensure_available(&session)?;
    engine.open_for_writing(&session)?;
    let sent = {
        let state = session.state.lock().unwrap();
        state.inbox.has_request(&prompt.request_id)
            || state.events.iter().any(|event| {
                event.kind == "user/message" && is_request(&event.data, &prompt.request_id)
            })
    };
    if sent {
        return Ok(());
    }
    if prompt.setup.is_none() && desktop && session.running() {
        // 只有运行中的本机插话/排队可以省略设置，且必须沿用该任务原有授权。
        let state = session.state.lock().unwrap();
        subscription = state
            .subscription
            .clone()
            .or_else(|| state.queued_subscriptions.values().next().cloned());
    }
    if subscription.is_none() && (prompt.setup.is_none() || !desktop) {
        engine.ensure_external(&session)?;
    }
    if let Some(zone) = &prompt.client_time_zone {
        anyhow::ensure!(
            prompt::valid_time_zone(zone),
            "clientTimeZone must be UTC or a valid IANA Area/Location name: {zone}"
        );
    }
    let has_images = prompt
        .attachments
        .iter()
        .any(|attachment| matches!(attachment, PromptAttachment::Image { .. }));
    // 带图片的发送按到达的顺序准入（0.12 的 serializeImageAdmission）：存图片要时间，后到的不能先排进队列
    let _admission = match has_images {
        true => Some(session.admission.lock().await),
        false => None,
    };
    // 收据先换成文件、图片先存好：有一个不对就整个被拒，设置也不动
    let receipts: Vec<&str> = prompt
        .attachments
        .iter()
        .filter_map(|attachment| match attachment {
            PromptAttachment::File { receipt_id } => Some(receipt_id.as_str()),
            PromptAttachment::Image { .. } => None,
        })
        .collect();
    let mut files = session.staged_files(&receipts)?.into_iter();
    let mut images = match has_images {
        true => crate::uploads::admit_images(engine, &prompt.attachments).await?,
        false => Vec::new(),
    }
    .into_iter();
    if let Some(setup) = &prompt.setup {
        engine.await_routes(Some(&setup.provider)).await;
        engine.apply_setup_for(&session, setup, subscription.as_deref())?;
    }
    let mut content: Vec<Value> = prompt
        .texts
        .iter()
        .map(|text| json!({ "type": "text", "text": text }))
        .collect();
    for attachment in &prompt.attachments {
        content.push(match attachment {
            PromptAttachment::File { .. } => json!({ "type": "file", "attachment": files.next() }),
            PromptAttachment::Image { .. } => {
                json!({ "type": "image", "attachment": images.next() })
            }
        });
    }
    let mut source = json!({ "kind": "user", "rpcId": prompt.request_id });
    if let Some(zone) = &prompt.client_time_zone {
        source["clientTimeZone"] = zone.clone().into();
    }
    let message = json!({ "content": content, "source": source, "role": "user", "id": uuid() });
    // 空闲时新发的消息直接开下一轮，停着的排队消息不抢在它前面（开轮只取插话，见 LiveSession::claim）
    let running = session.running();
    let target = if running && prompt.mode == Mode::Queue {
        Target::NextTurn
    } else {
        Target::NextStep
    };
    send_input(
        engine,
        &session,
        message,
        target,
        subscription,
        Admission::User,
    )?;
    if running && prompt.mode == Mode::Steer {
        session.steered.notify_waiters();
    }
    session.retire_staged_files(&receipts);
    Ok(())
}

/// 没有发起者的投递（0.12 的 `agent.followup` 加 `sessions.flush`；0.12 的已安排任务到点时这样投递提醒）：一条用户消息
/// 排进下一轮的队列并唤醒驱动，`source` 原样记在消息里（如 `{kind: schedule}`）。落盘之后返回消息 id。
/// - 不是用户自己发的提问，不改会话目录的排序时间。
/// - 会话要已经存在；子 agent 的会话拒绝。
/// - 归档的会话照样收下，下一步由归档门禁挡住，这一轮以 blocked 结束（同 0.12）。
pub fn deliver(
    engine: &Arc<Engine>,
    session_id: &str,
    content: Vec<Value>,
    source: Value,
) -> anyhow::Result<String> {
    let session = engine
        .session(session_id)?
        .ok_or_else(|| anyhow::anyhow!("session {session_id} does not exist"))?;
    ensure_ordinary(&session)?;
    engine.open_for_writing(&session)?;
    let id = uuid();
    let message = json!({ "content": content, "source": source, "role": "user", "id": id });
    let admission = if source["kind"] == "schedule" {
        Admission::Schedule
    } else {
        Admission::Other
    };
    send_input(engine, &session, message, Target::NextTurn, None, admission)?;
    Ok(id)
}

/// 插件直接执行一次工具调用（0.12 的 `ctx.tools.execute`）：与模型发起的调用走同一个 `prepare` 与结果处理，围栏、审批、关口、沙箱一个都
/// 不少。同 0.12 不写 tool/call 与 tool/result；上下文与结束这一轮的标记交回调用方，由它带进自己的结果。
///
/// 要审批时写 approval/asked 与 approval/decided（已核对的写法），必须在进行中的一轮里（crate::approval），否则这次调用失败。
/// 取消靠调用方丢掉这个 future（插件的 `signal`，同 0.12 由调用方持有），这里没有别的取消信号。
pub async fn execute_tool(
    engine: &Engine,
    input: ToolExecuteInput,
) -> anyhow::Result<(String, ToolResult)> {
    let session = engine.session(&input.agent)?.ok_or_else(|| {
        ftai_ext::ApiError::new(
            "agent/session-not-found",
            format!("session {} does not exist", input.agent),
        )
    })?;
    if crate::archive::is_archived(engine, &input.agent) {
        return Err(ftai_ext::ApiError::new(
            "agent/session-archived",
            format!("session {} is archived", input.agent),
        )
        .into());
    }
    let toolset = engine.registry.toolset(&session.id);
    let tools = toolset
        .resident
        .into_iter()
        .chain(toolset.deferred)
        .collect();
    // 发送端留到函数结束：发送端没了等待会立刻返回，算作取消
    let (_never_cancelled, cancel) = watch::channel(false);
    // 结果处理与派发前的判定不看轮次号与工作目录字段：这里只借 Turn 的这两段
    let mut runner = Turn {
        engine,
        session: &session,
        turn: 0,
        cwd: engine.working_directory(&session),
        cancel,
        tools,
        deferred: Vec::new(),
        overflow_retries: 0,
        concluded: false,
        assembly: StepAssembly::default(),
    };
    let exec = runner.execution(
        None,
        input.root_call_id,
        &(input.call_id, input.name, input.arguments),
    );
    let executor = runner.executor_of(&exec.name);
    let call = |dispatched, aborted| StartedCall {
        exec: exec.clone(),
        executor: executor.clone(),
        dispatched,
        aborted,
    };
    let token = exec.token.clone();
    let (call, result) = match runner.prepare(&exec).await {
        Ok(Dispatch::Run {
            tool,
            cwd,
            escalation,
        }) => {
            let timeout = tool.executor.timeout();
            let _registered = engine.running(&exec, escalation);
            let execution = tool_hooks::dispatch(&engine.ctx, tool.executor, exec.clone(), cwd);
            (call(true, false), bounded(timeout, execution).await)
        }
        Ok(Dispatch::Done(result)) => (call(false, false), result),
        Ok(Dispatch::Cancelled(result)) => (call(false, true), result),
        // 如要审批却不在进行中的一轮里：同 0.12 按失败结果交回，不算调用本身出错
        Err(error) => (call(false, false), ToolResult::error(&format!("{error:#}"))),
    };
    Ok((token, runner.settle(&call, result).await?))
}

/// 排进队列并唤醒驱动（0.12 的 ReactLoopAgent.send）。这一轮已经取消、驱动还没退出时，驱动退出后接着跑：插话留在插话里，
/// 下一轮开轮时先发它（见 LiveSession::claim）。
pub(crate) fn send(
    engine: &Arc<Engine>,
    session: &Arc<LiveSession>,
    message: Value,
    target: Target,
) -> anyhow::Result<()> {
    send_with(engine, session, message, target, None)
}

pub(crate) fn send_with(
    engine: &Arc<Engine>,
    session: &Arc<LiveSession>,
    message: Value,
    target: Target,
    subscription: Option<Arc<Resolved>>,
) -> anyhow::Result<()> {
    send_input(
        engine,
        session,
        message,
        target,
        subscription,
        Admission::Other,
    )
}

fn send_input(
    engine: &Arc<Engine>,
    session: &Arc<LiveSession>,
    message: Value,
    target: Target,
    subscription: Option<Arc<Resolved>>,
    admission: Admission,
) -> anyhow::Result<()> {
    let (report, child) = {
        let state = session.state.lock().unwrap();
        (
            crate::wake::report(&state.header, &message),
            state.header.origin.is_some(),
        )
    };
    if report && !child {
        engine.open_for_writing(session)?;
    }
    let available = match &subscription {
        Some(route) => engine.ensure_choice(&route.provider, &route.model.id, Some(route)),
        None => engine.ensure_external(session),
    }
    .and_then(|_| {
        engine
            .presets
            .ensure_available(session)
            .map_err(anyhow::Error::from)
    });
    let admission = match available {
        Ok(()) => admission,
        Err(_) if report => Admission::Unavailable,
        Err(error) => return Err(error),
    };
    if session.enqueue(engine, target, message, subscription, admission)? {
        spawn_driver(engine, session);
    }
    Ok(())
}

/// 维护结束、驱动退出或 Goal 预订后需重新核对唤醒许可。普通发送已在入队时原子取得运行权。
pub(crate) fn wake(engine: &Arc<Engine>, session: &Arc<LiveSession>, after_abort: bool) {
    if session.start_running(after_abort) {
        spawn_driver(engine, session);
    }
}

fn spawn_driver(engine: &Arc<Engine>, session: &Arc<LiveSession>) {
    engine.catalog_changed();
    tokio::spawn(engine.clone().drive(session.clone()));
}

/// 对队列里一条的操作。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum QueueAction {
    Remove,
    /// 排队的一条转成插话；空闲时（停止或重启后停着的）直接作为新的一轮发出。
    Steer,
}

/// 队列操作被拒绝（错误码同 0.12 的会话服务）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueRejection {
    /// `session/queue-item-not-found`：这一条已经不在队列里。
    NotFound,
    /// `session/steer-unavailable`：这一条本来就是插话。
    SteerUnavailable,
}

impl QueueRejection {
    pub fn code(self) -> &'static str {
        match self {
            QueueRejection::NotFound => "session/queue-item-not-found",
            QueueRejection::SteerUnavailable => "session/steer-unavailable",
        }
    }
}

/// 删除队列里的一条，或把排队的一条转成插话（0.12 会话服务的 updateQueue）。
pub fn update_queue(
    engine: &Arc<Engine>,
    session_id: &str,
    item_id: &str,
    action: QueueAction,
) -> anyhow::Result<Result<(), QueueRejection>> {
    let Some(session) = engine.session(session_id)? else {
        return Ok(Err(QueueRejection::NotFound));
    };
    engine.open_for_writing(&session)?;
    let located = {
        let state = session.state.lock().unwrap();
        state.inbox.locate(item_id).map(|(target, index)| {
            (
                target,
                state.inbox.list(target)[index].clone(),
                state.queued_subscriptions.get(item_id).cloned(),
            )
        })
    };
    let Some((target, message, subscription)) = located else {
        return Ok(Err(QueueRejection::NotFound));
    };
    if action == QueueAction::Steer {
        if target != Target::NextTurn {
            return Ok(Err(QueueRejection::SteerUnavailable));
        }
        // 先验权再出队，防止来源已撤销时丢掉用户输入；旧日志里只有消息，没有这份内存授权。
        if let Some(route) = subscription
            .as_deref()
            .filter(|_| ftai_remote::Caller::current() == ftai_remote::Caller::Desktop)
        {
            engine.ensure_choice(&route.provider, &route.model.id, Some(route))?;
        } else {
            engine.ensure_external(&session)?;
        }
    }
    if !session.withdraw(item_id)? {
        return Ok(Err(QueueRejection::NotFound));
    }
    if action == QueueAction::Steer {
        send_input(
            engine,
            &session,
            message,
            Target::NextStep,
            subscription,
            Admission::User,
        )?;
        session.steered.notify_waiters();
    }
    Ok(Ok(()))
}

/// 这一步默认用的模型选择（`request_proposal` 与 [`Engine::upcoming_model`] 共用）：Orchestrator 模式的执行轮用执行模型，
/// 其余用会话最后一次的选择，子 agent 退到它描述里的路由；都没有时是空对象。
pub(crate) fn proposed_selection(events: &[Event]) -> Value {
    crate::orchestrator::executing_model(events)
        .or_else(|| {
            events
                .iter()
                .rev()
                .find(|event| event.kind == "model/selection")
                .map(|event| event.data.clone())
        })
        .or_else(|| crate::subagent::descriptor_route(events))
        .unwrap_or_default()
}

/// 界面停止也适用于已经空闲、仍在等子任务的会话。本人未读插话仍可立即继续，排队消息保持待处理。
pub fn cancel(engine: &Engine, session_id: &str) -> anyhow::Result<()> {
    if let Some(session) = engine.session(session_id)? {
        crate::wake::stop(engine, &session)?;
    }
    Ok(())
}

/// 取消正在运行的这一轮，`kind` 记进 `turn/end` 的取消原因（用户停止是 `user`，父 agent 打断子 agent 是 `parent`）。
/// 队列留着；没有在运行时什么也不做。
pub(crate) fn cancel_turn(session: &LiveSession, reason: Value) {
    let mut state = session.state.lock().unwrap();
    if let Some(cancel) = &state.cancel {
        // send_replace：驱动还没订阅这一轮的取消信号时也要记下
        cancel.send_replace(true);
        state.cancel_reason = reason;
    }
}

/// 宿主退出前最多等轮次收尾多久。主进程给宿主整体退出的时间更长（`GRACEFUL_STOP_MS`），后面还要撤销插件树。
const EXIT_GRACE: Duration = Duration::from_secs(3);

/// 后台服务退出之前（装更新、换成别的构建、`--stop`）：先等此刻在跑的轮次自己跑完，最多 `grace`，再照 [`stop_for_exit`]
/// 收尾。只等此刻在跑的（包括跑完接着处理排队输入的）；等的期间新开的轮次不等，随后照退出收尾。返回是否都跑完了。
pub async fn finish_before_exit(engine: &Engine, grace: Duration) -> bool {
    let running: Vec<_> = engine
        .live_sessions()
        .into_iter()
        .filter(|session| session.active())
        .collect();
    if running.is_empty() {
        return true;
    }
    tracing::info!(
        sessions = running.len(),
        "waiting for running turns before exit"
    );
    let idle = futures::future::join_all(running.iter().map(|session| session.when_idle()));
    let finished = tokio::time::timeout(grace, idle).await.is_ok();
    if finished {
        tracing::info!("running turns finished before exit");
    } else {
        tracing::warn!(
            "running turns did not finish within {}s; they are stopped for exit",
            grace.as_secs()
        );
    }
    finished
}

/// 宿主正常退出：不再开新的轮次，取消在跑的并等它们写下收尾（同 0.12 处置 agent 时先取消、等到静止）。要在撤销插件树之前：
/// 工具一撤销，等着它的调用就记成工具不可用，这一轮还会接着走下一步，而这时运行时已在关停，确认工作目录的 IO 也会失败。
///
/// 取消走用户停止的同一条路，未回答的提问记 `ASK_ABORTED`，待处理的输入留着。`turn/end` 记 interrupted：0.12 这里记
/// `aborted`（原因 `disposed`），界面对两者显示一样，而 interrupted 在核对过的会话写法之内。等不完的留给下次打开时按崩溃补记。
pub async fn stop_for_exit(engine: &Engine) {
    engine.exiting.store(true, Ordering::Relaxed);
    let sessions = engine.live_sessions();
    let stopped = futures::future::join_all(sessions.iter().map(|session| async move {
        // 先订阅再取消：跟随先给一次当前状态，空闲的会话立即结束。结束原因由 cancelled_reason 定，这里给的不会记下
        let mut follow = session.follow(i64::MAX);
        cancel_turn(session, Value::Null);
        while let Some(item) = follow.recv().await {
            if matches!(item, FollowItem::Status { running: false }) {
                break;
            }
        }
    }));
    if tokio::time::timeout(EXIT_GRACE, stopped).await.is_err() {
        tracing::warn!("turns did not stop in time; they are closed as interrupted on next open");
    }
}

/// 取消在跑的一轮并丢掉待处理的输入（0.12 的 `agent.cancel({kind: 'user'})` 不带 keepInbox，归档会话时用）：先清插话、
/// 再清排队，各记一次收件箱改动（记作取消），不再唤醒；之后同用户点停止。
pub(crate) fn cancel_dropping_queue(session: &LiveSession, reason: Value) {
    session.drop_claimed_input();
    let inbox = session.inbox();
    for (target, count) in [
        (Target::NextStep, inbox.next_step.len()),
        (Target::NextTurn, inbox.next_turn.len()),
    ] {
        if count > 0
            && let Err(error) = session.splice(target, 0, count, Vec::new(), true)
        {
            tracing::warn!(session = session.id, "pending input not cleared: {error:#}");
        }
    }
    session.state.lock().unwrap().wake_requested = false;
    cancel_turn(session, reason);
}

/// 按底层 I/O 错误将轮次失败归类为稳定错误码，便于前端给出明确提示并避免将本地环境异常按未知故障刷报 Sentry。
fn classify_turn_error(error: &anyhow::Error) -> &'static str {
    for cause in error.chain() {
        let Some(io) = cause.downcast_ref::<std::io::Error>() else {
            continue;
        };
        if matches!(io.kind(), std::io::ErrorKind::StorageFull)
            || matches!(io.raw_os_error(), Some(28 | 39 | 112))
        {
            return "DISK_FULL";
        }
        if matches!(io.kind(), std::io::ErrorKind::NotFound) || io.raw_os_error() == Some(3) {
            return "PATH_NOT_FOUND";
        }
        if matches!(io.kind(), std::io::ErrorKind::PermissionDenied) {
            return "PERMISSION_DENIED";
        }
    }
    "UNKNOWN"
}

/// 插件停下这一轮（0.12 的 `agent.cancel({kind: 'hook', reason}, {keepInbox: true})`，如 Guardian 连续拒绝后的熔断）：
/// `turn/end` 记 aborted，原因是 `{kind: hook, reason}`；待处理的输入留着。会话不在宿主上或没有在跑的一轮时什么都不做。
pub fn cancel_for_hook(engine: &Engine, session_id: &str, reason: &str) -> anyhow::Result<()> {
    if let Some(session) = engine.session(session_id)? {
        cancel_turn(&session, json!({ "kind": "hook", "reason": reason }));
    }
    Ok(())
}

#[cfg(test)]
mod turn_error_tests {
    use super::classify_turn_error;
    use std::io;

    #[test]
    fn classifies_local_environment_io_errors() {
        let enospc = anyhow::Error::new(io::Error::from_raw_os_error(28));
        assert_eq!(classify_turn_error(&enospc), "DISK_FULL");

        let win_disk_full = anyhow::Error::new(io::Error::from_raw_os_error(112));
        assert_eq!(classify_turn_error(&win_disk_full), "DISK_FULL");

        let not_found = anyhow::Error::new(io::Error::new(io::ErrorKind::NotFound, "missing dir"))
            .context("append session event");
        assert_eq!(classify_turn_error(&not_found), "PATH_NOT_FOUND");

        let denied =
            anyhow::Error::new(io::Error::new(io::ErrorKind::PermissionDenied, "read-only"));
        assert_eq!(classify_turn_error(&denied), "PERMISSION_DENIED");

        let other = anyhow::anyhow!("unexpected failure");
        assert_eq!(classify_turn_error(&other), "UNKNOWN");
    }
}
