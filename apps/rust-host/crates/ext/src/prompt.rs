//! `ctx.systemPrompt` 跨进程的边界类型（0.12 的 `system-prompt` 里的 PromptAssembly 等）：TS 插件注册的段与运行环境段、
//! 取值回调的载荷与结论，以及 `system-prompt/assemble` 的载荷。全部是 JSON；组装本身在 Agent 核心（ftai_agent::assembly）。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{AgentRef, FailClosed, ToolSchema};

/// TS 插件注册的一段系统提示词。`text` 不给时每一步组装之前经注册的回调取值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PromptSectionSpec {
    pub name: String,
    pub order: i32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 为 true 时替换文本里的 `{{变量}}`；不写时文本原样保留。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolate: Option<bool>,
    /// 这一段就是完整的系统提示：瀑布之后恢复为唯一的一段；同时生效的多于一段时这一步失败。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
}

/// TS 插件注册的一段运行环境。`text` 不给时每一步组装之前经注册的回调取值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PromptContextSpec {
    pub name: String,
    pub order: i32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 为 true 时替换文本里的 `{{变量}}`；不写时文本原样保留。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolate: Option<bool>,
    /// 明确写 false 才是可选的段，才能被收起或被瀑布去掉；不写时不可收起。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

/// 取值回调与瀑布的作用范围：这次组装所属的 agent；没有时只有全局的注册参与。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PromptScope {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentRef>,
}

/// 工具 schema 提供者这一步的结论。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolProviderResult {
    pub schemas: Vec<ToolSchema>,
    /// 同 0.12 的写法收下；只用于校验 `toolOrder`，这里没有这项配置，不起作用。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub known_names: Option<Vec<String>>,
}

/// 组装里的一段系统提示词：文本已取值、还没替换变量。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AssembledSection {
    pub name: String,
    pub text: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolate: Option<bool>,
}

/// 组装里的一段运行环境：文本已取值、还没替换变量。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AssembledContext {
    pub name: String,
    pub text: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolate: Option<bool>,
}

/// 一次组装（0.12 的 PromptAssembly）。没有值的变量不在 `variables` 里，引用它的段同样报错。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PromptAssembly {
    pub sections: Vec<AssembledSection>,
    pub contexts: Vec<AssembledContext>,
    pub tools: Vec<ToolSchema>,
    pub variables: BTreeMap<String, String>,
}

/// `system-prompt/assemble` 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SystemPromptAssemble {
    /// 这次组装所属的 agent；显式组装不带 agent 时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentRef>,
    pub assembly: PromptAssembly,
}

/// `system-prompt/assemble` 的结论：用这份组装，或带 `failClosed` 的插件超时、崩溃时这次组装失败（只在宿主内部出现）。下游失败时交不出组装，序列化失败，
/// 上游监听者的 `next()` 带着原因拒绝。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum AssembleDecision {
    Use(PromptAssembly),
    #[serde(skip_deserializing, serialize_with = "refuse")]
    #[ts(skip)]
    Failed(String),
}

fn refuse<S: serde::Serializer>(reason: &str, _serializer: S) -> Result<S::Ok, S::Error> {
    Err(serde::ser::Error::custom(reason))
}

impl FailClosed for AssembleDecision {
    fn fail_closed(reason: &str) -> Self {
        AssembleDecision::Failed(reason.to_owned())
    }
}
