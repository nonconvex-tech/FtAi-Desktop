//! 「替我审批」（Agent 核心的审查者），照 0.12 的 `@ftai/plugin-guardian`：会话处于 `guardian` 预设时，需要批准的操作由审查
//! 模型代答，结论即最终结论——放行就执行；拒绝、超时、审查失败都带说明回模型，从不询问用户。
//!
//! - **接在哪里**：核心在执行前判定之后、需要批准时送审（下游判为 ask 的、参数里申请了严格更宽模式的），结论由这里的
//!   [`ApprovalReviewer`] 给出；被下游拒绝（命令规则的 forbidden、文件围栏）的调用不送审。工具体内的提权申请由核心凭送审
//!   放行的记录兑现，与 0.12 在 `tools/pre-execute` 与 `approval/request` 两处接住的效果一致。
//! - **不经工具参数申请的操作**（浏览器的站点访问与上传）由发起方经服务 [`FTAI_GUARDIAN`] 送审：同一套审查、审计与熔断，
//!   操作照旧版包成一次伪工具调用（`access_browser_origin` / `upload_browser_files`）。
//! - **审查模型**由服务端下发、按发起这次调用的那一步所用的路由选（approval_model.rs）；账号插件不在时，我方两条路由的
//!   审查按审查失败回模型，第三方路由不受影响。
//! - 每次审查写一行审计（audit.rs），这一轮被取消时也记一行；同一轮里被反复拒绝时停下这一轮（breaker.rs）。

pub mod approval_model;
pub mod audit;
pub mod breaker;
pub mod messages;
pub mod prompt;
pub mod redaction;
pub mod review;
pub mod transcript;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use ftai_agent::approval::{ApprovalReviewer, GUARDIAN_PRESET, Review, ReviewDecision};
use ftai_agent::engine::Engine;
use ftai_agent::permissions::Knobs;
use ftai_agent::registry::{PromptContext, TOOLS};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    GenerateRequest, ModelRef, RequestMessage, ToolErrorInfo, ToolExecution, UserContent,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_ftai_account::FTAI_ACCOUNT;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::Value;

use crate::approval_model::{APPROVAL_MODEL_CONFIG_KEY, ApprovalModels};
use crate::audit::{AuditLog, ReviewedAction, audit_record};
use crate::breaker::DenialBreaker;
use crate::messages::{
    GUARDIAN_CONTEXT, GUARDIAN_SUBAGENT_CONTEXT, model_not_configured_detail,
    rejection_message_for, review_failure_message_for, timeout_message,
};
use crate::prompt::{PlannedAction, review_input, reviewer_system_prompt_for};
use crate::review::{ReviewLimits, ReviewModel, ReviewOutcome, run_review};
use crate::transcript::collect_entries;

/// 给其他插件送审不经工具参数申请的操作（浏览器）。
pub const FTAI_GUARDIAN: ServiceKey<Guardian> = ServiceKey::new("ftaiGuardian");

/// 熔断中断这一轮时 `turn/end` 记的取消原因，界面据此说明为什么停下；写进了会话日志，值不能再改。
pub const DENIAL_LIMIT_REASON: &str = "ftai-guardian/denial-limit";

/// 错误名，同 0.12 回给模型的 `info.name`。
const ERROR_NAME: &str = "guardian";
const DEFAULT_TIMEOUT_MS: u64 = 90_000;
const MAX_ATTEMPTS: u32 = 3;
/// 旧版优先用的审查思考档位；模型不支持时用模型默认档位。
const PREFERRED_EFFORT: &str = "low";
/// 紧跟核心的审批策略段（0.12 的 `system-prompt` 的 CONTEXT_ORDERS.APPROVAL_POLICY = 115）。
const CONTEXT_ORDER: i32 = 115 + 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    /// 审计文件；组合里是 `$FTAI_HOME/audit/guardian-approvals.jsonl`。
    audit_file: PathBuf,
    /// 一次审查的总时限（毫秒），所有尝试共用，默认 90 秒。
    #[serde(default)]
    timeout_ms: Option<u64>,
}

