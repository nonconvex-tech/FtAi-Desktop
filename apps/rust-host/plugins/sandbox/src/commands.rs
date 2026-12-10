//! 一条 shell 命令对照命令规则与危险命令启发式的结论，以及审批卡片上「始终允许」的候选前缀（照 0.12 的 commands.ts）。
//! 纯函数，不读文件。
//!
//! 结论的含义同旧版（`core/src/exec_policy.rs`）：
//! - 命令拆成各段后逐段匹配规则，取最严的决定；
//! - 每一段都命中 allow 规则（且没有更严的）时，命令在沙箱外执行、不问；
//! - 危险命令只看没有命中规则的段：规则是用户明确写下的，优先于启发式；
//! - 工具不把命令放进沙箱时（Windows 的 pwsh），除完全访问外，每条没有全部命中 allow 的命令都要批准。
//!
//! 拆不开的命令（见 shell_words.rs）不套规则、不判危险。
//!
//! 经 shell 模拟键鼠、读界面或截屏的命令（见 ui_automation.rs）不论拆不拆得开都判，判出来的一律拒绝：不看权限模式、
//! 审批策略与提权申请，用户的 allow 规则也不能让它在沙箱外执行。

use ftai_agent::permissions::SandboxMode;
use ftai_ext::{PreToolDecision, ToolErrorInfo};

use crate::dangerous::{
    is_dangerous_command, is_dangerous_powershell_script, is_dangerous_powershell_words,
};
use crate::rules::{Decision, RuleSet};
use crate::shell_words::{ShellDialect, plain_commands};
use crate::ui_automation::{UiAutomation, ui_automation_in_command};

/// 拒绝与「问不了」时的错误名（同 0.12）。
const ERROR_NAME: &str = "ftai-command-rules";

/// 一条命令的结论。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandAssessment {
    /// 命中的规则里最严的决定；没有命中任何规则时为 None。
    pub decision: Option<Decision>,
    /// 给出这个决定的规则所带的理由。
    pub justification: Option<String>,
    /// 每一段都命中 allow 规则：在沙箱外执行，不问。
    pub allowed: bool,
    /// 有没有命中规则的段被启发式判为危险。
    pub dangerous: bool,
    /// 命令里经 shell 操作或查看界面的成分，有值时一律拒绝。
    pub ui_automation: Option<UiAutomation>,
}

/// 判断一条命令。`windows` 时按 Windows 的规则额外检查危险命令（宿主在 Windows 上，或 pwsh 的命令）。
pub fn assess_command(
    command: &str,
    dialect: ShellDialect,
    rules: &RuleSet,
    windows: bool,
) -> CommandAssessment {
    let pwsh = dialect == ShellDialect::Pwsh;
    // 模拟键鼠、读界面与截屏要在「拆不开就返回」之前判：这类命令常带重定向、命令替换或 heredoc
    let ui_automation = ui_automation_in_command(command, dialect);
    // 拆不开的 bash 命令不判危险（同旧版）；PowerShell 脚本旧版本来就是整条按 shlex 粗拆后检查的，照旧
    let Some(commands) = plain_commands(command, dialect) else {
        return CommandAssessment {
            dangerous: pwsh && is_dangerous_powershell_script(command),
            ui_automation,
            ..CommandAssessment::default()
        };
    };
    let mut assessment = CommandAssessment {
        allowed: true,
        ui_automation,
        ..CommandAssessment::default()
    };
    for argv in &commands {
        let matched = rules.matching(argv);
        if matched.is_empty() {
            assessment.allowed = false;
            assessment.dangerous |= is_dangerous_command(argv, windows || pwsh)
                || (pwsh && is_dangerous_powershell_words(argv));
            continue;
        }
        for rule in matched {
            if assessment
                .decision
                .is_none_or(|current| rule.decision > current)
            {
                assessment.decision = Some(rule.decision);
                assessment.justification = rule.justification.clone();
            }
        }
    }
    // 用户的 allow 规则不能让模拟键鼠、截屏的命令在沙箱外执行
    assessment.allowed &= assessment.decision == Some(Decision::Allow) && ui_automation.is_none();
    assessment
}

