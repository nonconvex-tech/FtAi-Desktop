//! 命令表（0.12 的 `commands`）：插件给用户用的斜杠命令。命令不进模型的请求。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 命令的可选输入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandInputDescriptor {
    /// 用户输入之前显示的提示。
    pub hint: String,
}

/// 命令的描述，不含处理函数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandDescriptor {
    /// 插件给的稳定身份。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_id: Option<String>,
    /// 小写的命令名，不带斜杠。
    pub name: String,
    pub description: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<CommandInputDescriptor>,
}

/// 注册一条命令。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandRegistration {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_id: Option<String>,
    pub name: String,
    pub description: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<CommandInputDescriptor>,
    /// `command/run` 记不记用户的输入，默认记。自己的会话事件已经带着输入的写 false，`args` 记成空串。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_input: Option<bool>,
}

/// 处理函数收到的一次调用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandRun {
    /// 这次调用记在 `command/run`、`command/done` 上的编号。
    pub command_id: String,
    pub session_id: String,
    /// 命令名后面的原文，含分隔的空白。
    pub raw_input: String,
}

/// 命令的结局，由发起它的界面直接显示。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CommandResult {
    Success {
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        /// 拥有更完整呈现的那条会话事件。
        #[serde(
            default,
            rename = "sourceEventSeq",
            skip_serializing_if = "Option::is_none"
        )]
        #[ts(optional, type = "number")]
        source_event_seq: Option<u64>,
    },
    Error {
        text: String,
    },
}

/// 一次执行：结局与它的编号。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecution {
    pub command_id: String,
    pub result: CommandResult,
}