/// 送审的一次操作：伪工具名与参数（不含沙箱字段）。
#[derive(Debug, Clone)]
pub struct ReviewedOperation {
    pub tool: String,
    pub arguments: Value,
}

pub struct Guardian {
    engine: Weak<Engine>,
    system: String,
    limits: ReviewLimits,
    models: ApprovalModels,
    audit: Arc<AuditLog>,
    /// 各会话的连续拒绝计数（每个只有几个数，会话关掉也不回收）。
    breakers: Mutex<HashMap<String, DenialBreaker>>,
}

impl Guardian {
    /// 审查一次不经工具参数申请的操作（0.12 的 `ftaiGuardian.reviewAction`）；结论即最终结论，从不询问用户。拒绝的原因
    /// 是给模型的说明；`exec` 是发起这次操作的工具调用，模型、回合与审计都按它。
    pub async fn review_action(
        &self,
        exec: &ToolExecution,
        operation: ReviewedOperation,
    ) -> ReviewDecision {
        let Some(engine) = self.engine.upgrade() else {
            return deny_failed("the agent core is gone", false);
        };
        let mode = match engine.permissions(&exec.agent.id) {
            Ok(Some(permissions)) => permissions.mode,
            Ok(None) => {
                return deny_failed(
                    "the operation is not part of a conversation",
                    is_delegated_subagent(&engine, &exec.agent.id),
                );
            }
            Err(error) => {
                return deny_failed(
                    &format!("{error:#}"),
                    is_delegated_subagent(&engine, &exec.agent.id),
                );
            }
        };
        let action = PlannedAction {
            tool: operation.tool,
            cwd: session_cwd(&engine, &exec.agent.id),
            arguments: operation.arguments,
            current_sandbox_mode: mode.as_str().to_owned(),
            sandbox_permissions: None,
            agent_justification_untrusted: None,
        };
        self.decide(&engine, exec, action).await
    }

    /// 审查并换算成结论：写审计、计熔断，再按结果给出放行或带说明的拒绝。
    async fn decide(
        &self,
        engine: &Engine,
        exec: &ToolExecution,
        action: PlannedAction,
    ) -> ReviewDecision {
        let started = Instant::now();
        let session_id = exec.agent.id.clone();
        let reviewed = ReviewedAction {
            // 回合序号在审查开始时取：熔断与审计都归到发起这次调用的那一轮
            turn: current_turn(engine, &session_id),
            session_id,
            review_id: uuid::Uuid::new_v4().to_string(),
            call_id: exec.call_id.clone(),
            action,
        };
        // 这一轮被取消时核心丢掉审查的 future：按取消补记一行，审计不漏
        let mut pending = PendingAudit {
            audit: self.audit.clone(),
            reviewed: Some(reviewed.clone()),
        };
        let outcome = self.review(engine, exec, &reviewed.action).await;
        let summary = match &outcome {
            ReviewOutcome::Assessed(assessment) => format!(
                "{} (risk {}, authorization {})",
                assessment.outcome, assessment.risk_level, assessment.user_authorization
            ),
            other => format!("{other:?}"),
        };
        tracing::info!(
            "guardian: {} {} {summary} in {}ms",
            exec.name,
            exec.call_id,
            started.elapsed().as_millis()
        );
        // 审计放到单独的任务里写：写的时候这一轮被取消也照样写完这一行，不再按取消补记
        let record = audit_record(&reviewed, &outcome, jiff::Timestamp::now());
        pending.reviewed = None;
        let audit = self.audit.clone();
        let _ = tokio::spawn(async move { audit.append(record).await }).await;
        // 以下到返回之间不能再有 await：熔断在这里停下这一轮，结论要在同一次轮询里交回核心，拒绝才会先落成工具结果
        // （核心等审查时与这一轮的取消竞速；取消先到的话这次调用按取消记，模型看不到拒绝的原因）
        if let ReviewOutcome::Assessed(assessment) = &outcome {
            self.count_verdict(engine, &reviewed, !assessment.allows());
        }
        let subagent = is_delegated_subagent(engine, &exec.agent.id);
        match outcome {
            ReviewOutcome::Assessed(assessment) if assessment.allows() => ReviewDecision::Allow,
            ReviewOutcome::Assessed(assessment) => ReviewDecision::Deny {
                reason: rejection_message_for(&assessment.rationale, subagent),
                info: Some(ToolErrorInfo::new(ERROR_NAME, "GUARDIAN_DENIED")),
            },
            ReviewOutcome::Timeout => ReviewDecision::Deny {
                reason: timeout_message(subagent).into(),
                info: Some(ToolErrorInfo::new(ERROR_NAME, "GUARDIAN_TIMEOUT")),
            },
            ReviewOutcome::Failed(detail) => deny_failed(&detail, subagent),
            ReviewOutcome::NotConfigured => ReviewDecision::Deny {
                reason: review_failure_message_for(model_not_configured_detail(subagent), subagent),
                info: Some(ToolErrorInfo::new(
                    ERROR_NAME,
                    "GUARDIAN_MODEL_NOT_CONFIGURED",
                )),
            },
            ReviewOutcome::Cancelled => ReviewDecision::Cancel,
        }
    }

