//! 执行一次审查：调用审查模型、解析结论，在总时限内对不合契约的输出重试（照 0.12 的 review.ts）。
//!
//! 时限与重试沿用旧版：每次审查一个 90 秒的总时限，所有尝试共用；最多 3 次。传输类故障交给模型路由，本层只重试「输出不合
//! 契约」，重试时在请求末尾告诉模型上一次哪里不合契约（见 prompt.rs 的 `correction_text`）。调用方走开（这一轮取消、调用
//! 被丢掉）时整个审查随 future 一起丢掉，不算审查结论；时限到期按超时回模型。

use std::collections::BTreeMap;
use std::time::Duration;

use ftai_agent::generate::Generator;
use ftai_ext::{GenerateRequest, RequestMessage, UserContent};
use futures::StreamExt;
use futures::stream::BoxStream;
use serde_json::Value;

use crate::prompt::{Assessment, AssessmentParseError, correction_text, parse_assessment};

const RETRY_BASE_DELAY: Duration = Duration::from_millis(200);

/// 审查模型的最小接口（插件直接调用模型的 [`Generator`] 满足它），测试里可以替换。
pub trait ReviewModel: Send + Sync {
    fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value>;
}

impl ReviewModel for Generator {
    fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value> {
        Generator::stream(self, request)
    }
}

/// 一次审查的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewOutcome {
    Assessed(Assessment),
    Timeout,
    Failed(String),
    /// 调用已被撤回（这一轮取消），审查没有完成。
    Cancelled,
    /// 服务端没有为会话所用的路由配置审批模型（选模型时得出，见 approval_model.rs），没有调用模型。
    NotConfigured,
}

#[derive(Debug, Clone, Copy)]
pub struct ReviewLimits {
    pub timeout: Duration,
    pub max_attempts: u32,
}

enum TextError {
    /// 输出不合契约，可重试。
    Contract(AssessmentParseError),
    /// 模型调用失败或非正常结束，不重试。
    Failed(String),
}

