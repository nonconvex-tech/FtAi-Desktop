//! 命令规则（宿主协议方法 `ftaiCommandRules.*`），照 0.12 `@ftai/plugin-sandbox` 的命令规则那一半（command-rules.ts）。
//! 断网、主目录读取范围、保护目录与文件工具的围栏已在 Agent 核心（`ftai_agent::sandbox`，⑤-3、⑤-4），这里只剩命令规则：
//! `$FTAI_HOME/rules/*.rules`（rule_store.rs）的前缀规则与危险命令（commands.rs），在 `tools/pre-execute` 按规则改判：
//!
//! | 结论 | 请求批准 | 替我审批 | 完全访问 |
//! |---|---|---|---|
//! | forbidden | 拒绝 | 拒绝（不送审） | 拒绝 |
//! | prompt | 问用户 | 审查者审 | 拒绝，说明当前模式不能询问 |
//! | 危险命令 | 不判 | 审查者审 | 不判 |
//! | 不进沙箱的工具（Windows 的 pwsh，没有能用的 bwrap 时 Linux 的 bash）的其余命令 | 问用户 | 审查者审 | 放行 |
//!
//! - allow：bash 上每一段都命中 allow 规则的命令经核心的 `sandbox/unconfined` 判定点原样执行、不包运行器（0.12 的
//!   `allowedByRules`）。读不了规则时不放宽，照常进沙箱。pwsh 本来就不进沙箱，命中 allow 就不问。
//! - 危险命令在工作区可写模式下判断，pwsh 在只读模式下也判：只读沙箱本来就写不了，完全访问同旧版不判。
//! - 这次调用本身申请了严格更宽的提权时，提权的审批或审查会问到，prompt 与危险命令不再另问一次。pwsh 不认提权参数
//!   （带了由工具报错），不算申请。
//! - pwsh 与不进沙箱的 bash 由核心注册为要批准的工具：下游的默认结论是询问，本插件不在时每条都问。规则不再要求批准（命中 allow、
//!   完全访问）时由这里改判放行；这时下游的询问分不出是核心的默认还是 TS 插件给的，一并改判，下游的拒绝与取消照旧优先。
//! - 审批策略是 never 的会话（完全访问、子 Agent）问不了：需要问的直接拒绝并说明，而不是让核心按「用户拒绝」处理。
//! - 「替我审批」下的询问由核心交给审查者（guardian 插件），这里照常给出 ask。
//! - 读不了规则文件（权限、I/O 错误）时拒绝这次调用，不在规则缺失的情况下执行（同 0.12 监听抛错）。
//!
//! 经 shell 模拟键鼠、读界面或截屏的 bash / pwsh 命令（ui_automation.rs）在所有模式下拒绝，排在上表与提权之前，allow 规则
//! 也不放宽。osascript 要执行、osacompile 要编译的脚本不在命令里时（脚本文件、`<` 重定向、`cat 文件 |`、正文里的
//! `$(cat 文件)`），按调用的 `workdir`（没有时按会话目录）读出文件内容再判；读不出、不是文本或来源看不出（下载、读入、
//! 继承来的标准输入、换过目录之后的相对路径等）的同样拒绝。
//!
//! 插件经 `ctx.shell` 跑的命令（`sandbox/shell-command`）只判 forbidden，读不了规则时同样拒绝：它们总在沙箱里，没有询问，也不放宽。
//!
//! 界面在命令的审批卡片上经 `allowPrefixProposal` 取「始终允许」的候选前缀，用户选它时经 `allowPrefix` 写入规则文件。
//!
//! 与 0.12 的差别：询问只带英文原因（扩展点表的 ask 没有按语言显示的说明，同 packs 的写工具）。

pub mod commands;
pub mod dangerous;
pub mod rule_store;
pub mod rules;
pub mod shell_words;
pub mod ui_automation;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use ftai_agent::engine::Engine;
use ftai_agent::permissions::{ApprovalPolicy, SandboxMode};
use ftai_agent::remote::ENGINE;
use ftai_agent::sandbox::is_wider;
use ftai_ext::{
    ApiError, PreToolDecision, ShellCommandCheck, ShellCommandPoint, ToolErrorInfo, ToolExecution,
    ToolsPreExecute, Unconfined, UnconfinedPoint,
};
use ftai_framework::{Context, PluginSpec};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::commands::{
    CommandCall, allow_prefix_proposal, assess_command, command_decision, forbidden_reason,
    is_banned_prefix,
};
use crate::rule_store::RuleStore;
use crate::shell_words::ShellDialect;
use crate::ui_automation::{
    ExternalScript, UiAutomation, osascript_external_scripts, ui_automation_in_script,
};

