//! 审批（0.12 的 `user-approval`，连同 `tools` 把执行前的 ask 交给它的那一段）：向用户要一次批准，记下 `approval/asked` 与
//! `approval/decided`。
//!
//! - 结论只有允许一次、拒绝、取消、没有应答方四种，没有「本会话一直允许」。必须在进行中的一轮里申请（审计的一对要被
//!   轮次包住），否则报错、什么都不写。
//! - 审批策略 never：直接拒绝（「替我审批」除外，见下）。没有界面订阅：没有应答方。这一轮被取消、申请方被丢掉：按取消记下并撤卡，记下的一对总是闭合。
//! - 「替我审批」（guardian 预设）的结论由审查者给出，不弹用户卡：
//!   - 执行前判定为 ask 的、参数里申请了严格更宽模式的，由轮次在执行前送审一次（[`Review`]），不记 asked/decided，同 0.12 的
//!     Guardian 在 pre-execute 里改判；
//!   - 工具体内的申请只批准执行前审查放行过提权的那次调用，且只批一次；其余一律拒绝，绝不转给用户；
//!   - 没有审查者时一律拒绝、回给模型，不回退成用户卡。
//!   - 委派给子 agent 时审批策略固定为 never，预设仍是 guardian（crate::permissions::Knobs::derive），照样由审查者审查，
//!     所以先按预设判，再看策略。
//! - 审查者只给 Rust 核心插件注册（[`crate::engine::Engine::set_reviewer`]），同时最多一个。
//! - 其余的问题经 `approval/request`（0.12 的同名瀑布）：TS 插件可以作答，也可以交给下一个，最里层是界面卡片。顺序固定：「替我审批」
//!   与 never 在派发之前定下，所以插件作答不能盖过审查者的结论，也不能让 never 的会话放行。插件答 `allowed-once` 等于用户批准这一次，
//!   提权走同一条路径。插件调用 `next` 拿到拒绝或取消之后不能改成允许，改了照下游的（偏离 0.12）；
//!   下游 `unavailable`（没有应答方）之后照样可以作答。作答的插件记在 `approval/decided` 的 `plugin` 上（桥接按注册时的调用方给出，不是插件自报）。
//! - 给模型的拒绝说明按 [`Decision::by_user`] 区分：只有界面卡片的拒绝才说是用户。
//! - TS 插件经宿主服务 `approval.request` 为自己正在执行的那次调用申请（只影响这一次），`config`、`overrideOf`、`setPolicy` 见 [`Service`]。

use std::sync::{Arc, Mutex};

use ftai_ext::{
    ApiError, ApprovalAnswer, ApprovalConfig, ApprovalRequestEvent, ApprovalRequestPoint,
    ToolErrorInfo, ToolExecution,
};
use ftai_framework::Context;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::engine::{Engine, LiveSession};
use crate::interactions::Outcome;
use crate::peer_capabilities::LocalizedText;
use crate::permissions::{ApprovalPolicy, Permissions, SandboxMode};
use crate::sandbox::Escalation;
use ftai_session::Event;

/// 一次审批申请（0.12 的 `ApprovalRequest`，agent 换成会话 id）。
#[derive(Debug, Clone, Default)]
pub struct ApprovalRequest {
    pub session_id: String,
    pub tool_name: String,
    pub call_id: Option<String>,
    /// 要批准的那次调用的参数原文，给卡片显示；不落盘。
    pub arguments: Option<String>,
    /// 记在 `approval/asked` 里的原因。
    pub reason: Option<String>,
    /// 给界面的多语言说明（`{en, zh}`，界面按语言取），不落盘。
    pub display_reason: Option<Value>,
    /// 给用户看的工具名（[`crate::registry::ToolExecutor::display_title`]），不落盘；没有时卡片显示函数名。
    pub display_title: Option<LocalizedText>,
    /// 插件已经在 `tools/pre-execute` 里用 `allow` 代答：不经 `approval/request` 与卡片，记为这个插件作答。审批策略 never
    /// 照样拒绝（「替我审批」的会话不走到这里，交审查者）。
    pub approved_by: Option<String>,
    /// 想代答、但没有「代答审批」授权的插件（docs/plugins/capabilities.md）：照常弹卡，卡上写明它建议批准。经
    /// `tools/pre-execute` 的在这里；经 `approval/request` 的由插件宿主记在 [`crate::interactions::Interactions::suggest`]。
    pub suggested_by: Option<String>,
    /// 需要用户本人明确确认的敏感授权（如外发凭据的信任边界）：不受「替我审批」自动拒绝，也不受插件代答或界面「完全访问」
    /// 自动放行；仍受 `ApprovalPolicy::Never`（如委派子 agent）与无界面（`Unavailable`）约束。
    pub explicit_user_consent: bool,
}

