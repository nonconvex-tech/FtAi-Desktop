//! 向用户提问的工具 `ask_user_question`，同 0.12 的 `tool-ask-user` 的默认模式（legacy，组合包没有改它的配置）：调用一直
//! 等到用户回答、关掉提问或这一轮被取消，回答以紧凑 JSON 交给模型。它的 timed 模式（超时后先让模型继续，之后以
//! 用户消息补交回答）0.12 没有启用，不移植；只用过阻塞模式的会话里也就没有要续答的提问（0.12 的 userQuestions 投影
//! 对这类会话折叠为空）。
//!
//! 提问走 [`crate::user_questions`]（插件可以经 `user-questions/request` 替用户作答），失败的文本与错误码同 0.12（`Error: <message>`，错误名 UserQuestionError）：用户关掉提问是 `ASK_CANCELLED`，文本出自
//! 0.12 的界面（对话服务的 questionDismissed）；没有界面应答是 `NO_PROVIDER`。

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_ext::{QuestionRequest, QuestionWait, ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::args;
use crate::engine::Engine;
use crate::interactions::{Answer, Asked, Question, QuestionOption};
use crate::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;
use crate::user_questions;

pub const NAME: &str = "ask_user_question";
const DESCRIPTION: &str = "Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding.";
const USER_QUESTION_ERROR: &str = "UserQuestionError";

/// 参数 schema，同 0.12 交给模型的那份（`tools` 由 defineTool 的参数声明换算而来），补充非空约束与自由文本自定义回答说明。
fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "questions": {
                "type": "array",
                "minItems": 1,
                "description": "At least one question to ask the user before continuing.",
                "items": {
                    "type": "object",
                    "additionalProperties": true,
                    "properties": {
                        "id": { "type": "string", "description": "Non-empty stable id for this question; echoed in the answer." },
                        "question": { "type": "string", "description": "Non-empty specific question to ask the user." },
                        "header": { "type": "string", "description": "Optional short heading for the question, such as \"Confirm\" or \"Choose Mode\"." },
                        "options": {
                            "type": "array",
                            "description": "Optional choices to show the user (the user can always provide a free-text custom answer). If you recommend one, put it first and append \"(Recommended)\" to that label.",
                            "items": {
                                "type": "object",
                                "additionalProperties": true,
                                "properties": {
                                    "label": { "type": "string", "description": "Non-empty short user-facing option label." },
                                    "description": { "type": "string", "description": "One sentence explaining the tradeoff or impact." }
                                },
                                "required": ["label"]
                            }
                        },
                        "multi_select": { "type": "boolean", "description": "Whether the user may select more than one option. Defaults to false." }
                    },
                    "required": ["id", "question"]
                }
            }
        },
        "required": ["questions"]
    })
}

/// 模型给的问题（工具参数用 `multi_select`，交给界面时换成 `multiSelect`）；多出的字段不要。
#[derive(Deserialize)]
struct ArgQuestion {
    id: String,
    question: String,
    #[serde(default)]
    header: Option<String>,
    #[serde(default)]
    options: Option<Vec<QuestionOption>>,
    #[serde(default)]
    multi_select: Option<bool>,
}

#[derive(Deserialize)]
struct Args {
    questions: Vec<ArgQuestion>,
}

/// 交给模型的回答。
#[derive(Serialize)]
struct Batch {
    answers: Vec<Answer>,
}

struct AskUser {
    engine: Weak<Engine>,
}

impl ToolExecutor for AskUser {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.clone();
        async move { ask(engine, exec).await }.boxed()
    }

    /// 等回答时这一轮被取消（用户停止）：同 0.12 的 `user-questions` 在取消信号下的 abortedQuestion。
    fn aborted(&self) -> Option<ToolResult> {
        Some(ToolResult::failed(
            "ask_user_question was aborted before the user answered",
            USER_QUESTION_ERROR,
            "ASK_ABORTED",
        ))
    }
}

fn invalid(violations: &[String]) -> ToolResult {
    ToolResult::failed(
        &format!("invalid arguments: {}", violations.join("; ")),
        "ToolArgsError",
        "INVALID_ARGS",
    )
}

async fn ask(engine: Weak<Engine>, exec: ToolExecution) -> ToolResult {
    let value = args::parse(&exec.arguments);
    let violations = args::violations(&parameters(), &value);
    if !violations.is_empty() {
        return invalid(&violations);
    }
    let args = match serde_json::from_value::<Args>(value) {
        Ok(args) => args,
        Err(error) => return invalid(&[error.to_string()]),
    };
    let Some(engine) = engine.upgrade() else {
        return no_answerer();
    };
    let questions = args
        .questions
        .into_iter()
        .map(|item| Question {
            id: item.id,
            question: item.question,
            detail: None,
            header: item.header,
            options: item.options,
            multi_select: item.multi_select,
            intent: None,
        })
        .collect();
    let request = QuestionRequest {
        questions,
        session_id: Some(exec.agent.id),
        wait: Some(QuestionWait {
            call_id: exec.call_id,
        }),
    };
    // schema 声明了 minItems: 1，运行期仍在提问服务这一层兜底拒绝空问题表（同 0.12 的 `user-questions` 的 ask）
    if let Err(refusal) = user_questions::check(&engine, &request) {
        return ToolResult::failed(&refusal.message, USER_QUESTION_ERROR, refusal.code);
    }
    match user_questions::ask(&engine, request, false).await {
        Asked::Answered(answers) => {
            ToolResult::ok(serde_json::to_string(&Batch { answers }).expect("answers serialize"))
        }
        Asked::Dismissed => ToolResult::failed(
            user_questions::DISMISSED.0,
            USER_QUESTION_ERROR,
            user_questions::DISMISSED.1,
        ),
        Asked::Unavailable => no_answerer(),
    }
}

fn no_answerer() -> ToolResult {
    ToolResult::failed(
        user_questions::NO_ANSWERER.0,
        USER_QUESTION_ERROR,
        user_questions::NO_ANSWERER.1,
    )
}

/// 作为一个核心插件注册（同 0.12 组合里的 tool-ask-user 一行），停用时工具随之撤销。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-ask-user", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        registry.register(
            &ctx,
            None,
            Tool {
                schema: ToolSchema {
                    name: NAME.into(),
                    description: DESCRIPTION.into(),
                    parameters: parameters(),
                },
                // 工具挂在引擎的注册表里，只留弱引用，免得引擎与工具互相持有
                executor: Arc::new(AskUser {
                    engine: Arc::downgrade(&engine),
                }),
                needs_approval: false,
            },
        )?;
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_documents_non_empty_fields_custom_answer_and_preserves_min_items() {
        let params = parameters();
        let spec = ftai_llm::ToolSpec::new(NAME, DESCRIPTION, &params);
        assert_eq!(spec.parameters(), &params);
        assert_eq!(params["properties"]["questions"]["minItems"], 1);
        let item_props = &params["properties"]["questions"]["items"]["properties"];
        assert!(
            item_props["id"]["description"]
                .as_str()
                .unwrap()
                .contains("Non-empty")
        );
        assert!(
            item_props["question"]["description"]
                .as_str()
                .unwrap()
                .contains("Non-empty")
        );
        assert!(
            item_props["options"]["description"]
                .as_str()
                .unwrap()
                .contains("free-text custom answer")
        );
        assert!(
            item_props["options"]["items"]["properties"]["label"]["description"]
                .as_str()
                .unwrap()
                .contains("Non-empty")
        );
    }
}