/// osascript 要执行的脚本文件超过这个大小时不读、按看不出处理：手写的 AppleScript / JXA 源码远小于它，而这一步在每次
/// 工具调用执行前同步等着，不该把大文件整个读进内存。
const MAX_SCRIPT_BYTES: u64 = 1024 * 1024;

/// 执行 shell 命令的工具：命令语法，以及命令是否在沙箱里执行。
fn shell_tool(name: &str) -> Option<(ShellDialect, bool)> {
    match name {
        // 这台机器有没有能用的运行器，宿主启动时已探测（核心的 `tool-bash`），这里取缓存
        "bash" => Some((
            ShellDialect::Bash,
            ftai_agent::sandbox::commands_sandboxed(),
        )),
        // 只在 Windows 上注册（核心的 `tool-pwsh`）：命令不进沙箱，一律以完全访问执行
        "pwsh" => Some((ShellDialect::Pwsh, false)),
        _ => None,
    }
}

/// 会话此刻的工作目录（bash 工具起命令时用的那个，含 `working_directory` 换过的）；会话读不出时退回调用里带的会话目录。
fn session_directory(engine: &Engine, exec: &ToolExecution) -> Option<PathBuf> {
    match engine.session(&exec.agent.id) {
        Ok(Some(session)) => Some(engine.working_directory(&session)),
        _ => exec.agent.cwd.as_ref().map(PathBuf::from),
    }
}

/// 命令里相对路径的基准：调用参数的 `workdir`（相对路径时拼在会话目录后，同 bash 工具），没有时是会话目录。
fn script_base(args: &Value, session: Option<PathBuf>) -> Option<PathBuf> {
    match args["workdir"].as_str() {
        Some(dir) if Path::new(dir).is_absolute() => Some(PathBuf::from(dir)),
        Some(dir) => session.map(|cwd| cwd.join(dir)),
        None => session,
    }
}

/// 命令里写的脚本路径：`~` 开头的按主目录展开，相对路径拼在基准后；定不下来时为 None。
fn script_path(path: &str, base: Option<&Path>) -> Option<PathBuf> {
    if path == "~" || path.starts_with("~/") {
        let home = PathBuf::from(std::env::var_os("HOME")?);
        return Some(home.join(path.trim_start_matches('~').trim_start_matches('/')));
    }
    if Path::new(path).is_absolute() {
        return Some(PathBuf::from(path));
    }
    base.map(|base| base.join(path))
}

/// osascript / osacompile 在命令文本之外要执行或编译的脚本：逐个读出内容判断。定不下路径、读不到、不存在、不是普通文件、太大或来源看不出的
/// 一律按看不出处理（失败关闭：判定时读不到的，可能是同一条命令里先下载、再执行的脚本）。
async fn external_scripts_automation(
    scripts: Vec<ExternalScript>,
    base: Option<&Path>,
) -> Option<UiAutomation> {
    for script in scripts {
        let found = match script {
            ExternalScript::Unknown => Some(UiAutomation::UncheckableScript),
            ExternalScript::File(path) => match script_path(&path, base) {
                Some(path) => script_file_automation(&path).await,
                None => Some(UiAutomation::UncheckableScript),
            },
        };
        if found.is_some() {
            return found;
        }
    }
    None
}

/// 一个脚本文件的判定。只读普通文件：命名管道与设备（如 `/dev/stdin`）读起来可能一直等着。
async fn script_file_automation(path: &Path) -> Option<UiAutomation> {
    let readable = tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_SCRIPT_BYTES);
    if !readable {
        return Some(UiAutomation::UncheckableScript);
    }
    match tokio::fs::read(path).await {
        // 读的时候文件又变大了，同样不判
        Ok(source) if source.len() as u64 <= MAX_SCRIPT_BYTES => ui_automation_in_script(&source),
        _ => Some(UiAutomation::UncheckableScript),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// `$FTAI_HOME`：规则在它下面的 `rules/`，与旧版共用。
    pub ftai_home: PathBuf,
}

