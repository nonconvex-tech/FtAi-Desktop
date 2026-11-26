//! 沙箱：0.12 的 `sandbox` 的提权与可写根、0.12 的 `fs-sandbox` 的写入围栏，加上 0.12 FtAi sandbox 插件的读取范围与保护目录
//! （[`scope`]）和文件工具的执行前围栏（[`fence`]）。
//!
//! - 提权：工具参数 `sandbox_permissions` 加 `justification` 为这一次调用申请更宽的模式。与当前模式相同时照常执行；严格
//!   更宽时经审批（crate::approval）批准才用，只管这一次；更窄或不支持时报错。审批在执行任何操作之前完成，原文照搬
//!   0.12 的 `sandbox`。
//!   插件的工具声明了可以申请提权时，由宿主在执行之前定下这一次的模式（[`escalate`]），插件经 `fs.writeBytes` 写入时沿用。
//! - 写入围栏（[`contained`]）：只读拒绝一切写入；工作区可写只许写会话工作区与临时目录下面；完全访问不围。判断的是对模型给的
//!   路径重新定位后的目标，写的也是这个目标。这是对路径的检查，不是内核边界，隔离跑起来的代码是命令沙箱的事。

pub(crate) mod api;
pub mod fence;
pub mod runner;
pub mod scope;

use std::path::{Path, PathBuf};

use ftai_ext::ToolExecution;
use serde_json::{Value, json};

use crate::approval::ApprovalRequest;
use crate::engine::Engine;
use crate::interactions::Outcome;
use crate::permissions::SandboxMode;

/// 一次操作按什么围（0.12 的 `sandbox` 的 SandboxExecutionPolicy）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub mode: SandboxMode,
    /// 工作区可写模式下的可写根：会话建立时的目录。
    pub workspace_root: PathBuf,
}

impl Policy {
    /// 部署默认的围法（0.12 的 `base`）：默认模式、以宿主的默认目录为可写根。不属于任何会话的操作用它，即插件不带
    /// `execution` 的 `ctx.fs` 写入与 `ctx.shell`（插件自己的动作，与用户同权，不归会话的沙箱管），以及
    /// `sandboxPolicy.resolve()` 不给会话时的答复。
    pub(crate) fn deployment_default(engine: &Engine) -> Policy {
        Policy {
            mode: crate::permissions::default_mode(),
            workspace_root: engine.default_cwd().to_path_buf(),
        }
    }
}

/// 可以申请的模式（0.12 的 `sandbox` 的 ESCALATION_TARGETS），也是工具参数的枚举。只读是底，没有申请到只读的。
pub const ESCALATION_TARGETS: [&str; 2] = ["workspace-write", "danger-full-access"];

/// `to` 是否比 `from` 严格更宽（0.12 的 `sandbox` 的 WIDER_MODES）。
pub fn is_wider(to: SandboxMode, from: SandboxMode) -> bool {
    use SandboxMode::*;
    matches!(
        (from, to),
        (ReadOnly, WorkspaceWrite | DangerFullAccess) | (WorkspaceWrite, DangerFullAccess)
    )
}

/// 一次调用的提权申请。理由是模型写的，不可信。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Escalation {
    pub mode: SandboxMode,
    pub justification: String,
}

/// 取出并校验提权的两个参数（0.12 的 `sandbox` 的 validateEscalationArgs）：两个必须一起给，理由不能是空白。两个都没给时为
/// None。参数的类型与枚举已经按工具的 schema 校验过。
pub fn escalation_of(args: &Value) -> Result<Option<Escalation>, String> {
    let mode = args.get("sandbox_permissions").and_then(Value::as_str);
    let justification = args.get("justification").and_then(Value::as_str);
    match (mode, justification) {
        (None, None) => Ok(None),
        (Some(_), None) => {
            Err("invalid escalation: sandbox_permissions requires a justification".into())
        }
        (None, Some(_)) => Err(
            "invalid escalation: justification is only valid together with sandbox_permissions"
                .into(),
        ),
        (Some(_), Some(justification)) if justification.trim().is_empty() => {
            Err("invalid justification: expected a non-empty sentence".into())
        }
        (Some(mode), Some(justification)) => Ok(Some(Escalation {
            // 枚举之外的写法过不了 schema；万一漏过来按只读，随后报「不比当前更宽」
            mode: SandboxMode::parse(mode),
            justification: justification.to_owned(),
        })),
    }
}