/// 一次申请的结论与来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub outcome: Outcome,
    /// 结论来自界面卡片。策略、审查者与插件给的不算：写给模型的说明不能说是用户拒绝的。
    pub by_user: bool,
}

impl Decision {
    fn of_core(outcome: Outcome) -> Decision {
        Decision {
            outcome,
            by_user: false,
        }
    }
}

/// 交给审查者的一次调用（同 0.12 Guardian 送审的内容里核心给的部分；参数原文在 [`ToolExecution`] 里）。
#[derive(Debug, Clone, PartialEq)]
pub struct Review {
    /// 会话此刻的沙箱模式。
    pub mode: SandboxMode,
    /// 调用申请的严格更宽的模式与理由（参数 `sandbox_permissions`、`justification`）；理由是模型写的，不可信。没有申请时为 None。
    pub escalation: Option<Escalation>,
    /// 执行前的判定给的原因。
    pub reason: Option<String>,
}

/// 审查的结论。拒绝的原因与错误名、错误码原样回给模型；取消按派发前取消记下。
#[derive(Debug, Clone, PartialEq)]
pub enum ReviewDecision {
    Allow,
    Deny {
        reason: String,
        info: Option<ToolErrorInfo>,
    },
    Cancel,
}

/// 自动审查者（「替我审批」，由 guardian 插件实现）。结论就是最终结果：拒绝、超时、失败都由它以 [`ReviewDecision::Deny`]
/// 回给模型，不弹用户卡。
pub trait ApprovalReviewer: Send + Sync {
    fn review(&self, exec: ToolExecution, review: Review) -> BoxFuture<'static, ReviewDecision>;
}

/// guardian 会话没有审查者时回给模型的说明与错误码（照 Guardian 的审查失败说法：不是风险判断，不要绕过）。
pub const REVIEWER_UNAVAILABLE: &str = "Automatic approval review failed: automatic approval review is not available in this session.\nThe action was not executed because automatic approval review could not be completed. This is a review failure, not a determination that the action is unsafe. Do not bypass the approval check; resolve the error or ask the user for guidance.";
pub const REVIEWER_UNAVAILABLE_CODE: &str = "GUARDIAN_UNAVAILABLE";

/// 「替我审批」的预设名。
pub const GUARDIAN_PRESET: &str = "guardian";

/// 注册的自动审查者（带注册时的序号，撤销时只撤自己那个）。
#[derive(Default)]
pub struct Approvals {
    reviewer: Mutex<Option<(u64, Arc<dyn ApprovalReviewer>)>>,
    next: std::sync::atomic::AtomicU64,
}

impl Approvals {
    pub(crate) fn reviewer(&self) -> Option<Arc<dyn ApprovalReviewer>> {
        self.reviewer
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, reviewer)| reviewer.clone())
    }
}