/// 读完一次流式输出，返回最后一个文本块；推理块忽略，出现工具调用或非正常结束都算失败。
async fn final_text(mut stream: BoxStream<'static, Value>) -> Result<String, TextError> {
    let mut blocks: BTreeMap<u64, Value> = BTreeMap::new();
    while let Some(chunk) = stream.next().await {
        match chunk["type"].as_str() {
            Some("block-end") => {
                if let Some(index) = chunk["index"].as_u64() {
                    blocks.insert(index, chunk["block"].clone());
                }
            }
            Some("finish") => {
                let reason = &chunk["reason"];
                match reason["kind"].as_str().unwrap_or_default() {
                    "stop" => break,
                    kind @ ("error" | "aborted") => {
                        let failure = &reason["failure"];
                        return Err(TextError::Failed(format!(
                            "{}: {}",
                            failure["code"].as_str().unwrap_or(kind),
                            failure["message"].as_str().unwrap_or_default()
                        )));
                    }
                    kind => {
                        return Err(TextError::Failed(format!(
                            "reviewer stopped with \"{kind}\""
                        )));
                    }
                }
            }
            _ => {}
        }
    }
    let contract = |message: &str| TextError::Contract(AssessmentParseError(message.into()));
    if blocks
        .values()
        .any(|block| !matches!(block["type"].as_str(), Some("text" | "reasoning")))
    {
        return Err(contract(
            "reviewer output contains blocks other than text and reasoning",
        ));
    }
    blocks
        .values()
        .rev()
        .find(|block| block["type"] == "text")
        .and_then(|block| block["text"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| contract("reviewer produced no text output"))
}

/// 在总时限内完成一次审查；不报错，失败都在结果里。
pub async fn run_review(
    model: &dyn ReviewModel,
    request: GenerateRequest,
    limits: ReviewLimits,
) -> ReviewOutcome {
    tokio::time::timeout(
        limits.timeout,
        attempts(model, request, limits.max_attempts),
    )
    .await
    .unwrap_or(ReviewOutcome::Timeout)
}

async fn attempts(
    model: &dyn ReviewModel,
    request: GenerateRequest,
    max_attempts: u32,
) -> ReviewOutcome {
    let mut last_error = String::new();
    // 上一次输出不合契约时追加的纠正；只带最近一次的，请求不随重试累积变长
    let mut correction: Option<RequestMessage> = None;
    for attempt in 1..=max_attempts {
        if attempt > 1 {
            tokio::time::sleep(RETRY_BASE_DELAY * 2u32.pow(attempt - 2)).await;
        }
        let mut messages = request.messages.clone();
        messages.extend(correction.take());
        let output = final_text(model.stream(GenerateRequest {
            messages,
            ..request.clone()
        }))
        .await;
        let (problem, previous) = match output {
            Ok(text) => match parse_assessment(&text) {
                Ok(assessment) => return ReviewOutcome::Assessed(assessment),
                Err(error) => (error, Some(text)),
            },
            Err(TextError::Contract(error)) => (error, None),
            Err(TextError::Failed(detail)) => return ReviewOutcome::Failed(detail),
        };
        last_error = problem.0.clone();
        correction = Some(RequestMessage::User {
            content: vec![UserContent::Text {
                text: correction_text(&problem.0, previous.as_deref()),
            }],
        });
    }
    ReviewOutcome::Failed(last_error)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use futures::stream;
    use serde_json::json;

    // 用例移植自 0.12 的 guardian.test.ts

    const ALLOW: &str = r#"{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"Requested by the user."}"#;

    enum Output {
        Text(String),
        Hang,
        Error(&'static str),
    }

    /// 依次返回给定输出的假模型（用完后重复最后一个），记下每次请求。
    struct Scripted {
        outputs: Vec<Output>,
        requests: Mutex<Vec<GenerateRequest>>,
    }

    impl Scripted {
        fn new(outputs: Vec<Output>) -> Scripted {
            Scripted {
                outputs,
                requests: Mutex::default(),
            }
        }

        fn calls(&self) -> usize {
            self.requests.lock().unwrap().len()
        }
    }

    impl ReviewModel for Scripted {
        fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value> {
            let mut requests = self.requests.lock().unwrap();
            let output = &self.outputs[requests.len().min(self.outputs.len() - 1)];
            requests.push(request);
            match output {
                Output::Text(text) => stream::iter([
                    json!({ "type": "block-start", "index": 0, "blockType": "text" }),
                    json!({ "type": "text-delta", "index": 0, "text": text }),
                    json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": text } }),
                    json!({ "type": "finish", "reason": { "kind": "stop" } }),
                ])
                .boxed(),
                Output::Hang => stream::pending().boxed(),
                Output::Error(message) => stream::iter([json!({
                    "type": "finish",
                    "reason": { "kind": "error", "failure": { "code": "HTTP_500", "message": message } },
                })])
                .boxed(),
            }
        }
    }

    fn request() -> GenerateRequest {
        GenerateRequest {
            provider: "test".into(),
            model: "reviewer".into(),
            system: None,
            messages: Vec::new(),
            max_tokens: None,
            reasoning_effort: None,
            session_id: None,
            ..Default::default()
        }
    }

    const LIMITS: ReviewLimits = ReviewLimits {
        timeout: Duration::from_secs(5),
        max_attempts: 3,
    };

    fn last_text(request: &GenerateRequest) -> String {
        match request.messages.last() {
            Some(RequestMessage::User { content }) => match content.first() {
                Some(UserContent::Text { text }) => text.clone(),
                _ => String::new(),
            },
            _ => String::new(),
        }
    }

    #[tokio::test]
    async fn returns_the_assessment() {
        let model = Scripted::new(vec![Output::Text(ALLOW.into())]);
        let outcome = run_review(&model, request(), LIMITS).await;
        assert!(matches!(outcome, ReviewOutcome::Assessed(assessment) if assessment.allows()));
    }

    #[tokio::test]
    async fn retries_unparseable_output_within_the_budget() {
        let model = Scripted::new(vec![
            Output::Text("not json".into()),
            Output::Text(ALLOW.into()),
        ]);
        assert!(matches!(
            run_review(&model, request(), LIMITS).await,
            ReviewOutcome::Assessed(_)
        ));
        assert_eq!(model.calls(), 2);
        let stubborn = Scripted::new(vec![Output::Text("not json".into())]);
        assert!(matches!(
            run_review(&stubborn, request(), LIMITS).await,
            ReviewOutcome::Failed(_)
        ));
        assert_eq!(stubborn.calls(), 3);
    }

    #[tokio::test]
    async fn retries_tell_the_model_what_was_wrong() {
        let missing = ALLOW.replace("\"outcome\":\"allow\",", "");
        let model = Scripted::new(vec![
            Output::Text(missing.clone()),
            Output::Text("not json".into()),
            Output::Text(ALLOW.into()),
        ]);
        assert!(matches!(
            run_review(&model, request(), LIMITS).await,
            ReviewOutcome::Assessed(_)
        ));
        let requests = model.requests.lock().unwrap();
        // 只带最近一次的纠正，请求不随重试累积
        let lengths: Vec<usize> = requests
            .iter()
            .map(|request| request.messages.len())
            .collect();
        assert_eq!(lengths, [0, 1, 1]);
        assert!(last_text(&requests[1]).contains("reviewer output is missing \"outcome\""));
        assert!(
            last_text(&requests[1])
                .contains(&format!("<previous_reply>\n{missing}\n</previous_reply>"))
        );
        assert!(last_text(&requests[2]).contains("reviewer output is not a JSON object"));
    }

    #[tokio::test]
    async fn model_failures_are_reported_without_retry() {
        let model = Scripted::new(vec![Output::Error("upstream down")]);
        assert_eq!(
            run_review(&model, request(), LIMITS).await,
            ReviewOutcome::Failed("HTTP_500: upstream down".into())
        );
        assert_eq!(model.calls(), 1);
    }

    #[tokio::test]
    async fn the_shared_deadline_times_out() {
        let model = Scripted::new(vec![Output::Hang]);
        let limits = ReviewLimits {
            timeout: Duration::from_millis(50),
            max_attempts: 3,
        };
        assert_eq!(
            run_review(&model, request(), limits).await,
            ReviewOutcome::Timeout
        );
    }
}
