//! 工具执行管线给 TS 插件的线上类型（`tools/execute`、`tools/post-execute`、`tools/result`、`ctx.tools.*`）。SDK 在
//! `@ftai/plugin-host-api` 的 `tools.ts` 里包成 0.12 的写法。
//!
//! 线上的结果没有 `value`（0.12 的 `ToolExecutionSuccess.value`）：`value` 只在插件进程里有意义，运行时按调用留着，交给监听者时补上，
//! 不跨两次进程。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{FailClosed, ToolContent, ToolErrorInfo, ToolExecution, UserMessage};

/// `tools/execute` 的监听者失败时这次调用的说明：工具可能跑过也可能没跑，结果已经拿不回来。写给模型看，不带监听者的报错。
pub const EXECUTE_HOOK_FAILED: &str =
    "the tool call failed because a step around it did not finish; the result is unavailable";
/// `tools/execute` 失败时的错误名与错误码。
pub const HOOK_FAILURE_NAME: &str = "ToolHookError";
pub const EXECUTE_HOOK_FAILED_CODE: &str = "TOOL_EXECUTE_HOOK_FAILED";

/// 工具失败的说明（0.12 的 `ToolFailure`）：不带 `Error: ` 前缀的文字，与记在 tool/result 上的错误名、错误码。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ToolFailure {
    pub message: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info: Option<ToolErrorInfo>,
}

/// 一次调用的结果在线上的样子（SDK 的 `ToolExecutionResult` 去掉 `value`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultData {
    pub content: Vec<ToolContent>,
    pub is_error: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ToolFailure>,
    /// 记在 tool/result 上给界面用，模型看不到。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    /// 随结果交给模型的上下文：记下结果之后排进插话，下一步交给模型。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_contexts: Option<Vec<UserMessage>>,
    /// 这次调用成功后结束这一轮；失败的结果不看它。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concludes_turn: Option<bool>,
}

impl FailClosed for ToolResultData {
    fn fail_closed(_reason: &str) -> Self {
        ToolResultData {
            content: vec![ToolContent::text(format!("Error: {EXECUTE_HOOK_FAILED}"))],
            is_error: true,
            error: Some(ToolFailure {
                message: EXECUTE_HOOK_FAILED.to_owned(),
                info: Some(ToolErrorInfo::new(
                    HOOK_FAILURE_NAME,
                    EXECUTE_HOOK_FAILED_CODE,
                )),
            }),
            meta: None,
            additional_contexts: None,
            concludes_turn: None,
        }
    }

    /// 包住的是工具本身，工具可能跑很久：不设上限，靠这一轮取消、工具自己的超时与插件进程退出收场。
    fn unbounded() -> bool {
        true
    }

    /// 同 0.12：包装者可以再调用一次 `next` 重试。
    fn repeatable_next() -> bool {
        true
    }
}

/// `tools/post-execute` 的结论（0.12 的 `PostToolDecision`，`value` 已由运行时渲染成 `content`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum PostExecuteDecision {
    /// 收下；`content` 给出时换掉给模型看的内容。
    Accept {
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<Vec<ToolContent>>,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        additional_contexts: Option<Vec<UserMessage>>,
    },
    /// 拦下：这次调用变成失败，模型看到 `feedback`。工具体留下的上下文不再交给模型，只有这里给的。
    Block {
        feedback: Vec<ToolContent>,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        additional_contexts: Option<Vec<UserMessage>>,
    },
    /// 带 `failClosed` 的监听者超时、崩溃或给出的结论不对（只在宿主内部出现）：结果换成固定的失败文本，不回退到原文。
    #[serde(skip)]
    #[ts(skip)]
    Failed,
}

impl PostExecuteDecision {
    /// 没有监听者改动时的默认结论。
    pub fn accept() -> PostExecuteDecision {
        PostExecuteDecision::Accept {
            content: None,
            additional_contexts: None,
        }
    }
}

impl FailClosed for PostExecuteDecision {
    fn fail_closed(_reason: &str) -> Self {
        PostExecuteDecision::Failed
    }

    /// 收下时还要看下游：不调用 `next` 也跳不过后面的拦下（如别的插件的脱敏）。
    fn needs_downstream(&self) -> bool {
        matches!(self, PostExecuteDecision::Accept { .. })
    }

    /// 下游拦下或失败时以下游为准；都收下时用插件给的内容，上下文按消息 id 合并（插件调用过 `next` 时往往原样带回）。
    fn tightened(self, downstream: Self) -> Self {
        let (
            PostExecuteDecision::Accept {
                content,
                additional_contexts,
            },
            PostExecuteDecision::Accept {
                content: inner,
                additional_contexts: inner_contexts,
            },
        ) = (self, downstream.clone())
        else {
            return downstream;
        };
        let mut contexts = additional_contexts.unwrap_or_default();
        for context in inner_contexts.unwrap_or_default() {
            if !contexts.iter().any(|other| other.id == context.id) {
                contexts.push(context);
            }
        }
        PostExecuteDecision::Accept {
            content: content.or(inner),
            additional_contexts: (!contexts.is_empty()).then_some(contexts),
        }
    }
}

/// `tools/post-execute`、`tools/result` 的载荷：这次调用与它的结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ToolSettled {
    pub exec: ToolExecution,
    pub result: ToolResultData,
}

/// `tools.register` 的回调的载荷：执行一次调用，或工具定义上声明了的那几个回调。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum ToolRequest {
    /// 执行，答复 [`ToolResultData`]。`cwd` 是会话当前的工作目录。
    Execute { exec: ToolExecution, cwd: String },
    /// `finalizeContent`：答复新的内容块，不换时为 null。
    Finalize {
        exec: ToolExecution,
        result: ToolResultData,
    },
    /// 函数形式的 `isConcurrencySafe`：答复布尔值，`arguments` 是参数原文。
    Classify { arguments: String },
    /// `presentCall`：答复视图（JSON），没有时为 null。
    PresentCall { arguments: String },
    /// `presentResult`：答复视图（JSON），没有时为 null。
    PresentResult {
        arguments: String,
        result: ToolResultData,
    },
}

/// `tools.register` 的回调的答复。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum ToolReply {
    Result(ToolResultData),
    Json(Value),
}

/// 一次调用的调度方式（0.12 的 `ToolExecutionMode`）：`parallel` 可以与相邻的一起跑，`exclusive` 独占。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ToolExecutionMode {
    Parallel,
    Exclusive,
}

/// `tools.executionMode` 的参数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ToolModeQuery {
    pub name: String,
    /// 参数原文（JSON 字符串）。
    pub arguments: String,
    /// 按这个 agent 看到的工具判定；不给时按全局的。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// `tools.execute` 的参数（0.12 的 `ToolExecutionInput`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecuteInput {
    pub call_id: String,
    /// 根调用的 id：嵌套调用传上层的值，根调用不传。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_call_id: Option<String>,
    pub name: String,
    /// 参数原文（JSON 字符串）。
    pub arguments: String,
    /// 代表哪个 agent 执行：工具的可见范围、权限与沙箱都按它的会话算。
    pub agent: String,
}

/// `tools.execute` 的结论：宿主分配的调用 token（运行时据此补上 `value`）与结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ToolExecuted {
    pub token: String,
    pub result: ToolResultData,
}