    /// 选模型、整理对话记录、调用审查模型；拼请求阶段的失败（读历史、取审批模型配置）同样按审查失败回模型。
    async fn review(
        &self,
        engine: &Engine,
        exec: &ToolExecution,
        action: &PlannedAction,
    ) -> ReviewOutcome {
        // 跟着发起这次调用的那一步走（0.12 读会话最近一次请求头里的路由与模型）
        let current = exec.model.clone().or_else(|| {
            engine
                .current_model(&exec.agent.id)
                .map(|current| ModelRef {
                    provider: current.provider,
                    model: current.model,
                })
        });
        let Some(current) = current else {
            return ReviewOutcome::Failed("the session has not sent a model request yet".into());
        };
        // 审批不能消费桌面授权，也不能改用其他计费来源；即使旧会话还记着此权限预设也拒绝。
        if engine.generator().routes.is_subscription(&current.provider) {
            return ReviewOutcome::NotConfigured;
        }
        let reviewer = match self.models.resolve(&current).await {
            Ok(Some(reviewer)) => reviewer,
            Ok(None) => return ReviewOutcome::NotConfigured,
            Err(error) => return ReviewOutcome::Failed(format!("{error:#}")),
        };
        let messages = match engine.session(&exec.agent.id) {
            // 送审的要与发给模型的是同一份：插件的消息投影算不出来时不审，按审批失败
            Ok(Some(session)) => match engine.project_messages(&session).await {
                Ok(()) => session.model_messages(),
                Err(failure) => return ReviewOutcome::Failed(failure.to_string()),
            },
            Ok(None) => return ReviewOutcome::Failed("the session is not open".into()),
            Err(error) => return ReviewOutcome::Failed(format!("{error:#}")),
        };
        let generator = engine.generator();
        let reasoning_effort = generator
            .routes
            .resolve(&reviewer.provider, &reviewer.model)
            .filter(|resolved| {
                resolved
                    .model
                    .reasoning_efforts
                    .iter()
                    .any(|effort| effort == PREFERRED_EFFORT)
            })
            .map(|_| PREFERRED_EFFORT.to_owned());
        let request = GenerateRequest {
            provider: reviewer.provider,
            model: reviewer.model,
            system: Some(self.system.clone()),
            messages: vec![RequestMessage::User {
                content: vec![UserContent::Text {
                    text: review_input(&collect_entries(&messages), &exec.agent.id, action),
                }],
            }],
            max_tokens: None,
            reasoning_effort,
            session_id: None,
            ..Default::default()
        };
        run_review(&generator as &dyn ReviewModel, request, self.limits).await
    }

