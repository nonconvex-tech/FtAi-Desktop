//! 跨端工具在加密连接上的消息（JSON-RPC）：
//!
//! - [`SYNC`]（控制端 → 被控端，通知）：此刻共享给这台设备的全部能力，整份替换；空的表示都收回。帧有序送达（加密层按序号
//!   校验），不需要另带版本号。
//! - [`CALL`]（被控端 → 控制端，请求）：执行一个工具，[`Call`]；结果是 [`CallResult`]。没有执行时回错误，`data.code` 是
//!   [`CallError`]。
//! - [`CANCEL`]（被控端 → 控制端，通知）：`{id}`，不再要这次调用的结果。控制端不回应答。

use ftai_agent::peer_capabilities::LocalizedText;
use ftai_agent::registry::{ToolContent, ToolResult};
use ftai_ext::ToolErrorInfo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const SYNC: &str = "peer/capabilities/sync";
pub const CALL: &str = "peer/tool/call";
pub const CANCEL: &str = "peer/tool/cancel";

/// `initialize` 两个方向的 `capabilities` 里声明认得这几条消息的字段。
const FEATURE: &str = "peerTools";
/// JSON-RPC 错误的数字码：区分靠 `data.code`，这里只用一个。
const ERROR: i64 = -32000;

/// 声明认得跨端工具：放进 `initialize` 的请求参数与应答。
pub fn declared() -> Value {
    json!({ FEATURE: true })
}

/// 对方的 `capabilities` 里有没有声明。
pub fn declares_in(capabilities: &Value) -> bool {
    capabilities[FEATURE] == true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedTool {
    pub name: String,
    pub title: LocalizedText,
    pub description: String,
    pub parameters: Value,
    #[serde(default)]
    pub concurrency_safe: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedCapability {
    pub id: String,
    pub label: LocalizedText,
    pub purpose: String,
    pub instructions: String,
    pub tools: Vec<SharedTool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sync {
    pub capabilities: Vec<SharedCapability>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    pub capability_id: String,
    pub tool: String,
    /// 模型给的参数原文（JSON 文本）。
    pub arguments: String,
}

/// 控制端没有执行的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallError {
    /// 用户没把这项能力共享给这台设备，或刚刚关掉。
    Unauthorized,
    /// 能力此刻不可用，或没有这个工具。
    Unavailable,
    Timeout,
}

impl CallError {
    fn code(self) -> &'static str {
        match self {
            CallError::Unauthorized => "peer/unauthorized",
            CallError::Unavailable => "peer/unavailable",
            CallError::Timeout => "peer/timeout",
        }
    }

    pub fn reply(self, id: u64) -> Value {
        json!({
            "id": id,
            "error": { "code": ERROR, "message": self.code(), "data": { "code": self.code() } },
        })
    }
}

/// 执行了的结果，含工具自己报的失败。内容首期只有文本：图片是本机附件的引用，对方打不开。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallResult {
    /// `{type: "text", text}`；以后可能有别的类型，认不出的由收的一方换成说明。
    pub content: Vec<Value>,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ToolErrorInfo>,
}

/// 图片不能过线时给模型的说明。
const OMITTED: &str = "[non-text content omitted: only text can be returned from another device]";

impl CallResult {
    /// `meta` 不带过去：它是给本机界面用的，被控端用不上，也不该多存一份。
    pub fn of(result: &ToolResult) -> CallResult {
        CallResult {
            content: result
                .content
                .iter()
                .map(|block| match block {
                    ToolContent::Text { text } => json!({ "type": "text", "text": text }),
                    ToolContent::Image { .. } => json!({ "type": "text", "text": OMITTED }),
                })
                .collect(),
            is_error: result.is_error,
            error: result.error.clone(),
        }
    }

    pub fn reply(&self, id: u64) -> Value {
        json!({ "id": id, "result": self })
    }

    fn into_result(self) -> ToolResult {
        let content = self
            .content
            .iter()
            .map(
                |block| match (block["type"].as_str(), block["text"].as_str()) {
                    (Some("text"), Some(text)) => ToolContent::text(text),
                    _ => ToolContent::text(OMITTED),
                },
            )
            .collect();
        ToolResult {
            is_error: self.is_error,
            error: self.error,
            ..ToolResult::with_content(content)
        }
    }
}

/// 读控制端对一次 [`CALL`] 的应答。读不懂的按不可用。
pub fn parse_reply(reply: &Value) -> Result<ToolResult, CallError> {
    if let Some(result) = reply.get("result") {
        return serde_json::from_value::<CallResult>(result.clone())
            .map(CallResult::into_result)
            .map_err(|_| CallError::Unavailable);
    }
    let code = reply["error"]["data"]["code"].as_str();
    Err([CallError::Unauthorized, CallError::Timeout]
        .into_iter()
        .find(|known| Some(known.code()) == code)
        .unwrap_or(CallError::Unavailable))
}