/// 太宽的前缀：允许它们几乎等于允许任意脚本或任意子命令，不作为「始终允许」的候选（旧版
/// `BANNED_PREFIX_SUGGESTIONS`）。
const BANNED_PREFIXES: &[&[&str]] = &[
    &["/bin/bash"],
    &["/bin/bash", "-c"],
    &["/bin/bash", "-lc"],
    &["/bin/sh"],
    &["/bin/sh", "-c"],
    &["/bin/sh", "-lc"],
    &["/bin/zsh"],
    &["/bin/zsh", "-c"],
    &["/bin/zsh", "-lc"],
    &["Rscript"],
    &["bash"],
    &["bash", "-c"],
    &["bash", "-lc"],
    &["bun"],
    &["bun", "-e"],
    &["bun", "run"],
    &["cmd"],
    &["cmd", "/c"],
    &["cmd", "/k"],
    &["cmd.exe"],
    &["cmd.exe", "/c"],
    &["cmd.exe", "/k"],
    &["dash"],
    &["dash", "-c"],
    &["deno"],
    &["deno", "eval"],
    &["env"],
    &["fish"],
    &["fish", "-c"],
    &["git"],
    &["julia"],
    &["julia", "-e"],
    &["ksh"],
    &["ksh", "-c"],
    &["lua"],
    &["lua", "-e"],
    &["node"],
    &["node", "-e"],
    &["nodejs"],
    &["nodejs", "-e"],
    &["npm", "run"],
    &["osascript"],
    &["perl"],
    &["perl", "-e"],
    &["php"],
    &["php", "-r"],
    &["pnpm", "run"],
    &["powershell"],
    &["powershell", "-Command"],
    &["powershell", "-EncodedCommand"],
    &["powershell", "-File"],
    &["powershell", "-c"],
    &["powershell.exe"],
    &["powershell.exe", "-Command"],
    &["powershell.exe", "-EncodedCommand"],
    &["powershell.exe", "-File"],
    &["powershell.exe", "-c"],
    &["pwsh"],
    &["pwsh", "-Command"],
    &["pwsh", "-EncodedCommand"],
    &["pwsh", "-File"],
    &["pwsh", "-c"],
    &["pwsh", "-e"],
    &["pwsh", "-ec"],
    &["pwsh", "-f"],
    &["py"],
    &["py", "-3"],
    &["pypy"],
    &["pypy3"],
    &["python"],
    &["python", "-"],
    &["python", "-c"],
    &["python3"],
    &["python3", "-"],
    &["python3", "-c"],
    &["pythonw"],
    &["pyw"],
    &["rm"],
    &["ruby"],
    &["ruby", "-e"],
    &["sh"],
    &["sh", "-c"],
    &["sh", "-lc"],
    &["sudo"],
    &["yarn", "run"],
    &["zsh"],
    &["zsh", "-c"],
    &["zsh", "-lc"],
];

/// 前缀是否不能作为「始终允许」的规则：为空，或与太宽的前缀逐个 token 相同。
pub fn is_banned_prefix(prefix: &[String]) -> bool {
    prefix.is_empty() || BANNED_PREFIXES.iter().any(|banned| banned == &prefix)
}

/// 审批卡片上「始终允许」的候选前缀：命令是单条纯命令、没有命中任何规则、整条参数列表不是太宽的前缀时，取整条参数
/// 列表。命中了规则的命令不给候选：prompt 规则是用户要求逐次批准的，不能被 allow 覆盖。
pub fn allow_prefix_proposal(
    command: &str,
    dialect: ShellDialect,
    rules: &RuleSet,
) -> Option<Vec<String>> {
    let mut commands = plain_commands(command, dialect)?;
    let argv = commands.pop().filter(|_| commands.is_empty())?;
    (rules.matching(&argv).is_empty() && !is_banned_prefix(&argv)).then_some(argv)
}

/// 一次 shell 工具调用所处的情形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandCall {
    /// 会话当前的沙箱模式。
    pub mode: SandboxMode,
    /// 参数里带了严格变宽的提权申请：工具执行时会另行审批。
    pub escalates: bool,
    /// 会话的审批策略允许询问（不是 never）。
    pub can_ask: bool,
    /// 工具把命令放进沙箱。不放时同旧版的 Windows：除完全访问外每条命令都要批准。
    pub confined: bool,
}

/// 危险命令询问时的原因（0.12 另有中文的 displayReason；Rust 的 ask 只带一个原因，同 packs 的写工具）。
const DANGEROUS_REASON: &str =
    "This command may force-delete files or open a web page in another program.";
const RULE_REASON: &str = "The user's command rules require approval for this command.";

fn cannot_ask(why: &str) -> PreToolDecision {
    PreToolDecision::Deny {
        reason: format!(
            "{why} Approval cannot be requested in the current permission mode, so the command was not run."
        ),
        info: Some(ToolErrorInfo::new(
            ERROR_NAME,
            "COMMAND_APPROVAL_UNAVAILABLE",
        )),
    }
}