/// 命令规则：规则文件与判定。
pub struct CommandRules {
    store: RuleStore,
    engine: Weak<Engine>,
}

impl CommandRules {
    pub fn new(ftai_home: PathBuf, engine: Weak<Engine>) -> CommandRules {
        CommandRules {
            store: RuleStore::new(ftai_home.join("rules")),
            engine,
        }
    }

    /// 一次工具调用执行前按规则改判：不是 shell 工具、或不需要改判时为 None，交给下游。不进沙箱的工具在规则不要求批准时
    /// 为放行（见模块说明）。
    async fn decide(&self, exec: &ToolExecution) -> Option<PreToolDecision> {
        let (dialect, confined) = shell_tool(&exec.name)?;
        let args = ftai_agent::args::parse(&exec.arguments);
        let command = args["command"].as_str()?;
        let engine = self.engine.upgrade()?;
        let permissions = engine.permissions(&exec.agent.id).ok().flatten()?;
        let rules = match self.store.current().await {
            Ok(rules) => rules,
            Err(error) => {
                return Some(PreToolDecision::Deny {
                    reason: format!(
                        "The user's command rules could not be read, so the command was not run: {error}"
                    ),
                    info: Some(ToolErrorInfo::new(
                        "ftai-command-rules",
                        "COMMAND_RULES_UNREADABLE",
                    )),
                });
            }
        };
        // 只有严格变宽的申请会在工具体内另行审批（同 0.12 的 effectiveMode）；不进沙箱的工具没有提权
        let escalates = confined
            && args["sandbox_permissions"]
                .as_str()
                .is_some_and(|requested| {
                    let requested = SandboxMode::parse(requested);
                    is_wider(requested, permissions.mode)
                });
        let mut assessment = assess_command(command, dialect, &rules, cfg!(windows));
        // 命令文本里看不出时，再看 osascript 在命令之外要执行的脚本
        if assessment.ui_automation.is_none() {
            let scripts = osascript_external_scripts(command, dialect);
            if !scripts.is_empty() {
                let base = script_base(&args, session_directory(&engine, exec));
                assessment.ui_automation =
                    external_scripts_automation(scripts, base.as_deref()).await;
                assessment.allowed &= assessment.ui_automation.is_none();
            }
        }
        let decision = command_decision(
            &assessment,
            CommandCall {
                mode: permissions.mode,
                escalates,
                can_ask: permissions.policy != ApprovalPolicy::Never,
                confined,
            },
        );
        match decision {
            None if !confined => Some(PreToolDecision::Allow),
            decision => decision,
        }
    }

    /// 受限的命令进沙箱之前：bash 的命令每一段都命中 allow 规则时原样执行（用户明确允许的命令不受沙箱限制，同旧版）。
    /// 读不了规则时不放宽。
    async fn allows_unconfined(&self, input: &Unconfined) -> bool {
        if input.shell != "bash" {
            return false;
        }
        match self.store.current().await {
            Ok(rules) => {
                assess_command(&input.command, ShellDialect::Bash, &rules, cfg!(windows)).allowed
            }
            Err(error) => {
                tracing::warn!("ftai-command-rules: reading the rules failed: {error}");
                false
            }
        }
    }

    /// 插件经 `ctx.shell` 要跑的命令：规则禁止或读不了规则时给出错误（失败关闭，同工具调用）。
    async fn shell_command_denied(&self, input: &ShellCommandCheck) -> Option<ApiError> {
        let Some((dialect, _)) = shell_tool(&input.shell) else {
            return Some(ApiError::new(
                "COMMAND_RULES_UNREADABLE",
                format!("unknown shell {}", input.shell),
            ));
        };
        let rules = match self.store.current().await {
            Ok(rules) => rules,
            Err(error) => {
                return Some(ApiError::new(
                    "COMMAND_RULES_UNREADABLE",
                    format!(
                        "The user's command rules could not be read, so the command was not run: {error}"
                    ),
                ));
            }
        };
        let assessment = assess_command(&input.command, dialect, &rules, cfg!(windows));
        forbidden_reason(&assessment).map(|reason| ApiError::new("COMMAND_FORBIDDEN", reason))
    }