impl Engine {
    /// 注册自动审查者，随 `ctx` 撤销。已经有一个时拒绝（同 0.12 的 waterfall 只有一个 Guardian 应答）。
    pub fn set_reviewer(
        &self,
        ctx: &Context,
        reviewer: Arc<dyn ApprovalReviewer>,
    ) -> anyhow::Result<()> {
        let id = self
            .approvals
            .next
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut slot = self.approvals.reviewer.lock().unwrap();
            anyhow::ensure!(slot.is_none(), "an approval reviewer is already registered");
            *slot = Some((id, reviewer));
        }
        let approvals = Arc::downgrade(&self.approvals);
        ctx.effect(move || {
            if let Some(approvals) = approvals.upgrade() {
                let mut slot = approvals.reviewer.lock().unwrap();
                if slot.as_ref().is_some_and(|(current, _)| *current == id) {
                    *slot = None;
                }
            }
        });
        Ok(())
    }

    /// 向用户要一次批准（0.12 的 `approval.request`）：记下 `approval/asked`，按会话的权限决定或交给界面，再记
    /// `approval/decided`。不在进行中的一轮里时报错、什么都不写。
    ///
    /// 申请方被丢掉（工具执行随轮次取消被丢掉）时按取消记下 decided 并撤卡；这一轮被取消时同样按取消。
    pub async fn request_approval(&self, request: ApprovalRequest) -> anyhow::Result<Decision> {
        let session = self
            .session(&request.session_id)?
            .ok_or_else(|| anyhow::anyhow!("session {} is not open", request.session_id))?;
        let (permissions, open) = {
            let state = session.state.lock().unwrap();
            (
                Permissions::of(
                    state.header.cwd.as_deref(),
                    self.default_cwd(),
                    &state.events,
                    &self.managed_worktree_roots,
                ),
                crate::engine::open_turn(&state.events).is_some(),
            )
        };
        // 原文同 0.12 的 `user-approval`
        anyhow::ensure!(
            open,
            "approval.request() outside an open turn: the approval/asked + approval/decided audit pair must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). Ask from inside the turn that needs the decision."
        );
        let id = uuid::Uuid::new_v4().to_string();
        let mut asked = json!({ "id": id, "toolName": request.tool_name });
        if let Some(call_id) = &request.call_id {
            asked["callId"] = call_id.clone().into();
        }
        if let Some(reason) = &request.reason {
            asked["reason"] = reason.clone().into();
        }
        session.record_one(Event::new("approval/asked", asked))?;
        let mut decided = Decided {
            session: &session,
            id: &id,
            outcome: None,
            plugin: None,
        };
        // 需要用户本人明确确认的敏感授权：
        // - 委派子 agent（owned）或非「完全访问」下的显式 never 策略（如无交互策略）仍直接拒绝、不弹卡；
        // - 普通用户会话即使处于「替我审批」或「完全访问（danger-full-access）」预设，也必须经用户本人明确确认。
        let decision = if request.explicit_user_consent {
            let delegated = self.subagents.lock().unwrap().owned(&request.session_id);
            let blocked_by_policy = delegated
                || (permissions.policy == ApprovalPolicy::Never
                    && permissions.preset != crate::permissions::FULL_ACCESS_PRESET);
            if blocked_by_policy {
                Decision::of_core(Outcome::Rejected)
            } else {
                let mut cancel = session.cancel_receiver();
                let asking = self.interactions.approve(&request);
                let outcome = match cancel.as_mut() {
                    Some(cancel) => crate::turn::or_cancelled(cancel, asking)
                        .await
                        .unwrap_or(Outcome::Cancelled),
                    None => asking.await,
                };
                Decision {
                    outcome,
                    by_user: outcome != Outcome::Unavailable,
                }
            }
        } else if permissions.preset == GUARDIAN_PRESET {
            // 「替我审批」不弹用户卡：只批准执行前审查放行过提权的那次调用
            let reviewed = request
                .call_id
                .as_deref()
                .is_some_and(|call| self.take_escalation(&request.session_id, call));
            if reviewed {
                Decision::of_core(Outcome::AllowedOnce)
            } else {
                tracing::warn!(
                    "guardian: rejecting an approval request that was not reviewed: {} {}",
                    request.tool_name,
                    request.reason.as_deref().unwrap_or_default()
                );
                Decision::of_core(Outcome::Rejected)
            }
        } else if permissions.policy == ApprovalPolicy::Never {
            Decision::of_core(Outcome::Rejected)
        } else if let Some(plugin) = request.approved_by.clone() {
            decided.plugin = Some(plugin);
            Decision::of_core(Outcome::AllowedOnce)
        } else {
            let mut cancel = session.cancel_receiver();
            let asking = self.answer(&request);
            let answer = match cancel.as_mut() {
                Some(cancel) => crate::turn::or_cancelled(cancel, asking)
                    .await
                    .unwrap_or(Outcome::Cancelled.into()),
                None => asking.await,
            };
            decided.plugin = answer.plugin;
            Decision {
                outcome: answer.outcome,
                by_user: decided.plugin.is_none() && answer.outcome != Outcome::Unavailable,
            }
        };
        decided.outcome = Some(decision.outcome);
        drop(decided);
        // 没弹卡（别的插件答了）时留下的建议在这里清掉
        if let Some(call_id) = &request.call_id {
            self.interactions
                .forget_suggestion(&request.session_id, call_id);
        }
        Ok(decision)
    }

    /// 经 `approval/request` 要结论，最里层是界面卡片。卡片显示申请方给的内容，不用瀑布传下来的载荷：监听者改不了用户看到的东西。
    fn answer(&self, request: &ApprovalRequest) -> BoxFuture<'static, ApprovalAnswer> {
        let event = ApprovalRequestEvent {
            session_id: request.session_id.clone(),
            tool_name: request.tool_name.clone(),
            call_id: request.call_id.clone(),
            reason: request.reason.clone(),
            display_reason: request.display_reason.clone(),
        };
        let (interactions, card, ctx) =
            (self.interactions.clone(), request.clone(), self.ctx.clone());
        Box::pin(async move {
            ctx.waterfall::<ApprovalRequestPoint, _, _>(event, move |_| {
                let (interactions, card) = (interactions.clone(), card.clone());
                async move { interactions.approve(&card).await.into() }
            })
            .await
        })
    }

    /// 切换会话的审批策略（0.12 的 `approval.setPolicy`）：与生效的策略相同时不写；记下调用方插件，给模型的通知排进下一步、不唤醒。
    /// 子 agent 的会话拒绝。
    pub(crate) fn set_approval_policy(
        &self,
        session: &LiveSession,
        policy: ftai_ext::ApprovalPolicy,
        plugin: &str,
    ) -> anyhow::Result<()> {
        crate::turn::ensure_ordinary(session)?;
        let name = match policy {
            ftai_ext::ApprovalPolicy::Ask => "ask",
            ftai_ext::ApprovalPolicy::Never => "never",
        };
        if crate::permissions::effective_policy(&session.state.lock().unwrap().events) == name {
            return Ok(());
        }
        self.open_for_writing(session)?;
        session.record_one(Event::new(
            "approval/policy",
            json!({ "policy": name, "plugin": plugin }),
        ))?;
        let notice = crate::permissions::policy_notice(&session.state.lock().unwrap().events, true);
        session.splice(
            crate::inbox::Target::NextStep,
            usize::MAX,
            0,
            vec![notice],
            true,
        )?;
        Ok(())
    }
}