    /// 模型的结论计入这个会话的熔断计数；触发时停下这一轮（排队的输入留着），这次调用照常拒绝。
    fn count_verdict(&self, engine: &Engine, reviewed: &ReviewedAction, denied: bool) {
        let tripped = self
            .breakers
            .lock()
            .unwrap()
            .entry(reviewed.session_id.clone())
            .or_default()
            .record(reviewed.turn, denied);
        if !tripped {
            return;
        }
        tracing::warn!(
            "guardian: too many denials in turn {} of session {}; interrupting the turn",
            reviewed.turn,
            reviewed.session_id
        );
        if let Err(error) =
            ftai_agent::turn::cancel_for_hook(engine, &reviewed.session_id, DENIAL_LIMIT_REASON)
        {
            tracing::warn!("guardian: could not interrupt the turn: {error:#}");
        }
    }
}

/// 核心的审查者：把核心给的调用整理成送审的操作。
struct Reviewer(Arc<Guardian>);

impl ApprovalReviewer for Reviewer {
    fn review(&self, exec: ToolExecution, review: Review) -> BoxFuture<'static, ReviewDecision> {
        let guardian = self.0.clone();
        async move {
            let Some(engine) = guardian.engine.upgrade() else {
                return deny_failed("the agent core is gone", false);
            };
            let (sandbox_permissions, justification) = match review.escalation {
                Some(escalation) => (
                    Some(escalation.mode.as_str().to_owned()),
                    Some(escalation.justification),
                ),
                None => (None, None),
            };
            let action = PlannedAction {
                cwd: session_cwd(&engine, &exec.agent.id),
                arguments: without_escalation_fields(&exec.arguments),
                tool: exec.name.clone(),
                current_sandbox_mode: review.mode.as_str().to_owned(),
                sandbox_permissions,
                agent_justification_untrusted: justification,
            };
            guardian.decide(&engine, &exec, action).await
        }
        .boxed()
    }
}

/// 审查没有完成就被丢掉（这一轮取消）时补记一行取消的审计。
struct PendingAudit {
    audit: Arc<AuditLog>,
    reviewed: Option<ReviewedAction>,
}

impl Drop for PendingAudit {
    fn drop(&mut self) {
        let Some(reviewed) = self.reviewed.take() else {
            return;
        };
        let record = audit_record(&reviewed, &ReviewOutcome::Cancelled, jiff::Timestamp::now());
        let audit = self.audit.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(async move { audit.append(record).await });
            }
            Err(_) => tracing::warn!(
                "guardian: the cancelled review {} was not audited",
                reviewed.review_id
            ),
        }
    }
}

fn deny_failed(detail: &str, subagent: bool) -> ReviewDecision {
    ReviewDecision::Deny {
        reason: review_failure_message_for(detail, subagent),
        info: Some(ToolErrorInfo::new(ERROR_NAME, "GUARDIAN_FAILED")),
    }
}

/// 判定会话是否为委派子 agent：与 `subagent.rs` 保持一致（看会话头 `origin`/`delegation_depth`/`parent_session`，
/// 并兼容只记了最新一条 `approval/policy { source: "delegation" }` 的日志）。
fn is_delegated_subagent(engine: &Engine, session_id: &str) -> bool {
    let Ok(Some(session)) = engine.session(session_id) else {
        return false;
    };
    let header = session.header();
    if header.origin.as_deref() == Some("subagent")
        || header.delegation_depth > 0
        || header.parent_session.is_some()
    {
        return true;
    }
    session
        .events_json()
        .iter()
        .rev()
        .find(|event| event["type"] == "approval/policy")
        .is_some_and(|event| event["data"]["source"] == "delegation")
}

/// 会话建立时的目录（0.12 送审的 `session.header.cwd`）。
fn session_cwd(engine: &Engine, session_id: &str) -> Option<String> {
    engine.session(session_id).ok()??.header().cwd
}

