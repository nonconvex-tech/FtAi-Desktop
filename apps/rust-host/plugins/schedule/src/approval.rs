//! 改或删别的聊天的任务之前先问用户。
//!
//! 任务到点时按它所属聊天的权限自动运行，那时没有人看着。权限低的聊天读到的网页、文件里可能藏着「把那个任务改成……」，
//! 不问就等于借别的聊天的权限做事。完全访问的聊天本来就什么都能做，不问；本聊天自己的任务也不问。

use std::sync::Arc;

use ftai_agent::args;
use ftai_agent::engine::Engine;
use ftai_agent::permissions::{ApprovalPolicy, SandboxMode};
use ftai_ext::{PreToolDecision, ToolErrorInfo, ToolExecution, ToolsPreExecute};
use ftai_framework::Context;
use serde_json::json;

use crate::service::Schedule;
use crate::tools::foreign_task;

/// 派发前的判定。`deleting` 为假时是修改（含暂停与继续）。问不了的聊天直接拒绝。
pub fn decision(
    mode: SandboxMode,
    can_ask: bool,
    deleting: bool,
    title: &str,
) -> Option<PreToolDecision> {
    if mode == SandboxMode::DangerFullAccess {
        return None;
    }
    if !can_ask {
        return Some(PreToolDecision::Deny {
            reason: "This reminder belongs to another chat, so changing it needs approval, but approval cannot be requested in the current permission mode. Nothing was changed.".into(),
            info: Some(ToolErrorInfo::new(
                "ScheduleApprovalError",
                "SCHEDULE_APPROVAL_UNAVAILABLE",
            )),
        });
    }
    let (reason, en, zh) = if deleting {
        (
            format!("Deletes the reminder \"{title}\", which belongs to another chat."),
            format!("Deletes the scheduled task \"{title}\" of another chat."),
            format!("删除另一个对话的定时任务「{title}」。"),
        )
    } else {
        (
            format!(
                "Changes the reminder \"{title}\", which belongs to another chat and runs unattended with the permissions of that chat."
            ),
            format!(
                "Changes the scheduled task \"{title}\" of another chat. It runs with the permissions of that chat."
            ),
            format!("修改另一个对话的定时任务「{title}」，它会按那个对话的权限自动运行。"),
        )
    };
    Some(PreToolDecision::ask(
        Some(reason),
        Some(json!({ "en": en, "zh": zh })),
    ))
}

/// 接上审批判定。
pub(crate) fn register(ctx: &Context, schedule: &Arc<Schedule>, engine: &Arc<Engine>) {
    let (schedule, engine) = (Arc::downgrade(schedule), Arc::downgrade(engine));
    ctx.on_waterfall::<ToolsPreExecute, _, _>(move |exec: ToolExecution, next| {
        let decision = schedule
            .upgrade()
            .zip(engine.upgrade())
            .and_then(|(schedule, engine)| {
                let deleting = match exec.name.as_str() {
                    "schedule_delete" => true,
                    "schedule_update" => false,
                    _ => return None,
                };
                let arguments = args::parse(&exec.arguments);
                let id = arguments["id"].as_str()?;
                let title = foreign_task(&schedule, &exec.agent.id, id)?;
                // 会话不在宿主上时按只读、能询问：问不出去时核心按拒绝处理
                let (mode, can_ask) = match engine.permissions(&exec.agent.id) {
                    Ok(Some(permissions)) => (
                        permissions.mode,
                        permissions.policy != ApprovalPolicy::Never,
                    ),
                    _ => (SandboxMode::ReadOnly, true),
                };
                self::decision(mode, can_ask, deleting, &title)
            });
        async move {
            match decision {
                None => next.run(exec).await,
                // 询问之前先让下游判：下游的拒绝优先
                Some(ask @ PreToolDecision::Ask { .. }) => match next.run(exec).await {
                    PreToolDecision::Allow => ask,
                    downstream => downstream,
                },
                Some(decision) => decision,
            }
        }
    });
}