/// 这条命令被规则禁止时的说明，工具调用与 `ctx.shell` 共用。
pub fn forbidden_reason(assessment: &CommandAssessment) -> Option<String> {
    (assessment.decision == Some(Decision::Forbidden)).then(|| {
        let because = assessment
            .justification
            .as_deref()
            .map_or_else(String::new, |reason| format!(": {reason}"));
        format!(
            "This command is blocked by the user's command rules{because}. Do not retry it or work around the rule; tell the user if the task needs it."
        )
    })
}

/// 经 shell 模拟键鼠、读界面或截屏被拒时给模型的说明（口吻同 [`forbidden_reason`]）。不提工具名：电脑操控关着时也会给出
/// 这条结果，模型那时看不到那些工具，所以按条件说「有专门的工具就用它，否则告诉用户做不到」。System Events 那条只陈述命令
/// 点名了它：点名即拒，不论这条命令是不是在模拟输入。
fn ui_automation_reason(found: UiAutomation) -> &'static str {
    match found {
        UiAutomation::SystemEvents => {
            "This command addresses System Events (by name, bundle id or its four-character code). Commands that address System Events are never allowed from the shell, in any permission mode, because it scripts other apps' interfaces and input. Do not retry it or use another command or script to do the same. If you have a tool made for operating apps, use it; otherwise tell the user this step cannot be done."
        }
        UiAutomation::InputTool => {
            "This command simulates keyboard or mouse input (for example cliclick, or CoreGraphics event calls from a script or interpreter). Simulating input is never allowed from the shell, in any permission mode. Do not retry it or use another command or script to do the same. If you have a tool made for operating apps, use it; otherwise tell the user this step cannot be done."
        }
        UiAutomation::ScreenCapture => {
            "This command captures or records the screen (screencapture, a screen recording, or capture calls through an interpreter or CoreGraphics). Screen capture is never allowed from the shell, in any permission mode. Do not retry it or use another command or script to capture the screen. If you have a tool made for screenshots, use it; otherwise tell the user this step cannot be done."
        }
        UiAutomation::UncheckableScript => {
            "This command runs a script whose content cannot be checked: an osascript script that is compiled, missing, unreadable, piped in, built at run time or loads another script, or an Automator workflow. Such scripts are never allowed from the shell, in any permission mode. To make a script checkable, pass its text with osascript -e, or give a text file by absolute path and set workdir instead of using cd. If you have a tool made for this task, use it; otherwise tell the user this step cannot be done."
        }
    }
}

