//! 向用户提问（0.12 的 `user-questions`）：问题与回答的形状（界面的提问卡片按它显示）、`user-questions/request` 的载荷与结论。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::FailClosed;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionOption")]
pub struct QuestionOption {
    pub label: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// 问题的呈现意图（0.12 的 `AskUserQuestionIntent`）：只改呈现，不改回答的写法；不认识它的界面按普通选项显示，现有界面都是。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionIntent")]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum QuestionIntent {
    /// 审阅计划：`detail` 是计划正文，`approve` 是批准它的选项。
    PlanReview {
        approve: String,
        #[serde(default, rename = "callId", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        call_id: Option<String>,
    },
}

/// 提问里的一个问题（0.12 的 `AskUserQuestionItem`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionItem")]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub question: String,
    /// 随问题显示的补充说明（Markdown）。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<QuestionOption>>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<QuestionIntent>,
}

/// 一个问题的回答（0.12 的 `AskUserQuestionAnswerItem`）：选中的选项标签与用户自己写的内容。
/// 字段顺序就是工具结果文本里的顺序（同 0.12 的 `tool-ask-user` 的 answerResult）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionAnswerItem")]
pub struct Answer {
    pub id: String,
    pub selected: Vec<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<String>,
}

/// 一次提问的回答（0.12 的 `AskUserQuestionAnswer`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionAnswer")]
pub struct AnswerBatch {
    pub answers: Vec<Answer>,
}

/// 等这次提问的那次工具调用（0.12 的 `wait`）；不是工具调用的提问是宿主生成的编号。`userQuestions.answer` 据此找到它。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionWait")]
pub struct QuestionWait {
    #[serde(rename = "callId")]
    pub call_id: String,
}

/// `user-questions/request` 的载荷，也是 `userQuestions.ask` 的参数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionRequestEvent")]
pub struct QuestionRequest {
    pub questions: Vec<Question>,
    /// 提问所属的会话；不给时没有卡片可以显示，只有插件能回答。
    #[serde(default, rename = "sessionId", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<QuestionWait>,
}

/// `user-questions/request` 的结论（线上的写法，SDK 翻成 `next()` 的回答或 `UserQuestionError`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "AskUserQuestionDecision")]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum QuestionDecision {
    /// 用户或替用户作答的插件给出了回答。
    Answered { answers: Vec<Answer> },
    /// 用户关掉了提问。
    Dismissed,
    /// 没有界面在应答。
    Unavailable,
    /// 监听者抛错、超时、崩溃或给出的形状不对（只在宿主内部出现）：不算作答，交给下一个，最后到界面的卡片。
    #[serde(skip)]
    #[ts(skip)]
    Failed,
}

impl FailClosed for QuestionDecision {
    fn fail_closed(_reason: &str) -> Self {
        QuestionDecision::Failed
    }

    /// 监听者没有给出结论时还要看下游：它没调用 `next` 就轮到下一个，调用过就用下游已经给的结论。
    fn needs_downstream(&self) -> bool {
        matches!(self, QuestionDecision::Failed)
    }

    fn tightened(self, downstream: Self) -> Self {
        downstream
    }

    /// 下游可能在等用户：`next` 期间不算监听者的时间。
    fn own_time_only() -> bool {
        true
    }
}