/// 给模型看的被拒标记（0.12 的 `sandbox` 的 sandboxDenialMarker），命令与文件工具同一个说法。
/// 用中性的 operation 而非 file access，避免 macOS Seatbelt 或 Linux bwrap 拦截网络时被误标成文件访问拒绝。
pub fn denial_marker(mode: SandboxMode) -> String {
    format!("[sandbox: operation denied under {} mode]", mode.as_str())
}

/// 运行器自己失败、命令没有跑时的提示：受限的模式都要运行器，只有完全访问能跑。
pub fn unconfined_hint(subject: &str) -> String {
    unconfined_hint_for(subject, true)
}

/// 按会话是否允许审批提权生成运行器失败时的提示；关闭审批时抑制重试指引。
pub fn unconfined_hint_for(subject: &str, escalation_available: bool) -> String {
    if !escalation_available {
        return "[sandbox: sandbox escalation is unavailable in this session]".to_owned();
    }
    format!(
        "[sandbox: to run it anyway, retry this exact {subject} once with sandbox_permissions \"danger-full-access\" + justification; {APPROVAL_NOTE}]"
    )
}

/// 提权要经批准，由谁批准看会话的审批方式（用户、自动审查或关闭，见运行环境的审批段），不在这里写死「问用户」，
/// 否则「替我审批」的会话里与审批段互相矛盾。
const APPROVAL_NOTE: &str = "the retry runs only after approval under this session's approval mode";

/// 跟在被拒标记后面的提权提示（改写自 escalationHintMarker）。`subject` 是这类操作的叫法：命令是 `command`，文件是 `operation`。
pub fn escalation_hint(subject: &str) -> String {
    escalation_hint_for(subject, true)
}

/// 按会话是否允许审批提权生成拒绝后的提示；关闭审批时明确声明不可提权、不要引导重试。
pub fn escalation_hint_for(subject: &str, escalation_available: bool) -> String {
    if !escalation_available {
        return "[sandbox: sandbox escalation is unavailable in this session]".to_owned();
    }
    format!(
        "[sandbox: escalation available — retry this exact {subject} once with sandbox_permissions (the narrowest wider mode that suffices) + justification; {APPROVAL_NOTE}]"
    )
}

/// 工具参数 `justification` 的说明：同时适用于人工确认与自动审查（guardian），不耦合具体审批交互形态。
pub const JUSTIFICATION_DESCRIPTION: &str =
    "Required with sandbox_permissions: one sentence on why wider access is needed.";

/// 工具参数 `sandbox_permissions` 的说明：保持简短并与运行环境 `ftai:sandbox` 对齐，提示仅在需要时选用最窄的更宽模式并成对填写 `justification`。
pub fn permissions_description(subject: &str) -> String {
    // 命令与文件操作触发提权的场景不同，按主体给出准确的简短触发条件，避免在文件工具上出现"联网"等无关描述
    let triggers = if subject == "command" {
        "network, protected/outside-workspace access, or escalation hint"
    } else {
        "blocked/protected/outside-workspace write, or escalation hint"
    };
    format!("Narrowest wider sandbox mode, only when needed ({triggers}); pair with justification.")
}

/// 模型的命令是否在沙箱里跑：这台机器有能用的运行器时是（[`runner::availability`]）。不进沙箱时（Windows 的 `pwsh`、
/// 没有能用的 bwrap 时 Linux 的 `bash`）命令工具不收 `sandbox_permissions`，每条命令先经批准（见 crate::shell）。运行环境的
/// 沙箱段、文件围栏的提示与命令规则按它给出准确的说法。第一次调用可能要探测，在阻塞任务里用。
pub fn commands_sandboxed() -> bool {
    runner::availability().runner().is_some()
}

/// 文件操作在提权提示与审批原因里的叫法。
pub const FILE_SUBJECT: &str = "operation";

