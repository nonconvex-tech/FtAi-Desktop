//! 各协议共用的流式输出：调用方看到的事件（[`StreamEvent`]），以及把 SSE 字节流按行交给各协议解码器的驱动。

use std::collections::VecDeque;
use std::time::Duration;

use futures::{Stream, StreamExt};
use serde::Serialize;
use serde_json::Value;

use crate::error::{ErrorCode, LlmError};

/// 等待模型响应头和每个后续数据块的上限，插件模型适配器也用它。收到数据后重新计时，不限制生成总时长。
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// 发给模型的工具。参数 schema 只能经 [`ToolSpec::new`] 放进来，构造时规整一次（见 crate::tool_schema），三种协议原样发出。
#[derive(Debug, Clone, Serialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    parameters: Value,
    /// 可选的协议侧别名，不改动本地注册名、其他协议的工具定义或插件的 schema。
    #[serde(skip)]
    pub(crate) responses_name: Option<crate::responses::FunctionName>,
}

impl ToolSpec {
    pub fn new(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: &Value,
    ) -> ToolSpec {
        ToolSpec {
            name: name.into(),
            description: description.into(),
            parameters: crate::tool_schema::normalize(parameters),
            responses_name: None,
        }
    }

    /// 规整过的参数 schema。
    pub fn parameters(&self) -> &Value {
        &self.parameters
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockKind {
    Text,
    Reasoning,
    ToolCall,
}

/// 一次回复的用量。输入分三份互不重叠：`input_tokens` 只算没命中缓存、也没写进缓存的部分（同 pi-ai）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    /// 这次写进提示缓存的输入（Anthropic 的 `cache_creation_input_tokens`，OpenRouter 等的 `cache_write_tokens`）。
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
}

impl Usage {
    /// 这次请求的全部输入：判断上下文是否溢出时用。
    pub fn prompt_tokens(&self) -> u64 {
        self.input_tokens + self.cache_read_tokens + self.cache_write_tokens
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishReason {
    Stop,
    MaxTokens,
    ToolCalls,
}

/// 流式输出里的一件事。块的序号按首次出现的顺序分配（同 pi-ai 的 contentIndex），推理、正文、各个工具调用各占一块。
#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    BlockStart {
        index: usize,
        kind: BlockKind,
    },
    TextDelta {
        index: usize,
        text: String,
    },
    ReasoningDelta {
        index: usize,
        text: String,
    },
    /// 块的定稿：`text` 是服务端给出的完整内容（与增量拼起来的不同时以它为准），`signature` 是续聊时要原样写回的
    /// 重放签名（pi-ai 的 textSignature、thinkingSignature）。同一块可能给出多次，后到的覆盖先到的。
    BlockEnd {
        index: usize,
        text: Option<String>,
        signature: Option<String>,
    },
    /// 推理被服务端加密隐去（Anthropic 的 `redacted_thinking`）：这一块没有文本，`data` 是续聊同一个模型时原样写回的内容，
    /// 在重放状态里作为这一块的签名并标上 `redacted`（同 0.12 的 pi-ai）。它也是这一块的定稿。
    Redacted {
        index: usize,
        data: String,
    },
    /// 工具调用参数的一段增量（同 0.12 的 `tool-call-delta`）：`id`、`name` 是此刻已知的，服务端还没给时为空。
    /// 只用于观察过程，完整的参数以 [`StreamEvent::ToolCall`] 为准。
    ToolCallDelta {
        index: usize,
        id: String,
        name: String,
        arguments_delta: String,
    },
    /// 单个工具项的定稿，不代表整轮成功。`name` 用于本地派发，`signature` 保留同模型回放所需的协议身份。
    ToolCall {
        index: usize,
        id: String,
        name: String,
        arguments: String,
        signature: Option<String>,
    },
    /// 服务端给这次回复的 id；会话里的重放状态记下它（同 0.12）。
    ResponseId(String),
    /// 服务端实际用的模型与请求的不同时给出。
    ResponseModel(String),
    Usage(Usage),
    Finish(FinishReason),
}

pub(crate) type Pending = VecDeque<Result<StreamEvent, LlmError>>;

/// 解码器读完一行 data 之后怎么继续。
pub(crate) enum Flow {
    Continue,
    /// 协议上的结束（如 Responses 终态或 `[DONE]`）：收尾后不再读后面的字节。
    End,
    /// 出错：错误已经放进队列，不收尾。
    Stop,
}

/// 一种协议的流式解码：逐行收 SSE 的 data，字节流结束时收尾（检查是否完整、给出结束原因）。
pub(crate) trait Decoder: Send + 'static {
    fn data(&mut self, data: &str, out: &mut Pending) -> Flow;
    fn finish(&mut self, out: &mut Pending);
}

