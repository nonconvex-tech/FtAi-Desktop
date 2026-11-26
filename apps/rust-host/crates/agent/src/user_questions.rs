//! 向用户提问的入口（0.12 的 `user-questions`）：模型的 `ask_user_question` 与插件的 `ctx.userQuestions.ask` 走同一条路：提问之前的检查，
//! `user-questions/request` 瀑布（插件可以替用户作答），最内层是界面的提问卡片（[`crate::interactions`]）。
//!
//! 没有 `timed` 模式（超时后先让模型继续，之后补交回答）：0.12 没有启用，宿主没有移植（见 ask_user.rs）。

use std::sync::{Arc, Weak};

use ftai_ext::{
    AnswerBatch, ApiError, Caller, QuestionDecision, QuestionIntent, QuestionRequest, QuestionWait,
    UserQuestionsApi, UserQuestionsRequestPoint,
};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, StreamExt};

use crate::engine::Engine;
use crate::interactions::Asked;

/// 用户关掉提问（文本出自 0.12 的界面：对话服务的 questionDismissed）。
pub(crate) const DISMISSED: (&str, &str) = ("The user dismissed the question.", "ASK_CANCELLED");
pub(crate) const NO_ANSWERER: (&str, &str) = (
    "no user-questions answerer accepted the request",
    "NO_PROVIDER",
);

/// 提问不成立：说明与稳定的错误码（同 0.12 的 `UserQuestionError`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub message: String,
    pub code: &'static str,
}

impl Refusal {
    fn new(message: impl Into<String>, code: &'static str) -> Refusal {
        Refusal {
            message: message.into(),
            code,
        }
    }
}

/// 提问之前的检查（0.12 的 `UserQuestionService.ask`）。子 agent 由另一个活着的 agent 拥有，没有人能回答它；`intent` 的两个要求类型表达不了：
/// 界面按 `approve` 作答、把 `detail` 当计划显示，缺了就是让用户批准一个没有提供的选项或看不见的计划。
pub(crate) fn check(engine: &Engine, request: &QuestionRequest) -> Result<(), Refusal> {
    if request.questions.is_empty() {
        return Err(Refusal::new(
            "ask_user_question requires at least one question",
            "EMPTY_QUESTIONS",
        ));
    }
    if let Some(session_id) = &request.session_id {
        if !matches!(engine.session(session_id), Ok(Some(_))) {
            return Err(Refusal::new(
                format!("session \"{session_id}\" is not live"),
                "CALLER_NOT_LIVE",
            ));
        }
        if engine.subagents.lock().unwrap().owned(session_id) {
            return Err(Refusal::new(
                "human interaction is unavailable while the calling agent is owned by another live agent; include the unresolved question or decision in the child agent's final result",
                "DELEGATED_CALLER",
            ));
        }
    }
    for question in &request.questions {
        let Some(QuestionIntent::PlanReview { approve, .. }) = &question.intent else {
            continue;
        };
        let offered = question
            .options
            .iter()
            .flatten()
            .any(|option| option.label == *approve);
        if !offered {
            return Err(Refusal::new(
                format!(
                    "question {} declares intent plan-review whose approve label {approve:?} names none of its options",
                    question.id
                ),
                "BAD_INTENT",
            ));
        }
        if question.detail.is_none() {
            return Err(Refusal::new(
                format!(
                    "question {} declares intent plan-review without the detail it reviews",
                    question.id
                ),
                "BAD_INTENT",
            ));
        }
    }
    Ok(())
}

/// 界面的提问卡片。不带会话的提问没有地方显示，按没有人应答。
async fn card(engine: Arc<Engine>, request: QuestionRequest, standalone: bool) -> Asked {
    let Some(session_id) = request.session_id else {
        return Asked::Unavailable;
    };
    let call_id = request.wait.map(|wait| wait.call_id).unwrap_or_default();
    let interactions = engine.interactions();
    if standalone {
        interactions
            .ask_standalone(&session_id, &call_id, request.questions)
            .await
    } else {
        interactions
            .ask(&session_id, &call_id, request.questions)
            .await
    }
}

/// 经瀑布问用户。`standalone` 见 [`crate::interactions::InteractionItem::Question`]。
pub(crate) async fn ask(engine: &Arc<Engine>, request: QuestionRequest, standalone: bool) -> Asked {
    let inner = engine.clone();
    let decided = engine
        .ctx
        .waterfall::<UserQuestionsRequestPoint, _, _>(request.clone(), move |request| {
            let engine = inner.clone();
            async move {
                match card(engine, request, standalone).await {
                    Asked::Answered(answers) => QuestionDecision::Answered { answers },
                    Asked::Dismissed => QuestionDecision::Dismissed,
                    Asked::Unavailable => QuestionDecision::Unavailable,
                }
            }
        })
        .await;
    match decided {
        QuestionDecision::Answered { answers } => Asked::Answered(answers),
        QuestionDecision::Dismissed => Asked::Dismissed,
        QuestionDecision::Unavailable => Asked::Unavailable,
        // 监听者在 `next` 期间崩溃：它正等着的卡片随这一环撤回了，再问一次，交还给用户，不算作答
        QuestionDecision::Failed => card(engine.clone(), request, standalone).await,
    }
}

/// `ctx.userQuestions`。
pub(crate) struct Service(pub(crate) Weak<Engine>);

fn refused(message: impl Into<String>, code: &'static str) -> anyhow::Error {
    ApiError::new(code, message).into()
}

impl UserQuestionsApi for Service {
    /// 流给出一条回答就结束：插件中止或插件进程退出时宿主丢掉流，提问随之撤回，卡片不会留给一个已经没人等的提问。
    fn ask(
        &self,
        _caller: &Caller,
        mut request: QuestionRequest,
    ) -> BoxStream<'static, anyhow::Result<AnswerBatch>> {
        let engine = self.0.upgrade();
        futures::stream::once(async move {
            let Some(engine) = engine else {
                return Err(refused(NO_ANSWERER.0, NO_ANSWERER.1));
            };
            check(&engine, &request).map_err(|refusal| refused(refusal.message, refusal.code))?;
            // 工具调用之外没有调用 id：生成一个，监听者据此经 `answer` 回答
            request.wait.get_or_insert_with(|| QuestionWait {
                call_id: format!("ask-{}", uuid::Uuid::new_v4()),
            });
            match ask(&engine, request, true).await {
                Asked::Answered(answers) => Ok(AnswerBatch { answers }),
                Asked::Dismissed => Err(refused(DISMISSED.0, DISMISSED.1)),
                Asked::Unavailable => Err(refused(NO_ANSWERER.0, NO_ANSWERER.1)),
            }
        })
        .boxed()
    }

    fn answer(
        &self,
        _caller: &Caller,
        session_id: String,
        call_id: String,
        answer: AnswerBatch,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        let engine = self.0.upgrade();
        async move {
            let Some(engine) = engine else {
                return Ok(false);
            };
            engine
                .interactions()
                .answer_call(&session_id, &call_id, answer.answers)
                .map_err(|message| refused(message, "BAD_ANSWER"))
        }
        .boxed()
    }
}
