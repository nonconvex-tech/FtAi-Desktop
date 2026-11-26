//! 回给主模型的文本（照 0.12 的 messages.ts）。拒绝、超时、失败三种说明按顶层会话与委派子 agent 区分：
//! 结论只回模型、从不询问用户；顶层会话可引导在说明风险后询问用户，委派子 agent 中绝不要求询问用户或重做被拒操作。

const REJECTION_INSTRUCTIONS: &str = "Do not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.";
const REJECTION_SUBAGENT_INSTRUCTIONS: &str = "Do not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or stop and report the blocked action and limitation to your parent agent.";

/// 审查超时。
pub const TIMEOUT_MESSAGE: &str = "The automatic permission approval review did not finish before its deadline. Do not assume the action is unsafe based on the timeout alone. You may retry once, or ask the user for guidance or explicit approval.";
/// 子 agent 下的审查超时提示：不引导询问用户，允许重试一次或向父 agent 回报限制。
pub const TIMEOUT_SUBAGENT_MESSAGE: &str = "The automatic permission approval review did not finish before its deadline. Do not assume the action is unsafe based on the timeout alone. You may retry once, or state the limitation in your reply to your parent agent.";

const REVIEW_FAILURE_INSTRUCTIONS: &str = "The action was not executed because automatic approval review could not be completed. This is a review failure, not a determination that the action is unsafe. Do not bypass the approval check; resolve the error or ask the user for guidance.";
const REVIEW_FAILURE_SUBAGENT_INSTRUCTIONS: &str = "The action was not executed because automatic approval review could not be completed. This is a review failure, not a determination that the action is unsafe. Do not bypass the approval check; resolve the error or state the limitation in your reply to your parent agent.";

/// 审查拒绝：理由加上「不得绕过」的指引（顶层会话）。
pub fn rejection_message(rationale: &str) -> String {
    rejection_message_for(rationale, false)
}

/// 按是否委派子 agent 返回审查拒绝说明；子 agent 中不提示询问用户。
pub fn rejection_message_for(rationale: &str, subagent: bool) -> String {
    let rationale = rationale.trim();
    let reason = if rationale.is_empty() {
        "Auto-reviewer blocked the action without a specific rationale."
    } else {
        rationale
    };
    let instructions = if subagent {
        REJECTION_SUBAGENT_INSTRUCTIONS
    } else {
        REJECTION_INSTRUCTIONS
    };
    format!(
        "This action was blocked by automatic approval review due to unacceptable risk.\nReason: {reason}\n{instructions}"
    )
}

/// 按是否委派子 agent 返回审查超时说明。
pub fn timeout_message(subagent: bool) -> &'static str {
    if subagent {
        TIMEOUT_SUBAGENT_MESSAGE
    } else {
        TIMEOUT_MESSAGE
    }
}

/// 审查自身失败（模型调用失败、输出不合契约等）：说清这不是风险判断，模型可以修复后重试或求助，但不得绕过。
pub fn review_failure_message(detail: &str) -> String {
    review_failure_message_for(detail, false)
}

/// 按是否委派子 agent 返回审查失败说明；子 agent 中改为向父 agent 回报限制。
pub fn review_failure_message_for(detail: &str, subagent: bool) -> String {
    let instructions = if subagent {
        REVIEW_FAILURE_SUBAGENT_INSTRUCTIONS
    } else {
        REVIEW_FAILURE_INSTRUCTIONS
    };
    format!("Automatic approval review failed: {detail}\n{instructions}")
}

/// 服务端没有为会话所用的路由配置审批模型时的失败原因，接在 [`review_failure_message`] 里。与「配置了但调用失败」分开说，
/// 让模型知道重试没有意义。
pub const MODEL_NOT_CONFIGURED_DETAIL: &str = "no automatic approval model is configured on the server for the current model provider. Retrying will not help; ask the user to have an administrator configure the approval model.";
pub const MODEL_NOT_CONFIGURED_SUBAGENT_DETAIL: &str = "no automatic approval model is configured on the server for the current model provider. Retrying will not help; report this configuration limitation to your parent agent.";

/// 按是否委派子 agent 返回未配置审批模型的失败细节。
pub fn model_not_configured_detail(subagent: bool) -> &'static str {
    if subagent {
        MODEL_NOT_CONFIGURED_SUBAGENT_DETAIL
    } else {
        MODEL_NOT_CONFIGURED_DETAIL
    }
}

/// 「替我审批」顶层会话的审批说明（`ftai:guardian` 段，排在核心审批段的位置之后）。核心的审批段在这种会话里留空，这一段是
/// 唯一的审批说明：由审查者审查、要等几秒、结论即最终结论，以及被拒、超时、失败后怎么办。什么时候该提权由沙箱段讲，
/// 这里不再列「需要网络就提权」之类的场合，免得把模型往命令提权上引。
pub const GUARDIAN_CONTEXT: &str = "Approval in this session is automatic: an action that needs approval, such as a sandbox escalation, is checked by an automatic reviewer before it runs, and the user is not asked. Each review takes several seconds, so request escalation only when an action really needs it. The reviewer's decision is final. If the reviewer blocks an action, the tool result explains why: do not work around the block; use a materially safer approach, or explain the risk to the user and retry only after they explicitly agree. If the review times out or fails, the action is not run and the tool result says so; you may retry once or ask the user for guidance.";

/// 「替我审批」委派子 agent 的审批说明：与 `subagent:delegation`（`GUARDIAN_DELEGATION_CONTEXT`）保持一致，绝不提示询问用户
/// 或重试被审查者拒绝的操作。
pub const GUARDIAN_SUBAGENT_CONTEXT: &str = "Approval in this session is automatic: each review takes several seconds, so request escalation only when an action really needs it. The reviewer's decision is final. If the reviewer blocks an action, do not work around the block or retry the denied operation; use a materially safer approach or state the limitation in your reply to your parent agent. If the review times out or fails, the action is not run and the tool result says so.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wording_matches_the_existing_guardian() {
        assert_eq!(
            rejection_message("Sends credentials to an untrusted host."),
            "This action was blocked by automatic approval review due to unacceptable risk.\nReason: Sends credentials to an untrusted host.\nDo not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input."
        );
        assert!(
            review_failure_message("HTTP_500: upstream down")
                .starts_with("Automatic approval review failed: HTTP_500: upstream down\n")
        );
    }

    #[test]
    fn subagent_messages_never_tell_the_subagent_to_ask_the_user() {
        for text in [
            rejection_message_for("risky", true),
            timeout_message(true).to_owned(),
            review_failure_message_for("upstream error", true),
            review_failure_message_for(model_not_configured_detail(true), true),
            GUARDIAN_SUBAGENT_CONTEXT.to_owned(),
        ] {
            assert!(!text.to_lowercase().contains("user"), "{text}");
            assert!(
                text.contains("parent agent") || text.contains("tool result says so"),
                "{text}"
            );
        }
    }
}