struct Driver<S, D> {
    bytes: S,
    buffer: Vec<u8>,
    pending: Pending,
    decoder: D,
    done: bool,
}

impl<S, D: Decoder> Driver<S, D> {
    fn feed(&mut self, chunk: &[u8]) {
        self.buffer.extend_from_slice(chunk);
        while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=end).collect();
            self.line(&line);
            if self.done {
                return;
            }
        }
    }

    /// 只看 `data:` 行；`event:` 行与注释忽略（Responses 的事件类型在 data 里也有）。
    fn line(&mut self, line: &[u8]) {
        let line = String::from_utf8_lossy(line);
        let line = line.trim_end_matches(['\r', '\n']);
        let Some(data) = line.strip_prefix("data:") else {
            return;
        };
        match self.decoder.data(data.trim_start(), &mut self.pending) {
            Flow::Continue => {}
            Flow::End => {
                self.done = true;
                self.decoder.finish(&mut self.pending);
            }
            Flow::Stop => self.done = true,
        }
    }
}

/// 把 SSE 字节流交给解码器，得到 [`StreamEvent`] 流。超时与传输错误作为流里的最后一个错误给出。
pub(crate) fn decode<S, B, E, D>(
    bytes: S,
    decoder: D,
) -> impl Stream<Item = Result<StreamEvent, LlmError>> + Send + use<S, B, E, D>
where
    S: Stream<Item = Result<B, E>> + Send + Unpin + 'static,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
    D: Decoder,
{
    let driver = Driver {
        bytes,
        buffer: Vec::new(),
        pending: Pending::new(),
        decoder,
        done: false,
    };
    futures::stream::unfold(driver, |mut driver| async move {
        loop {
            if let Some(event) = driver.pending.pop_front() {
                return Some((event, driver));
            }
            if driver.done {
                return None;
            }
            match tokio::time::timeout(IDLE_TIMEOUT, driver.bytes.next()).await {
                Err(_) => {
                    driver.done = true;
                    // 同 0.12：空闲超时由适配器直接抛出，不经重试
                    driver.pending.push_back(Err(LlmError::unrecoverable(
                        ErrorCode::Timeout,
                        "stream idle timeout",
                    )));
                }
                Ok(Some(Err(error))) => {
                    driver.done = true;
                    driver.pending.push_back(Err(LlmError::new(
                        ErrorCode::Transport,
                        format!("network error: {error}"),
                    )));
                }
                Ok(Some(Ok(chunk))) => driver.feed(chunk.as_ref()),
                Ok(None) => {
                    let tail = std::mem::take(&mut driver.buffer);
                    driver.line(&tail);
                    if !driver.done {
                        driver.done = true;
                        driver.decoder.finish(&mut driver.pending);
                    }
                }
            }
        }
    })
}

/// 解析一行 data 的 JSON；解析不了算传输错误（同 0.12）。
pub(crate) fn parse_json(data: &str, out: &mut Pending) -> Option<Value> {
    match serde_json::from_str::<Value>(data) {
        Ok(value) => Some(value),
        Err(error) => {
            out.push_back(Err(LlmError::new(
                ErrorCode::Transport,
                format!("invalid stream chunk: {error}"),
            )));
            None
        }
    }
}