/// 这个会话最近一轮的序号（`turn/start` 记的），还没有时为 0。
fn current_turn(engine: &Engine, session_id: &str) -> u64 {
    let Ok(Some(session)) = engine.session(session_id) else {
        return 0;
    };
    session
        .events_json()
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/start")
        .and_then(|event| event["data"]["turn"].as_u64())
        .unwrap_or(0)
}

/// 送审参数里去掉提权字段：它们在送审 JSON 里单独列出，理由标为不可信。参数不是 JSON 时原文送审。
fn without_escalation_fields(arguments: &str) -> Value {
    match serde_json::from_str::<Value>(arguments) {
        Ok(Value::Object(mut fields)) => {
            fields.remove("sandbox_permissions");
            fields.remove("justification");
            Value::Object(fields)
        }
        Ok(other) => other,
        Err(_) => Value::String(arguments.to_owned()),
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("guardian", |ctx: Context, config: Config| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("the agent core is not provided"))?;
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        // 账号服务现取：它不在时只有托管路由的审查失败，第三方路由照常审查
        let account_ctx = ctx.clone();
        let fetch: approval_model::FetchConfig = Arc::new(move || {
            let account = account_ctx.get(FTAI_ACCOUNT);
            async move {
                let account = account
                    .ok_or_else(|| anyhow::anyhow!("the FtAi account service is not available"))?;
                account
                    .system_config(APPROVAL_MODEL_CONFIG_KEY)
                    .await
                    .map_err(|error| anyhow::anyhow!("{}: {}", error.code, error.message))
            }
            .boxed()
        });
        let resolver_ctx = ctx.clone();
        let resolve_field: approval_model::ResolveField = Arc::new(move |route| {
            if let Some(account) = resolver_ctx.get(FTAI_ACCOUNT) {
                return account.approval_model_field(route);
            }
            (route == ftai_plugin_ftai_account::models::FTAI_ROUTE).then_some("external_model_id")
        });
        // 按本机命令是否进沙箱展开审查提示词里的 `# Agent Environment`
        let commands_sandboxed =
            tokio::task::spawn_blocking(ftai_agent::sandbox::commands_sandboxed).await?;
        let guardian = Arc::new(Guardian {
            engine: Arc::downgrade(&engine),
            system: reviewer_system_prompt_for(commands_sandboxed),
            limits: ReviewLimits {
                timeout: Duration::from_millis(config.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS)),
                max_attempts: MAX_ATTEMPTS,
            },
            models: ApprovalModels::with_resolver(fetch, resolve_field),
            audit: Arc::new(AuditLog::new(config.audit_file)),
            breakers: Mutex::default(),
        });
        engine.set_reviewer(&ctx, Arc::new(Reviewer(guardian.clone())))?;
        ctx.provide(FTAI_GUARDIAN, guardian)?;
        let context_engine = Arc::downgrade(&engine);
        registry.context(
            &ctx,
            None,
            PromptContext {
                name: "ftai:guardian".into(),
                order: CONTEXT_ORDER,
                text: Arc::new(move |input| {
                    let knobs = Knobs::fold(input.events);
                    if knobs.derive() != GUARDIAN_PRESET {
                        return String::new();
                    }
                    // 委派子 agent 中使用不含「询问用户」与「重做被拒操作」的说明，与 `subagent:delegation` 一致
                    let subagent = knobs.delegated_approval
                        || context_engine
                            .upgrade()
                            .is_some_and(|engine| is_delegated_subagent(&engine, input.session_id));
                    if subagent {
                        GUARDIAN_SUBAGENT_CONTEXT.to_owned()
                    } else {
                        GUARDIAN_CONTEXT.to_owned()
                    }
                }),
            },
        )?;
        Ok(())
    })
    .inject(&[ENGINE.name(), TOOLS.name()])
}