/// 构造提权的两个工具参数（`sandbox_permissions` 与 `justification`），供命令工具、核心文件工具与声明了 `sandboxEscalation` 的插件共用。
pub fn escalation_parameters(subject: &str) -> [(&'static str, Value); 2] {
    [
        (
            "sandbox_permissions",
            json!({
                "type": "string",
                "description": permissions_description(subject),
                "enum": ESCALATION_TARGETS,
            }),
        ),
        (
            "justification",
            json!({
                "type": "string",
                "description": JUSTIFICATION_DESCRIPTION,
            }),
        ),
    ]
}

/// 文件操作申请提权的两个参数（0.12 的 `tool-fs` 的 schemaFields）：核心的 write、edit 与声明了可以申请提权的插件工具共用，
/// 给模型的定义逐字相同。
pub fn file_escalation_parameters() -> [(&'static str, Value); 2] {
    escalation_parameters(FILE_SUBJECT)
}

/// 按申请定这一次调用用的模式（0.12 的 `sandbox` 的 approveEscalation），失败是给模型看的说明（不带错误码）。与当前模式相同时
/// 不审批；严格更宽时向用户申请（「替我审批」由审查者事先放行过的才批准），只有允许一次才用；更窄时报错。
pub(crate) async fn approve(
    engine: &Engine,
    exec: &ToolExecution,
    escalation: &Escalation,
    effective: SandboxMode,
    subject: &str,
) -> Result<SandboxMode, String> {
    let mode = escalation.mode.as_str();
    if escalation.mode == effective {
        return Ok(effective);
    }
    if !is_wider(escalation.mode, effective) {
        return Err(format!(
            "sandbox escalation to \"{mode}\" is not strictly wider than this call's current \"{}\" mode",
            effective.as_str()
        ));
    }
    let justification = &escalation.justification;
    let decision = engine
        .request_approval(ApprovalRequest {
            session_id: exec.agent.id.clone(),
            tool_name: exec.name.clone(),
            call_id: Some(exec.call_id.clone()),
            arguments: Some(exec.arguments.clone()),
            reason: Some(format!("escalate sandbox to {mode}: {justification}")),
            display_reason: Some(json!({
                "en": format!("Allow this operation with {mode} permissions: {justification}"),
                "zh": format!("允许本次操作使用 {mode} 权限：{justification}"),
            })),
            approved_by: None,
            suggested_by: None,
        })
        .await
        .map_err(|error| format!("{error:#}"))?;
    match decision.outcome {
        Outcome::AllowedOnce => Ok(escalation.mode),
        Outcome::Rejected if decision.by_user => Err(format!(
            "the user rejected escalating this {subject} to \"{mode}\"; it stays denied, so stop and explain instead of working around it"
        )),
        // 策略、审查者或插件的拒绝：不是用户拒绝的不能说是用户
        Outcome::Rejected => Err(format!(
            "escalating this {subject} to \"{mode}\" was rejected during approval; it stays denied, so stop and explain instead of working around it"
        )),
        Outcome::Cancelled => Err(format!(
            "approval for escalating to \"{mode}\" was cancelled"
        )),
        Outcome::Unavailable => Err(format!(
            "sandbox escalation to \"{mode}\" requires approval, but no approval channel is available"
        )),
    }
}

/// 插件的工具（声明了可以申请提权，写入经 `fs.writeBytes` 由宿主围住）在执行之前为这次调用定下模式，同核心文件工具的
/// resolvePolicy：两个参数成对校验，申请了就经 [`approve`] 定下（「替我审批」由审查者事先放行过的才批准），没申请时是会话
/// 的常设模式。定下的模式记在这次调用的登记上，`fs.writeBytes` 带着它的 token 写入时按它围住；调用结束随登记撤掉，不留给
/// 后来的调用。失败是给模型看的说明，工具不再执行。
pub async fn escalate(engine: &Engine, exec: &ToolExecution) -> Result<(), String> {
    let escalation = escalation_of(&crate::args::parse(&exec.arguments))?;
    let session = &exec.agent.id;
    let standing = engine
        .permissions(session)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| format!("session {session} is not open"))?
        .mode;
    let mode = match escalation {
        None => standing,
        Some(escalation) => approve(engine, exec, &escalation, standing, FILE_SUBJECT).await?,
    };
    engine.decide_mode(&exec.token, mode);
    Ok(())
}

/// 运行环境里 `ftai:sandbox` 段随当前会话与平台变化的条件。
#[derive(Debug, Clone, Copy)]
struct ContextOptions {
    runner: Option<runner::Runner>,
    escalation_available: bool,
    has_web_tools: bool,
}

/// 运行环境里的 `ftai:sandbox` 段（0.12 sandbox 插件）：文件策略段只讲写入，断网后连 DNS 都先失败，模型联想不到沙箱，所以
/// 讲清断网、保护目录与只读时的读取范围，以及怎么申请。完全访问时为空。会做文件系统调用。
///
/// 联网一句仅在当前步可见工具包含网页工具时出现；只把提权留给命令本身要联网的场合，并在 `ApprovalPolicy::Never`（非 guardian）
/// 时抑制提权引导。命令不进沙箱时（Windows、无可用 bwrap 的 Linux）同样保留 `.git`/`.agents`/`.ftai` 对文件工具的保护说明。
pub fn context(policy: &Policy, homes: &scope::Homes) -> String {
    context_for(policy, homes, true, true)
}

/// 根据会话是否允许审批提权、当前步是否可见网页工具生成 `ftai:sandbox` 段。
pub fn context_for(
    policy: &Policy,
    homes: &scope::Homes,
    escalation_available: bool,
    has_web_tools: bool,
) -> String {
    context_on(
        policy,
        homes,
        ContextOptions {
            runner: runner::availability().runner(),
            escalation_available,
            has_web_tools,
        },
    )
}

fn context_on(policy: &Policy, homes: &scope::Homes, options: ContextOptions) -> String {
    const NETWORK_ESCALATABLE: &str = "Commands confined by the sandbox in this mode have no network access: connections and DNS lookups fail. The only mode with network access is `danger-full-access`, which also lifts every file restriction for that command. Run a command with `sandbox_permissions: \"danger-full-access\"` and a short `justification` only when the command itself must reach the network, such as installing dependencies, fetching with git, or running a CLI that calls an online service.";
    const NETWORK_FIXED: &str = "Commands confined by the sandbox in this mode have no network access: connections and DNS lookups fail, and sandbox escalation is unavailable in this session.";
    const WEB: &str = "To read web pages, query enabled data sources, or look up information online, do not fetch them with shell commands or scripts such as `curl` or `wget`; use this session's dedicated data or web tools as their descriptions explain.";
    const PROTECTED_SANDBOXED_ESCALATABLE: &str = "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only even under `workspace-write`: file tools and `bash` commands (such as `git commit` or `git checkout`) that change them need `sandbox_permissions: \"danger-full-access\"` with `justification`.";
    const PROTECTED_SANDBOXED_FIXED: &str = "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only even under `workspace-write`: file tools and `bash` commands cannot modify them (sandbox escalation is unavailable in this session).";
    const PROTECTED_FILE_ONLY_ESCALATABLE: &str = "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only to file tools even under `workspace-write`: changing them with a file tool needs `sandbox_permissions: \"danger-full-access\"` with `justification`.";
    const PROTECTED_FILE_ONLY_FIXED: &str = "Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only to file tools even under `workspace-write`, and sandbox escalation is unavailable in this session.";
    const LINUX_TMP: &str = "On Linux, `/tmp` inside sandboxed commands is private and ephemeral per invocation; store files needed across tool calls inside the workspace.";
    const HOME_READ_ESCALATABLE: &str = "Under read-only, commands and file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command using `sandbox_permissions: \"workspace-write\"` and a short `justification`.";
    const HOME_READ_FIXED: &str = "Under read-only, commands and file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable, and sandbox escalation is unavailable in this session.";
    const HOME_READ_UNSANDBOXED: &str = "Under read-only, file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command instead.";

    if policy.mode == SandboxMode::DangerFullAccess {
        return String::new();
    }
    let commands_sandboxed = options.runner.is_some();
    let home_read = policy.mode == SandboxMode::ReadOnly
        && scope::read_scope(&policy.workspace_root, homes).is_some();
    let mut lines = Vec::new();
    if commands_sandboxed {
        let network = if options.escalation_available {
            NETWORK_ESCALATABLE
        } else {
            NETWORK_FIXED
        };
        if options.has_web_tools {
            lines.push(format!("{network} {WEB}"));
        } else {
            lines.push(network.to_owned());
        }
        let protected = if options.escalation_available {
            PROTECTED_SANDBOXED_ESCALATABLE
        } else {
            PROTECTED_SANDBOXED_FIXED
        };
        lines.push(protected.to_owned());
        if options.runner == Some(runner::Runner::Bwrap) {
            lines.push(LINUX_TMP.to_owned());
        }
    } else {
        if options.has_web_tools {
            lines.push(WEB.to_owned());
        }
        let protected = if options.escalation_available {
            PROTECTED_FILE_ONLY_ESCALATABLE
        } else {
            PROTECTED_FILE_ONLY_FIXED
        };
        lines.push(protected.to_owned());
    }
    if home_read {
        let line = match (commands_sandboxed, options.escalation_available) {
            (true, true) => HOME_READ_ESCALATABLE,
            (true, false) => HOME_READ_FIXED,
            (false, _) => HOME_READ_UNSANDBOXED,
        };
        lines.push(line.to_owned());
    }
    lines.join("\n")
}

/// 比较用的规范路径（0.12 的 `sandbox` 的 canonicalPath）：解析符号链接（darwin 上 `/tmp` 就是 `/private/tmp`），解析不了时按原样，
/// 不存在的根在出现之前什么也匹配不上。
pub fn canonical_path(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// 一次受限操作可以写的根（0.12 的 `sandbox` 的 writableRoots）：只读与完全访问时为空；工作区可写时是工作区、`/tmp` 与用户的
/// 临时目录，规范化并去重。
pub fn writable_roots(policy: &Policy) -> Vec<PathBuf> {
    if policy.mode != SandboxMode::WorkspaceWrite {
        return Vec::new();
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    for root in [
        policy.workspace_root.clone(),
        PathBuf::from("/tmp"),
        temp_dir(),
    ] {
        let root = canonical_path(&root);
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

/// 用户的临时目录，取法同 Node 的 `os.tmpdir()`（与 0.12 同一个目录），去掉末尾的分隔符。
fn temp_dir() -> PathBuf {
    let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    if cfg!(windows) {
        let mut path = var("TEMP").or_else(|| var("TMP")).unwrap_or_else(|| {
            format!(
                "{}\\temp",
                var("SystemRoot")
                    .or_else(|| var("windir"))
                    .unwrap_or_default()
            )
        });
        if path.len() > 1 && path.ends_with('\\') && !path.ends_with(":\\") {
            path.pop();
        }
        PathBuf::from(path)
    } else {
        let mut path = var("TMPDIR")
            .or_else(|| var("TMP"))
            .or_else(|| var("TEMP"))
            .unwrap_or_else(|| "/tmp".into());
        if path.len() > 1 && path.ends_with('/') {
            path.pop();
        }
        PathBuf::from(path)
    }
}

/// 规范化的目标是否就是某个可写根或在它下面（0.12 的 `fs-sandbox` 的 isPathUnder）。先按字面比（Windows 不分大小写）；写法
/// 不同时，沿目标已有的祖先逐级比文件系统身份（设备号加 inode，Windows 是卷序号加文件号），认得出 8.3 短名与大小写不同的
/// 写法，又不把包含放宽成文本近似。身份取不到的按不在下面（失败关闭）。会做文件系统调用，在阻塞任务里用。
pub fn contained(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| is_path_under(path, root))
}

fn is_path_under(path: &Path, root: &Path) -> bool {
    if lexically_under(path, root) {
        return true;
    }
    let Some(root) = identity(root) else {
        return false;
    };
    let mut ancestor = Some(path);
    while let Some(current) = ancestor {
        if identity(current).is_some_and(|found| found == root) {
            return true;
        }
        ancestor = current.parent();
    }
    false
}

fn lexically_under(path: &Path, root: &Path) -> bool {
    let comparable = |path: &Path| {
        let text = path.to_string_lossy().into_owned();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let (path, root) = (comparable(path), comparable(root));
    if path == root {
        return true;
    }
    let separator = std::path::MAIN_SEPARATOR;
    if root.ends_with(separator) {
        path.starts_with(&root)
    } else {
        path.strip_prefix(&root)
            .is_some_and(|rest| rest.starts_with(separator))
    }
}

/// 文件系统身份（跟随符号链接）；不存在或取不到时为 None。
#[cfg(unix)]
fn identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path)
        .ok()
        .map(|metadata| (metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn identity(path: &Path) -> Option<same_file::Handle> {
    same_file::Handle::from_path(path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wider_follows_the_ladder() {
        use SandboxMode::*;
        assert!(is_wider(WorkspaceWrite, ReadOnly));
        assert!(is_wider(DangerFullAccess, ReadOnly));
        assert!(is_wider(DangerFullAccess, WorkspaceWrite));
        assert!(!is_wider(ReadOnly, WorkspaceWrite));
        assert!(!is_wider(WorkspaceWrite, WorkspaceWrite));
        assert!(!is_wider(WorkspaceWrite, DangerFullAccess));
    }

    #[test]
    fn escalation_arguments_travel_together() {
        let parse = |args: Value| escalation_of(&args);
        assert_eq!(parse(json!({})), Ok(None));
        assert_eq!(
            parse(json!({ "sandbox_permissions": "workspace-write" })),
            Err("invalid escalation: sandbox_permissions requires a justification".into())
        );
        assert_eq!(
            parse(json!({ "justification": "why" })),
            Err(
                "invalid escalation: justification is only valid together with sandbox_permissions"
                    .into()
            )
        );
        assert_eq!(
            parse(json!({ "sandbox_permissions": "workspace-write", "justification": "  " })),
            Err("invalid justification: expected a non-empty sentence".into())
        );
        assert_eq!(
            parse(json!({ "sandbox_permissions": "danger-full-access", "justification": "why" })),
            Ok(Some(Escalation {
                mode: SandboxMode::DangerFullAccess,
                justification: "why".into()
            }))
        );
    }

    #[test]
    fn escalation_schemas_are_compact_and_mode_neutral() {
        let cmd = escalation_parameters("command");
        let file = file_escalation_parameters();
        assert_eq!(cmd[1], file[1]);
        let perm_cmd = cmd[0].1["description"].as_str().unwrap();
        let perm_file = file[0].1["description"].as_str().unwrap();
        let just = file[1].1["description"].as_str().unwrap();
        assert!(perm_cmd.contains("justification"));
        assert!(perm_cmd.contains("network"));
        assert!(perm_file.contains("justification"));
        assert!(!perm_file.contains("network"));
        assert!(just.contains("sandbox_permissions"));
        assert!(!just.to_lowercase().contains("for the user"));
        assert!(perm_cmd.len() <= 145 && perm_file.len() <= 145);
        assert!(just.len() <= 90);
    }

    /// 沙箱段按平台、模式、是否可提权与是否可见网页工具选文字：
    /// - 命令进沙箱（Seatbelt / bwrap）时讲断网与保护目录；bwrap 追加 `/tmp` 临时说明；
    /// - 命令不进沙箱（Windows / 无可用 bwrap）时保留对文件工具的保护目录说明，不提 `bash` 与命令断网；
    /// - 关闭审批时抑制所有 `sandbox_permissions` 重试引导；没有网页工具时省略 web tools 句子；完全访问始终为空。
    #[test]
    fn the_sandbox_context_follows_the_platform_and_mode() {
        use SandboxMode::*;
        let home = tempfile::tempdir().unwrap();
        let home_path = canonical_path(home.path());
        let workspace = home_path.join("work");
        std::fs::create_dir_all(&workspace).unwrap();
        let homes = scope::Homes::new(home_path, Vec::new());
        let context = |mode, runner, escalation_available, has_web_tools| {
            let policy = Policy {
                mode,
                workspace_root: workspace.clone(),
            };
            context_on(
                &policy,
                &homes,
                ContextOptions {
                    runner,
                    escalation_available,
                    has_web_tools,
                },
            )
        };
        let web = "To read web pages, query enabled data sources, or look up information online, do not fetch them with shell commands or scripts such as `curl` or `wget`; use this session's dedicated data or web tools as their descriptions explain.";
        let seatbelt = Some(runner::Runner::Seatbelt);
        let bwrap = Some(runner::Runner::Bwrap);

        let read_only = context(ReadOnly, seatbelt, true, true);
        let lines: Vec<&str> = read_only.lines().collect();
        assert_eq!(lines.len(), 3, "{read_only}");
        assert!(
            lines[0].starts_with(
                "Commands confined by the sandbox in this mode have no network access"
            )
        );
        assert!(lines[0].contains("only when the command itself must reach the network"));
        assert!(lines[0].ends_with(web));
        assert!(
            lines[1]
                .starts_with("Inside the workspace, `.git`, `.agents` and `.ftai` stay read-only")
        );
        assert!(lines[1].contains("file tools and `bash` commands"));
        assert!(lines[2].contains(
            "read it with a shell command using `sandbox_permissions: \"workspace-write\"`"
        ));
        assert_eq!(
            context(WorkspaceWrite, seatbelt, true, true)
                .lines()
                .count(),
            2
        );

        // Linux bwrap 追加 `/tmp` 仅单次调用有效说明
        let linux_ww = context(WorkspaceWrite, bwrap, true, false);
        assert!(
            linux_ww
                .contains("On Linux, `/tmp` inside sandboxed commands is private and ephemeral")
        );
        assert!(!linux_ww.contains("web tools"));

        // ApprovalPolicy::Never（非 guardian）：抑制 sandbox_permissions 重试建议
        let never_ro = context(ReadOnly, seatbelt, false, true);
        assert!(!never_ro.contains("sandbox_permissions"), "{never_ro}");
        assert!(
            never_ro.contains("sandbox escalation is unavailable"),
            "{never_ro}"
        );

        // 命令不进沙箱（Windows / 无 bwrap）：不提 bash 与命令断网，仍保留文件工具的保护目录提示
        let unsandboxed_ro = context(ReadOnly, None, true, true);
        assert_eq!(
            unsandboxed_ro,
            format!(
                "{web}\nInside the workspace, `.git`, `.agents` and `.ftai` stay read-only to file tools even under `workspace-write`: changing them with a file tool needs `sandbox_permissions: \"danger-full-access\"` with `justification`.\nUnder read-only, file tools cannot read the user's home directory outside the workspace; this app's own data directories and the git configuration stay readable. When a task needs such a file, read it with a shell command instead."
            )
        );
        let unsandboxed_ww = context(WorkspaceWrite, None, false, false);
        assert!(!unsandboxed_ww.contains("bash"), "{unsandboxed_ww}");
        assert!(!unsandboxed_ww.contains("web tools"), "{unsandboxed_ww}");
        assert!(
            unsandboxed_ww.contains("`.git`, `.agents` and `.ftai` stay read-only to file tools")
        );
        assert!(unsandboxed_ww.contains("sandbox escalation is unavailable"));

        for runner in [seatbelt, bwrap, None] {
            for escalation_available in [true, false] {
                assert_eq!(
                    context(DangerFullAccess, runner, escalation_available, true),
                    ""
                );
            }
        }
        assert_eq!(
            denial_marker(ReadOnly),
            "[sandbox: operation denied under read-only mode]"
        );
        assert_eq!(
            escalation_hint_for("command", false),
            "[sandbox: sandbox escalation is unavailable in this session]"
        );
        for text in [read_only, unsandboxed_ro] {
            assert!(!text.contains("DSH"), "{text}");
        }
    }

    #[test]
    fn writable_roots_are_canonical_and_only_for_workspace_write() {
        let workspace = tempfile::tempdir().unwrap();
        let policy = |mode| Policy {
            mode,
            workspace_root: workspace.path().to_path_buf(),
        };
        assert!(writable_roots(&policy(SandboxMode::ReadOnly)).is_empty());
        assert!(writable_roots(&policy(SandboxMode::DangerFullAccess)).is_empty());
        let roots = writable_roots(&policy(SandboxMode::WorkspaceWrite));
        assert_eq!(roots[0], canonical_path(workspace.path()));
        assert!(roots.contains(&canonical_path(Path::new("/tmp"))));
        let mut unique = roots.clone();
        unique.dedup();
        assert_eq!(unique.len(), roots.len());
    }

    #[test]
    fn containment_is_lexical_first_then_by_identity() {
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_path(dir.path());
        let roots = [root.clone()];
        assert!(contained(&root, &roots));
        assert!(contained(&root.join("a/missing.txt"), &roots));
        // 同前缀的兄弟目录不算
        let sibling = PathBuf::from(format!("{}-other", root.display()));
        assert!(!contained(&sibling.join("x"), &roots));
        assert!(!contained(Path::new("/"), &roots));
        // 写法不同（这里是没解析的链接）时按身份认出
        #[cfg(unix)]
        {
            let alias = tempfile::tempdir().unwrap();
            let link = alias.path().join("link");
            std::os::unix::fs::symlink(&root, &link).unwrap();
            assert!(contained(&link.join("new.txt"), &roots));
            assert!(!contained(&alias.path().join("new.txt"), &roots));
        }
    }
}