/// 按规则与危险命令的结论改判一次 shell 工具调用：拒绝或询问；不需要改判时为 None，交给下游。
pub fn command_decision(
    assessment: &CommandAssessment,
    call: CommandCall,
) -> Option<PreToolDecision> {
    // 模拟键鼠、读界面与截屏只归电脑操控：在提权直通、询问与沙箱判断之前拒绝，不看模式、审批策略与提权申请
    if let Some(found) = assessment.ui_automation {
        return Some(PreToolDecision::Deny {
            reason: ui_automation_reason(found).to_owned(),
            info: Some(ToolErrorInfo::new(
                ERROR_NAME,
                "COMMAND_UI_AUTOMATION_BLOCKED",
            )),
        });
    }
    let justification = assessment.justification.as_deref();
    if let Some(reason) = forbidden_reason(assessment) {
        return Some(PreToolDecision::Deny {
            reason,
            info: Some(ToolErrorInfo::new(ERROR_NAME, "COMMAND_FORBIDDEN")),
        });
    }
    match assessment.decision {
        Some(Decision::Prompt) => {
            if call.escalates {
                return None;
            }
            if !call.can_ask {
                let because =
                    justification.map_or_else(String::new, |reason| format!(" ({reason})"));
                return Some(cannot_ask(&format!(
                    "The user's command rules require approval for this command{because}."
                )));
            }
            return Some(PreToolDecision::ask(
                Some(justification.unwrap_or(RULE_REASON).to_owned()),
                None,
            ));
        }
        _ => {}
    }
    if call.escalates {
        return None;
    }
    // 不进沙箱时每条都要批准（完全访问除外）；危险命令照常带上危险的说明
    let unconfined = !call.confined && call.mode != SandboxMode::DangerFullAccess;
    if assessment.dangerous && (call.mode == SandboxMode::WorkspaceWrite || unconfined) {
        if !call.can_ask {
            return Some(cannot_ask(
                "This command may force-delete files or open a web page in another program and needs approval.",
            ));
        }
        return Some(PreToolDecision::ask(Some(DANGEROUS_REASON.into()), None));
    }
    if unconfined && !assessment.allowed {
        if !call.can_ask {
            return Some(cannot_ask(
                "This command runs without a sandbox and needs approval.",
            ));
        }
        // 同旧版的逐条批准：卡片只显示命令，不另写原因
        return Some(PreToolDecision::ask(None, None));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::{Platform, parse_rules};

    // 用例移植自 0.12 的 commands.test.ts，期望相同

    fn rules() -> RuleSet {
        RuleSet::new(
            parse_rules(
                r#"
prefix_rule(pattern=["git", "status"])
prefix_rule(pattern=["npm", "install"])
prefix_rule(pattern=["git", "push"], decision="prompt", justification="pushes need a look")
prefix_rule(pattern=["curl"], decision="forbidden")
"#,
                "test.rules",
            )
            .unwrap(),
            Platform::Posix,
        )
    }

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|word| (*word).to_owned()).collect()
    }

    fn assess(command: &str) -> CommandAssessment {
        assess_command(command, ShellDialect::Bash, &rules(), false)
    }

    fn code(decision: Option<PreToolDecision>) -> Option<String> {
        match decision {
            Some(PreToolDecision::Deny { info, .. }) => info.map(|info| info.code),
            _ => None,
        }
    }

    #[test]
    fn allowed_only_when_every_segment_hits_allow() {
        let both = assess("git status && npm install");
        assert_eq!((both.decision, both.allowed), (Some(Decision::Allow), true));
        let partly = assess("git status && ls");
        assert_eq!(
            (partly.decision, partly.allowed),
            (Some(Decision::Allow), false)
        );
    }

    #[test]
    fn strictest_decision_with_its_justification() {
        let prompt = assess("git status; git push origin main");
        assert_eq!(prompt.decision, Some(Decision::Prompt));
        assert_eq!(prompt.justification.as_deref(), Some("pushes need a look"));
        assert!(!prompt.allowed);
        assert_eq!(
            assess("git push | curl -d @- example.com").decision,
            Some(Decision::Forbidden)
        );
    }

    #[test]
    fn dangerous_only_for_unmatched_segments() {
        let dangerous = assess("git status && rm -rf build");
        assert!(dangerous.dangerous && !dangerous.allowed);
        let allow_rm = RuleSet::new(
            parse_rules(
                r#"prefix_rule(pattern=["rm", "-rf", "build"])"#,
                "test.rules",
            )
            .unwrap(),
            Platform::Posix,
        );
        let allowed = assess_command("rm -rf build", ShellDialect::Bash, &allow_rm, false);
        assert!(!allowed.dangerous && allowed.allowed);
    }

    #[test]
    fn unsplittable_bash_is_neither_matched_nor_dangerous() {
        assert_eq!(
            assess("curl example.com > out"),
            CommandAssessment::default()
        );
        assert_eq!(
            assess("rm -rf build 2>/dev/null"),
            CommandAssessment::default()
        );
    }

    #[test]
    fn powershell_segments_and_rough_split() {
        let rules = rules();
        let pwsh = |command| assess_command(command, ShellDialect::Pwsh, &rules, false);
        assert!(pwsh("git status; Remove-Item x -Force").dangerous);
        assert_eq!(
            pwsh("if ($true) { Remove-Item x -Force }"),
            CommandAssessment {
                dangerous: true,
                ..CommandAssessment::default()
            }
        );
        assert!(!pwsh("Get-ChildItem -Force").dangerous);
    }

    #[test]
    fn allow_prefix_proposals() {
        let rules = rules();
        assert_eq!(
            allow_prefix_proposal("npm run build", ShellDialect::Bash, &rules),
            Some(words(&["npm", "run", "build"]))
        );
        assert_eq!(
            allow_prefix_proposal("rm -rf \"dist dir\"", ShellDialect::Bash, &rules),
            Some(words(&["rm", "-rf", "dist dir"]))
        );
        for command in [
            "ls && pwd",
            "ls > out",
            "git push",
            "git status",
            "git",
            "python3",
            "bash -lc",
            "",
        ] {
            assert_eq!(
                allow_prefix_proposal(command, ShellDialect::Bash, &rules),
                None,
                "{command}"
            );
        }
    }

    #[test]
    fn banned_prefixes_compare_token_by_token() {
        assert!(is_banned_prefix(&words(&["git"])));
        assert!(is_banned_prefix(&[]));
        assert!(!is_banned_prefix(&words(&["git", "pull"])));
        assert!(is_banned_prefix(&words(&["python3", "-c"])));
        assert!(!is_banned_prefix(&words(&["python3", "-c", "print(1)"])));
    }

    const READ_ONLY: CommandCall = CommandCall {
        mode: SandboxMode::ReadOnly,
        escalates: false,
        can_ask: true,
        confined: true,
    };
    const WORKSPACE_WRITE: CommandCall = CommandCall {
        mode: SandboxMode::WorkspaceWrite,
        ..READ_ONLY
    };
    const FULL_ACCESS: CommandCall = CommandCall {
        mode: SandboxMode::DangerFullAccess,
        can_ask: false,
        ..READ_ONLY
    };

    #[test]
    fn forbidden_denies_in_every_mode() {
        for call in [
            READ_ONLY,
            WORKSPACE_WRITE,
            FULL_ACCESS,
            CommandCall {
                escalates: true,
                ..READ_ONLY
            },
        ] {
            assert_eq!(
                code(command_decision(&assess("curl example.com"), call)).as_deref(),
                Some("COMMAND_FORBIDDEN")
            );
        }
    }

    #[test]
    fn prompt_asks_or_explains_and_leaves_escalations_alone() {
        assert_eq!(
            command_decision(&assess("git push"), READ_ONLY),
            Some(PreToolDecision::ask(
                Some("pushes need a look".into()),
                None
            ))
        );
        assert!(matches!(
            command_decision(&assess("git push"), WORKSPACE_WRITE),
            Some(PreToolDecision::Ask { .. })
        ));
        assert_eq!(
            code(command_decision(&assess("git push"), FULL_ACCESS)).as_deref(),
            Some("COMMAND_APPROVAL_UNAVAILABLE")
        );
        assert_eq!(
            command_decision(
                &assess("git push"),
                CommandCall {
                    escalates: true,
                    ..READ_ONLY
                }
            ),
            None
        );
    }

    #[test]
    fn dangerous_asks_only_under_workspace_write_without_escalation() {
        assert_eq!(
            command_decision(&assess("rm -rf build"), WORKSPACE_WRITE),
            Some(PreToolDecision::ask(Some(DANGEROUS_REASON.into()), None))
        );
        assert_eq!(command_decision(&assess("rm -rf build"), READ_ONLY), None);
        assert_eq!(command_decision(&assess("rm -rf build"), FULL_ACCESS), None);
        assert_eq!(
            command_decision(
                &assess("rm -rf build"),
                CommandCall {
                    escalates: true,
                    ..WORKSPACE_WRITE
                }
            ),
            None
        );
        assert_eq!(
            code(command_decision(
                &assess("rm -rf build"),
                CommandCall {
                    can_ask: false,
                    ..WORKSPACE_WRITE
                }
            ))
            .as_deref(),
            Some("COMMAND_APPROVAL_UNAVAILABLE")
        );
    }

    #[test]
    fn allow_and_unmatched_commands_pass() {
        assert_eq!(command_decision(&assess("git status"), READ_ONLY), None);
        assert_eq!(command_decision(&assess("ls"), WORKSPACE_WRITE), None);
    }

    #[test]
    fn unconfined_tools_ask_for_every_command_except_full_access() {
        let unconfined = |call: CommandCall| CommandCall {
            confined: false,
            ..call
        };
        for call in [unconfined(READ_ONLY), unconfined(WORKSPACE_WRITE)] {
            assert_eq!(
                command_decision(&assess("ls"), call),
                Some(PreToolDecision::ask(None, None))
            );
            assert_eq!(
                command_decision(&assess("rm -rf build"), call),
                Some(PreToolDecision::ask(Some(DANGEROUS_REASON.into()), None))
            );
            assert_eq!(
                command_decision(&assess("git push"), call),
                Some(PreToolDecision::ask(
                    Some("pushes need a look".into()),
                    None
                ))
            );
            assert_eq!(command_decision(&assess("git status"), call), None);
            assert_eq!(
                code(command_decision(&assess("curl example.com"), call)).as_deref(),
                Some("COMMAND_FORBIDDEN")
            );
        }
        assert_eq!(
            command_decision(&assess("ls"), unconfined(FULL_ACCESS)),
            None
        );
        assert_eq!(
            code(command_decision(
                &assess("ls"),
                CommandCall {
                    can_ask: false,
                    ..unconfined(WORKSPACE_WRITE)
                }
            ))
            .as_deref(),
            Some("COMMAND_APPROVAL_UNAVAILABLE")
        );
    }
}