    /// 审批卡片上「始终允许」的候选前缀；不是 shell 工具或不该给候选时为 None。
    pub async fn allow_prefix_proposal(
        &self,
        tool_name: &str,
        command: &str,
    ) -> Result<Option<Vec<String>>, RemoteError> {
        let Some((dialect, _)) = shell_tool(tool_name) else {
            return Ok(None);
        };
        let rules = self.store.current().await.map_err(RemoteError::internal)?;
        Ok(allow_prefix_proposal(command, dialect, &rules))
    }

    /// 用户在审批卡片上选了「始终允许」：在 `default.rules` 追加一条 allow 规则，之后以它开头的命令在沙箱外执行、不再
    /// 询问。已有同样的规则时不重复写。
    pub async fn allow_prefix(&self, prefix: Vec<String>) -> Result<(), RemoteError> {
        if is_banned_prefix(&prefix) {
            return Err(RemoteError::new(
                "ftai-command-rules/invalid-prefix",
                "this prefix is too broad to allow",
            )
            .with_details(json!({ "prefix": prefix })));
        }
        self.store
            .append_allow_rule(&prefix)
            .await
            .map_err(|error| {
                let message = error.to_string();
                RemoteError::new(
                    "ftai-command-rules/write-failed",
                    format!("cannot write the command rule: {message}"),
                )
                .with_details(json!({ "message": message }))
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProposalParams {
    tool_name: String,
    command: String,
}

#[derive(Deserialize)]
struct AllowPrefixParams {
    prefix: Vec<String>,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("sandbox", |ctx: Context, config: Config| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let rules = Arc::new(CommandRules::new(config.ftai_home, Arc::downgrade(&engine)));
        register(&ctx, &rules);

        let shared = rules.clone();
        remote.call(
            &ctx,
            "ftaiCommandRules.allowPrefixProposal",
            move |params: ProposalParams| {
                let rules = shared.clone();
                async move {
                    rules
                        .allow_prefix_proposal(&params.tool_name, &params.command)
                        .await
                }
            },
        )?;
        let shared = rules.clone();
        remote.call(
            &ctx,
            "ftaiCommandRules.allowPrefix",
            move |params: AllowPrefixParams| {
                let rules = shared.clone();
                async move { rules.allow_prefix(params.prefix).await }
            },
        )?;
        Ok(())
    })
    .inject(&[ENGINE.name(), REMOTE.name()])
}

/// 挂三个判定点。监听只持弱引用，插件撤销时随作用域撤掉。
fn register(ctx: &Context, rules: &Arc<CommandRules>) {
    let deciding = Arc::downgrade(rules);
    ctx.on_waterfall::<ToolsPreExecute, _, _>(move |exec: ToolExecution, next| {
        let rules = deciding.clone();
        async move {
            let decision = match rules.upgrade() {
                Some(rules) => rules.decide(&exec).await,
                None => None,
            };
            match decision {
                None => next.run(exec).await,
                // 询问与放行之前先让下游判：下游的拒绝、取消优先；下游的询问（pwsh 上是核心的默认结论）由这里的结论代替
                Some(ours @ (PreToolDecision::Allow | PreToolDecision::Ask { .. })) => {
                    match next.run(exec).await {
                        PreToolDecision::Allow | PreToolDecision::Ask { .. } => ours,
                        downstream => downstream,
                    }
                }
                Some(decision) => decision,
            }
        }
    });
    let confining = Arc::downgrade(rules);
    ctx.on_waterfall::<UnconfinedPoint, _, _>(move |input: Unconfined, next| {
        let rules = confining.clone();
        async move {
            let allowed = match rules.upgrade() {
                Some(rules) => rules.allows_unconfined(&input).await,
                None => false,
            };
            if allowed { true } else { next.run(input).await }
        }
    });
    let checking = Arc::downgrade(rules);
    ctx.on_waterfall::<ShellCommandPoint, _, _>(move |input: ShellCommandCheck, next| {
        let rules = checking.clone();
        async move {
            let denied = match rules.upgrade() {
                Some(rules) => rules.shell_command_denied(&input).await,
                None => None,
            };
            match denied {
                None => next.run(input).await,
                denied => denied,
            }
        }
    });
}