/// 记下 `approval/decided`；结论没定下就被丢掉时按取消记（申请方被中止），asked 与 decided 总是成对。
struct Decided<'a> {
    session: &'a Arc<LiveSession>,
    id: &'a str,
    outcome: Option<Outcome>,
    /// 作答的插件；策略、审查者与界面卡片给的结论没有。
    plugin: Option<String>,
}

impl Drop for Decided<'_> {
    fn drop(&mut self) {
        let outcome = self.outcome.unwrap_or(Outcome::Cancelled);
        let mut data = json!({ "id": self.id, "outcome": outcome });
        if let Some(plugin) = self.plugin.take() {
            data["plugin"] = plugin.into();
        }
        if let Err(error) = self
            .session
            .record_one(Event::new("approval/decided", data))
        {
            tracing::warn!(
                "approval {}: the decision was not recorded: {error:#}",
                self.id
            );
        }
    }
}

/// 给 TS 插件的 `approval` 服务。
pub(crate) struct Service(pub(crate) std::sync::Weak<Engine>);

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))
    }
}

impl ftai_ext::ApprovalApi for Service {
    fn config(
        &self,
        _caller: &ftai_ext::Caller,
    ) -> BoxFuture<'static, anyhow::Result<ApprovalConfig>> {
        Box::pin(async {
            Ok(ApprovalConfig {
                policy: crate::permissions::default_policy(),
            })
        })
    }

    fn override_of(
        &self,
        _caller: &ftai_ext::Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<ftai_ext::ApprovalPolicy>>> {
        let engine = self.engine();
        Box::pin(async move {
            let engine = engine?;
            let session = crate::driving::existing(&engine, &session_id)?;
            let knobs = crate::permissions::Knobs::fold(&session.state.lock().unwrap().events);
            Ok(knobs.approval.as_deref().map(crate::permissions::policy_of))
        })
    }

    fn set_policy(
        &self,
        caller: &ftai_ext::Caller,
        session_id: String,
        policy: ftai_ext::ApprovalPolicy,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let engine = self.engine();
        let plugin = caller
            .plugin
            .clone()
            .unwrap_or_else(|| ftai_ext::AGENT_SCOPE_CALLER.to_owned());
        Box::pin(async move {
            let engine = engine?;
            let session = crate::driving::existing(&engine, &session_id)?;
            crate::driving::ensure_settable(&session)?;
            tracing::info!(
                plugin,
                session = session_id,
                ?policy,
                "a plugin set the approval policy"
            );
            engine.set_approval_policy(&session, policy, &plugin)
        })
    }

    /// 凭进行中工具调用的 token 申请：只能为自己正在执行的调用申请，本来就只影响这一次。
    fn request(
        &self,
        _caller: &ftai_ext::Caller,
        execution: String,
        reason: Option<String>,
        display_reason: Option<Value>,
    ) -> BoxFuture<'static, anyhow::Result<Outcome>> {
        let engine = self.engine();
        Box::pin(async move {
            let engine = engine?;
            let exec = engine.execution(&execution).ok_or_else(|| {
                ApiError::new(
                    "invalid_params",
                    format!("execution {execution} is not a running tool call"),
                )
            })?;
            let decision = engine
                .request_approval(ApprovalRequest {
                    session_id: exec.agent.id,
                    tool_name: exec.name,
                    call_id: Some(exec.call_id),
                    arguments: Some(exec.arguments),
                    reason,
                    display_reason: display_reason.filter(ftai_ext::valid_display_reason),
                    ..ApprovalRequest::default()
                })
                .await?;
            Ok(decision.outcome)
        })
    }
}
